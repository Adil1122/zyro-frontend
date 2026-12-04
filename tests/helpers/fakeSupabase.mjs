import crypto from 'node:crypto';

/**
 * In-memory stand-in for the supabase-js query builder, covering the calls the Messenger
 * services make. It enforces the same UNIQUE constraints as database_updates_messenger.sql
 * (returning Postgres error 23505), so duplicate/idempotency logic is tested for real.
 */

const DEFAULTS = {
    social_oauth_sessions: () => ({ status: 'pending', granted_permissions: [], declined_permissions: [], encrypted_user_token: null }),
    social_connections: () => ({ connection_status: 'pending', permissions: [], page_tasks: [], webhook_subscribed: false, webhook_fields: [], last_error: null }),
    social_conversations: () => ({ unread_count: 0, conversation_status: 'open', assigned_to: null, last_message: null, last_message_at: null, last_inbound_at: null, customer_name: null }),
    social_messages: () => ({ reactions: [], attachment_metadata: [], delivery_status: 'received', external_message_id: null, client_message_id: null }),
    social_webhook_events: () => ({ status: 'processing', attempts: 1 }),
};

const UNIQUE = {
    social_oauth_sessions: [{ cols: ['state_hash'] }],
    social_connections: [
        { cols: ['merchant_id', 'channel', 'facebook_page_id'] },
        { cols: ['channel', 'facebook_page_id'], where: (r) => r.connection_status === 'connected' },
        // database_updates_instagram.sql
        { cols: ['merchant_id', 'channel', 'instagram_account_id'] },
        { cols: ['channel', 'instagram_account_id'], where: (r) => r.connection_status === 'connected' },
    ],
    social_conversations: [{ cols: ['connection_id', 'customer_psid'] }],
    social_messages: [{ cols: ['connection_id', 'external_message_id'] }, { cols: ['merchant_id', 'client_message_id'] }],
    social_webhook_events: [{ cols: ['event_key'] }],
};

const clone = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));
const dup = (table) => ({ data: null, error: { code: '23505', message: `duplicate key value violates unique constraint on ${table}` } });

function violates(table, rows, candidate, ignoreIds = new Set()) {
    for (const u of UNIQUE[table] || []) {
        if (u.where && !u.where(candidate)) continue;
        if (u.cols.some((c) => candidate[c] === null || candidate[c] === undefined)) continue;
        const clash = rows.find((r) => !ignoreIds.has(r.id) && (!u.where || u.where(r)) && u.cols.every((c) => String(r[c]) === String(candidate[c])));
        if (clash) return true;
    }
    return false;
}

function ilike(value, pattern) {
    const re = new RegExp('^' + pattern.split('%').map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*') + '$', 'i');
    return re.test(String(value ?? ''));
}

class Query {
    constructor(db, table) {
        this.db = db;
        this.table = table;
        this.op = null;
        this.filters = [];
        this.returning = false;
        this.mode = 'many';
        this.orderBy = null;
        this.max = null;
    }
    get rows() { return this.db.tables[this.table] || (this.db.tables[this.table] = []); }

    select() { if (this.op) this.returning = true; else this.op = 'select'; return this; }
    insert(payload) { this.op = 'insert'; this.payload = payload; return this; }
    update(payload) { this.op = 'update'; this.payload = payload; return this; }
    upsert(payload, opts = {}) { this.op = 'upsert'; this.payload = payload; this.onConflict = (opts.onConflict || 'id').split(','); return this; }
    delete() { this.op = 'delete'; return this; }

    eq(c, v) { this.filters.push((r) => v === null ? r[c] === null || r[c] === undefined : String(r[c]) === String(v)); return this; }
    neq(c, v) { this.filters.push((r) => String(r[c]) !== String(v)); return this; }
    in(c, arr) { const set = new Set(arr.map(String)); this.filters.push((r) => set.has(String(r[c]))); return this; }
    lte(c, v) { this.filters.push((r) => r[c] !== null && r[c] !== undefined && String(r[c]) <= String(v)); return this; }
    gte(c, v) { this.filters.push((r) => r[c] !== null && r[c] !== undefined && String(r[c]) >= String(v)); return this; }
    or(expr) {
        const parts = expr.split(',').map((p) => { const [col, op, ...rest] = p.split('.'); return { col, op, val: rest.join('.') }; });
        this.filters.push((r) => parts.some((p) => (p.op === 'ilike' ? ilike(r[p.col], p.val) : String(r[p.col]) === p.val)));
        return this;
    }
    order(col, { ascending = true } = {}) { this.orderBy = { col, ascending }; return this; }
    limit(n) { this.max = n; return this; }
    single() { this.mode = 'single'; return this; }
    maybeSingle() { this.mode = 'maybe'; return this; }

    matches(r) { return this.filters.every((f) => f(r)); }

    shape(list) {
        let out = list;
        if (this.orderBy) {
            const { col, ascending } = this.orderBy;
            out = [...out].sort((a, b) => {
                const x = a[col] ?? ''; const y = b[col] ?? '';
                return (x < y ? -1 : x > y ? 1 : 0) * (ascending ? 1 : -1);
            });
        }
        if (this.max !== null) out = out.slice(0, this.max);
        out = clone(out);
        if (this.mode === 'single') {
            return out.length === 1 ? { data: out[0], error: null } : { data: null, error: { code: 'PGRST116', message: `expected 1 row, got ${out.length}` } };
        }
        if (this.mode === 'maybe') {
            return out.length <= 1 ? { data: out[0] || null, error: null } : { data: null, error: { code: 'PGRST116', message: 'multiple rows' } };
        }
        return { data: out, error: null };
    }

    exec() {
        const now = new Date().toISOString();
        const rows = this.rows;
        switch (this.op) {
            case 'select':
                return this.shape(rows.filter((r) => this.matches(r)));
            case 'insert': {
                const list = (Array.isArray(this.payload) ? this.payload : [this.payload])
                    .map((p) => ({ id: crypto.randomUUID(), created_at: now, updated_at: now, ...(DEFAULTS[this.table]?.() || {}), ...clone(p) }));
                const staged = [...rows];
                for (const r of list) {
                    if (violates(this.table, staged, r)) return dup(this.table);
                    staged.push(r);
                }
                rows.push(...list);
                return this.returning ? this.shape(list) : { data: null, error: null };
            }
            case 'update': {
                const targets = rows.filter((r) => this.matches(r));
                const ids = new Set(targets.map((r) => r.id));
                const next = targets.map((r) => ({ ...r, ...clone(this.payload) }));
                const others = rows.filter((r) => !ids.has(r.id));
                const staged = [...others];
                for (const r of next) {
                    if (violates(this.table, staged, r)) return dup(this.table);
                    staged.push(r);
                }
                for (const r of next) Object.assign(rows.find((x) => x.id === r.id), r);
                return this.returning ? this.shape(next) : { data: null, error: null };
            }
            case 'upsert': {
                const p = clone(this.payload);
                const existing = rows.find((r) => this.onConflict.every((c) => String(r[c]) === String(p[c])));
                if (existing) {
                    const merged = { ...existing, ...p };
                    if (violates(this.table, rows, merged, new Set([existing.id]))) return dup(this.table);
                    Object.assign(existing, merged);
                    return this.returning ? this.shape([existing]) : { data: null, error: null };
                }
                const row = { id: crypto.randomUUID(), created_at: now, updated_at: now, ...(DEFAULTS[this.table]?.() || {}), ...p };
                if (violates(this.table, rows, row)) return dup(this.table);
                rows.push(row);
                return this.returning ? this.shape([row]) : { data: null, error: null };
            }
            case 'delete': {
                const keep = rows.filter((r) => !this.matches(r));
                this.db.tables[this.table] = keep;
                return { data: null, error: null };
            }
            default:
                return { data: null, error: { message: 'no operation' } };
        }
    }

    then(resolve, reject) {
        try { resolve(this.exec()); } catch (e) { reject(e); }
    }
}

export function createFakeDb(seed = {}) {
    const db = {
        tables: clone(seed) || {},
        from(table) { return new Query(db, table); },
        async rpc(name, args) {
            if (name === 'social_record_inbound') {
                const conv = (db.tables.social_conversations || []).find((c) => c.id === args.p_conversation_id && c.merchant_id === args.p_merchant_id);
                if (conv) {
                    conv.unread_count = (conv.unread_count || 0) + 1;
                    if (!conv.last_message_at || args.p_at >= conv.last_message_at) conv.last_message = args.p_preview;
                    conv.last_message_at = !conv.last_message_at || args.p_at > conv.last_message_at ? args.p_at : conv.last_message_at;
                    conv.last_inbound_at = !conv.last_inbound_at || args.p_at > conv.last_inbound_at ? args.p_at : conv.last_inbound_at;
                    if (conv.conversation_status === 'resolved') conv.conversation_status = 'open';
                }
                return { data: null, error: null };
            }
            return { data: null, error: { message: `unknown rpc ${name}` } };
        },
        all(table) { return db.tables[table] || []; },
    };
    return db;
}

import { MESSAGING_WINDOW_MS } from './config.js';
import { MessengerFlowError } from './oauth.js';

/**
 * Inbox reads and conversation management. Every query is scoped by merchant_id; ids from the
 * browser are only ever used together with that scope.
 */

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const CONVERSATION_STATUSES = ['open', 'pending', 'resolved'];

export function windowState(lastInboundAt, now = Date.now()) {
    if (!lastInboundAt) return { open: false, expiresAt: null };
    const expires = new Date(lastInboundAt).getTime() + MESSAGING_WINDOW_MS;
    return { open: expires > now, expiresAt: new Date(expires).toISOString() };
}

export function toPublicConversation(row, connection, now = Date.now()) {
    const w = windowState(row.last_inbound_at, now);
    return {
        id: row.id,
        channel: 'messenger',
        connectionId: row.connection_id,
        pageId: connection?.facebook_page_id || null,
        pageName: connection?.page_name || null,
        connectionStatus: connection?.connection_status || null,
        customerPsid: row.customer_psid,
        customerName: row.customer_name || null,
        customerPicture: row.customer_profile_picture || null,
        lastMessage: row.last_message || '',
        lastMessageAt: row.last_message_at,
        unreadCount: row.unread_count || 0,
        status: row.conversation_status,
        assignedTo: row.assigned_to || null,
        windowOpen: w.open,
        windowExpiresAt: w.expiresAt,
    };
}

export function toPublicMessage(row) {
    const attachments = (row.attachment_metadata || []).filter((a) => a && a.type !== 'meta');
    return {
        id: row.id,
        externalId: row.external_message_id,
        clientMessageId: row.client_message_id,
        direction: row.direction,
        type: row.message_type,
        text: row.message_text,
        attachments,
        reactions: row.reactions || [],
        status: row.delivery_status,
        error: row.error_message || null,
        createdAt: row.created_at,
    };
}

/** Strip characters that would break a PostgREST or() filter */
export function sanitizeSearch(q) {
    return String(q || '').replace(/[,()%*\\:"']/g, ' ').trim().slice(0, 80);
}

async function connectionsById(db, userId) {
    const { data } = await db
        .from('social_connections')
        .select('id, facebook_page_id, page_name, connection_status')
        .eq('merchant_id', userId)
        .eq('channel', 'messenger');
    return new Map((data || []).map((c) => [c.id, c]));
}

export async function listConversations(db, userId, { status = null, q = '', limit = 100, now = Date.now() } = {}) {
    let query = db
        .from('social_conversations')
        .select('*')
        .eq('merchant_id', userId)
        .eq('channel', 'messenger')
        .order('last_message_at', { ascending: false, nullsFirst: false })
        .limit(Math.min(Math.max(Number(limit) || 100, 1), 200));
    if (status && CONVERSATION_STATUSES.includes(status)) query = query.eq('conversation_status', status);
    const term = sanitizeSearch(q);
    if (term) query = query.or(`customer_name.ilike.%${term}%,last_message.ilike.%${term}%`);

    const [{ data, error }, conns] = await Promise.all([query, connectionsById(db, userId)]);
    if (error) throw new MessengerFlowError(`Could not load conversations: ${error.message}`, { status: 500 });
    return (data || []).map((row) => toPublicConversation(row, conns.get(row.connection_id), now));
}

export async function getOwnedConversation(db, userId, conversationId) {
    if (!UUID_RE.test(conversationId || '')) return null;
    const { data } = await db
        .from('social_conversations')
        .select('*')
        .eq('id', conversationId)
        .eq('merchant_id', userId)
        .eq('channel', 'messenger')
        .maybeSingle();
    return data || null;
}

export async function getConversationDetail(db, userId, conversationId, { limit = 200, now = Date.now() } = {}) {
    const conv = await getOwnedConversation(db, userId, conversationId);
    if (!conv) throw new MessengerFlowError('Conversation not found', { status: 404, code: 'not_found' });

    const [{ data: msgs, error }, { data: notes }, conns] = await Promise.all([
        db.from('social_messages').select('*')
            .eq('conversation_id', conv.id).eq('merchant_id', userId)
            .order('created_at', { ascending: false }).limit(Math.min(Number(limit) || 200, 500)),
        db.from('social_conversation_notes').select('id, body, author_user_id, created_at')
            .eq('conversation_id', conv.id).eq('merchant_id', userId)
            .order('created_at', { ascending: true }),
        connectionsById(db, userId),
    ]);
    if (error) throw new MessengerFlowError(`Could not load messages: ${error.message}`, { status: 500 });

    return {
        conversation: toPublicConversation(conv, conns.get(conv.connection_id), now),
        messages: (msgs || []).reverse().map(toPublicMessage),
        notes: (notes || []).map((n) => ({ id: n.id, body: n.body, authorUserId: n.author_user_id, createdAt: n.created_at })),
    };
}

/**
 * PATCH-style update: { status?, assignedTo?, read? }
 * assignedTo must be one of THIS merchant's team members (or null to unassign).
 */
export async function updateConversation(db, userId, conversationId, changes = {}) {
    const conv = await getOwnedConversation(db, userId, conversationId);
    if (!conv) throw new MessengerFlowError('Conversation not found', { status: 404, code: 'not_found' });

    const update = {};
    if (changes.status !== undefined) {
        if (!CONVERSATION_STATUSES.includes(changes.status)) throw new MessengerFlowError('Invalid status', { code: 'invalid_status' });
        update.conversation_status = changes.status;
    }
    if (changes.read === true) update.unread_count = 0;
    if (changes.read === false) update.unread_count = Math.max(1, conv.unread_count || 0);
    if (changes.assignedTo !== undefined) {
        if (changes.assignedTo === null || changes.assignedTo === '') {
            update.assigned_to = null;
        } else {
            const { data: member } = await db
                .from('team_members')
                .select('id')
                .eq('id', String(changes.assignedTo))
                .eq('owner_user_id', userId)
                .maybeSingle();
            if (!member) throw new MessengerFlowError('That team member is not part of your account', { status: 403, code: 'invalid_assignee' });
            update.assigned_to = String(member.id);
        }
    }
    if (!Object.keys(update).length) throw new MessengerFlowError('Nothing to update', { code: 'empty_update' });
    update.updated_at = new Date().toISOString();

    const { data, error } = await db
        .from('social_conversations')
        .update(update)
        .eq('id', conv.id)
        .eq('merchant_id', userId)
        .select('*')
        .single();
    if (error) throw new MessengerFlowError(`Could not update conversation: ${error.message}`, { status: 500 });
    const conns = await connectionsById(db, userId);
    return toPublicConversation(data, conns.get(data.connection_id));
}

export async function addNote(db, userId, conversationId, body) {
    const text = String(body || '').trim();
    if (!text) throw new MessengerFlowError('Note is empty', { code: 'empty_note' });
    if (text.length > 5000) throw new MessengerFlowError('Note is too long (max 5000 characters)', { code: 'note_too_long' });
    const conv = await getOwnedConversation(db, userId, conversationId);
    if (!conv) throw new MessengerFlowError('Conversation not found', { status: 404, code: 'not_found' });
    const { data, error } = await db
        .from('social_conversation_notes')
        .insert({ merchant_id: userId, conversation_id: conv.id, author_user_id: userId, body: text })
        .select('id, body, author_user_id, created_at')
        .single();
    if (error) throw new MessengerFlowError(`Could not save note: ${error.message}`, { status: 500 });
    return { id: data.id, body: data.body, authorUserId: data.author_user_id, createdAt: data.created_at };
}

export async function listTeam(db, userId) {
    const { data } = await db
        .from('team_members')
        .select('id, name, email')
        .eq('owner_user_id', userId)
        .order('name', { ascending: true });
    return (data || []).map((m) => ({ id: String(m.id), name: m.name, email: m.email }));
}

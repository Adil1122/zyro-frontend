/**
 * Mock of the Instagram API with Unified Login endpoints (graph.facebook.com).
 * Nothing leaves the process: tests inject `fetch` into createGraphClient.
 */

export const META_APP_ID = '2070163980283029';
export const IG_ACCOUNT_ID = '17841400000000001';
export const IG_ACCOUNT_2 = '17841400000000002';
export const SYSTEM_USER_ID = '61500000000000001';
export const BUSINESS_ID = '30000000000000001';

const json = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body });
const metaError = (status, code, message, extra = {}) => json(status, { error: { code, message, type: 'OAuthException', ...extra } });

export function createInstagramMock(opts = {}) {
    const state = {
        permissions: opts.permissions === undefined ? ['instagram_basic', 'instagram_manage_messages'] : opts.permissions, // null → endpoint unsupported
        accounts: opts.accounts || [{ id: IG_ACCOUNT_ID, username: 'daye.mens', name: 'Daye Mens', profile_picture_url: 'https://cdn/ig.jpg' }],
        expiresIn: opts.expiresIn,
        subscriptions: new Map(), // igId -> fields
        subscribeRead: opts.subscribeRead || 'normal', // normal | unsupported | silent
        failSubscribe: opts.failSubscribe || false,
        invalidTokens: new Set(opts.invalidTokens || []),
        profiles: opts.profiles || {},
    };
    const calls = [];

    async function fetchImpl(url, init = {}) {
        const u = new URL(url);
        const path = u.pathname.replace(/^\/v\d+\.\d+\//, '').replace(/^\//, '');
        const method = init.method || 'GET';
        const auth = init.headers?.Authorization || '';
        const token = auth.startsWith('Bearer ') ? auth.slice(7) : null;
        let body = null;
        if (typeof init.body === 'string') body = JSON.parse(init.body);
        calls.push({ host: u.host, method, path, query: Object.fromEntries(u.searchParams), token, body });

        if (path === 'oauth/access_token') {
            if (u.searchParams.get('code') === 'bad-code') return metaError(400, 100, 'Invalid verification code format.');
            return json(200, { access_token: 'SUAT_TOKEN', token_type: 'bearer', ...(state.expiresIn ? { expires_in: state.expiresIn } : {}) });
        }
        if (token && state.invalidTokens.has(token)) return metaError(400, 190, 'Error validating access token', { error_subcode: 463 });

        if (path === 'me/permissions') {
            if (state.permissions === null) return metaError(400, 100, 'Unsupported for system users');
            return json(200, { data: state.permissions.map((p) => ({ permission: p, status: 'granted' })) });
        }
        if (path === 'me') return json(200, { id: SYSTEM_USER_ID, name: 'Zyro system user', client_business_id: BUSINESS_ID });
        if (path === 'me/assigned_instagram_accounts') {
            return json(200, { data: state.accounts.map((a) => ({ id: a.id, username: a.username })) });
        }
        const sub = path.match(/^(\d+)\/subscribed_apps$/);
        if (sub) {
            const igId = sub[1];
            if (method === 'POST') {
                if (state.failSubscribe) return metaError(400, 100, 'Invalid subscribed_fields');
                if (state.subscribeRead !== 'silent') state.subscriptions.set(igId, (u.searchParams.get('subscribed_fields') || '').split(',').filter(Boolean));
                return json(200, { success: true });
            }
            if (method === 'DELETE') { state.subscriptions.delete(igId); return json(200, { success: true }); }
            if (state.subscribeRead === 'unsupported') return metaError(400, 100, 'Unsupported get request');
            const f = state.subscriptions.get(igId);
            return json(200, { data: f ? [{ id: META_APP_ID, name: 'Zyro', subscribed_fields: f }] : [] });
        }
        const node = path.match(/^(\d+)$/);
        if (node && method === 'GET') {
            const acct = state.accounts.find((a) => a.id === node[1]);
            if (acct) return json(200, acct);
            const p = state.profiles[node[1]];
            return p ? json(200, p) : metaError(400, 100, 'Unsupported get request');
        }
        return metaError(404, 803, `mock: no route for ${method} ${u.host}/${path}`);
    }

    return { fetch: fetchImpl, calls, state };
}

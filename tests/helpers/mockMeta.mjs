/**
 * Mock of the Meta Graph API endpoints the Messenger integration calls.
 * Nothing leaves the process: tests inject `fetch` into createGraphClient.
 */

export const APP_ID = '2070163980283029';
export const WEBHOOK_FIELDS_ALL = ['messages', 'message_echoes', 'message_deliveries', 'message_reads', 'message_reactions', 'messaging_postbacks', 'messaging_referrals'];

const json = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body });
const metaError = (status, code, message, extra = {}) => json(status, { error: { code, message, type: 'OAuthException', ...extra } });

export function createMetaMock(opts = {}) {
    const state = {
        pages: opts.pages || [
            { id: '111', name: 'Shop One', access_token: 'PAGE_TOKEN_111', tasks: ['MANAGE', 'MESSAGING'], picture: { data: { url: 'https://cdn/p111.jpg' } } },
        ],
        permissions: opts.permissions || ['pages_show_list', 'pages_messaging', 'pages_manage_metadata', 'pages_read_engagement'],
        declined: opts.declined || [],
        fbUserId: opts.fbUserId || 'fbuser-1',
        subscriptions: new Map(), // pageId -> fields
        invalidTokens: new Set(opts.invalidTokens || []),
        revokedTokens: new Set(opts.revokedTokens || []),
        failSubscribe: opts.failSubscribe || false,
        subscribeSilently: opts.subscribeSilently || false, // POST ok, but GET shows nothing
        sendError: opts.sendError || null,
        profiles: opts.profiles || {},
        conversations: opts.conversations || {}, // pageId -> Conversations API data[]
        messageCounter: 0,
    };
    const calls = [];

    async function fetchImpl(url, init = {}) {
        const u = new URL(url);
        const path = u.pathname.replace(/^\/v\d+\.\d+\//, '');
        const method = init.method || 'GET';
        const auth = init.headers?.Authorization || '';
        const token = auth.startsWith('Bearer ') ? auth.slice(7) : null;
        let body = null;
        if (typeof init.body === 'string') body = JSON.parse(init.body);
        else if (init.body && typeof init.body.get === 'function') body = { form: init.body };
        calls.push({ method, path, query: Object.fromEntries(u.searchParams), token, body });

        if (token && state.invalidTokens.has(token)) return metaError(400, 190, 'Error validating access token: Session has expired', { error_subcode: 463 });
        if (token && state.revokedTokens.has(token)) return metaError(403, 200, 'Permissions error');

        if (path === 'oauth/access_token') {
            if (u.searchParams.get('code') === 'bad-code') return metaError(400, 100, 'Invalid verification code format.');
            if (u.searchParams.get('code')) return json(200, { access_token: 'SHORT_USER_TOKEN', token_type: 'bearer' });
            if (u.searchParams.get('fb_exchange_token')) return json(200, { access_token: 'LONG_USER_TOKEN', token_type: 'bearer', expires_in: 5184000 });
        }
        if (path === 'me/permissions') {
            return json(200, { data: [...state.permissions.map((p) => ({ permission: p, status: 'granted' })), ...state.declined.map((p) => ({ permission: p, status: 'declined' }))] });
        }
        if (path === 'me') return json(200, { id: state.fbUserId, name: 'Test Merchant' });
        if (path === 'me/accounts') return json(200, { data: state.pages });

        const sub = path.match(/^(\d+)\/subscribed_apps$/);
        if (sub) {
            const pageId = sub[1];
            if (method === 'POST') {
                if (state.failSubscribe) return metaError(400, 200, 'To subscribe to the messages field, one of these permissions is needed: pages_messaging');
                if (!state.subscribeSilently) state.subscriptions.set(pageId, (u.searchParams.get('subscribed_fields') || '').split(',').filter(Boolean));
                return json(200, { success: true });
            }
            if (method === 'DELETE') { state.subscriptions.delete(pageId); return json(200, { success: true }); }
            const fields = state.subscriptions.get(pageId);
            return json(200, { data: fields ? [{ id: APP_ID, name: 'Zyro', subscribed_fields: fields }] : [] });
        }

        const convs = path.match(/^(\d+)\/conversations$/);
        if (convs && method === 'GET') {
            return json(200, { data: (state.conversations && state.conversations[convs[1]]) || [] });
        }

        const send = path.match(/^(\d+)\/messages$/);
        if (send && method === 'POST') {
            if (state.sendError) return json(state.sendError.status || 400, { error: state.sendError });
            state.messageCounter += 1;
            return json(200, { recipient_id: body?.recipient?.id || 'psid', message_id: `m_sent_${state.messageCounter}` });
        }

        const node = path.match(/^(\d+)$/);
        if (node && method === 'GET') {
            const page = state.pages.find((p) => p.id === node[1]);
            if (page) return json(200, { id: page.id, name: page.name });
            const profile = state.profiles[node[1]];
            if (profile) return json(200, profile);
            return metaError(400, 100, 'Unsupported get request');
        }
        return metaError(404, 803, `mock: no route for ${method} ${path}`);
    }

    return { fetch: fetchImpl, calls, state };
}

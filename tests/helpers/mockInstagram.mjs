/**
 * Mock of the Instagram Login endpoints (api.instagram.com + graph.instagram.com).
 * Nothing leaves the process: tests inject `fetch` into createGraphClient.
 */

export const IG_APP_ID = '990000000000001';
export const IG_ACCOUNT_ID = '17841400000000001';
export const IG_SCOPED_USER_ID = '26000000000000001';

const json = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body });
const igError = (status, code, message, extra = {}) => json(status, { error: { code, message, type: 'OAuthException', ...extra } });

export function createInstagramMock(opts = {}) {
    const state = {
        permissions: opts.permissions || 'instagram_business_basic,instagram_business_manage_messages',
        account: {
            id: IG_SCOPED_USER_ID,
            user_id: IG_ACCOUNT_ID,
            username: 'daye.mens',
            name: 'Daye Mens',
            account_type: 'Business',
            profile_picture_url: 'https://cdn/ig.jpg',
            ...(opts.account || {}),
        },
        subscriptions: null, // fields array once subscribed
        subscribeRead: opts.subscribeRead || 'normal', // normal | unsupported | silent
        failSubscribe: opts.failSubscribe || false,
        invalidTokens: new Set(opts.invalidTokens || []),
        refreshCounter: 0,
        profiles: opts.profiles || {},
    };
    const calls = [];

    async function fetchImpl(url, init = {}) {
        const u = new URL(url);
        const path = u.pathname.replace(/^\/v\d+\.\d+\//, '').replace(/^\//, '');
        const method = init.method || 'GET';
        const auth = init.headers?.Authorization || '';
        const token = auth.startsWith('Bearer ') ? auth.slice(7) : (u.searchParams.get('access_token') || null);
        let body = null;
        if (typeof init.body === 'string') body = JSON.parse(init.body);
        else if (init.body instanceof URLSearchParams) body = Object.fromEntries(init.body);
        calls.push({ host: u.host, method, path, query: Object.fromEntries(u.searchParams), token, body, headers: init.headers || {} });

        if (u.host === 'api.instagram.com' && path === 'oauth/access_token') {
            if (body?.code === 'bad-code') return json(400, { error_type: 'OAuthException', code: 400, error_message: 'Invalid authorization code' });
            return json(200, { data: [{ access_token: 'IG_SHORT_TOKEN', user_id: IG_SCOPED_USER_ID, permissions: state.permissions }] });
        }
        if (token && state.invalidTokens.has(token)) return igError(400, 190, 'Error validating access token', { error_subcode: 463 });

        if (path === 'access_token' && u.searchParams.get('grant_type') === 'ig_exchange_token') {
            return json(200, { access_token: 'IG_LONG_TOKEN', token_type: 'bearer', expires_in: 5184000 });
        }
        if (path === 'refresh_access_token') {
            state.refreshCounter += 1;
            return json(200, { access_token: `IG_REFRESHED_${state.refreshCounter}`, token_type: 'bearer', expires_in: 5184000 });
        }
        if (path === 'me' && method === 'GET') return json(200, state.account);
        if (path === 'me/subscribed_apps') {
            if (method === 'POST') {
                if (state.failSubscribe) return igError(400, 100, 'Invalid subscribed_fields');
                if (state.subscribeRead !== 'silent') state.subscriptions = (u.searchParams.get('subscribed_fields') || '').split(',').filter(Boolean);
                return json(200, { success: true });
            }
            if (method === 'DELETE') { state.subscriptions = null; return json(200, { success: true }); }
            if (state.subscribeRead === 'unsupported') return igError(400, 100, 'Unsupported get request');
            return json(200, { data: state.subscriptions ? [{ id: IG_APP_ID, name: 'Zyro', subscribed_fields: state.subscriptions }] : [] });
        }
        const node = path.match(/^(\d+)$/);
        if (node && method === 'GET') {
            const p = state.profiles[node[1]];
            return p ? json(200, p) : igError(400, 100, 'Unsupported get request');
        }
        return igError(404, 803, `mock: no route for ${method} ${u.host}/${path}`);
    }

    return { fetch: fetchImpl, calls, state };
}

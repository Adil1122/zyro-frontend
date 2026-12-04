import crypto from 'node:crypto';
import { REQUIRED_SCOPES, OAUTH_SESSION_TTL_MS } from './config.js';
import { MetaApiError } from '../messenger/graph.js';
import { MessengerFlowError as SocialFlowError, hashState, claimOAuthSession } from '../messenger/oauth.js';

/**
 * Instagram API with Unified Login (Facebook Login for Business, Instagram Login Compatible config).
 *
 *   start    → random state (only its SHA-256 is stored, merchant-bound, single-use, 20 min)
 *   exchange → validate state → code → Business Integration System User token (graph.facebook.com)
 *              → permission check → the Instagram accounts the merchant shared in Meta's dialog
 *
 * The merchant selects Instagram accounts inside Meta's dialog (business asset step), so there is
 * no separate picker: every account Meta returns for this token is connected and verified.
 */

export { SocialFlowError };

export function buildAuthorizeUrl(config, state, { forceReauth = false } = {}) {
    const url = new URL(`https://www.facebook.com/${config.graphVersion}/dialog/oauth`);
    url.searchParams.set('client_id', config.appId);
    url.searchParams.set('config_id', config.configId);
    url.searchParams.set('redirect_uri', config.redirectUri);
    url.searchParams.set('response_type', 'code');
    // Required for configurations that issue system-user tokens
    url.searchParams.set('override_default_response_type', 'true');
    url.searchParams.set('state', state);
    // Lets the merchant switch accounts instead of silently reusing the logged-in one
    if (forceReauth) url.searchParams.set('prompt', 'login');
    return url.toString();
}

export async function startInstagramOAuth({ db, userId, config, forceReauth = false, now = Date.now() }) {
    const state = crypto.randomBytes(32).toString('hex');
    const { error } = await db.from('social_oauth_sessions').insert({
        user_id: userId,
        channel: 'instagram',
        state_hash: hashState(state),
        status: 'pending',
        expires_at: new Date(now + OAUTH_SESSION_TTL_MS).toISOString(),
    });
    if (error) throw new SocialFlowError(`Could not start the Instagram connection: ${error.message}`, { status: 500 });
    return { state, url: buildAuthorizeUrl(config, state, { forceReauth }) };
}

/** Strips the "#_" some Meta redirects append */
export function cleanCode(code) {
    return String(code || '').replace(/#_?$/, '').trim();
}

/** code → access token (server-side only; the token never leaves the server) */
export async function exchangeCodeForToken({ graph, config, code, now = Date.now() }) {
    const res = await graph.get('oauth/access_token', {
        query: { client_id: config.appId, client_secret: config.appSecret, redirect_uri: config.redirectUri, code },
    });
    if (!res?.access_token) throw new SocialFlowError('Meta did not return an access token.', { status: 502, code: 'code_exchange_failed' });
    const expiresIn = Number(res.expires_in) || 0; // system-user tokens normally never expire
    return { accessToken: res.access_token, expiresAt: expiresIn > 0 ? new Date(now + expiresIn * 1000).toISOString() : null };
}

/**
 * Granted permissions. Returns null when Meta does not expose them for this token type —
 * the account listing and webhook subscription below then serve as the permission check.
 */
export async function fetchGrantedPermissions(graph, token) {
    try {
        const data = await graph.get('me/permissions', { token });
        const granted = (data?.data || []).filter((p) => p.status === 'granted').map((p) => p.permission);
        return granted.length ? granted : null;
    } catch (err) {
        if (err instanceof MetaApiError && err.isTokenInvalid) throw err;
        return null;
    }
}

export async function fetchTokenOwner(graph, token) {
    try {
        const me = await graph.get('me', { token, query: { fields: 'id,name,client_business_id' } });
        return { systemUserId: me?.id ? String(me.id) : null, businessId: me?.client_business_id ? String(me.client_business_id) : null };
    } catch (err) {
        if (err instanceof MetaApiError && err.isTokenInvalid) throw err;
        return { systemUserId: null, businessId: null };
    }
}

/** Instagram account details on graph.facebook.com (best effort beyond id/username) */
export async function fetchInstagramAccount(graph, token, igId, fallback = {}) {
    try {
        const a = await graph.get(String(igId), { token, query: { fields: 'id,username,name,profile_picture_url' } });
        return {
            accountId: String(a?.id || igId),
            username: a?.username || fallback.username || null,
            name: a?.name || null,
            picture: a?.profile_picture_url || null,
        };
    } catch (err) {
        if (err instanceof MetaApiError && err.isTokenInvalid) throw err;
        return { accountId: String(igId), username: fallback.username || null, name: null, picture: null };
    }
}

export async function listAssignedAccounts(graph, token) {
    const rows = await graph.getAll('me/assigned_instagram_accounts', { token, query: { fields: 'id,username', limit: 100 } });
    const accounts = [];
    for (const r of rows) {
        if (!r?.id) continue;
        accounts.push(await fetchInstagramAccount(graph, token, r.id, { username: r.username }));
    }
    return accounts;
}

/**
 * Validates the state and returns the token + the Instagram accounts the merchant shared.
 * Never stores anything as connected — connections.connectInstagramAccounts does that.
 */
export async function exchangeInstagramCode({ db, graph, config, userId, code, state, now = Date.now() }) {
    const clean = cleanCode(code);
    if (!clean) {
        throw new SocialFlowError('Meta did not return an authorization code. Nothing was connected.', { code: 'missing_code' });
    }
    const session = await claimOAuthSession({ db, userId, state, fromStatus: 'pending', toStatus: 'authorizing', now, label: 'Instagram', channel: 'instagram' });

    const fail = async (message, extra = {}) => {
        await db.from('social_oauth_sessions').update({ status: 'failed', error: message.slice(0, 500) }).eq('id', session.id);
        throw new SocialFlowError(message, extra);
    };

    let token;
    try {
        token = await exchangeCodeForToken({ graph, config, code: clean, now });
    } catch (err) {
        return fail(`Meta rejected the authorization: ${err.message}`, { status: 502, code: 'code_exchange_failed' });
    }

    let permissions;
    let owner;
    let accounts;
    try {
        permissions = await fetchGrantedPermissions(graph, token.accessToken);
        if (permissions) {
            const missing = REQUIRED_SCOPES.filter((s) => !permissions.includes(s));
            if (missing.length) {
                return fail(
                    `Zyro needs these permissions to manage Instagram messages: ${missing.join(', ')}. Please connect again and allow them.`,
                    { code: 'permissions_declined', details: { missing } },
                );
            }
        }
        owner = await fetchTokenOwner(graph, token.accessToken);
        accounts = await listAssignedAccounts(graph, token.accessToken);
    } catch (err) {
        if (err instanceof SocialFlowError) throw err;
        return fail(`Could not read your Instagram accounts: ${err.message}`, { status: 502, code: 'accounts_failed' });
    }

    if (!accounts.length) {
        return fail(
            'No Instagram account was shared with Zyro. Connect again and select your Instagram professional account in the Meta window.',
            { code: 'no_accounts' },
        );
    }

    await db.from('social_oauth_sessions').update({
        status: 'authorized',
        granted_permissions: permissions || [],
        facebook_user_id: owner.systemUserId,
        error: null,
    }).eq('id', session.id);

    return {
        session,
        tokens: { ...token, permissions: permissions || [], permissionsVerified: Boolean(permissions), ...owner },
        accounts,
    };
}

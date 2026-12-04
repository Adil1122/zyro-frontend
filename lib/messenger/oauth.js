import crypto from 'node:crypto';
import { MESSENGER_SCOPES, REQUIRED_SCOPES, OAUTH_SESSION_TTL_MS } from './config.js';
import { encryptAccessToken, decryptAccessToken } from './tokenCrypto.js';

/**
 * Facebook Login (for Business) → Page discovery.
 *
 *   start      → random state (only its SHA-256 is stored), dialog URL
 *   exchange   → validate state (merchant-bound, single-use, 20-min expiry), code → short-lived
 *                user token → long-lived user token → granted/declined permissions; the user token
 *                is stored ENCRYPTED on the session row until the merchant picks Pages
 *   listPages  → Pages the merchant authorized (never returns tokens)
 */

export class MessengerFlowError extends Error {
    constructor(message, { status = 400, code = 'messenger_error', details = null } = {}) {
        super(message);
        this.name = 'MessengerFlowError';
        this.status = status;
        this.code = code;
        this.details = details;
    }
}

export const hashState = (state) => crypto.createHash('sha256').update(String(state)).digest('hex');

export function buildDialogUrl(config, state, { rerequest = false } = {}) {
    const url = new URL(`https://www.facebook.com/${config.graphVersion}/dialog/oauth`);
    url.searchParams.set('client_id', config.appId);
    url.searchParams.set('redirect_uri', config.redirectUri);
    url.searchParams.set('state', state);
    url.searchParams.set('response_type', 'code');
    if (config.configId) {
        // Facebook Login for Business: permissions come from the configuration
        url.searchParams.set('config_id', config.configId);
        url.searchParams.set('override_default_response_type', 'true');
    } else {
        url.searchParams.set('scope', MESSENGER_SCOPES.join(','));
    }
    // Ask again for permissions the merchant declined earlier
    if (rerequest) url.searchParams.set('auth_type', 'rerequest');
    return url.toString();
}

export async function startOAuth({ db, userId, config, rerequest = false, now = Date.now() }) {
    const state = crypto.randomBytes(32).toString('hex');
    const { error } = await db.from('social_oauth_sessions').insert({
        user_id: userId,
        channel: 'messenger',
        state_hash: hashState(state),
        status: 'pending',
        expires_at: new Date(now + OAUTH_SESSION_TTL_MS).toISOString(),
    });
    if (error) throw new MessengerFlowError(`Could not start Facebook connection: ${error.message}`, { status: 500 });
    return { state, url: buildDialogUrl(config, state, { rerequest }) };
}

/**
 * Atomically moves a session from `fromStatus` to `toStatus` — only for the SAME merchant and only
 * if unexpired. Two concurrent callbacks with the same state cannot both succeed.
 */
export async function claimOAuthSession({ db, userId, state, fromStatus, toStatus, now = Date.now(), label = 'Facebook', channel = null }) {
    if (!state || typeof state !== 'string' || !/^[0-9a-f]{64}$/.test(state)) {
        throw new MessengerFlowError('Invalid or missing connection state. Please start again.', { code: 'invalid_state' });
    }
    const stateHash = hashState(state);
    const { data: session, error } = await db
        .from('social_oauth_sessions')
        .select('*')
        .eq('state_hash', stateHash)
        .maybeSingle();
    if (error) throw new MessengerFlowError('Could not validate the connection state', { status: 500 });
    if (!session || session.user_id !== userId || (channel && session.channel !== channel)) {
        // Unknown state, or a state issued to another merchant: indistinguishable on purpose
        throw new MessengerFlowError(`This ${label} connection link is not valid for your account. Please start again.`, { status: 403, code: 'invalid_state' });
    }
    if (new Date(session.expires_at).getTime() <= now) {
        await db.from('social_oauth_sessions').update({ status: 'expired' }).eq('id', session.id);
        throw new MessengerFlowError(`The ${label} connection expired. Please start again.`, { code: 'state_expired' });
    }
    if (session.status !== fromStatus) {
        throw new MessengerFlowError(`This ${label} connection was already used. Please start again.`, { code: 'state_used' });
    }

    const { data: claimed, error: claimErr } = await db
        .from('social_oauth_sessions')
        .update({ status: toStatus })
        .eq('id', session.id)
        .eq('status', fromStatus)
        .select('*')
        .maybeSingle();
    if (claimErr || !claimed) {
        throw new MessengerFlowError(`This ${label} connection was already used. Please start again.`, { code: 'state_used' });
    }
    return claimed;
}

export async function fetchPermissions(graph, userToken) {
    const data = await graph.get('me/permissions', { token: userToken });
    const granted = [];
    const declined = [];
    for (const p of data?.data || []) {
        if (p.status === 'granted') granted.push(p.permission);
        else declined.push(p.permission);
    }
    return { granted, declined };
}

/** Validates the state, swaps the code for a long-lived user token and records permissions. */
export async function exchangeOAuthCode({ db, graph, config, userId, code, state, now = Date.now() }) {
    if (!code || typeof code !== 'string') {
        throw new MessengerFlowError('Facebook did not return an authorization code. The connection was not completed.', { code: 'missing_code' });
    }
    const session = await claimOAuthSession({ db, userId, state, fromStatus: 'pending', toStatus: 'authorizing', now, channel: 'messenger' });

    const fail = async (message, extra = {}) => {
        await db.from('social_oauth_sessions').update({ status: 'failed', error: message.slice(0, 500) }).eq('id', session.id);
        throw new MessengerFlowError(message, extra);
    };

    let userToken;
    try {
        const short = await graph.get('oauth/access_token', {
            query: { client_id: config.appId, client_secret: config.appSecret, redirect_uri: config.redirectUri, code },
        });
        const long = await graph.get('oauth/access_token', {
            query: { grant_type: 'fb_exchange_token', client_id: config.appId, client_secret: config.appSecret, fb_exchange_token: short.access_token },
        });
        userToken = long?.access_token || short.access_token;
    } catch (err) {
        return fail(`Facebook rejected the authorization: ${err.message}`, { code: 'code_exchange_failed' });
    }

    let perms;
    let me;
    try {
        [perms, me] = await Promise.all([fetchPermissions(graph, userToken), graph.get('me', { token: userToken, query: { fields: 'id,name' } })]);
    } catch (err) {
        return fail(`Could not read the permissions you granted: ${err.message}`, { code: 'permissions_failed' });
    }

    const missing = REQUIRED_SCOPES.filter((s) => !perms.granted.includes(s));
    if (missing.length) {
        return fail(
            `Zyro needs these Facebook permissions to manage Messenger: ${missing.join(', ')}. Please connect again and allow them.`,
            { code: 'permissions_declined', details: { missing, declined: perms.declined } },
        );
    }

    await db.from('social_oauth_sessions').update({
        status: 'authorized',
        encrypted_user_token: encryptAccessToken(userToken),
        facebook_user_id: me?.id || null,
        granted_permissions: perms.granted,
        declined_permissions: perms.declined,
        error: null,
    }).eq('id', session.id);

    return { granted: perms.granted, declined: perms.declined };
}

/** Raw Page list from Meta (includes Page tokens — server-side use only) */
export async function fetchAuthorizedPages(graph, userToken) {
    return graph.getAll('me/accounts', {
        token: userToken,
        query: { fields: 'id,name,access_token,tasks,picture{url}', limit: 100 },
    });
}

/** Pages safe to show in the browser: no tokens */
export function toPublicPage(page, { connectedHere = new Set(), connectedElsewhere = new Set() } = {}) {
    return {
        id: page.id,
        name: page.name,
        picture: page.picture?.data?.url || null,
        tasks: page.tasks || [],
        canMessage: !page.tasks || page.tasks.some((t) => ['MESSAGING', 'MODERATE', 'MANAGE'].includes(t)),
        alreadyConnected: connectedHere.has(page.id),
        connectedToAnotherAccount: connectedElsewhere.has(page.id),
    };
}

/** Loads an authorized (not yet completed) session for this merchant and returns its user token */
export async function loadAuthorizedSession({ db, userId, state, now = Date.now() }) {
    if (!state || !/^[0-9a-f]{64}$/.test(state)) {
        throw new MessengerFlowError('Invalid or missing connection state. Please start again.', { code: 'invalid_state' });
    }
    const { data: session } = await db
        .from('social_oauth_sessions')
        .select('*')
        .eq('state_hash', hashState(state))
        .maybeSingle();
    if (!session || session.user_id !== userId) {
        throw new MessengerFlowError('This Facebook connection is not valid for your account. Please start again.', { status: 403, code: 'invalid_state' });
    }
    if (session.status !== 'authorized' || !session.encrypted_user_token) {
        throw new MessengerFlowError('This Facebook connection is no longer active. Please start again.', { code: 'state_used' });
    }
    if (new Date(session.expires_at).getTime() <= now) {
        await db.from('social_oauth_sessions').update({ status: 'expired', encrypted_user_token: null }).eq('id', session.id);
        throw new MessengerFlowError('The Facebook connection expired. Please start again.', { code: 'state_expired' });
    }
    return { session, userToken: decryptAccessToken(session.encrypted_user_token) };
}

export async function listPagesForSession({ db, graph, userId, state, now }) {
    const { session, userToken } = await loadAuthorizedSession({ db, userId, state, now });
    let pages;
    try {
        pages = await fetchAuthorizedPages(graph, userToken);
    } catch (err) {
        throw new MessengerFlowError(`Could not load your Facebook Pages: ${err.message}`, { status: 502, code: 'pages_failed' });
    }

    const ids = pages.map((p) => p.id);
    const connectedHere = new Set();
    const connectedElsewhere = new Set();
    if (ids.length) {
        const { data: live } = await db
            .from('social_connections')
            .select('facebook_page_id, merchant_id')
            .eq('channel', 'messenger')
            .eq('connection_status', 'connected')
            .in('facebook_page_id', ids);
        for (const row of live || []) {
            (row.merchant_id === userId ? connectedHere : connectedElsewhere).add(row.facebook_page_id);
        }
    }
    return {
        pages: pages.map((p) => toPublicPage(p, { connectedHere, connectedElsewhere })),
        declined: session.declined_permissions || [],
        granted: session.granted_permissions || [],
    };
}

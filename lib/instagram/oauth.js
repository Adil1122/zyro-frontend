import crypto from 'node:crypto';
import {
    INSTAGRAM_SCOPES, REQUIRED_SCOPES, OAUTH_SESSION_TTL_MS, SUPPORTED_ACCOUNT_TYPES,
    INSTAGRAM_AUTHORIZE_URL, INSTAGRAM_OAUTH_TOKEN_URL,
} from './config.js';
import { MessengerFlowError as SocialFlowError, hashState, claimOAuthSession } from '../messenger/oauth.js';

/**
 * Instagram API with Instagram Login (Business Login for Instagram).
 *
 *   start    → random state (only its SHA-256 is stored, merchant-bound, single-use, 20 min)
 *   exchange → validate state → code → short-lived token → long-lived token (60 days)
 *              → permissions + /me profile → account type check
 *
 * There is no account picker: the merchant chooses which Instagram professional account to
 * authorize on Instagram's own login screen. One authorization = one account.
 */

export { SocialFlowError };

export function buildAuthorizeUrl(config, state, { forceReauth = false } = {}) {
    const url = new URL(INSTAGRAM_AUTHORIZE_URL);
    url.searchParams.set('client_id', config.appId);
    url.searchParams.set('redirect_uri', config.redirectUri);
    url.searchParams.set('response_type', 'code');
    url.searchParams.set('scope', INSTAGRAM_SCOPES.join(','));
    url.searchParams.set('state', state);
    // Lets the merchant switch Instagram accounts instead of silently reusing the logged-in one
    if (forceReauth) url.searchParams.set('force_reauth', 'true');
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

/** Instagram appends "#_" to the redirect; it is not part of the code */
export function cleanCode(code) {
    return String(code || '').replace(/#_?$/, '').trim();
}

/** Short-lived token response is { data: [{ access_token, user_id, permissions }] } (older form: flat) */
export function parseShortTokenResponse(res) {
    const row = Array.isArray(res?.data) ? res.data[0] : res;
    if (!row?.access_token) return null;
    const perms = Array.isArray(row.permissions)
        ? row.permissions
        : String(row.permissions || '').split(',').map((s) => s.trim()).filter(Boolean);
    return { accessToken: row.access_token, userId: row.user_id != null ? String(row.user_id) : null, permissions: perms };
}

export function normalizeAccountType(t) {
    return String(t || '').trim().toUpperCase();
}

/** Graph client calls for the token exchange. Tokens are only ever passed server → Meta. */
export async function exchangeCodeForTokens({ graph, config, code, now = Date.now() }) {
    const form = new URLSearchParams({
        client_id: config.appId,
        client_secret: config.appSecret,
        grant_type: 'authorization_code',
        redirect_uri: config.redirectUri,
        code,
    });
    const shortRes = await graph.post(INSTAGRAM_OAUTH_TOKEN_URL, { form });
    const short = parseShortTokenResponse(shortRes);
    if (!short) throw new SocialFlowError('Instagram did not return an access token.', { status: 502, code: 'code_exchange_failed' });

    const long = await graph.get('https://graph.instagram.com/access_token', {
        query: { grant_type: 'ig_exchange_token', client_secret: config.appSecret, access_token: short.accessToken },
    });
    if (!long?.access_token) throw new SocialFlowError('Instagram did not return a long-lived token.', { status: 502, code: 'code_exchange_failed' });
    const expiresIn = Number(long.expires_in) || 60 * 24 * 60 * 60;
    return {
        accessToken: long.access_token,
        expiresAt: new Date(now + expiresIn * 1000).toISOString(),
        scopedUserId: short.userId,
        permissions: short.permissions,
    };
}

export async function fetchInstagramProfile(graph, token) {
    const me = await graph.get('me', { token, query: { fields: 'id,user_id,username,name,account_type,profile_picture_url' } });
    return {
        scopedUserId: me?.id != null ? String(me.id) : null,
        accountId: me?.user_id != null ? String(me.user_id) : (me?.id != null ? String(me.id) : null),
        username: me?.username || null,
        name: me?.name || null,
        accountType: me?.account_type || null,
        picture: me?.profile_picture_url || null,
    };
}

/**
 * Validates the state and returns the merchant's long-lived token + verified profile.
 * Never stores anything as connected — connections.connectInstagramAccount does that.
 */
export async function exchangeInstagramCode({ db, graph, config, userId, code, state, now = Date.now() }) {
    const clean = cleanCode(code);
    if (!clean) {
        throw new SocialFlowError('Instagram did not return an authorization code. Nothing was connected.', { code: 'missing_code' });
    }
    const session = await claimOAuthSession({ db, userId, state, fromStatus: 'pending', toStatus: 'authorizing', now, label: 'Instagram', channel: 'instagram' });

    const fail = async (message, extra = {}) => {
        await db.from('social_oauth_sessions').update({ status: 'failed', error: message.slice(0, 500) }).eq('id', session.id);
        throw new SocialFlowError(message, extra);
    };

    let tokens;
    try {
        tokens = await exchangeCodeForTokens({ graph, config, code: clean, now });
    } catch (err) {
        return fail(`Instagram rejected the authorization: ${err.message}`, { status: 502, code: 'code_exchange_failed' });
    }

    const missing = REQUIRED_SCOPES.filter((s) => !tokens.permissions.includes(s));
    if (missing.length) {
        return fail(
            `Zyro needs these Instagram permissions to manage messages: ${missing.join(', ')}. Please connect again and allow them.`,
            { code: 'permissions_declined', details: { missing } },
        );
    }

    let profile;
    try {
        profile = await fetchInstagramProfile(graph, tokens.accessToken);
    } catch (err) {
        return fail(`Could not read your Instagram account: ${err.message}`, { status: 502, code: 'profile_failed' });
    }
    if (!profile.accountId) return fail('Instagram did not return an account ID.', { status: 502, code: 'profile_failed' });
    if (!SUPPORTED_ACCOUNT_TYPES.includes(normalizeAccountType(profile.accountType))) {
        return fail(
            'This Instagram account is not a Business or Creator account. Switch it to a professional account in the Instagram app, then connect again.',
            { code: 'account_not_professional', details: { accountType: profile.accountType || null } },
        );
    }

    await db.from('social_oauth_sessions').update({
        status: 'authorized',
        granted_permissions: tokens.permissions,
        error: null,
    }).eq('id', session.id);

    return { session, tokens, profile };
}

import { WEBHOOK_FIELDS, REQUIRED_WEBHOOK_FIELDS, TOKEN_MIN_AGE_MS, TOKEN_REFRESH_WINDOW_MS } from './config.js';
import { encryptAccessToken, decryptAccessToken } from '../messenger/tokenCrypto.js';
import { MetaApiError } from '../messenger/graph.js';
import { SocialFlowError, fetchInstagramProfile } from './oauth.js';

/**
 * Instagram account connections: connect (subscribe + verify), verify, disconnect, token refresh.
 * An account is stored as 'connected' only after its token is encrypted+saved AND Meta confirms
 * the webhook subscription includes `messages`.
 */

export async function audit(db, { merchantId, actorUserId = null, action, targetType = 'instagram_account', targetId = null, details = {} }) {
    try {
        await db.from('social_audit_logs').insert({
            merchant_id: merchantId,
            actor_user_id: actorUserId,
            channel: 'instagram',
            action,
            target_type: targetType,
            target_id: targetId,
            details,
        });
    } catch {
        // audit must never break the main flow
    }
}

/** Connection row → browser-safe shape (never includes the token) */
export function toPublicConnection(row) {
    return {
        id: row.id,
        channel: row.channel,
        accountId: row.instagram_account_id,
        username: row.instagram_username,
        displayName: row.display_name,
        picture: row.page_profile_picture,
        accountType: row.account_type,
        authMethod: row.auth_method,
        status: row.connection_status,
        permissions: row.permissions || [],
        webhookSubscribed: Boolean(row.webhook_subscribed),
        webhookFields: row.webhook_fields || [],
        tokenExpiresAt: row.token_expires_at || null,
        lastError: row.last_error || null,
        connectedAt: row.connected_at,
        lastVerifiedAt: row.last_verified_at,
        disconnectedAt: row.disconnected_at,
    };
}

export function statusFromMetaError(err) {
    if (!(err instanceof MetaApiError)) return null;
    if (err.isTokenInvalid) return 'token_invalid';
    if (err.isPermissionError) return 'permission_revoked';
    return null;
}

export async function markConnectionFromError(db, connection, err) {
    const status = statusFromMetaError(err);
    if (!status) return null;
    await db.from('social_connections').update({
        connection_status: status,
        last_error: err.message.slice(0, 500),
        updated_at: new Date().toISOString(),
    }).eq('id', connection.id).eq('merchant_id', connection.merchant_id);
    await audit(db, { merchantId: connection.merchant_id, action: `connection.${status}`, targetId: connection.instagram_account_id, details: { code: err.code, subcode: err.subcode } });
    return status;
}

/** Fields from a subscribed_apps read; tolerant of string or { name } items */
function fieldsOf(app) {
    return (app?.subscribed_fields || []).map((f) => (typeof f === 'string' ? f : f?.name)).filter(Boolean);
}

/**
 * Reads the account's webhook subscription. Returns { subscribed, fields, readable }.
 * readable=false when Meta does not support reading it back for this account.
 */
export async function readAccountSubscription(graph, { token, appIds = [] }) {
    let res;
    try {
        res = await graph.get('me/subscribed_apps', { token });
    } catch (err) {
        if (err instanceof MetaApiError && (err.code === 100 || err.code === 3) && !err.isTokenInvalid) {
            return { subscribed: false, fields: [], readable: false };
        }
        throw err;
    }
    const apps = res?.data || [];
    const ids = appIds.filter(Boolean).map(String);
    const mine = apps.find((a) => ids.includes(String(a.id))) || (apps.length === 1 ? apps[0] : null);
    const fields = fieldsOf(mine);
    return { subscribed: Boolean(mine) && REQUIRED_WEBHOOK_FIELDS.every((f) => fields.includes(f)), fields, readable: true };
}

/**
 * Subscribes the account to Zyro's webhook fields, then confirms it.
 * If Meta cannot read the subscription back, its explicit { success: true } is the confirmation.
 */
export async function subscribeAccountWebhooks(graph, { token, appIds }) {
    const res = await graph.post('me/subscribed_apps', { token, query: { subscribed_fields: WEBHOOK_FIELDS } });
    const sub = await readAccountSubscription(graph, { token, appIds });
    if (sub.readable) return sub;
    const ok = res?.success === true;
    return { subscribed: ok, fields: ok ? [...WEBHOOK_FIELDS] : [], readable: false };
}

/**
 * Saves the authorized account: pending → subscribe → verify → connected.
 * Takes the result of oauth.exchangeInstagramCode (token + profile already verified with Meta).
 */
export async function connectInstagramAccount({ db, graph, config, userId, session, tokens, profile, now = Date.now() }) {
    const nowIso = new Date(now).toISOString();
    const finishSession = (status, error = null) => db.from('social_oauth_sessions')
        .update({ status, error, completed_at: nowIso }).eq('id', session.id);

    // Tenant isolation: an account live for another merchant cannot be taken over
    const { data: liveElsewhere } = await db
        .from('social_connections')
        .select('id')
        .eq('channel', 'instagram')
        .eq('instagram_account_id', profile.accountId)
        .eq('connection_status', 'connected')
        .neq('merchant_id', userId)
        .maybeSingle();
    if (liveElsewhere) {
        await finishSession('failed', 'Account connected to another Zyro account');
        throw new SocialFlowError('This Instagram account is already connected to another Zyro account.', { status: 409, code: 'connected_elsewhere' });
    }

    const base = {
        merchant_id: userId,
        channel: 'instagram',
        auth_method: 'instagram_login',
        instagram_account_id: profile.accountId,
        instagram_user_id: profile.scopedUserId || tokens.scopedUserId || null,
        instagram_username: profile.username,
        display_name: profile.name,
        page_name: profile.username ? `@${profile.username}` : null,
        page_profile_picture: profile.picture,
        account_type: profile.accountType,
        encrypted_page_access_token: encryptAccessToken(tokens.accessToken),
        token_encryption_version: 1,
        token_expires_at: tokens.expiresAt,
        token_refreshed_at: nowIso,
        permissions: tokens.permissions,
        updated_at: nowIso,
    };

    const { data: row, error: upsertErr } = await db
        .from('social_connections')
        .upsert({ ...base, connection_status: 'pending', last_error: null, disconnected_at: null }, { onConflict: 'merchant_id,channel,instagram_account_id' })
        .select('*')
        .single();
    if (upsertErr || !row) {
        await finishSession('failed', 'Could not save the account');
        throw new SocialFlowError(`Could not save the Instagram account: ${upsertErr?.message || 'unknown error'}`, { status: 500 });
    }

    const setError = async (message, extra = {}) => {
        await db.from('social_connections').update({ connection_status: 'error', last_error: message.slice(0, 500), webhook_subscribed: false, ...extra })
            .eq('id', row.id).eq('merchant_id', userId);
        await finishSession('failed', message.slice(0, 500));
        await audit(db, { merchantId: userId, actorUserId: userId, action: 'connection.failed', targetId: profile.accountId, details: { reason: message.slice(0, 200) } });
    };

    let sub;
    try {
        sub = await subscribeAccountWebhooks(graph, { token: tokens.accessToken, appIds: [config.appId, config.metaAppId] });
    } catch (err) {
        const message = `Webhook subscription failed: ${err.message}`;
        await setError(message);
        throw new SocialFlowError(message, { status: 502, code: 'webhook_subscribe_failed' });
    }
    if (!sub.subscribed) {
        const message = 'Meta did not confirm the webhook subscription for this Instagram account.';
        await setError(message, { webhook_fields: sub.fields });
        throw new SocialFlowError(message, { status: 502, code: 'webhook_not_confirmed' });
    }

    const { data: live, error: liveErr } = await db
        .from('social_connections')
        .update({
            connection_status: 'connected',
            webhook_subscribed: true,
            webhook_fields: sub.fields,
            connected_at: nowIso,
            last_verified_at: nowIso,
            last_error: null,
        })
        .eq('id', row.id)
        .eq('merchant_id', userId)
        .select('*')
        .single();
    if (liveErr || !live) {
        // Most likely the partial unique index: another merchant connected it a moment ago
        await setError('Account is connected to another Zyro account.');
        throw new SocialFlowError('This Instagram account is already connected to another Zyro account.', { status: 409, code: 'connected_elsewhere' });
    }

    await finishSession('completed');
    await audit(db, { merchantId: userId, actorUserId: userId, action: 'connection.connected', targetId: profile.accountId, details: { fields: sub.fields, accountType: profile.accountType } });
    return toPublicConnection(live);
}

export async function getOwnedConnection(db, userId, connectionId) {
    if (!/^[0-9a-f-]{36}$/i.test(connectionId || '')) return null;
    const { data } = await db
        .from('social_connections')
        .select('*')
        .eq('id', connectionId)
        .eq('merchant_id', userId)
        .eq('channel', 'instagram')
        .maybeSingle();
    return data || null;
}

export async function listConnections(db, userId) {
    const { data, error } = await db
        .from('social_connections')
        .select('*')
        .eq('merchant_id', userId)
        .eq('channel', 'instagram')
        .order('created_at', { ascending: true });
    if (error) throw new SocialFlowError(`Could not load Instagram connections: ${error.message}`, { status: 500 });
    return (data || []).map(toPublicConnection);
}

/** Whether a stored token should be refreshed now (≥24 h old and inside the refresh window) */
export function needsRefresh(conn, now = Date.now()) {
    if (!conn?.token_expires_at) return false;
    const expires = new Date(conn.token_expires_at).getTime();
    const issued = new Date(conn.token_refreshed_at || conn.connected_at || 0).getTime();
    if (expires <= now) return false; // expired tokens cannot be refreshed
    return now - issued >= TOKEN_MIN_AGE_MS && expires - now <= TOKEN_REFRESH_WINDOW_MS;
}

/** Refreshes one connection's long-lived token. Returns the new row (or marks it invalid). */
export async function refreshConnectionToken({ db, graph, connection, now = Date.now() }) {
    if (!connection.encrypted_page_access_token) return { ok: false, reason: 'no_token' };
    const token = decryptAccessToken(connection.encrypted_page_access_token);
    let res;
    try {
        res = await graph.get('https://graph.instagram.com/refresh_access_token', {
            query: { grant_type: 'ig_refresh_token', access_token: token },
        });
    } catch (err) {
        const status = await markConnectionFromError(db, connection, err);
        return { ok: false, reason: status || 'meta_error', error: err.message };
    }
    if (!res?.access_token) return { ok: false, reason: 'no_token_returned' };
    const nowIso = new Date(now).toISOString();
    const expiresIn = Number(res.expires_in) || 60 * 24 * 60 * 60;
    const update = {
        encrypted_page_access_token: encryptAccessToken(res.access_token),
        token_expires_at: new Date(now + expiresIn * 1000).toISOString(),
        token_refreshed_at: nowIso,
        updated_at: nowIso,
    };
    await db.from('social_connections').update(update).eq('id', connection.id).eq('merchant_id', connection.merchant_id);
    await audit(db, { merchantId: connection.merchant_id, action: 'token.refreshed', targetId: connection.instagram_account_id });
    return { ok: true, expiresAt: update.token_expires_at };
}

/** Cron: refresh every connected Instagram token that is due; mark expired ones */
export async function refreshDueTokens({ db, graph, now = Date.now(), limit = 200 }) {
    const horizon = new Date(now + TOKEN_REFRESH_WINDOW_MS).toISOString();
    const { data, error } = await db
        .from('social_connections')
        .select('*')
        .eq('channel', 'instagram')
        .eq('connection_status', 'connected')
        .lte('token_expires_at', horizon)
        .limit(limit);
    if (error) throw new Error(`refresh query: ${error.message}`);
    const summary = { checked: 0, refreshed: 0, expired: 0, failed: 0, skipped: 0 };
    for (const conn of data || []) {
        summary.checked++;
        if (new Date(conn.token_expires_at).getTime() <= now) {
            await db.from('social_connections').update({
                connection_status: 'token_invalid',
                last_error: 'The Instagram authorization expired. Reconnect the account.',
                updated_at: new Date(now).toISOString(),
            }).eq('id', conn.id).eq('merchant_id', conn.merchant_id);
            await audit(db, { merchantId: conn.merchant_id, action: 'connection.token_invalid', targetId: conn.instagram_account_id, details: { source: 'expired' } });
            summary.expired++;
            continue;
        }
        if (!needsRefresh(conn, now)) { summary.skipped++; continue; }
        const r = await refreshConnectionToken({ db, graph, connection: conn, now });
        summary[r.ok ? 'refreshed' : 'failed']++;
    }
    return summary;
}

/** Re-checks token, profile and webhook subscription with Meta (refreshing the token if due). */
export async function verifyConnection({ db, graph, config, userId, connectionId, now = Date.now() }) {
    let conn = await getOwnedConnection(db, userId, connectionId);
    if (!conn) throw new SocialFlowError('Connection not found', { status: 404, code: 'not_found' });
    if (!conn.encrypted_page_access_token) {
        throw new SocialFlowError('This Instagram account is disconnected. Connect it again.', { code: 'disconnected' });
    }
    if (needsRefresh(conn, now)) {
        await refreshConnectionToken({ db, graph, connection: conn, now });
        conn = await getOwnedConnection(db, userId, connectionId);
    }
    if (conn.token_expires_at && new Date(conn.token_expires_at).getTime() <= now) {
        await db.from('social_connections').update({ connection_status: 'token_invalid', last_error: 'The Instagram authorization expired. Reconnect the account.' })
            .eq('id', conn.id).eq('merchant_id', userId);
        return toPublicConnection(await getOwnedConnection(db, userId, connectionId));
    }
    const token = decryptAccessToken(conn.encrypted_page_access_token);

    try {
        const profile = await fetchInstagramProfile(graph, token);
        if (profile.accountId && profile.accountId !== String(conn.instagram_account_id)) {
            throw new SocialFlowError('The stored authorization belongs to a different Instagram account. Reconnect it.', { code: 'account_mismatch' });
        }
        const sub = await readAccountSubscription(graph, { token, appIds: [config.appId, config.metaAppId] });
        // When Meta cannot read the subscription back, keep the confirmed state from connect time
        const subscribed = sub.readable ? sub.subscribed : Boolean(conn.webhook_subscribed);
        const fields = sub.readable ? sub.fields : (conn.webhook_fields || []);
        const nowIso = new Date(now).toISOString();
        const update = subscribed
            ? { connection_status: 'connected', webhook_subscribed: true, webhook_fields: fields, last_verified_at: nowIso, last_error: null }
            : { connection_status: 'error', webhook_subscribed: false, webhook_fields: fields, last_error: 'Webhook subscription is missing for this account. Reconnect to restore it.' };
        Object.assign(update, {
            instagram_username: profile.username || conn.instagram_username,
            display_name: profile.name || conn.display_name,
            page_profile_picture: profile.picture || conn.page_profile_picture,
            account_type: profile.accountType || conn.account_type,
            updated_at: nowIso,
        });
        const { data: updated, error } = await db
            .from('social_connections')
            .update(update)
            .eq('id', conn.id)
            .eq('merchant_id', userId)
            .select('*')
            .single();
        if (error) throw new SocialFlowError(`Could not update the connection: ${error.message}`, { status: 500 });
        await audit(db, { merchantId: userId, actorUserId: userId, action: 'connection.verified', targetId: conn.instagram_account_id, details: { ok: subscribed } });
        return toPublicConnection(updated);
    } catch (err) {
        if (err instanceof SocialFlowError) throw err;
        const status = await markConnectionFromError(db, conn, err);
        if (status) return toPublicConnection(await getOwnedConnection(db, userId, connectionId));
        throw new SocialFlowError(`Could not verify with Instagram: ${err.message}`, { status: 502, code: 'verify_failed' });
    }
}

/** Unsubscribes webhooks (best effort), wipes the token, keeps conversation history. */
export async function disconnectConnection({ db, graph, userId, connectionId, now = Date.now() }) {
    const conn = await getOwnedConnection(db, userId, connectionId);
    if (!conn) throw new SocialFlowError('Connection not found', { status: 404, code: 'not_found' });

    let unsubscribed = false;
    if (conn.encrypted_page_access_token) {
        try {
            await graph.delete('me/subscribed_apps', { token: decryptAccessToken(conn.encrypted_page_access_token) });
            unsubscribed = true;
        } catch {
            // token may already be invalid — local disconnect still proceeds
        }
    }

    const nowIso = new Date(now).toISOString();
    const { data: updated, error } = await db
        .from('social_connections')
        .update({
            connection_status: 'disconnected',
            encrypted_page_access_token: null,
            token_expires_at: null,
            webhook_subscribed: false,
            webhook_fields: [],
            disconnected_at: nowIso,
            updated_at: nowIso,
        })
        .eq('id', conn.id)
        .eq('merchant_id', userId)
        .select('*')
        .single();
    if (error) throw new SocialFlowError(`Could not disconnect: ${error.message}`, { status: 500 });

    await audit(db, { merchantId: userId, actorUserId: userId, action: 'connection.disconnected', targetId: conn.instagram_account_id, details: { unsubscribed } });
    return toPublicConnection(updated);
}

async function connectionsForInstagramUser(db, igUserId) {
    const id = String(igUserId);
    const { data: a } = await db.from('social_connections').select('*').eq('channel', 'instagram').eq('instagram_user_id', id);
    const { data: b } = await db.from('social_connections').select('*').eq('channel', 'instagram').eq('instagram_account_id', id);
    const map = new Map();
    for (const row of [...(a || []), ...(b || [])]) map.set(row.id, row);
    return [...map.values()];
}

/** Meta deauthorize callback: the Instagram user removed Zyro → revoke + wipe tokens */
export async function handleInstagramDeauthorize(db, igUserId) {
    if (!igUserId) return 0;
    const rows = (await connectionsForInstagramUser(db, igUserId)).filter((r) => r.connection_status !== 'disconnected');
    for (const row of rows) {
        await db.from('social_connections').update({
            connection_status: 'permission_revoked',
            encrypted_page_access_token: null,
            webhook_subscribed: false,
            last_error: 'Zyro was removed from this Instagram account.',
            updated_at: new Date().toISOString(),
        }).eq('id', row.id).eq('merchant_id', row.merchant_id);
        await audit(db, { merchantId: row.merchant_id, action: 'connection.permission_revoked', targetId: row.instagram_account_id, details: { source: 'deauthorize_callback' } });
    }
    return rows.length;
}

/**
 * Meta data deletion callback: delete this Instagram user's conversations/messages from Zyro and
 * wipe tokens. The connection row is kept (status disconnected, no token) as the audit anchor.
 */
export async function handleInstagramDataDeletion(db, igUserId, confirmationCode) {
    if (!igUserId) return 0;
    const rows = await connectionsForInstagramUser(db, igUserId);
    for (const row of rows) {
        await db.from('social_conversations').delete().eq('connection_id', row.id).eq('merchant_id', row.merchant_id);
        await db.from('social_connections').update({
            connection_status: 'disconnected',
            encrypted_page_access_token: null,
            token_expires_at: null,
            webhook_subscribed: false,
            webhook_fields: [],
            disconnected_at: new Date().toISOString(),
            last_error: 'Data deleted at the Instagram user\'s request.',
        }).eq('id', row.id).eq('merchant_id', row.merchant_id);
        await audit(db, { merchantId: row.merchant_id, action: 'data.deleted', targetId: row.instagram_account_id, details: { confirmationCode } });
    }
    return rows.length;
}

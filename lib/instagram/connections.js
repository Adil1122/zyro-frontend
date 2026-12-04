import { WEBHOOK_FIELDS, REQUIRED_WEBHOOK_FIELDS, AUTH_METHOD } from './config.js';
import { encryptAccessToken, decryptAccessToken } from '../messenger/tokenCrypto.js';
import { MetaApiError } from '../messenger/graph.js';
import { SocialFlowError, fetchInstagramAccount } from './oauth.js';

/**
 * Instagram account connections (Unified Login): connect (subscribe + verify), verify, disconnect.
 * An account is stored as 'connected' only after its token is encrypted+saved AND Meta confirms
 * the account's webhook subscription includes `messages`.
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

const fieldsOf = (app) => (app?.subscribed_fields || []).map((f) => (typeof f === 'string' ? f : f?.name)).filter(Boolean);

/**
 * Reads an account's webhook subscription. Returns { subscribed, fields, readable }.
 * readable=false when Meta does not support reading it back for this account.
 */
export async function readAccountSubscription(graph, { igId, token, appId }) {
    let res;
    try {
        res = await graph.get(`${igId}/subscribed_apps`, { token });
    } catch (err) {
        if (err instanceof MetaApiError && (err.code === 100 || err.code === 3) && !err.isTokenInvalid) {
            return { subscribed: false, fields: [], readable: false };
        }
        throw err;
    }
    const apps = res?.data || [];
    const mine = apps.find((a) => String(a.id) === String(appId)) || (apps.length === 1 && !apps[0].id ? apps[0] : null);
    const fields = fieldsOf(mine);
    return { subscribed: Boolean(mine) && REQUIRED_WEBHOOK_FIELDS.every((f) => fields.includes(f)), fields, readable: true };
}

/** Subscribes the account to Zyro's webhook fields, then confirms it with Meta. */
export async function subscribeAccountWebhooks(graph, { igId, token, appId }) {
    const res = await graph.post(`${igId}/subscribed_apps`, { token, query: { subscribed_fields: WEBHOOK_FIELDS } });
    const sub = await readAccountSubscription(graph, { igId, token, appId });
    if (sub.readable) return sub;
    // Meta cannot read it back for this account: its explicit { success: true } is the confirmation
    const ok = res?.success === true;
    return { subscribed: ok, fields: ok ? [...WEBHOOK_FIELDS] : [], readable: false };
}

/** Connects one shared account: pending → subscribe → verify → connected. Returns a result row. */
async function connectOne({ db, graph, config, userId, tokens, account, nowIso }) {
    const label = account.username ? `@${account.username}` : account.accountId;

    // Tenant isolation: an account live for another merchant cannot be taken over
    const { data: liveElsewhere } = await db
        .from('social_connections')
        .select('id')
        .eq('channel', 'instagram')
        .eq('instagram_account_id', account.accountId)
        .eq('connection_status', 'connected')
        .neq('merchant_id', userId)
        .maybeSingle();
    if (liveElsewhere) return { accountId: account.accountId, username: account.username, ok: false, error: `${label} is already connected to another Zyro account.` };

    const { data: row, error: upsertErr } = await db
        .from('social_connections')
        .upsert({
            merchant_id: userId,
            channel: 'instagram',
            auth_method: AUTH_METHOD,
            instagram_account_id: account.accountId,
            instagram_username: account.username,
            display_name: account.name,
            page_name: account.username ? `@${account.username}` : null,
            page_profile_picture: account.picture,
            facebook_user_id: tokens.systemUserId || null,
            client_business_id: tokens.businessId || null,
            encrypted_page_access_token: encryptAccessToken(tokens.accessToken),
            token_encryption_version: 1,
            token_expires_at: tokens.expiresAt,
            token_refreshed_at: nowIso,
            permissions: tokens.permissions,
            connection_status: 'pending',
            last_error: null,
            disconnected_at: null,
            updated_at: nowIso,
        }, { onConflict: 'merchant_id,channel,instagram_account_id' })
        .select('*')
        .single();
    if (upsertErr || !row) return { accountId: account.accountId, username: account.username, ok: false, error: `Could not save ${label}: ${upsertErr?.message || 'unknown error'}` };

    const setError = async (message, extra = {}) => {
        await db.from('social_connections').update({ connection_status: 'error', last_error: message.slice(0, 500), webhook_subscribed: false, ...extra })
            .eq('id', row.id).eq('merchant_id', userId);
        await audit(db, { merchantId: userId, actorUserId: userId, action: 'connection.failed', targetId: account.accountId, details: { reason: message.slice(0, 200) } });
        return { accountId: account.accountId, username: account.username, ok: false, error: `${label}: ${message}` };
    };

    let sub;
    try {
        sub = await subscribeAccountWebhooks(graph, { igId: account.accountId, token: tokens.accessToken, appId: config.appId });
    } catch (err) {
        return setError(`Webhook subscription failed: ${err.message}`);
    }
    if (!sub.subscribed) return setError('Meta did not confirm the webhook subscription for this account.', { webhook_fields: sub.fields });

    const { data: live, error: liveErr } = await db
        .from('social_connections')
        .update({ connection_status: 'connected', webhook_subscribed: true, webhook_fields: sub.fields, connected_at: nowIso, last_verified_at: nowIso, last_error: null })
        .eq('id', row.id)
        .eq('merchant_id', userId)
        .select('*')
        .single();
    if (liveErr || !live) {
        // Most likely the partial unique index: another merchant connected it a moment ago
        await setError('Account is connected to another Zyro account.');
        return { accountId: account.accountId, username: account.username, ok: false, error: `${label} is already connected to another Zyro account.` };
    }
    await audit(db, { merchantId: userId, actorUserId: userId, action: 'connection.connected', targetId: account.accountId, details: { fields: sub.fields, readable: sub.readable } });
    return { accountId: account.accountId, username: account.username, ok: true, connection: toPublicConnection(live) };
}

/**
 * Saves every Instagram account the merchant shared in Meta's dialog.
 * Takes the result of oauth.exchangeInstagramCode. Returns per-account results.
 */
export async function connectInstagramAccounts({ db, graph, config, userId, session, tokens, accounts, now = Date.now() }) {
    const nowIso = new Date(now).toISOString();
    const results = [];
    for (const account of accounts) {
        results.push(await connectOne({ db, graph, config, userId, tokens, account, nowIso }));
    }
    const anyOk = results.some((r) => r.ok);
    await db.from('social_oauth_sessions').update({
        status: anyOk ? 'completed' : 'failed',
        error: anyOk ? null : results.map((r) => r.error).join(' ').slice(0, 500),
        completed_at: nowIso,
    }).eq('id', session.id);
    return results;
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

/** Re-checks token, account access and webhook subscription with Meta. */
export async function verifyConnection({ db, graph, config, userId, connectionId, now = Date.now() }) {
    const conn = await getOwnedConnection(db, userId, connectionId);
    if (!conn) throw new SocialFlowError('Connection not found', { status: 404, code: 'not_found' });
    if (!conn.encrypted_page_access_token) {
        throw new SocialFlowError('This Instagram account is disconnected. Connect it again.', { code: 'disconnected' });
    }
    const nowIso = new Date(now).toISOString();
    if (conn.token_expires_at && new Date(conn.token_expires_at).getTime() <= now) {
        await db.from('social_connections').update({ connection_status: 'token_invalid', last_error: 'The Instagram authorization expired. Reconnect the account.', updated_at: nowIso })
            .eq('id', conn.id).eq('merchant_id', userId);
        return toPublicConnection(await getOwnedConnection(db, userId, connectionId));
    }
    const token = decryptAccessToken(conn.encrypted_page_access_token);

    try {
        // Fails with a token/permission error if access to the account was removed
        await graph.get(String(conn.instagram_account_id), { token, query: { fields: 'id,username' } });
        const account = await fetchInstagramAccount(graph, token, conn.instagram_account_id, { username: conn.instagram_username });
        const sub = await readAccountSubscription(graph, { igId: conn.instagram_account_id, token, appId: config.appId });
        // When Meta cannot read the subscription back, keep the state confirmed at connect time
        const subscribed = sub.readable ? sub.subscribed : Boolean(conn.webhook_subscribed);
        const fields = sub.readable ? sub.fields : (conn.webhook_fields || []);
        const update = subscribed
            ? { connection_status: 'connected', webhook_subscribed: true, webhook_fields: fields, last_verified_at: nowIso, last_error: null }
            : { connection_status: 'error', webhook_subscribed: false, webhook_fields: fields, last_error: 'Webhook subscription is missing for this account. Reconnect to restore it.' };
        Object.assign(update, {
            instagram_username: account.username || conn.instagram_username,
            display_name: account.name || conn.display_name,
            page_profile_picture: account.picture || conn.page_profile_picture,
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
            await graph.delete(`${conn.instagram_account_id}/subscribed_apps`, { token: decryptAccessToken(conn.encrypted_page_access_token) });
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

/** Instagram connections linked to a Meta user ID from a deauthorize / data deletion callback */
async function connectionsForMetaUser(db, metaUserId) {
    const id = String(metaUserId);
    const map = new Map();
    for (const col of ['facebook_user_id', 'instagram_user_id', 'instagram_account_id']) {
        const { data } = await db.from('social_connections').select('*').eq('channel', 'instagram').eq(col, id);
        for (const row of data || []) map.set(row.id, row);
    }
    return [...map.values()];
}

/** Deauthorize callback: the user removed Zyro → revoke + wipe tokens */
export async function handleInstagramDeauthorize(db, metaUserId) {
    if (!metaUserId) return 0;
    const rows = (await connectionsForMetaUser(db, metaUserId)).filter((r) => r.connection_status !== 'disconnected');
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
 * Data deletion callback: delete the user's Instagram conversations/messages stored in Zyro and
 * wipe tokens. The connection row is kept (disconnected, no token) as the audit anchor.
 */
export async function handleInstagramDataDeletion(db, metaUserId, confirmationCode) {
    if (!metaUserId) return 0;
    const rows = await connectionsForMetaUser(db, metaUserId);
    for (const row of rows) {
        await db.from('social_conversations').delete().eq('connection_id', row.id).eq('merchant_id', row.merchant_id);
        await db.from('social_connections').update({
            connection_status: 'disconnected',
            encrypted_page_access_token: null,
            token_expires_at: null,
            webhook_subscribed: false,
            webhook_fields: [],
            disconnected_at: new Date().toISOString(),
            last_error: 'Data deleted at the user\'s request.',
        }).eq('id', row.id).eq('merchant_id', row.merchant_id);
        await audit(db, { merchantId: row.merchant_id, action: 'data.deleted', targetId: row.instagram_account_id, details: { confirmationCode } });
    }
    return rows.length;
}

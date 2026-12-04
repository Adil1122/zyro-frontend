import { WEBHOOK_FIELDS, REQUIRED_WEBHOOK_FIELDS, REQUIRED_SCOPES, MESSAGING_TASKS } from './config.js';
import { encryptAccessToken, decryptAccessToken } from './tokenCrypto.js';
import { MessengerFlowError, loadAuthorizedSession, fetchAuthorizedPages, fetchPermissions } from './oauth.js';
import { MetaApiError } from './graph.js';

/**
 * Page connections: connect (subscribe + verify), verify, disconnect, status mapping.
 * A Page is only stored as 'connected' after its token is encrypted+saved AND Meta confirms
 * that the Zyro app is subscribed to at least the `messages` webhook field for that Page.
 */

export async function audit(db, { merchantId, actorUserId = null, action, targetType = null, targetId = null, details = {} }) {
    try {
        await db.from('social_audit_logs').insert({
            merchant_id: merchantId,
            actor_user_id: actorUserId,
            channel: 'messenger',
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
        pageId: row.facebook_page_id,
        pageName: row.page_name,
        pagePicture: row.page_profile_picture,
        status: row.connection_status,
        permissions: row.permissions || [],
        webhookSubscribed: Boolean(row.webhook_subscribed),
        webhookFields: row.webhook_fields || [],
        lastError: row.last_error || null,
        connectedAt: row.connected_at,
        lastVerifiedAt: row.last_verified_at,
        disconnectedAt: row.disconnected_at,
    };
}

/** Maps a Meta error to the connection status it implies (or null if it says nothing about the connection) */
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
    await audit(db, { merchantId: connection.merchant_id, action: `connection.${status}`, targetType: 'page', targetId: connection.facebook_page_id, details: { code: err.code, subcode: err.subcode } });
    return status;
}

/** Subscribes the app to the Page's webhooks and reads it back. Returns the confirmed field list. */
export async function subscribePageWebhooks(graph, { pageId, pageToken, appId }) {
    await graph.post(`${pageId}/subscribed_apps`, { token: pageToken, query: { subscribed_fields: WEBHOOK_FIELDS } });
    return readPageSubscription(graph, { pageId, pageToken, appId });
}

export async function readPageSubscription(graph, { pageId, pageToken, appId }) {
    const res = await graph.get(`${pageId}/subscribed_apps`, { token: pageToken });
    const mine = (res?.data || []).find((a) => String(a.id) === String(appId));
    const fields = (mine?.subscribed_fields || []).map((f) => (typeof f === 'string' ? f : f?.name)).filter(Boolean);
    return {
        subscribed: Boolean(mine) && REQUIRED_WEBHOOK_FIELDS.every((f) => fields.includes(f)),
        fields,
    };
}

/**
 * Connect the Pages the merchant selected. Page data and tokens are re-fetched from Meta with the
 * session's user token — nothing the browser sends except Page IDs is trusted.
 */
export async function connectPages({ db, graph, config, userId, state, pageIds, now = Date.now() }) {
    if (!Array.isArray(pageIds) || pageIds.length === 0) {
        throw new MessengerFlowError('Select at least one Facebook Page to connect.', { code: 'no_pages' });
    }
    const wanted = [...new Set(pageIds.map(String))].filter((id) => /^\d{1,30}$/.test(id));
    if (wanted.length !== pageIds.length) {
        throw new MessengerFlowError('Invalid Page selection.', { code: 'invalid_pages' });
    }

    const { session, userToken } = await loadAuthorizedSession({ db, userId, state, now });

    // Re-check permissions now: the merchant may have removed them since the dialog
    const perms = await fetchPermissions(graph, userToken).catch(() => ({ granted: session.granted_permissions || [], declined: [] }));
    const missing = REQUIRED_SCOPES.filter((s) => !perms.granted.includes(s));
    if (missing.length) {
        throw new MessengerFlowError(`Missing Facebook permissions: ${missing.join(', ')}. Please reconnect and allow them.`, { code: 'permissions_declined', details: { missing } });
    }

    const pages = await fetchAuthorizedPages(graph, userToken);
    const byId = new Map(pages.map((p) => [String(p.id), p]));
    const results = [];

    for (const pageId of wanted) {
        const page = byId.get(pageId);
        if (!page || !page.access_token) {
            results.push({ pageId, ok: false, error: 'This Page was not shared with Zyro during Facebook login.' });
            continue;
        }
        if (page.tasks && !page.tasks.some((t) => MESSAGING_TASKS.includes(t))) {
            results.push({ pageId, pageName: page.name, ok: false, error: 'Your Facebook role on this Page does not allow replying to messages.' });
            continue;
        }

        // Tenant isolation: a Page that is live for another merchant cannot be taken over
        const { data: liveElsewhere } = await db
            .from('social_connections')
            .select('id, merchant_id')
            .eq('channel', 'messenger')
            .eq('facebook_page_id', pageId)
            .eq('connection_status', 'connected')
            .neq('merchant_id', userId)
            .maybeSingle();
        if (liveElsewhere) {
            results.push({ pageId, pageName: page.name, ok: false, error: 'This Page is already connected to another Zyro account.' });
            continue;
        }

        const base = {
            merchant_id: userId,
            channel: 'messenger',
            facebook_page_id: pageId,
            page_name: page.name || null,
            page_profile_picture: page.picture?.data?.url || null,
            facebook_user_id: session.facebook_user_id || null,
            encrypted_page_access_token: encryptAccessToken(page.access_token),
            token_encryption_version: 1,
            permissions: perms.granted,
            page_tasks: page.tasks || [],
            updated_at: new Date(now).toISOString(),
        };

        // Stored as 'pending' first — never 'connected' before the webhook check passes
        const { data: row, error: upsertErr } = await db
            .from('social_connections')
            .upsert({ ...base, connection_status: 'pending', last_error: null, disconnected_at: null }, { onConflict: 'merchant_id,channel,facebook_page_id' })
            .select('*')
            .single();
        if (upsertErr || !row) {
            results.push({ pageId, pageName: page.name, ok: false, error: `Could not save the Page: ${upsertErr?.message || 'unknown error'}` });
            continue;
        }

        let sub;
        try {
            sub = await subscribePageWebhooks(graph, { pageId, pageToken: page.access_token, appId: config.appId });
        } catch (err) {
            const message = `Webhook subscription failed: ${err.message}`;
            await db.from('social_connections').update({ connection_status: 'error', last_error: message.slice(0, 500), webhook_subscribed: false }).eq('id', row.id).eq('merchant_id', userId);
            results.push({ pageId, pageName: page.name, ok: false, error: message });
            continue;
        }

        if (!sub.subscribed) {
            const message = 'Meta did not confirm the webhook subscription for this Page.';
            await db.from('social_connections').update({ connection_status: 'error', last_error: message, webhook_subscribed: false, webhook_fields: sub.fields }).eq('id', row.id).eq('merchant_id', userId);
            results.push({ pageId, pageName: page.name, ok: false, error: message });
            continue;
        }

        const nowIso = new Date(now).toISOString();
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
            await db.from('social_connections').update({ connection_status: 'error', last_error: 'Page is connected to another Zyro account.' }).eq('id', row.id).eq('merchant_id', userId);
            results.push({ pageId, pageName: page.name, ok: false, error: 'This Page is already connected to another Zyro account.' });
            continue;
        }

        await audit(db, { merchantId: userId, actorUserId: userId, action: 'connection.connected', targetType: 'page', targetId: pageId, details: { fields: sub.fields } });
        results.push({ pageId, pageName: page.name, ok: true, connection: toPublicConnection(live) });
    }

    // Finish the OAuth session and wipe the user token — Page tokens are all that is kept
    await db.from('social_oauth_sessions').update({
        status: 'completed',
        encrypted_user_token: null,
        completed_at: new Date(now).toISOString(),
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
        .eq('channel', 'messenger')
        .maybeSingle();
    return data || null;
}

export async function listConnections(db, userId) {
    const { data, error } = await db
        .from('social_connections')
        .select('*')
        .eq('merchant_id', userId)
        .eq('channel', 'messenger')
        .order('created_at', { ascending: true });
    if (error) throw new MessengerFlowError(`Could not load Facebook connections: ${error.message}`, { status: 500 });
    return (data || []).map(toPublicConnection);
}

/** Re-checks token validity, permissions and webhook subscription with Meta. */
export async function verifyConnection({ db, graph, config, userId, connectionId, now = Date.now() }) {
    const conn = await getOwnedConnection(db, userId, connectionId);
    if (!conn) throw new MessengerFlowError('Connection not found', { status: 404, code: 'not_found' });
    if (!conn.encrypted_page_access_token) {
        throw new MessengerFlowError('This Page is disconnected. Connect it again from Facebook.', { code: 'disconnected' });
    }
    const pageToken = decryptAccessToken(conn.encrypted_page_access_token);

    try {
        await graph.get(conn.facebook_page_id, { token: pageToken, query: { fields: 'id,name' } });
        const sub = await readPageSubscription(graph, { pageId: conn.facebook_page_id, pageToken, appId: config.appId });
        const nowIso = new Date(now).toISOString();
        const update = sub.subscribed
            ? { connection_status: 'connected', webhook_subscribed: true, webhook_fields: sub.fields, last_verified_at: nowIso, last_error: null }
            : { connection_status: 'error', webhook_subscribed: false, webhook_fields: sub.fields, last_error: 'Webhook subscription is missing for this Page. Reconnect to restore it.' };
        const { data: updated, error } = await db
            .from('social_connections')
            .update({ ...update, updated_at: nowIso })
            .eq('id', conn.id)
            .eq('merchant_id', userId)
            .select('*')
            .single();
        if (error) throw new MessengerFlowError(`Could not update the connection: ${error.message}`, { status: 500 });
        await audit(db, { merchantId: userId, actorUserId: userId, action: 'connection.verified', targetType: 'page', targetId: conn.facebook_page_id, details: { ok: sub.subscribed } });
        return toPublicConnection(updated);
    } catch (err) {
        if (err instanceof MessengerFlowError) throw err;
        const status = await markConnectionFromError(db, conn, err);
        if (status) {
            const fresh = await getOwnedConnection(db, userId, connectionId);
            return toPublicConnection(fresh);
        }
        throw new MessengerFlowError(`Could not verify with Meta: ${err.message}`, { status: 502, code: 'verify_failed' });
    }
}

/** Unsubscribes webhooks (best effort), wipes the token, keeps conversation history. */
export async function disconnectConnection({ db, graph, userId, connectionId, now = Date.now() }) {
    const conn = await getOwnedConnection(db, userId, connectionId);
    if (!conn) throw new MessengerFlowError('Connection not found', { status: 404, code: 'not_found' });

    let unsubscribed = false;
    if (conn.encrypted_page_access_token) {
        try {
            const pageToken = decryptAccessToken(conn.encrypted_page_access_token);
            await graph.delete(`${conn.facebook_page_id}/subscribed_apps`, { token: pageToken });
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
            webhook_subscribed: false,
            webhook_fields: [],
            disconnected_at: nowIso,
            updated_at: nowIso,
        })
        .eq('id', conn.id)
        .eq('merchant_id', userId)
        .select('*')
        .single();
    if (error) throw new MessengerFlowError(`Could not disconnect: ${error.message}`, { status: 500 });

    await audit(db, { merchantId: userId, actorUserId: userId, action: 'connection.disconnected', targetType: 'page', targetId: conn.facebook_page_id, details: { unsubscribed } });
    return toPublicConnection(updated);
}

/** Meta "Deauthorize callback": the Facebook user removed the Zyro app. */
export async function handleDeauthorize(db, facebookUserId) {
    if (!facebookUserId) return 0;
    const { data } = await db
        .from('social_connections')
        .update({ connection_status: 'permission_revoked', last_error: 'Zyro was removed from the Facebook account that connected this Page.', updated_at: new Date().toISOString() })
        .eq('facebook_user_id', String(facebookUserId))
        .eq('connection_status', 'connected')
        .select('id, merchant_id, facebook_page_id');
    for (const row of data || []) {
        await audit(db, { merchantId: row.merchant_id, action: 'connection.permission_revoked', targetType: 'page', targetId: row.facebook_page_id, details: { source: 'deauthorize_callback' } });
    }
    return (data || []).length;
}

import { decryptAccessToken } from './tokenCrypto.js';
import { MessengerFlowError } from './oauth.js';
import { MetaApiError } from './graph.js';
import { markConnectionFromError, audit } from './connections.js';
import { getOwnedConversation, windowState, toPublicMessage } from './inbox.js';
import { previewText } from './webhook.js';

/**
 * Sending Messenger messages.
 *
 * Policy: only standard RESPONSE messages inside the 24-hour window that starts with the
 * customer's last message (or postback). No message tags (HUMAN_AGENT etc.) are used — those
 * need separate Meta approval. Outside the window the send is refused before calling Meta.
 *
 * Idempotency: the browser sends a clientMessageId (UUID) per message. A retry with the same id
 * returns the stored result instead of sending twice.
 */

export const MAX_TEXT_LENGTH = 2000; // Messenger limit
export const MAX_FILE_BYTES = { image: 8 * 1024 * 1024, video: 25 * 1024 * 1024, audio: 25 * 1024 * 1024, file: 25 * 1024 * 1024 };
const CLIENT_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SENDING_STALE_MS = 2 * 60 * 1000;

export function attachmentTypeForMime(mime = '') {
    if (/^image\//.test(mime)) return 'image';
    if (/^video\//.test(mime)) return 'video';
    if (/^audio\//.test(mime)) return 'audio';
    return 'file';
}

const isUniqueViolation = (error) => error?.code === '23505' || /duplicate key/i.test(error?.message || '');

export function friendlyMetaError(err) {
    if (!(err instanceof MetaApiError)) return err?.message || 'Sending failed';
    if (err.isOutsideWindow) return 'The 24-hour reply window has closed. You can reply after the customer messages the Page again.';
    if (err.isTokenInvalid) return 'The Facebook connection has expired. Reconnect the Page in Settings → Facebook Messenger.';
    if (err.isPermissionError) return 'Zyro no longer has permission to message from this Page. Reconnect it in Settings → Facebook Messenger.';
    if (err.isRateLimited) return 'Facebook is rate-limiting this Page. Please try again in a minute.';
    if (err.code === 551) return 'This person is not available on Messenger right now.';
    return `Facebook rejected the message: ${err.message}`;
}

/**
 * @param {object} p
 * @param {string} [p.text]
 * @param {{ bytes: Uint8Array|Buffer, name: string, mime: string }} [p.file]
 */
export async function sendMessengerMessage({ db, graph, userId, conversationId, clientMessageId, text, file, now = Date.now() }) {
    if (!CLIENT_ID_RE.test(clientMessageId || '')) {
        throw new MessengerFlowError('Missing message id', { code: 'invalid_client_id' });
    }
    const body = typeof text === 'string' ? text.trim() : '';
    if (!body && !file) throw new MessengerFlowError('Type a message or attach a file', { code: 'empty_message' });
    if (body && file) throw new MessengerFlowError('Send text and attachments as separate messages', { code: 'text_and_file' });
    if (body.length > MAX_TEXT_LENGTH) throw new MessengerFlowError(`Messages can be at most ${MAX_TEXT_LENGTH} characters`, { code: 'text_too_long' });

    let attachType = null;
    if (file) {
        attachType = attachmentTypeForMime(file.mime);
        const max = MAX_FILE_BYTES[attachType];
        if (!file.bytes?.length) throw new MessengerFlowError('The attachment is empty', { code: 'empty_file' });
        if (file.bytes.length > max) throw new MessengerFlowError(`This ${attachType} is too large (max ${Math.round(max / 1024 / 1024)} MB)`, { code: 'file_too_large' });
    }

    const conv = await getOwnedConversation(db, userId, conversationId);
    if (!conv) throw new MessengerFlowError('Conversation not found', { status: 404, code: 'not_found' });

    // Idempotent retry
    const { data: existing } = await db
        .from('social_messages')
        .select('*')
        .eq('merchant_id', userId)
        .eq('client_message_id', clientMessageId)
        .maybeSingle();
    if (existing) {
        if (existing.conversation_id !== conv.id) throw new MessengerFlowError('Message id already used', { status: 409, code: 'client_id_conflict' });
        if (['sent', 'delivered', 'read'].includes(existing.delivery_status)) return { message: toPublicMessage(existing), duplicate: true };
        if (existing.delivery_status === 'sending' && now - new Date(existing.updated_at || existing.created_at).getTime() < SENDING_STALE_MS) {
            throw new MessengerFlowError('This message is still being sent', { status: 409, code: 'in_progress' });
        }
    }

    const { data: connection } = await db
        .from('social_connections')
        .select('id, merchant_id, facebook_page_id, encrypted_page_access_token, connection_status')
        .eq('id', conv.connection_id)
        .eq('merchant_id', userId)
        .eq('channel', 'messenger')
        .maybeSingle();
    if (!connection || connection.connection_status !== 'connected' || !connection.encrypted_page_access_token) {
        throw new MessengerFlowError('This Facebook Page is not connected. Reconnect it in Settings → Facebook Messenger.', { status: 409, code: 'page_not_connected' });
    }

    // 24-hour standard messaging window
    const w = windowState(conv.last_inbound_at, now);
    if (!w.open) {
        throw new MessengerFlowError(
            'The 24-hour reply window has closed. Facebook only allows replies within 24 hours of the customer\'s last message.',
            { status: 403, code: 'window_closed', details: { windowExpiresAt: w.expiresAt } },
        );
    }

    const nowIso = new Date(now).toISOString();
    const attachmentMeta = file ? [{ type: attachType, title: file.name, mime: file.mime, size: file.bytes.length, url: null }] : [];
    let row = existing;
    if (row) {
        const { data, error } = await db.from('social_messages')
            .update({ delivery_status: 'sending', error_code: null, error_message: null, updated_at: nowIso })
            .eq('id', row.id).eq('merchant_id', userId).select('*').single();
        if (error) throw new MessengerFlowError(`Could not retry: ${error.message}`, { status: 500 });
        row = data;
    } else {
        const { data, error } = await db.from('social_messages').insert({
            merchant_id: userId,
            conversation_id: conv.id,
            connection_id: connection.id,
            channel: 'messenger',
            client_message_id: clientMessageId,
            sender_id: connection.facebook_page_id,
            recipient_id: conv.customer_psid,
            message_text: body || null,
            message_type: file ? attachType : 'text',
            attachment_metadata: attachmentMeta,
            direction: 'outbound',
            delivery_status: 'sending',
            sent_by_user_id: userId,
            created_at: nowIso,
            updated_at: nowIso,
        }).select('*').single();
        if (error) {
            if (isUniqueViolation(error)) throw new MessengerFlowError('This message is already being sent', { status: 409, code: 'in_progress' });
            throw new MessengerFlowError(`Could not save message: ${error.message}`, { status: 500 });
        }
        row = data;
    }

    const pageToken = decryptAccessToken(connection.encrypted_page_access_token);
    let result;
    try {
        if (file) {
            const form = new FormData();
            form.append('recipient', JSON.stringify({ id: conv.customer_psid }));
            form.append('messaging_type', 'RESPONSE');
            form.append('message', JSON.stringify({ attachment: { type: attachType, payload: { is_reusable: false } } }));
            form.append('filedata', new Blob([file.bytes], { type: file.mime || 'application/octet-stream' }), file.name || 'file');
            result = await graph.post(`${connection.facebook_page_id}/messages`, { token: pageToken, form, timeout: 60000 });
        } else {
            result = await graph.post(`${connection.facebook_page_id}/messages`, {
                token: pageToken,
                body: { recipient: { id: conv.customer_psid }, messaging_type: 'RESPONSE', message: { text: body } },
            });
        }
    } catch (err) {
        const message = friendlyMetaError(err);
        await db.from('social_messages').update({
            delivery_status: 'failed',
            error_code: err instanceof MetaApiError ? String(err.code ?? '') : null,
            error_message: message.slice(0, 500),
            updated_at: new Date().toISOString(),
        }).eq('id', row.id).eq('merchant_id', userId);
        if (err instanceof MetaApiError) await markConnectionFromError(db, connection, err);
        const status = err instanceof MetaApiError && err.isRateLimited ? 429 : err instanceof MetaApiError && err.isOutsideWindow ? 403 : 502;
        throw new MessengerFlowError(message, { status, code: err instanceof MetaApiError && err.isOutsideWindow ? 'window_closed' : 'send_failed', details: { messageId: row.id, retryable: err instanceof MetaApiError ? err.isRetryable : true } });
    }

    const mid = result?.message_id || null;
    const sentUpdate = { external_message_id: mid, delivery_status: 'sent', updated_at: new Date().toISOString() };
    let { data: sent, error: sentErr } = await db.from('social_messages').update(sentUpdate)
        .eq('id', row.id).eq('merchant_id', userId).select('*').single();
    if (sentErr && isUniqueViolation(sentErr) && mid) {
        // The echo webhook stored this mid first — drop that copy and keep ours (it has the client id)
        await db.from('social_messages').delete()
            .eq('connection_id', connection.id).eq('merchant_id', userId)
            .eq('external_message_id', mid).neq('id', row.id);
        ({ data: sent, error: sentErr } = await db.from('social_messages').update(sentUpdate)
            .eq('id', row.id).eq('merchant_id', userId).select('*').single());
    }
    if (sentErr) {
        // Meta accepted it; only our bookkeeping failed. Never report a failure the merchant would retry.
        console.error('[Messenger send] stored status update failed:', sentErr.message);
        sent = { ...row, ...sentUpdate };
    }

    await db.from('social_conversations').update({
        last_message: previewText(file ? attachType : 'text', body, attachmentMeta),
        last_message_at: sent.created_at || nowIso,
        unread_count: 0,
        updated_at: new Date().toISOString(),
    }).eq('id', conv.id).eq('merchant_id', userId);

    await audit(db, { merchantId: userId, actorUserId: userId, action: 'message.sent', targetType: 'conversation', targetId: conv.id, details: { type: file ? attachType : 'text' } });
    return { message: toPublicMessage(sent), duplicate: false };
}

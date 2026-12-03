import { decryptAccessToken } from './tokenCrypto.js';
import { MessengerFlowError } from './oauth.js';
import { MetaApiError } from './graph.js';
import { markConnectionFromError, audit } from './connections.js';
import { getOrCreateConversation, insertMessage, previewText } from './webhook.js';

/**
 * "Sync from Facebook": pulls recent Page conversations with the Conversations API
 * (GET /{page-id}/conversations). Used while the Meta app is unpublished — Meta does not deliver
 * webhooks then — and as a manual catch-up later.
 *
 * Messages keep Meta's message id ("m_…"), the same id webhooks use, so the UNIQUE
 * (connection_id, external_message_id) constraint makes sync and webhooks never duplicate each other.
 */

export const SYNC_CONVERSATION_LIMIT = 20;
export const SYNC_MESSAGE_LIMIT = 25;

function attachmentType(mime = '') {
    if (/^image\//.test(mime)) return 'image';
    if (/^video\//.test(mime)) return 'video';
    if (/^audio\//.test(mime)) return 'audio';
    return 'file';
}

/** Conversations API message → Zyro type / text / attachments */
export function normalizeApiMessage(m) {
    const attachments = (m.attachments?.data || []).map((a) => ({
        type: a.image_data ? 'image' : a.video_data ? 'video' : attachmentType(a.mime_type),
        url: a.image_data?.url || a.video_data?.url || a.file_url || null,
        title: a.name || null,
        mime: a.mime_type || null,
    }));
    if (m.sticker) attachments.push({ type: 'image', url: m.sticker, stickerId: 'sticker', title: null });
    let type = 'text';
    if (m.sticker) type = 'sticker';
    else if (attachments.length) type = attachments[0].type;
    else if (!m.message) type = 'unsupported';
    return { type, text: m.message || null, attachments };
}

async function syncConnection({ db, graph, connection, now }) {
    const pageId = connection.facebook_page_id;
    const token = decryptAccessToken(connection.encrypted_page_access_token);
    const res = await graph.get(`${pageId}/conversations`, {
        token,
        query: {
            platform: 'messenger',
            limit: SYNC_CONVERSATION_LIMIT,
            fields: `id,updated_time,participants,messages.limit(${SYNC_MESSAGE_LIMIT}){id,created_time,from,to,message,sticker,attachments{mime_type,name,image_data,video_data,file_url}}`,
        },
        timeout: 20000,
    });

    const stats = { conversations: 0, newMessages: 0 };
    for (const c of res?.data || []) {
        const customer = (c.participants?.data || []).find((p) => String(p.id) !== String(pageId));
        if (!customer?.id) continue;

        const conv = await getOrCreateConversation(db, null, connection, String(customer.id));
        if (!conv) continue;
        stats.conversations++;

        const convUpdate = {};
        if (!conv.customer_name && customer.name) convUpdate.customer_name = customer.name;
        if (!conv.external_conversation_id && c.id) convUpdate.external_conversation_id = c.id;

        // Oldest first so previews/windows end on the newest message
        const messages = [...(c.messages?.data || [])].reverse();
        let lastAt = conv.last_message_at || null;
        let lastPreview = null;
        let lastInbound = conv.last_inbound_at || null;
        let lastOutbound = null;
        const newInbound = [];

        for (const m of messages) {
            if (!m.id) continue;
            const inbound = String(m.from?.id) !== String(pageId);
            const at = new Date(m.created_time || now).toISOString();
            const n = normalizeApiMessage(m);
            const result = await insertMessage(db, {
                merchant_id: connection.merchant_id,
                connection_id: connection.id,
                conversation_id: conv.id,
                channel: 'messenger',
                external_message_id: m.id,
                sender_id: inbound ? String(customer.id) : pageId,
                recipient_id: inbound ? pageId : String(customer.id),
                message_text: n.text,
                message_type: n.type,
                attachment_metadata: n.attachments.concat([{ type: 'meta', source: 'sync' }]),
                direction: inbound ? 'inbound' : 'outbound',
                delivery_status: inbound ? 'received' : 'sent',
                created_at: at,
            });
            if (inbound && (!lastInbound || at > lastInbound)) lastInbound = at;
            if (!inbound && (!lastOutbound || at > lastOutbound)) lastOutbound = at;
            if (!lastAt || at >= lastAt) { lastAt = at; lastPreview = previewText(n.type, n.text, n.attachments); }
            if (result.inserted) {
                stats.newMessages++;
                if (inbound) newInbound.push(at);
            }
        }

        if (lastPreview) { convUpdate.last_message = lastPreview; convUpdate.last_message_at = lastAt; }
        if (lastInbound && lastInbound !== conv.last_inbound_at) convUpdate.last_inbound_at = lastInbound;
        // Unread = newly imported customer messages the Page hasn't answered yet
        const unanswered = newInbound.filter((at) => !lastOutbound || at > lastOutbound).length;
        if (unanswered) {
            convUpdate.unread_count = (conv.unread_count || 0) + unanswered;
            if (conv.conversation_status === 'resolved') convUpdate.conversation_status = 'open';
        }
        if (Object.keys(convUpdate).length) {
            convUpdate.updated_at = new Date(now).toISOString();
            await db.from('social_conversations').update(convUpdate).eq('id', conv.id).eq('merchant_id', connection.merchant_id);
        }
    }
    return stats;
}

/** Syncs every live Page of this merchant. Returns per-Page results; never syncs another merchant's Page. */
export async function syncMerchantConversations({ db, graph, userId, now = Date.now() }) {
    const { data: connections, error } = await db
        .from('social_connections')
        .select('id, merchant_id, facebook_page_id, page_name, encrypted_page_access_token, connection_status')
        .eq('merchant_id', userId)
        .eq('channel', 'messenger')
        .eq('connection_status', 'connected');
    if (error) throw new MessengerFlowError(`Could not load Facebook connections: ${error.message}`, { status: 500 });
    if (!connections?.length) {
        throw new MessengerFlowError('No Facebook Page is connected. Connect one in Settings → Facebook Messenger.', { status: 409, code: 'no_connection' });
    }

    const results = [];
    for (const connection of connections) {
        if (!connection.encrypted_page_access_token) continue;
        try {
            const stats = await syncConnection({ db, graph, connection, now });
            results.push({ pageId: connection.facebook_page_id, pageName: connection.page_name, ok: true, ...stats });
        } catch (err) {
            if (err instanceof MetaApiError) await markConnectionFromError(db, connection, err);
            results.push({ pageId: connection.facebook_page_id, pageName: connection.page_name, ok: false, error: err.message });
        }
    }
    await audit(db, { merchantId: userId, actorUserId: userId, action: 'conversations.synced', details: { results: results.map(({ pageId, ok, newMessages }) => ({ pageId, ok, newMessages })) } });
    return results;
}

import crypto from 'node:crypto';
import { decryptAccessToken } from './tokenCrypto.js';

/**
 * Messenger webhook processing.
 *
 * 1. Signature (X-Hub-Signature-256, app secret) is checked by the route before anything here runs.
 * 2. Each `entry` is routed by Page ID to the ONE live connection for that Page; unknown Pages are
 *    recorded as ignored. Every write carries that connection's merchant_id + connection_id.
 * 3. Each messaging event gets a deterministic event_key; the UNIQUE index on
 *    social_webhook_events.event_key makes Meta's retries no-ops. Failed events are re-processed
 *    when Meta retries them.
 */

export function verifySignature(rawBody, signatureHeader, appSecret) {
    if (!appSecret || !signatureHeader || !signatureHeader.startsWith('sha256=')) return false;
    const expected = Buffer.from(crypto.createHmac('sha256', appSecret).update(rawBody, 'utf8').digest('hex'));
    const given = Buffer.from(signatureHeader.slice(7));
    return expected.length === given.length && crypto.timingSafeEqual(expected, given);
}

export function verifyChallenge(searchParams, verifyToken) {
    const mode = searchParams.get('hub.mode');
    const token = searchParams.get('hub.verify_token') || '';
    const challenge = searchParams.get('hub.challenge');
    if (mode !== 'subscribe' || !challenge || !verifyToken) return null;
    const a = Buffer.from(token);
    const b = Buffer.from(verifyToken);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
    return challenge;
}

/** Facebook signed_request (deauthorize / data deletion callbacks) */
export function parseSignedRequest(signedRequest, appSecret) {
    if (!signedRequest || !appSecret) return null;
    const [sig, payload] = String(signedRequest).split('.', 2);
    if (!sig || !payload) return null;
    const expected = Buffer.from(crypto.createHmac('sha256', appSecret).update(payload).digest('base64url'));
    const given = Buffer.from(sig.replace(/=+$/, ''));
    if (expected.length !== given.length || !crypto.timingSafeEqual(expected, given)) return null;
    try {
        const data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
        return data?.algorithm?.toUpperCase() === 'HMAC-SHA256' ? data : null;
    } catch {
        return null;
    }
}

export function classifyEvent(ev) {
    if (ev.message) return ev.message.is_echo ? 'echo' : 'message';
    if (ev.delivery) return 'delivery';
    if (ev.read) return 'read';
    if (ev.reaction) return 'reaction';
    if (ev.postback) return 'postback';
    if (ev.referral) return 'referral';
    return 'unsupported';
}

export function eventKey(pageId, ev) {
    const type = classifyEvent(ev);
    const sender = ev.sender?.id || '';
    switch (type) {
        case 'message':
        case 'echo':
            return `msg:${pageId}:${ev.message.mid}`;
        case 'delivery':
            return `dlv:${pageId}:${sender}:${ev.delivery.watermark}:${(ev.delivery.mids || []).join(',')}`;
        case 'read':
            return `read:${pageId}:${sender}:${ev.read.watermark}`;
        case 'reaction':
            return `rx:${pageId}:${ev.reaction.mid}:${ev.reaction.action}:${ev.reaction.reaction || ev.reaction.emoji || ''}:${ev.timestamp}`;
        case 'postback':
            return `pb:${pageId}:${ev.postback.mid || `${sender}:${ev.timestamp}`}`;
        default:
            return `${type}:${pageId}:` + crypto.createHash('sha256').update(JSON.stringify(ev)).digest('hex');
    }
}

const ATTACHMENT_TYPES = new Set(['image', 'video', 'audio', 'file']);

/** Normalizes a Messenger message into Zyro's message_type / text / attachment metadata */
export function normalizeMessage(message) {
    const attachments = (message.attachments || []).map((a) => ({
        type: a.type,
        url: a.payload?.url || null,
        stickerId: a.payload?.sticker_id || null,
        title: a.title || a.payload?.title || null,
    }));
    let type = 'text';
    if (message.sticker_id || attachments.some((a) => a.stickerId)) type = 'sticker';
    else if (attachments.length) type = ATTACHMENT_TYPES.has(attachments[0].type) ? attachments[0].type
        : attachments[0].type === 'fallback' ? 'fallback' : 'unsupported';
    else if (!message.text) type = 'unsupported';

    return {
        type,
        text: message.text || null,
        attachments,
        replyTo: message.reply_to?.mid || null,
        quickReplyPayload: message.quick_reply?.payload || null,
    };
}

export function previewText(type, text, attachments = []) {
    if (text) return text.slice(0, 500);
    switch (type) {
        case 'image': return '📷 Photo';
        case 'video': return '🎬 Video';
        case 'audio': return '🎤 Audio';
        case 'file': return `📄 ${attachments[0]?.title || 'File'}`;
        case 'sticker': return '👍 Sticker';
        default: return 'Message';
    }
}

export const isUniqueViolation = (error) => error?.code === '23505' || /duplicate key/i.test(error?.message || '');

export async function claimEvent(db, row) {
    const { error } = await db.from('social_webhook_events').insert(row);
    if (!error) return true;
    if (!isUniqueViolation(error)) throw new Error(`event log: ${error.message}`);
    // Duplicate delivery. Re-process only if the earlier attempt failed.
    const { data: existing } = await db.from('social_webhook_events').select('id, status, attempts').eq('event_key', row.event_key).maybeSingle();
    if (existing?.status !== 'failed') return false;
    const { data: reclaimed } = await db
        .from('social_webhook_events')
        .update({ status: 'processing', attempts: (existing.attempts || 1) + 1, error: null })
        .eq('id', existing.id)
        .eq('status', 'failed')
        .select('id')
        .maybeSingle();
    return Boolean(reclaimed);
}

export async function finishEvent(db, key, status, error = null) {
    await db.from('social_webhook_events').update({ status, error: error ? String(error).slice(0, 1000) : null, processed_at: new Date().toISOString() }).eq('event_key', key);
}

/** Best-effort customer profile (name + picture). Requires pages_messaging; may be unavailable. */
async function fetchProfile(graph, connection, psid) {
    if (!graph || !connection.encrypted_page_access_token) return {};
    try {
        const token = decryptAccessToken(connection.encrypted_page_access_token);
        const p = await graph.get(psid, { token, query: { fields: 'first_name,last_name,profile_pic' }, timeout: 1500 });
        const name = [p.first_name, p.last_name].filter(Boolean).join(' ').trim();
        return { customer_name: name || null, customer_profile_picture: p.profile_pic || null };
    } catch {
        return {};
    }
}

export async function getOrCreateConversation(db, graph, connection, psid) {
    const scope = { merchant_id: connection.merchant_id, connection_id: connection.id };
    const { data: existing } = await db
        .from('social_conversations')
        .select('*')
        .eq('connection_id', connection.id)
        .eq('merchant_id', connection.merchant_id)
        .eq('customer_psid', psid)
        .maybeSingle();
    if (existing) {
        if (!existing.customer_name && graph) {
            const profile = await fetchProfile(graph, connection, psid);
            if (profile.customer_name) {
                await db.from('social_conversations').update(profile).eq('id', existing.id).eq('merchant_id', connection.merchant_id);
                return { ...existing, ...profile };
            }
        }
        return existing;
    }

    const profile = await fetchProfile(graph, connection, psid);
    const { data: created, error } = await db
        .from('social_conversations')
        .insert({ ...scope, channel: 'messenger', customer_psid: psid, ...profile })
        .select('*')
        .single();
    if (!error) return created;
    if (!isUniqueViolation(error)) throw new Error(`conversation: ${error.message}`);
    // Created concurrently by a parallel webhook delivery
    const { data: again } = await db
        .from('social_conversations')
        .select('*')
        .eq('connection_id', connection.id)
        .eq('merchant_id', connection.merchant_id)
        .eq('customer_psid', psid)
        .maybeSingle();
    return again;
}

export async function insertMessage(db, row) {
    const { data, error } = await db.from('social_messages').insert(row).select('id').maybeSingle();
    if (!error) return { inserted: true, id: data?.id };
    if (isUniqueViolation(error)) return { inserted: false };
    throw new Error(`message: ${error.message}`);
}

async function handleIncoming(db, graph, connection, ev) {
    const psid = ev.sender.id;
    const conv = await getOrCreateConversation(db, graph, connection, psid);
    const m = normalizeMessage(ev.message);
    const at = new Date(ev.timestamp || Date.now()).toISOString();
    const res = await insertMessage(db, {
        merchant_id: connection.merchant_id,
        connection_id: connection.id,
        conversation_id: conv.id,
        channel: 'messenger',
        external_message_id: ev.message.mid,
        sender_id: psid,
        recipient_id: connection.facebook_page_id,
        message_text: m.text,
        message_type: m.type,
        attachment_metadata: m.attachments.length || m.replyTo || m.quickReplyPayload
            ? m.attachments.concat(m.replyTo || m.quickReplyPayload ? [{ type: 'meta', replyTo: m.replyTo, quickReplyPayload: m.quickReplyPayload }] : [])
            : [],
        direction: 'inbound',
        delivery_status: 'received',
        created_at: at,
    });
    if (res.inserted) {
        await db.rpc('social_record_inbound', {
            p_conversation_id: conv.id,
            p_merchant_id: connection.merchant_id,
            p_preview: previewText(m.type, m.text, m.attachments),
            p_at: at,
        });
    }
    return res.inserted ? 'processed' : 'ignored';
}

/** Messages sent from the Page — by Zyro (already stored) or from Facebook's own inbox / other tools */
async function handleEcho(db, connection, ev) {
    const psid = ev.recipient.id;
    const mid = ev.message.mid;
    const { data: known } = await db
        .from('social_messages')
        .select('id, delivery_status, attachment_metadata')
        .eq('connection_id', connection.id)
        .eq('merchant_id', connection.merchant_id)
        .eq('external_message_id', mid)
        .maybeSingle();
    if (known) {
        const update = {};
        if (known.delivery_status === 'sending') update.delivery_status = 'sent';
        // Files Zyro uploaded have no URL until Meta echoes the hosted copy back
        const echoed = normalizeMessage(ev.message).attachments;
        const stored = Array.isArray(known.attachment_metadata) ? known.attachment_metadata : [];
        if (echoed.some((a) => a.url) && stored.some((a) => a.type !== 'meta' && !a.url)) {
            let i = 0;
            update.attachment_metadata = stored.map((a) => (a.type !== 'meta' && !a.url && echoed[i] ? { ...a, url: echoed[i++].url } : a));
        }
        if (Object.keys(update).length) {
            await db.from('social_messages').update(update).eq('id', known.id).eq('merchant_id', connection.merchant_id);
        }
        return 'ignored';
    }
    const conv = await getOrCreateConversation(db, null, connection, psid);
    const m = normalizeMessage(ev.message);
    const at = new Date(ev.timestamp || Date.now()).toISOString();
    const res = await insertMessage(db, {
        merchant_id: connection.merchant_id,
        connection_id: connection.id,
        conversation_id: conv.id,
        channel: 'messenger',
        external_message_id: mid,
        sender_id: connection.facebook_page_id,
        recipient_id: psid,
        message_text: m.text,
        message_type: m.type,
        attachment_metadata: m.attachments.concat([{ type: 'meta', source: 'echo', appId: ev.message.app_id || null }]),
        direction: 'outbound',
        delivery_status: 'sent',
        created_at: at,
    });
    if (res.inserted && (!conv.last_message_at || at >= new Date(conv.last_message_at).toISOString())) {
        await db.from('social_conversations').update({ last_message: previewText(m.type, m.text, m.attachments), last_message_at: at, updated_at: new Date().toISOString() })
            .eq('id', conv.id).eq('merchant_id', connection.merchant_id);
    }
    return res.inserted ? 'processed' : 'ignored';
}

async function findConversation(db, connection, psid) {
    const { data } = await db
        .from('social_conversations')
        .select('id')
        .eq('connection_id', connection.id)
        .eq('merchant_id', connection.merchant_id)
        .eq('customer_psid', psid)
        .maybeSingle();
    return data;
}

async function handleDelivery(db, connection, ev) {
    const mids = ev.delivery.mids || [];
    if (mids.length) {
        await db.from('social_messages').update({ delivery_status: 'delivered', updated_at: new Date().toISOString() })
            .eq('connection_id', connection.id).eq('merchant_id', connection.merchant_id)
            .in('external_message_id', mids).in('delivery_status', ['sending', 'sent']);
    }
    const conv = await findConversation(db, connection, ev.sender.id);
    if (conv && ev.delivery.watermark) {
        await db.from('social_messages').update({ delivery_status: 'delivered', updated_at: new Date().toISOString() })
            .eq('conversation_id', conv.id).eq('merchant_id', connection.merchant_id).eq('direction', 'outbound')
            .eq('delivery_status', 'sent').lte('created_at', new Date(ev.delivery.watermark).toISOString());
    }
    return 'processed';
}

async function handleRead(db, connection, ev) {
    const conv = await findConversation(db, connection, ev.sender.id);
    if (!conv) return 'ignored';
    await db.from('social_messages').update({ delivery_status: 'read', updated_at: new Date().toISOString() })
        .eq('conversation_id', conv.id).eq('merchant_id', connection.merchant_id).eq('direction', 'outbound')
        .in('delivery_status', ['sent', 'delivered']).lte('created_at', new Date(ev.read.watermark).toISOString());
    return 'processed';
}

async function handleReaction(db, connection, ev) {
    const r = ev.reaction;
    const { data: msg } = await db
        .from('social_messages')
        .select('id, reactions')
        .eq('connection_id', connection.id)
        .eq('merchant_id', connection.merchant_id)
        .eq('external_message_id', r.mid)
        .maybeSingle();
    if (!msg) return 'ignored';
    const by = ev.sender.id;
    let reactions = Array.isArray(msg.reactions) ? msg.reactions.filter((x) => x.by !== by) : [];
    if (r.action === 'react') reactions = reactions.concat([{ by, reaction: r.reaction || null, emoji: r.emoji || null, at: new Date(ev.timestamp || Date.now()).toISOString() }]);
    await db.from('social_messages').update({ reactions, updated_at: new Date().toISOString() }).eq('id', msg.id).eq('merchant_id', connection.merchant_id);
    return 'processed';
}

async function handlePostbackOrReferral(db, graph, connection, ev, type) {
    const psid = ev.sender.id;
    const conv = await getOrCreateConversation(db, graph, connection, psid);
    const at = new Date(ev.timestamp || Date.now()).toISOString();
    const isPostback = type === 'postback';
    const text = isPostback
        ? (ev.postback.title || 'Button tapped')
        : `Customer arrived via ${ev.referral.source || 'a link'}${ev.referral.ref ? ` (ref: ${ev.referral.ref})` : ''}`;
    const res = await insertMessage(db, {
        merchant_id: connection.merchant_id,
        connection_id: connection.id,
        conversation_id: conv.id,
        channel: 'messenger',
        external_message_id: isPostback ? (ev.postback.mid || null) : null,
        sender_id: psid,
        recipient_id: connection.facebook_page_id,
        message_text: text,
        message_type: type,
        attachment_metadata: [isPostback
            ? { type: 'postback', payload: ev.postback.payload || null, referral: ev.postback.referral || null }
            : { type: 'referral', ref: ev.referral.ref || null, source: ev.referral.source || null, refType: ev.referral.type || null, adId: ev.referral.ad_id || null }],
        direction: 'inbound',
        delivery_status: 'received',
        created_at: at,
    });
    // A postback is a customer action, so it opens/extends the 24-hour window like a message
    if (res.inserted) {
        await db.rpc('social_record_inbound', { p_conversation_id: conv.id, p_merchant_id: connection.merchant_id, p_preview: text.slice(0, 500), p_at: at });
    }
    return res.inserted ? 'processed' : 'ignored';
}

async function loadLiveConnection(db, pageId) {
    const { data } = await db
        .from('social_connections')
        .select('id, merchant_id, facebook_page_id, encrypted_page_access_token, connection_status')
        .eq('channel', 'messenger')
        .eq('facebook_page_id', String(pageId))
        .eq('connection_status', 'connected')
        .maybeSingle();
    return data || null;
}

/**
 * Processes one verified webhook body. Never throws for a single bad event; returns a summary.
 */
export async function processWebhookPayload({ db, graph = null, payload }) {
    const summary = { processed: 0, ignored: 0, duplicates: 0, failed: 0 };
    if (!payload || payload.object !== 'page' || !Array.isArray(payload.entry)) {
        return { ...summary, skipped: true };
    }

    for (const entry of payload.entry) {
        const pageId = String(entry.id || '');
        const connection = pageId ? await loadLiveConnection(db, pageId) : null;

        for (const ev of entry.messaging || []) {
            const type = classifyEvent(ev);
            const key = eventKey(pageId, ev);
            const claimed = await claimEvent(db, {
                event_key: key,
                channel: 'messenger',
                page_id: pageId,
                merchant_id: connection?.merchant_id || null,
                connection_id: connection?.id || null,
                event_type: type,
                payload: ev,
                status: 'processing',
            });
            if (!claimed) { summary.duplicates++; continue; }

            if (!connection) {
                await finishEvent(db, key, 'ignored', 'No connected Zyro merchant for this Page');
                summary.ignored++;
                continue;
            }

            // The Page must be a party to the event: sender for echoes, recipient otherwise
            const pageSide = type === 'echo' ? ev.sender?.id : ev.recipient?.id;
            if (pageSide && String(pageSide) !== pageId) {
                await finishEvent(db, key, 'ignored', 'Event does not belong to this Page');
                summary.ignored++;
                continue;
            }

            try {
                let outcome;
                switch (type) {
                    case 'message': outcome = await handleIncoming(db, graph, connection, ev); break;
                    case 'echo': outcome = await handleEcho(db, connection, ev); break;
                    case 'delivery': outcome = await handleDelivery(db, connection, ev); break;
                    case 'read': outcome = await handleRead(db, connection, ev); break;
                    case 'reaction': outcome = await handleReaction(db, connection, ev); break;
                    case 'postback':
                    case 'referral': outcome = await handlePostbackOrReferral(db, graph, connection, ev, type); break;
                    default: outcome = 'ignored';
                }
                await finishEvent(db, key, outcome);
                summary[outcome === 'processed' ? 'processed' : 'ignored']++;
            } catch (err) {
                await finishEvent(db, key, 'failed', err.message);
                summary.failed++;
            }
        }
    }
    return summary;
}

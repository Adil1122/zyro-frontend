import crypto from 'node:crypto';
import { decryptAccessToken } from '../messenger/tokenCrypto.js';
import {
    verifySignature, claimEvent, finishEvent, insertMessage, isUniqueViolation, previewText as basePreview,
} from '../messenger/webhook.js';

/**
 * Instagram Direct webhook processing (object = "instagram", Instagram Login).
 *
 * 1. The route checks X-Hub-Signature-256 before anything here runs.
 * 2. entry.id is the Instagram professional account ID → routed to the ONE live connection for it;
 *    unknown accounts are logged as ignored. Every write carries that connection's merchant_id.
 * 3. Deterministic event keys + the UNIQUE event_key index make Meta's retries no-ops.
 */

/**
 * Signature check against every secret that may sign Instagram webhooks for this app.
 * Meta documents "your app's App Secret"; with Instagram Login this is the Instagram app secret,
 * but apps configured through the Messenger product sign with the Meta app secret. Both are ours.
 */
export function verifyInstagramSignature(rawBody, header, secrets) {
    return secrets.filter(Boolean).some((s) => verifySignature(rawBody, header, s));
}

export function classifyEvent(ev) {
    if (ev.message) {
        if (ev.message.is_deleted) return 'deleted';
        return ev.message.is_echo ? 'echo' : 'message';
    }
    if (ev.message_edit) return 'edit';
    if (ev.read) return 'read';
    if (ev.reaction) return 'reaction';
    if (ev.postback) return 'postback';
    if (ev.referral) return 'referral';
    return 'unsupported';
}

export function eventKey(accountId, ev) {
    const type = classifyEvent(ev);
    const sender = ev.sender?.id || '';
    switch (type) {
        case 'message':
        case 'echo':
            return `ig:msg:${accountId}:${ev.message.mid}`;
        case 'deleted':
            return `ig:del:${accountId}:${ev.message.mid}`;
        case 'edit':
            return `ig:edit:${accountId}:${ev.message_edit.mid}:${ev.message_edit.num_edit ?? ev.timestamp}`;
        case 'read':
            return `ig:read:${accountId}:${sender}:${ev.read.mid || ev.read.watermark || ev.timestamp}`;
        case 'reaction':
            return `ig:rx:${accountId}:${ev.reaction.mid}:${ev.reaction.action}:${ev.reaction.reaction || ev.reaction.emoji || ''}:${ev.timestamp}`;
        case 'postback':
            return `ig:pb:${accountId}:${ev.postback.mid || `${sender}:${ev.timestamp}`}`;
        default:
            return `ig:${type}:${accountId}:` + crypto.createHash('sha256').update(JSON.stringify(ev)).digest('hex');
    }
}

const MEDIA_TYPES = new Set(['image', 'video', 'audio', 'file']);
const SHARE_TYPES = new Set(['share', 'ig_reel', 'reel', 'ig_post', 'media_share', 'post']);

/** Normalizes an Instagram message into Zyro's message_type / text / attachment metadata */
export function normalizeInstagramMessage(message) {
    const attachments = (message.attachments || []).map((a) => ({
        type: a.type,
        url: a.payload?.url || null,
        title: a.payload?.title || a.title || null,
        mediaId: a.payload?.reel_video_id || a.payload?.id || null,
    }));
    const storyReply = message.reply_to?.story || null;
    let type = 'text';
    if (attachments.length) {
        const t = String(attachments[0].type || '');
        if (MEDIA_TYPES.has(t)) type = t;
        else if (t === 'story_mention') type = 'story_mention';
        else if (SHARE_TYPES.has(t)) type = 'share';
        else type = 'unsupported';
    } else if (message.is_unsupported) {
        type = 'unsupported';
    } else if (storyReply) {
        type = 'story_reply';
    } else if (!message.text) {
        type = 'unsupported';
    }
    if (storyReply) attachments.push({ type: 'story', url: storyReply.url || null, storyId: storyReply.id || null });
    const meta = [];
    if (message.reply_to?.mid || message.quick_reply?.payload) {
        meta.push({ type: 'meta', replyTo: message.reply_to?.mid || null, quickReplyPayload: message.quick_reply?.payload || null });
    }
    return { type, text: message.text || null, attachments, meta };
}

export function previewText(type, text, attachments = []) {
    if (text) return text.slice(0, 500);
    switch (type) {
        case 'share': return '🔗 Shared a post';
        case 'story_mention': return '📣 Mentioned you in a story';
        case 'story_reply': return '💬 Replied to your story';
        case 'unsupported': return 'Message (not supported by Instagram API)';
        default: return basePreview(type, text, attachments);
    }
}

/** Best-effort customer profile for an Instagram-scoped ID */
async function fetchIgProfile(graph, connection, igsid) {
    if (!graph || !connection.encrypted_page_access_token) return {};
    try {
        const token = decryptAccessToken(connection.encrypted_page_access_token);
        const p = await graph.get(igsid, { token, query: { fields: 'name,username,profile_pic' }, timeout: 1500 });
        return {
            customer_name: p?.name || (p?.username ? `@${p.username}` : null),
            customer_username: p?.username || null,
            customer_profile_picture: p?.profile_pic || null,
        };
    } catch {
        return {};
    }
}

async function findConversation(db, connection, igsid, columns = '*') {
    const { data } = await db
        .from('social_conversations')
        .select(columns)
        .eq('connection_id', connection.id)
        .eq('merchant_id', connection.merchant_id)
        .eq('customer_psid', igsid)
        .maybeSingle();
    return data || null;
}

export async function getOrCreateInstagramConversation(db, graph, connection, igsid, known = {}) {
    const existing = await findConversation(db, connection, igsid);
    if (existing) {
        if (!existing.customer_username && graph) {
            const profile = await fetchIgProfile(graph, connection, igsid);
            if (profile.customer_username || profile.customer_name) {
                await db.from('social_conversations').update(profile).eq('id', existing.id).eq('merchant_id', connection.merchant_id);
                return { ...existing, ...profile };
            }
        }
        return existing;
    }
    const profile = { ...known, ...(await fetchIgProfile(graph, connection, igsid)) };
    const { data: created, error } = await db
        .from('social_conversations')
        .insert({ merchant_id: connection.merchant_id, connection_id: connection.id, channel: 'instagram', customer_psid: igsid, ...profile })
        .select('*')
        .single();
    if (!error) return created;
    if (!isUniqueViolation(error)) throw new Error(`conversation: ${error.message}`);
    return findConversation(db, connection, igsid);
}

const accountIdOf = (connection) => String(connection.instagram_account_id);

async function handleIncoming(db, graph, connection, ev) {
    const igsid = String(ev.sender.id);
    const conv = await getOrCreateInstagramConversation(db, graph, connection, igsid);
    const m = normalizeInstagramMessage(ev.message);
    const at = new Date(ev.timestamp || Date.now()).toISOString();
    const res = await insertMessage(db, {
        merchant_id: connection.merchant_id,
        connection_id: connection.id,
        conversation_id: conv.id,
        channel: 'instagram',
        external_message_id: ev.message.mid,
        sender_id: igsid,
        recipient_id: accountIdOf(connection),
        message_text: m.text,
        message_type: m.type,
        attachment_metadata: m.attachments.concat(m.meta),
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

/** Messages the business sent — from Zyro (already stored) or from the Instagram app */
async function handleEcho(db, connection, ev) {
    const igsid = String(ev.recipient.id);
    const mid = ev.message.mid;
    const { data: known } = await db
        .from('social_messages')
        .select('id, delivery_status')
        .eq('connection_id', connection.id)
        .eq('merchant_id', connection.merchant_id)
        .eq('external_message_id', mid)
        .maybeSingle();
    if (known) {
        if (known.delivery_status === 'sending') {
            await db.from('social_messages').update({ delivery_status: 'sent' }).eq('id', known.id).eq('merchant_id', connection.merchant_id);
        }
        return 'ignored';
    }
    const conv = await getOrCreateInstagramConversation(db, null, connection, igsid);
    const m = normalizeInstagramMessage(ev.message);
    const at = new Date(ev.timestamp || Date.now()).toISOString();
    const res = await insertMessage(db, {
        merchant_id: connection.merchant_id,
        connection_id: connection.id,
        conversation_id: conv.id,
        channel: 'instagram',
        external_message_id: mid,
        sender_id: accountIdOf(connection),
        recipient_id: igsid,
        message_text: m.text,
        message_type: m.type,
        attachment_metadata: m.attachments.concat(m.meta, [{ type: 'meta', source: 'echo' }]),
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

async function findMessageByMid(db, connection, mid, columns = 'id') {
    if (!mid) return null;
    const { data } = await db
        .from('social_messages')
        .select(columns)
        .eq('connection_id', connection.id)
        .eq('merchant_id', connection.merchant_id)
        .eq('external_message_id', mid)
        .maybeSingle();
    return data || null;
}

async function handleDeleted(db, connection, ev) {
    const msg = await findMessageByMid(db, connection, ev.message.mid, 'id, attachment_metadata');
    if (!msg) return 'ignored';
    const meta = (Array.isArray(msg.attachment_metadata) ? msg.attachment_metadata : []).filter((a) => a.type === 'meta');
    await db.from('social_messages').update({
        message_text: null,
        attachment_metadata: meta.concat([{ type: 'meta', deleted: true, at: new Date(ev.timestamp || Date.now()).toISOString() }]),
        updated_at: new Date().toISOString(),
    }).eq('id', msg.id).eq('merchant_id', connection.merchant_id);
    return 'processed';
}

async function handleEdit(db, connection, ev) {
    const e = ev.message_edit;
    const msg = await findMessageByMid(db, connection, e.mid, 'id, attachment_metadata');
    if (!msg) return 'ignored';
    const stored = Array.isArray(msg.attachment_metadata) ? msg.attachment_metadata.filter((a) => !(a.type === 'meta' && a.edited)) : [];
    await db.from('social_messages').update({
        message_text: e.text ?? null,
        attachment_metadata: stored.concat([{ type: 'meta', edited: true, numEdit: e.num_edit ?? null }]),
        updated_at: new Date().toISOString(),
    }).eq('id', msg.id).eq('merchant_id', connection.merchant_id);
    return 'processed';
}

/** messaging_seen: the customer read up to read.mid */
async function handleRead(db, connection, ev) {
    const conv = await findConversation(db, connection, String(ev.sender.id), 'id');
    if (!conv) return 'ignored';
    let until = ev.read.watermark ? new Date(ev.read.watermark).toISOString() : null;
    if (!until && ev.read.mid) {
        const msg = await findMessageByMid(db, connection, ev.read.mid, 'id, created_at');
        until = msg?.created_at || null;
    }
    if (!until) until = new Date(ev.timestamp || Date.now()).toISOString();
    await db.from('social_messages').update({ delivery_status: 'read', updated_at: new Date().toISOString() })
        .eq('conversation_id', conv.id).eq('merchant_id', connection.merchant_id).eq('direction', 'outbound')
        .in('delivery_status', ['sent', 'delivered']).lte('created_at', until);
    return 'processed';
}

async function handleReaction(db, connection, ev) {
    const r = ev.reaction;
    const msg = await findMessageByMid(db, connection, r.mid, 'id, reactions');
    if (!msg) return 'ignored';
    const by = String(ev.sender.id);
    let reactions = Array.isArray(msg.reactions) ? msg.reactions.filter((x) => x.by !== by) : [];
    if (r.action === 'react') reactions = reactions.concat([{ by, reaction: r.reaction || null, emoji: r.emoji || null, at: new Date(ev.timestamp || Date.now()).toISOString() }]);
    await db.from('social_messages').update({ reactions, updated_at: new Date().toISOString() }).eq('id', msg.id).eq('merchant_id', connection.merchant_id);
    return 'processed';
}

async function handlePostbackOrReferral(db, graph, connection, ev, type) {
    const igsid = String(ev.sender.id);
    const conv = await getOrCreateInstagramConversation(db, graph, connection, igsid);
    const at = new Date(ev.timestamp || Date.now()).toISOString();
    const isPostback = type === 'postback';
    const text = isPostback
        ? (ev.postback.title || 'Button tapped')
        : `Customer arrived via ${ev.referral.source || 'a link'}${ev.referral.ref ? ` (ref: ${ev.referral.ref})` : ''}`;
    const res = await insertMessage(db, {
        merchant_id: connection.merchant_id,
        connection_id: connection.id,
        conversation_id: conv.id,
        channel: 'instagram',
        external_message_id: isPostback ? (ev.postback.mid || null) : null,
        sender_id: igsid,
        recipient_id: accountIdOf(connection),
        message_text: text,
        message_type: type,
        attachment_metadata: [isPostback
            ? { type: 'postback', payload: ev.postback.payload || null }
            : { type: 'referral', ref: ev.referral.ref || null, source: ev.referral.source || null, refType: ev.referral.type || null }],
        direction: 'inbound',
        delivery_status: 'received',
        created_at: at,
    });
    if (res.inserted) {
        await db.rpc('social_record_inbound', { p_conversation_id: conv.id, p_merchant_id: connection.merchant_id, p_preview: text.slice(0, 500), p_at: at });
    }
    return res.inserted ? 'processed' : 'ignored';
}

export async function loadLiveInstagramConnection(db, accountId) {
    const cols = 'id, merchant_id, instagram_account_id, instagram_user_id, encrypted_page_access_token, connection_status';
    const id = String(accountId);
    const { data } = await db.from('social_connections').select(cols)
        .eq('channel', 'instagram').eq('instagram_account_id', id).eq('connection_status', 'connected').maybeSingle();
    if (data) return data;
    // Some Instagram Login payloads carry the app-scoped user ID instead of the account ID
    const { data: alt } = await db.from('social_connections').select(cols)
        .eq('channel', 'instagram').eq('instagram_user_id', id).eq('connection_status', 'connected').maybeSingle();
    return alt || null;
}

/** Processes one verified webhook body. Never throws for a single bad event; returns a summary. */
export async function processInstagramWebhook({ db, graph = null, payload }) {
    const summary = { processed: 0, ignored: 0, duplicates: 0, failed: 0 };
    if (!payload || payload.object !== 'instagram' || !Array.isArray(payload.entry)) {
        return { ...summary, skipped: true };
    }

    for (const entry of payload.entry) {
        const entryId = String(entry.id || '');
        const connection = entryId ? await loadLiveInstagramConnection(db, entryId) : null;
        const ownIds = connection ? new Set([String(connection.instagram_account_id), String(connection.instagram_user_id || ''), entryId]) : new Set();

        for (const ev of entry.messaging || []) {
            const type = classifyEvent(ev);
            const key = eventKey(entryId, ev);
            const claimed = await claimEvent(db, {
                event_key: key,
                channel: 'instagram',
                page_id: entryId,
                merchant_id: connection?.merchant_id || null,
                connection_id: connection?.id || null,
                event_type: type,
                payload: ev,
                status: 'processing',
            });
            if (!claimed) { summary.duplicates++; continue; }

            if (!connection) {
                await finishEvent(db, key, 'ignored', 'No connected Zyro merchant for this Instagram account');
                summary.ignored++;
                continue;
            }

            // The connected account must be a party to the event: sender for echoes, recipient otherwise
            const ownSide = type === 'echo' ? ev.sender?.id : ev.recipient?.id;
            if (ownSide && !ownIds.has(String(ownSide))) {
                await finishEvent(db, key, 'ignored', 'Event does not belong to this Instagram account');
                summary.ignored++;
                continue;
            }

            try {
                let outcome;
                switch (type) {
                    case 'message': outcome = await handleIncoming(db, graph, connection, ev); break;
                    case 'echo': outcome = await handleEcho(db, connection, ev); break;
                    case 'deleted': outcome = await handleDeleted(db, connection, ev); break;
                    case 'edit': outcome = await handleEdit(db, connection, ev); break;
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

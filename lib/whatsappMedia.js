/**
 * Helpers for incoming WhatsApp media messages (voice notes, audio, images, video, documents, stickers).
 *
 * Meta's webhook only sends a media ID — never the file. The file is fetched later, server-side,
 * by /api/whatsapp/media/[messageId] using the merchant's WhatsApp token.
 */

export const WA_MEDIA_TYPES = ['audio', 'image', 'video', 'document', 'sticker'];

/**
 * Extract media info from a Meta webhook message object.
 * @returns {null | { messageType, mediaId, mimeType, filename, caption, isVoice }}
 */
export function extractWhatsAppMedia(message) {
    const type = message?.type;
    if (!WA_MEDIA_TYPES.includes(type)) return null;
    const m = message[type] || {};
    if (!m.id) return null;
    return {
        messageType: type,
        mediaId: String(m.id),
        mimeType: m.mime_type || null,
        filename: m.filename || null,
        caption: m.caption || null,
        isVoice: type === 'audio' && m.voice === true,
    };
}

/** Human-readable text stored in message_text / last_message for a media message. */
export function mediaDisplayText(media) {
    if (!media) return '';
    if (media.caption) return media.caption;
    switch (media.messageType) {
        case 'audio': return media.isVoice ? '🎤 Voice message' : '🎵 Audio';
        case 'image': return '📷 Image';
        case 'video': return '🎬 Video';
        case 'document': return `📄 ${media.filename || 'Document'}`;
        case 'sticker': return '🏷️ Sticker';
        default: return `[${media.messageType}]`;
    }
}

/** wa_messages columns for a media message (empty object for plain text). */
export function mediaColumns(media) {
    if (!media) return {};
    return {
        message_type: media.messageType,
        media_id: media.mediaId,
        media_mime: media.mimeType,
        media_filename: media.filename,
    };
}

/**
 * Insert a wa_messages row including media columns. If the media columns don't exist yet
 * (database_updates_whatsapp_media.sql not run), retry without them so the message is never lost.
 */
export async function insertWaMessage(db, row, media) {
    const extra = mediaColumns(media);
    if (Object.keys(extra).length === 0) {
        return db.from('wa_messages').insert(row);
    }
    const result = await db.from('wa_messages').insert({ ...row, ...extra });
    if (result.error && /column|schema cache/i.test(result.error.message || '')) {
        console.warn('[WhatsApp Media] Media columns missing on wa_messages — run database_updates_whatsapp_media.sql. Saving text only.');
        return db.from('wa_messages').insert(row);
    }
    return result;
}

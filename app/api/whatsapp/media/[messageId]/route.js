import { supabase } from '@/lib/supabase';
import { supabaseAdmin } from '@/lib/supabaseAdmin';
import { resolveTenantWhatsAppCredentials } from '@/lib/whatsappSession';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

// wa_messages.id is a bigint in the live database (e.g. 134); accept UUIDs too in case that changes
const MESSAGE_ID_RE = /^(\d{1,19}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;

function jsonError(message, status) {
    return new Response(JSON.stringify({ error: message }), {
        status,
        headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
    });
}

/**
 * GET /api/whatsapp/media/[messageId]
 * Streams the media (voice note, audio, image, video, document, sticker) of a stored WhatsApp
 * message. Looks up the Meta media ID by Zyro's own (unguessable) message UUID, fetches the
 * short-lived download URL from Meta with the merchant's WhatsApp token, and proxies the bytes.
 * Supports HTTP Range so audio/video players can seek (required by Safari).
 */
export async function GET(request, { params }) {
    const messageId = params?.messageId;
    if (!MESSAGE_ID_RE.test(messageId || '')) return jsonError('Not found', 404);

    const db = supabaseAdmin || supabase;
    const { data: msg, error } = await db
        .from('wa_messages')
        .select('id, user_id, message_type, media_id, media_mime, media_filename')
        .eq('id', messageId)
        .maybeSingle();

    if (error) return jsonError('Media lookup failed', 500);
    if (!msg?.media_id) return jsonError('This message has no media', 404);

    const creds = await resolveTenantWhatsAppCredentials(msg.user_id);
    const token = creds?.accessToken;
    if (!token) return jsonError('WhatsApp is not configured for this account', 502);

    const graphVersion = process.env.META_GRAPH_API_VERSION || 'v26.0';

    // 1. Ask Meta for the (5-minute) download URL of this media ID
    let meta;
    try {
        const metaRes = await fetch(`https://graph.facebook.com/${graphVersion}/${encodeURIComponent(msg.media_id)}`, {
            headers: { Authorization: `Bearer ${token}` },
            cache: 'no-store',
        });
        meta = await metaRes.json();
        if (!metaRes.ok || !meta?.url) {
            // Meta keeps media ~30 days; after that the ID is gone
            return jsonError(meta?.error?.message || 'Media is no longer available on WhatsApp', 404);
        }
    } catch (err) {
        return jsonError('Could not reach WhatsApp: ' + err.message, 502);
    }

    // 2. Download the file (Meta requires the same token on the download URL)
    let buffer;
    let upstreamType = null;
    try {
        const fileRes = await fetch(meta.url, {
            // Meta's media CDN can reject requests without a regular User-Agent
            headers: { Authorization: `Bearer ${token}`, 'User-Agent': 'Mozilla/5.0 (compatible; ZyroMediaProxy/1.0)' },
            cache: 'no-store',
        });
        if (!fileRes.ok) return jsonError(`WhatsApp media download failed (${fileRes.status})`, 502);
        upstreamType = fileRes.headers.get('content-type');
        buffer = Buffer.from(await fileRes.arrayBuffer());
    } catch (err) {
        return jsonError('Media download failed: ' + err.message, 502);
    }

    const contentType = meta.mime_type || msg.media_mime || upstreamType || 'application/octet-stream';
    const total = buffer.length;
    const headers = {
        'Content-Type': contentType,
        'Accept-Ranges': 'bytes',
        'Cache-Control': 'private, max-age=3600',
        'X-Content-Type-Options': 'nosniff',
    };
    if (msg.message_type === 'document') {
        const safeName = (msg.media_filename || 'document').replace(/["\\\r\n]/g, '_');
        headers['Content-Disposition'] = `attachment; filename="${safeName}"`;
    }

    // 3. Honour Range requests (seeking in audio/video players)
    const range = request.headers.get('range');
    const match = range && /^bytes=(\d*)-(\d*)$/.exec(range.trim());
    if (match && total > 0) {
        let start = match[1] === '' ? null : Number(match[1]);
        let end = match[2] === '' ? null : Number(match[2]);
        if (start === null) {
            // suffix range: last N bytes
            start = Math.max(0, total - (end || 0));
            end = total - 1;
        } else {
            end = end === null ? total - 1 : Math.min(end, total - 1);
        }
        if (start > end || start >= total) {
            return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${total}` } });
        }
        return new Response(buffer.subarray(start, end + 1), {
            status: 206,
            headers: {
                ...headers,
                'Content-Range': `bytes ${start}-${end}/${total}`,
                'Content-Length': String(end - start + 1),
            },
        });
    }

    return new Response(buffer, { status: 200, headers: { ...headers, 'Content-Length': String(total) } });
}

import { supabaseAdmin } from '@/lib/supabaseAdmin';
import { getMessengerConfig } from '@/lib/messenger/config';
import { createGraphClient } from '@/lib/messenger/graph';
import { verifySignature, verifyChallenge, processWebhookPayload } from '@/lib/messenger/webhook';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const fetchCache = 'force-no-store';
export const maxDuration = 30;

/**
 * Facebook Messenger webhook (Meta "Page" object).
 * Callback URL: https://www.zyroocloud.com/api/messenger/webhook
 * Separate from the WhatsApp webhook, which is untouched.
 */

// GET: Meta's verification handshake
export async function GET(request) {
    const { verifyToken } = getMessengerConfig();
    const challenge = verifyChallenge(new URL(request.url).searchParams, verifyToken);
    if (!challenge) return new Response('Forbidden', { status: 403 });
    return new Response(challenge, { status: 200, headers: { 'Content-Type': 'text/plain' } });
}

// POST: events
export async function POST(request) {
    const config = getMessengerConfig();
    if (!config.appSecret) {
        console.error('[Messenger webhook] META_APP_SECRET is not configured — refusing unverifiable events');
        return new Response('Server not configured', { status: 500 });
    }

    const rawBody = await request.text();
    if (!verifySignature(rawBody, request.headers.get('x-hub-signature-256'), config.appSecret)) {
        return new Response('Invalid signature', { status: 401 });
    }

    let payload;
    try {
        payload = JSON.parse(rawBody);
    } catch {
        return new Response('Bad payload', { status: 400 });
    }
    if (payload?.object !== 'page') {
        return new Response('EVENT_RECEIVED', { status: 200 });
    }
    if (!supabaseAdmin) {
        // 500 → Meta retries later, once the service key is configured
        console.error('[Messenger webhook] SUPABASE_SERVICE_ROLE_KEY missing');
        return new Response('Server not configured', { status: 500 });
    }

    try {
        const graph = createGraphClient({ version: config.graphVersion, appSecret: config.appSecret, timeoutMs: 3000 });
        const summary = await processWebhookPayload({ db: supabaseAdmin, graph, payload });
        if (summary.failed) console.warn('[Messenger webhook] events failed:', summary.failed);
    } catch (err) {
        // Failed events are stored with status 'failed'; Meta's retry re-processes them
        console.error('[Messenger webhook] processing error:', err.message);
        return new Response('Retry later', { status: 500 });
    }
    return new Response('EVENT_RECEIVED', { status: 200 });
}

import { supabaseAdmin } from '@/lib/supabaseAdmin';
import { getInstagramConfig } from '@/lib/instagram/config';
import { instagramGraph } from '@/lib/instagram/routeHelpers';
import { verifyChallenge } from '@/lib/messenger/webhook';
import { verifyInstagramSignature, processInstagramWebhook } from '@/lib/instagram/webhook';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const fetchCache = 'force-no-store';
export const maxDuration = 30;

/**
 * Instagram Direct webhook (Meta "instagram" object, Unified Login).
 * Callback URL: https://www.zyroocloud.com/api/instagram/webhook
 * Separate from the WhatsApp and Messenger webhooks, which are untouched.
 */

// GET: Meta's verification handshake
export async function GET(request) {
    const { verifyToken } = getInstagramConfig();
    const challenge = verifyChallenge(new URL(request.url).searchParams, verifyToken);
    if (!challenge) return new Response('Forbidden', { status: 403 });
    return new Response(challenge, { status: 200, headers: { 'Content-Type': 'text/plain' } });
}

// POST: events
export async function POST(request) {
    const config = getInstagramConfig();
    // Unified Login webhooks are signed with the Meta app secret
    const secrets = [config.appSecret].filter(Boolean);
    if (!secrets.length) {
        console.error('[Instagram webhook] META_APP_SECRET is not configured — refusing unverifiable events');
        return new Response('Server not configured', { status: 500 });
    }

    const rawBody = await request.text();
    if (!verifyInstagramSignature(rawBody, request.headers.get('x-hub-signature-256'), secrets)) {
        return new Response('Invalid signature', { status: 401 });
    }

    let payload;
    try {
        payload = JSON.parse(rawBody);
    } catch {
        return new Response('Bad payload', { status: 400 });
    }
    if (payload?.object !== 'instagram') {
        return new Response('EVENT_RECEIVED', { status: 200 });
    }
    if (!supabaseAdmin) {
        console.error('[Instagram webhook] SUPABASE_SERVICE_ROLE_KEY missing');
        return new Response('Server not configured', { status: 500 });
    }

    try {
        const summary = await processInstagramWebhook({ db: supabaseAdmin, graph: instagramGraph(config, { timeoutMs: 3000 }), payload });
        if (summary.failed) console.warn('[Instagram webhook] events failed:', summary.failed);
    } catch (err) {
        console.error('[Instagram webhook] processing error:', err.message);
        return new Response('Retry later', { status: 500 });
    }
    return new Response('EVENT_RECEIVED', { status: 200 });
}

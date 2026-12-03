import { messengerContext, json, errorResponse } from '@/lib/messenger/routeHelpers';
import { syncMerchantConversations } from '@/lib/messenger/sync';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const fetchCache = 'force-no-store';
export const maxDuration = 60;

// One sync per merchant every 15 s (per serverless instance) to stay well inside Graph rate limits
const lastSync = globalThis.__zyro_messenger_sync || (globalThis.__zyro_messenger_sync = new Map());

/** POST /api/messenger/sync → pull recent conversations of this merchant's Pages from Facebook */
export async function POST(request) {
    const ctx = messengerContext(request);
    if (ctx.error) return ctx.error;
    const prev = lastSync.get(ctx.userId) || 0;
    if (Date.now() - prev < 15000) {
        return json({ error: 'Sync just ran. Please wait a few seconds.', code: 'too_soon' }, 429);
    }
    lastSync.set(ctx.userId, Date.now());
    try {
        const results = await syncMerchantConversations({ db: ctx.db, graph: ctx.graph, userId: ctx.userId });
        return json({ success: results.some((r) => r.ok), results });
    } catch (err) {
        return errorResponse(err, 'Could not sync from Facebook');
    }
}

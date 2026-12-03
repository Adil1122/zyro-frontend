import { messengerContext, json, errorResponse } from '@/lib/messenger/routeHelpers';
import { listPagesForSession } from '@/lib/messenger/oauth';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const fetchCache = 'force-no-store';

/** GET /api/messenger/oauth/pages?state=… → Pages the merchant authorized (no tokens) */
export async function GET(request) {
    const ctx = messengerContext(request);
    if (ctx.error) return ctx.error;
    try {
        const state = new URL(request.url).searchParams.get('state');
        const result = await listPagesForSession({ db: ctx.db, graph: ctx.graph, userId: ctx.userId, state });
        return json(result);
    } catch (err) {
        return errorResponse(err, 'Could not load your Facebook Pages');
    }
}

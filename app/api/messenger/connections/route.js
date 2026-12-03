import { messengerContext, json, errorResponse, readJson } from '@/lib/messenger/routeHelpers';
import { listConnections, connectPages } from '@/lib/messenger/connections';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const fetchCache = 'force-no-store';

/** GET /api/messenger/connections → this merchant's Facebook Pages (no tokens) */
export async function GET(request) {
    const ctx = messengerContext(request, { needsMeta: false });
    if (ctx.error) return ctx.error;
    try {
        return json({ connections: await listConnections(ctx.db, ctx.userId) });
    } catch (err) {
        return errorResponse(err, 'Could not load Facebook connections');
    }
}

/** POST /api/messenger/connections { state, pageIds: [] } → connect the selected Pages */
export async function POST(request) {
    const ctx = messengerContext(request);
    if (ctx.error) return ctx.error;
    const { state, pageIds } = await readJson(request);
    try {
        const results = await connectPages({ db: ctx.db, graph: ctx.graph, config: ctx.config, userId: ctx.userId, state, pageIds });
        return json({ success: results.some((r) => r.ok), results });
    } catch (err) {
        return errorResponse(err, 'Could not connect the selected Pages');
    }
}

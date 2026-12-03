import { messengerContext, json, errorResponse } from '@/lib/messenger/routeHelpers';
import { verifyConnection } from '@/lib/messenger/connections';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const fetchCache = 'force-no-store';

/** POST /api/messenger/connections/:id/verify → re-check token, permissions and webhook subscription */
export async function POST(request, { params }) {
    const ctx = messengerContext(request);
    if (ctx.error) return ctx.error;
    try {
        const connection = await verifyConnection({ db: ctx.db, graph: ctx.graph, config: ctx.config, userId: ctx.userId, connectionId: params?.id });
        return json({ success: connection.status === 'connected', connection });
    } catch (err) {
        return errorResponse(err, 'Could not verify the Page');
    }
}

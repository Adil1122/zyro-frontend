import { messengerContext, json, errorResponse } from '@/lib/messenger/routeHelpers';
import { disconnectConnection } from '@/lib/messenger/connections';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const fetchCache = 'force-no-store';

/** DELETE /api/messenger/connections/:id → disconnect (history is kept) */
export async function DELETE(request, { params }) {
    const ctx = messengerContext(request, { needsMeta: false });
    if (ctx.error) return ctx.error;
    try {
        const connection = await disconnectConnection({ db: ctx.db, graph: ctx.graph, userId: ctx.userId, connectionId: params?.id });
        return json({ success: true, connection });
    } catch (err) {
        return errorResponse(err, 'Could not disconnect the Page');
    }
}

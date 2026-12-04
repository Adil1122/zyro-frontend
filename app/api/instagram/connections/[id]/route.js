import { instagramContext, json, errorResponse } from '@/lib/instagram/routeHelpers';
import { disconnectConnection } from '@/lib/instagram/connections';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const fetchCache = 'force-no-store';

/** DELETE /api/instagram/connections/:id → disconnect (history is kept) */
export async function DELETE(request, { params }) {
    const ctx = instagramContext(request, { needsMeta: false });
    if (ctx.error) return ctx.error;
    try {
        const connection = await disconnectConnection({ db: ctx.db, graph: ctx.graph, userId: ctx.userId, connectionId: params?.id });
        return json({ success: true, connection });
    } catch (err) {
        return errorResponse(err, 'Could not disconnect the Instagram account');
    }
}

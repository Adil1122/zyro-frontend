import { instagramContext, json, errorResponse } from '@/lib/instagram/routeHelpers';
import { listConnections } from '@/lib/instagram/connections';
import { getInstagramConfig, missingConfig } from '@/lib/instagram/config';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const fetchCache = 'force-no-store';

/** GET /api/instagram/connections → this merchant's Instagram accounts (no tokens) */
export async function GET(request) {
    const ctx = instagramContext(request, { needsMeta: false });
    if (ctx.error) return ctx.error;
    try {
        const configured = missingConfig(getInstagramConfig()).length === 0;
        return json({ connections: await listConnections(ctx.db, ctx.userId), configured });
    } catch (err) {
        return errorResponse(err, 'Could not load Instagram connections');
    }
}

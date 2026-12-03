import { messengerContext, json, errorResponse } from '@/lib/messenger/routeHelpers';
import { listTeam } from '@/lib/messenger/inbox';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const fetchCache = 'force-no-store';

/** GET /api/messenger/team → this merchant's team members (for conversation assignment) */
export async function GET(request) {
    const ctx = messengerContext(request, { needsMeta: false });
    if (ctx.error) return ctx.error;
    try {
        return json({ members: await listTeam(ctx.db, ctx.userId) });
    } catch (err) {
        return errorResponse(err, 'Could not load team members');
    }
}

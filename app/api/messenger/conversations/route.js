import { messengerContext, json, errorResponse } from '@/lib/messenger/routeHelpers';
import { listConversations } from '@/lib/messenger/inbox';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const fetchCache = 'force-no-store';

/** GET /api/messenger/conversations?status=open|pending|resolved&q=search */
export async function GET(request) {
    const ctx = messengerContext(request, { needsMeta: false });
    if (ctx.error) return ctx.error;
    try {
        const sp = new URL(request.url).searchParams;
        const conversations = await listConversations(ctx.db, ctx.userId, { status: sp.get('status'), q: sp.get('q') || '' });
        return json({ conversations });
    } catch (err) {
        return errorResponse(err, 'Could not load Messenger conversations');
    }
}

import { messengerContext, json, errorResponse, readJson } from '@/lib/messenger/routeHelpers';
import { getConversationDetail, updateConversation } from '@/lib/messenger/inbox';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const fetchCache = 'force-no-store';

/** GET /api/messenger/conversations/:id → conversation + messages + internal notes */
export async function GET(request, { params }) {
    const ctx = messengerContext(request, { needsMeta: false });
    if (ctx.error) return ctx.error;
    try {
        return json(await getConversationDetail(ctx.db, ctx.userId, params?.id));
    } catch (err) {
        return errorResponse(err, 'Could not load the conversation');
    }
}

/** PATCH /api/messenger/conversations/:id { status?, assignedTo?, read? } */
export async function PATCH(request, { params }) {
    const ctx = messengerContext(request, { needsMeta: false });
    if (ctx.error) return ctx.error;
    try {
        const body = await readJson(request);
        const conversation = await updateConversation(ctx.db, ctx.userId, params?.id, {
            status: body.status,
            assignedTo: body.assignedTo,
            read: body.read,
        });
        return json({ conversation });
    } catch (err) {
        return errorResponse(err, 'Could not update the conversation');
    }
}

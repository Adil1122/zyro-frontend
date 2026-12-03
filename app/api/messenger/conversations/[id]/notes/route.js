import { messengerContext, json, errorResponse, readJson } from '@/lib/messenger/routeHelpers';
import { addNote } from '@/lib/messenger/inbox';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const fetchCache = 'force-no-store';

/** POST /api/messenger/conversations/:id/notes { body } → internal note (never sent to the customer) */
export async function POST(request, { params }) {
    const ctx = messengerContext(request, { needsMeta: false });
    if (ctx.error) return ctx.error;
    try {
        const { body } = await readJson(request);
        return json({ note: await addNote(ctx.db, ctx.userId, params?.id, body) });
    } catch (err) {
        return errorResponse(err, 'Could not save the note');
    }
}

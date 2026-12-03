import { messengerContext, json, errorResponse, readJson } from '@/lib/messenger/routeHelpers';
import { sendMessengerMessage } from '@/lib/messenger/send';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const fetchCache = 'force-no-store';
export const maxDuration = 60;

// Vercel rejects request bodies above ~4.5 MB, so uploads through Zyro are capped below that
const MAX_UPLOAD_BYTES = 4 * 1024 * 1024;

/**
 * POST /api/messenger/conversations/:id/messages
 *   JSON      { clientMessageId, text }
 *   multipart clientMessageId, file
 */
export async function POST(request, { params }) {
    const ctx = messengerContext(request);
    if (ctx.error) return ctx.error;

    try {
        let clientMessageId;
        let text;
        let file;
        const type = request.headers.get('content-type') || '';
        if (type.startsWith('multipart/form-data')) {
            const declared = Number(request.headers.get('content-length') || 0);
            if (declared > MAX_UPLOAD_BYTES + 64 * 1024) {
                return json({ error: 'Attachments sent from Zyro can be at most 4 MB', code: 'file_too_large' }, 413);
            }
            const form = await request.formData();
            clientMessageId = String(form.get('clientMessageId') || '');
            const f = form.get('file');
            if (f && typeof f === 'object' && 'arrayBuffer' in f) {
                if (f.size > MAX_UPLOAD_BYTES) return json({ error: 'Attachments sent from Zyro can be at most 4 MB', code: 'file_too_large' }, 413);
                file = { bytes: Buffer.from(await f.arrayBuffer()), name: (f.name || 'file').slice(0, 200), mime: f.type || 'application/octet-stream' };
            }
        } else {
            const body = await readJson(request);
            clientMessageId = body.clientMessageId;
            text = body.text;
        }

        const result = await sendMessengerMessage({
            db: ctx.db, graph: ctx.graph, userId: ctx.userId,
            conversationId: params?.id, clientMessageId, text, file,
        });
        return json(result);
    } catch (err) {
        return errorResponse(err, 'Could not send the message');
    }
}

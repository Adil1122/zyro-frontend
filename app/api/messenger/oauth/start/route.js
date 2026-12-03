import { messengerContext, json, errorResponse, readJson } from '@/lib/messenger/routeHelpers';
import { startOAuth } from '@/lib/messenger/oauth';
import { audit } from '@/lib/messenger/connections';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const fetchCache = 'force-no-store';

/** POST /api/messenger/oauth/start { rerequest?: boolean } → { url, state } */
export async function POST(request) {
    const ctx = messengerContext(request);
    if (ctx.error) return ctx.error;
    try {
        const body = await readJson(request);
        const { url, state } = await startOAuth({ db: ctx.db, userId: ctx.userId, config: ctx.config, rerequest: Boolean(body.rerequest) });
        await audit(ctx.db, { merchantId: ctx.userId, actorUserId: ctx.userId, action: 'oauth.started' });
        return json({ url, state });
    } catch (err) {
        return errorResponse(err, 'Could not start the Facebook connection');
    }
}

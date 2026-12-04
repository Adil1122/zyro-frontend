import { instagramContext, json, errorResponse, readJson } from '@/lib/instagram/routeHelpers';
import { startInstagramOAuth } from '@/lib/instagram/oauth';
import { audit } from '@/lib/instagram/connections';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const fetchCache = 'force-no-store';

/** POST /api/instagram/oauth/start { forceReauth?: boolean } → { url, state } */
export async function POST(request) {
    const ctx = instagramContext(request);
    if (ctx.error) return ctx.error;
    try {
        const body = await readJson(request);
        const { url, state } = await startInstagramOAuth({ db: ctx.db, userId: ctx.userId, config: ctx.config, forceReauth: Boolean(body.forceReauth) });
        await audit(ctx.db, { merchantId: ctx.userId, actorUserId: ctx.userId, action: 'oauth.started', targetType: null });
        return json({ url, state });
    } catch (err) {
        return errorResponse(err, 'Could not start the Instagram connection');
    }
}

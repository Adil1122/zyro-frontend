import { messengerContext, json, errorResponse, readJson } from '@/lib/messenger/routeHelpers';
import { exchangeOAuthCode } from '@/lib/messenger/oauth';
import { audit } from '@/lib/messenger/connections';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const fetchCache = 'force-no-store';

/**
 * POST /api/messenger/oauth/exchange { code, state }
 * Called by /messenger-callback. Validates state, exchanges the code, checks permissions.
 * Returns permission info only — no tokens.
 */
export async function POST(request) {
    const ctx = messengerContext(request);
    if (ctx.error) return ctx.error;
    const { code, state } = await readJson(request);
    try {
        const result = await exchangeOAuthCode({ db: ctx.db, graph: ctx.graph, config: ctx.config, userId: ctx.userId, code, state });
        await audit(ctx.db, { merchantId: ctx.userId, actorUserId: ctx.userId, action: 'oauth.authorized', details: { declined: result.declined } });
        return json({ success: true, granted: result.granted, declined: result.declined });
    } catch (err) {
        await audit(ctx.db, { merchantId: ctx.userId, actorUserId: ctx.userId, action: 'oauth.failed', details: { code: err.code || null } });
        return errorResponse(err, 'Could not complete the Facebook authorization');
    }
}

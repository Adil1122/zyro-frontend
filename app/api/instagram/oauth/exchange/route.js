import { instagramContext, json, errorResponse, readJson } from '@/lib/instagram/routeHelpers';
import { exchangeInstagramCode } from '@/lib/instagram/oauth';
import { connectInstagramAccounts, audit } from '@/lib/instagram/connections';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const fetchCache = 'force-no-store';
export const maxDuration = 30;

/**
 * POST /api/instagram/oauth/exchange { code, state }
 * Called by /instagram-callback. Validates state → token exchange → permission check → shared Instagram accounts
 * → webhook subscription → verification per account. Never returns tokens.
 */
export async function POST(request) {
    const ctx = instagramContext(request);
    if (ctx.error) return ctx.error;
    const { code, state } = await readJson(request);
    try {
        const { session, tokens, accounts } = await exchangeInstagramCode({ db: ctx.db, graph: ctx.graph, config: ctx.config, userId: ctx.userId, code, state });
        const results = await connectInstagramAccounts({ db: ctx.db, graph: ctx.graph, config: ctx.config, userId: ctx.userId, session, tokens, accounts });
        // Public result rows only — no tokens
        return json({ success: results.some((r) => r.ok), results: results.map(({ accountId, username, ok, error }) => ({ accountId, username, ok, error })) });
    } catch (err) {
        await audit(ctx.db, { merchantId: ctx.userId, actorUserId: ctx.userId, action: 'oauth.failed', targetType: null, details: { code: err.code || null } });
        return errorResponse(err, 'Could not complete the Instagram connection');
    }
}

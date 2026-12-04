import { supabaseAdmin } from '@/lib/supabaseAdmin';
import { getSessionUserId, isSessionConfigured } from '@/lib/serverSession';
import { getInstagramConfig, missingConfig, ENV_NAMES, INSTAGRAM_GRAPH_BASE } from '@/lib/instagram/config';
import { createGraphClient } from '@/lib/messenger/graph';
import { isTokenCryptoConfigured } from '@/lib/messenger/tokenCrypto';
import { json, errorResponse as baseErrorResponse, readJson } from '@/lib/messenger/routeHelpers';

export { json, readJson };

export function instagramGraph(config, opts = {}) {
    // Instagram Login tokens are used without appsecret_proof (not part of the Instagram Login API)
    return createGraphClient({ version: config.graphVersion, baseUrl: INSTAGRAM_GRAPH_BASE, ...opts });
}

/**
 * Common context for merchant-facing Instagram routes.
 * The merchant comes ONLY from the signed session cookie — x-user-id is ignored.
 */
export function instagramContext(request, { needsMeta = true } = {}) {
    if (!isSessionConfigured()) {
        return { error: json({ error: 'Server session is not configured (ZYRO_SESSION_SECRET).', code: 'server_config' }, 500) };
    }
    const userId = getSessionUserId(request);
    if (!userId) {
        return { error: json({ error: 'Your session has expired. Please sign out and sign in again to use Instagram.', code: 'session_required' }, 401) };
    }
    if (!supabaseAdmin) {
        return { error: json({ error: 'Server database access is not configured (SUPABASE_SERVICE_ROLE_KEY).', code: 'server_config' }, 500) };
    }
    const config = getInstagramConfig();
    if (needsMeta) {
        const names = missingConfig(config).map((k) => ENV_NAMES[k]);
        if (!isTokenCryptoConfigured()) names.push('SOCIAL_TOKEN_ENCRYPTION_KEY');
        if (names.length) {
            return { error: json({ error: `Instagram is not configured on the server: ${names.join(', ')}`, code: 'server_config' }, 500) };
        }
    }
    return { userId, db: supabaseAdmin, config, graph: instagramGraph(config) };
}

export function errorResponse(err, fallback = 'Something went wrong') {
    return baseErrorResponse(err, fallback);
}

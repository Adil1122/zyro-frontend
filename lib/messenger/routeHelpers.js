import { NextResponse } from 'next/server';
import { supabaseAdmin } from '@/lib/supabaseAdmin';
import { getSessionUserId, isSessionConfigured } from '@/lib/serverSession';
import { getMessengerConfig, missingConfig } from '@/lib/messenger/config';
import { createGraphClient } from '@/lib/messenger/graph';
import { isTokenCryptoConfigured } from '@/lib/messenger/tokenCrypto';
import { MessengerFlowError } from '@/lib/messenger/oauth';

const NO_STORE = { 'Cache-Control': 'no-store' };

export function json(body, status = 200) {
    return NextResponse.json(body, { status, headers: NO_STORE });
}

/**
 * Common context for merchant-facing Messenger routes.
 * Returns { error: Response } or { userId, db, config, graph }.
 * The merchant comes ONLY from the signed session cookie — x-user-id is ignored here.
 */
export function messengerContext(request, { needsMeta = true } = {}) {
    if (!isSessionConfigured()) {
        return { error: json({ error: 'Server session is not configured (ZYRO_SESSION_SECRET).', code: 'server_config' }, 500) };
    }
    const userId = getSessionUserId(request);
    if (!userId) {
        return { error: json({ error: 'Your session has expired. Please sign out and sign in again to use Facebook Messenger.', code: 'session_required' }, 401) };
    }
    if (!supabaseAdmin) {
        return { error: json({ error: 'Server database access is not configured (SUPABASE_SERVICE_ROLE_KEY).', code: 'server_config' }, 500) };
    }
    const config = getMessengerConfig();
    if (needsMeta) {
        const missing = missingConfig(config);
        if (missing.length || !isTokenCryptoConfigured()) {
            const names = missing.map((k) => (k === 'appId' ? 'NEXT_PUBLIC_META_APP_ID' : 'META_APP_SECRET'));
            if (!isTokenCryptoConfigured()) names.push('SOCIAL_TOKEN_ENCRYPTION_KEY');
            return { error: json({ error: `Facebook Messenger is not configured on the server: ${names.join(', ')}`, code: 'server_config' }, 500) };
        }
    }
    const graph = createGraphClient({ version: config.graphVersion, appSecret: config.appSecret });
    return { userId, db: supabaseAdmin, config, graph };
}

export function errorResponse(err, fallback = 'Something went wrong') {
    if (err instanceof MessengerFlowError) {
        return json({ error: err.message, code: err.code, details: err.details || undefined }, err.status);
    }
    console.error('[Messenger]', err?.message || err);
    return json({ error: fallback }, 500);
}

export async function readJson(request) {
    try { return await request.json(); } catch { return {}; }
}

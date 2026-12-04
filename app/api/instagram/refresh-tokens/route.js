import { NextResponse } from 'next/server';
import { supabaseAdmin } from '@/lib/supabaseAdmin';
import { getInstagramConfig } from '@/lib/instagram/config';
import { instagramGraph } from '@/lib/instagram/routeHelpers';
import { refreshDueTokens } from '@/lib/instagram/connections';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const fetchCache = 'force-no-store';
export const maxDuration = 60;

/**
 * GET /api/instagram/refresh-tokens — daily Vercel cron.
 * Refreshes long-lived Instagram tokens that are ≥24 h old and expire within 20 days,
 * and marks expired ones token_invalid so the dashboard shows "Reconnect".
 */
export async function GET(request) {
    const secret = process.env.CRON_SECRET;
    if (!secret || request.headers.get('authorization') !== `Bearer ${secret}`) {
        return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }
    if (!supabaseAdmin) return NextResponse.json({ error: 'Server not configured' }, { status: 500 });
    try {
        const summary = await refreshDueTokens({ db: supabaseAdmin, graph: instagramGraph(getInstagramConfig()) });
        return NextResponse.json({ success: true, ...summary });
    } catch (err) {
        console.error('[Instagram token refresh]', err.message);
        return NextResponse.json({ error: 'Refresh failed' }, { status: 500 });
    }
}

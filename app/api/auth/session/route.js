import { NextResponse } from 'next/server';
import { supabase } from '@/lib/supabase';
import {
    createSessionToken, buildSessionCookie, buildClearedSessionCookie,
    getSessionUserId, isSessionConfigured,
} from '@/lib/serverSession';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const fetchCache = 'force-no-store';

// Best-effort brute-force brake (per serverless instance)
const attempts = globalThis.__zyro_session_attempts || (globalThis.__zyro_session_attempts = new Map());
const WINDOW_MS = 10 * 60 * 1000;
const MAX_ATTEMPTS = 10;

function tooManyAttempts(key) {
    const now = Date.now();
    const rec = attempts.get(key);
    if (!rec || now - rec.start > WINDOW_MS) {
        attempts.set(key, { start: now, count: 1 });
        return false;
    }
    rec.count += 1;
    return rec.count > MAX_ATTEMPTS;
}

/**
 * POST /api/auth/session  { email, password }
 * Re-checks the password on the server (check_user_login RPC) and issues the signed
 * httpOnly session cookie used by tenant-isolated routes (Facebook Messenger).
 */
export async function POST(request) {
    if (!isSessionConfigured()) {
        return NextResponse.json({ error: 'Server session is not configured (ZYRO_SESSION_SECRET missing)' }, { status: 500 });
    }

    let body;
    try { body = await request.json(); } catch { body = {}; }
    const email = String(body.email || '').trim();
    const password = String(body.password || '');
    if (!email || !password) {
        return NextResponse.json({ error: 'Email and password are required' }, { status: 400 });
    }

    const ip = (request.headers.get('x-forwarded-for') || '').split(',')[0].trim() || 'unknown';
    if (tooManyAttempts(`${ip}|${email.toLowerCase()}`)) {
        return NextResponse.json({ error: 'Too many attempts. Try again in a few minutes.' }, { status: 429 });
    }

    const { data, error } = await supabase.rpc('check_user_login', { p_email: email, p_password: password });
    if (error) {
        return NextResponse.json({ error: 'Could not verify credentials' }, { status: 502 });
    }
    const user = Array.isArray(data) ? data[0] : data;
    if (!user?.id) {
        return NextResponse.json({ error: 'Invalid email or password' }, { status: 401 });
    }

    const res = NextResponse.json({ authenticated: true, userId: user.id });
    res.headers.append('Set-Cookie', buildSessionCookie(createSessionToken(user.id)));
    return res;
}

/** GET /api/auth/session → whether the browser holds a valid server session */
export async function GET(request) {
    const userId = getSessionUserId(request);
    return NextResponse.json(
        { authenticated: Boolean(userId), userId: userId || null, configured: isSessionConfigured() },
        { headers: { 'Cache-Control': 'no-store' } },
    );
}

/** DELETE /api/auth/session → logout */
export async function DELETE() {
    const res = NextResponse.json({ authenticated: false });
    res.headers.append('Set-Cookie', buildClearedSessionCookie());
    return res;
}

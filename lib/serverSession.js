import crypto from 'node:crypto';

/**
 * Server-verified merchant session.
 *
 * Zyro's login stores the user in localStorage and most API routes trust a client-sent
 * `x-user-id` header. Routes that need real tenant isolation (Facebook Messenger) instead
 * require this HMAC-signed, httpOnly cookie, issued by POST /api/auth/session only after the
 * server itself has checked the merchant's password.
 *
 * Token format: base64url(JSON {uid, iat, exp}) + "." + base64url(HMAC-SHA256)
 * Relative imports only — this module is unit-tested with node:test.
 */

export const SESSION_COOKIE = 'zyro_session';
export const SESSION_TTL_SECONDS = 30 * 24 * 60 * 60; // 30 days

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function getSecret(secretOverride) {
    const secret = secretOverride ?? process.env.ZYRO_SESSION_SECRET;
    if (!secret || secret.length < 32) {
        throw new Error('ZYRO_SESSION_SECRET is not configured (min 32 characters)');
    }
    return secret;
}

function b64url(input) {
    return Buffer.from(input).toString('base64url');
}

function sign(payloadB64, secret) {
    return crypto.createHmac('sha256', secret).update(payloadB64).digest('base64url');
}

export function isSessionConfigured() {
    const s = process.env.ZYRO_SESSION_SECRET;
    return Boolean(s && s.length >= 32);
}

export function createSessionToken(userId, { ttlSeconds = SESSION_TTL_SECONDS, now = Date.now(), secret } = {}) {
    if (!UUID_RE.test(userId || '')) throw new Error('Invalid user id for session');
    const iat = Math.floor(now / 1000);
    const payload = b64url(JSON.stringify({ uid: userId, iat, exp: iat + ttlSeconds }));
    return `${payload}.${sign(payload, getSecret(secret))}`;
}

/** Returns { uid, iat, exp } for a valid, unexpired token, otherwise null. Never throws on bad input. */
export function verifySessionToken(token, { now = Date.now(), secret } = {}) {
    if (!token || typeof token !== 'string') return null;
    const parts = token.split('.');
    if (parts.length !== 2) return null;
    const [payload, mac] = parts;
    let key;
    try { key = getSecret(secret); } catch { return null; }

    const expected = Buffer.from(sign(payload, key));
    const given = Buffer.from(mac);
    if (expected.length !== given.length || !crypto.timingSafeEqual(expected, given)) return null;

    let data;
    try { data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')); } catch { return null; }
    if (!data || !UUID_RE.test(data.uid || '') || typeof data.exp !== 'number') return null;
    if (data.exp <= Math.floor(now / 1000)) return null;
    return data;
}

export function readCookie(cookieHeader, name) {
    if (!cookieHeader) return null;
    for (const part of cookieHeader.split(';')) {
        const idx = part.indexOf('=');
        if (idx === -1) continue;
        if (part.slice(0, idx).trim() === name) {
            try { return decodeURIComponent(part.slice(idx + 1).trim()); } catch { return null; }
        }
    }
    return null;
}

/** Merchant id from the signed session cookie of a Request, or null. */
export function getSessionUserId(request, opts) {
    const token = readCookie(request.headers.get('cookie'), SESSION_COOKIE);
    return verifySessionToken(token, opts)?.uid || null;
}

export function buildSessionCookie(token, { maxAge = SESSION_TTL_SECONDS, secure = process.env.NODE_ENV === 'production' } = {}) {
    return [
        `${SESSION_COOKIE}=${encodeURIComponent(token)}`,
        'Path=/',
        'HttpOnly',
        'SameSite=Lax',
        `Max-Age=${maxAge}`,
        secure ? 'Secure' : null,
    ].filter(Boolean).join('; ');
}

export function buildClearedSessionCookie({ secure = process.env.NODE_ENV === 'production' } = {}) {
    return [`${SESSION_COOKIE}=`, 'Path=/', 'HttpOnly', 'SameSite=Lax', 'Max-Age=0', secure ? 'Secure' : null]
        .filter(Boolean).join('; ');
}

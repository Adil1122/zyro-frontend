import { test } from 'node:test';
import assert from 'node:assert/strict';
import '../helpers/setup.mjs';

const { encryptAccessToken, decryptAccessToken } = await import('../../lib/messenger/tokenCrypto.js');
const session = await import('../../lib/serverSession.js');
const { verifySignature, verifyChallenge, parseSignedRequest } = await import('../../lib/messenger/webhook.js');
const crypto = await import('node:crypto');

// ── 6. Token encryption / decryption ─────────────────────────────────────────
test('token encryption round-trips and never stores plaintext', () => {
    const enc = encryptAccessToken('EAAG-page-token');
    assert.match(enc, /^enc:v1:/);
    assert.ok(!enc.includes('EAAG'));
    assert.equal(decryptAccessToken(enc), 'EAAG-page-token');
    assert.notEqual(encryptAccessToken('same'), encryptAccessToken('same'), 'random IV per encryption');
});

test('tampered ciphertext, wrong key and plaintext are rejected', () => {
    const enc = encryptAccessToken('secret-token');
    const parts = enc.split(':');
    parts[4] = parts[4].slice(0, -2) + (parts[4].endsWith('00') ? '11' : '00');
    assert.throws(() => decryptAccessToken(parts.join(':')));
    assert.throws(() => decryptAccessToken(enc, 'a-completely-different-key-0123456789-xyz'));
    assert.throws(() => decryptAccessToken('EAAG-plaintext-token'));
});

test('encryption refuses a missing or short key', () => {
    assert.throws(() => encryptAccessToken('x', 'short'));
});

// ── Server session (tenant identity) ─────────────────────────────────────────
test('session token: valid, tampered, expired, wrong secret', () => {
    const uid = '11111111-1111-4111-8111-111111111111';
    const tok = session.createSessionToken(uid);
    assert.equal(session.verifySessionToken(tok).uid, uid);
    const [p, mac] = tok.split('.');
    const forged = Buffer.from(JSON.stringify({ uid: '22222222-2222-4222-8222-222222222222', iat: 1, exp: 9999999999 })).toString('base64url');
    assert.equal(session.verifySessionToken(`${forged}.${mac}`), null, 'cannot swap the merchant id');
    assert.equal(session.verifySessionToken(`${p}.${mac}x`), null);
    assert.equal(session.verifySessionToken(tok, { now: Date.now() + 31 * 24 * 3600 * 1000 }), null, 'expires after 30 days');
    assert.equal(session.verifySessionToken(tok, { secret: 'another-secret-0123456789-0123456789-xx' }), null);
});

test('session is read from the cookie only', () => {
    const uid = '11111111-1111-4111-8111-111111111111';
    const tok = session.createSessionToken(uid);
    const req = (headers) => ({ headers: new Map(Object.entries(headers)) });
    assert.equal(session.getSessionUserId(req({ cookie: `a=1; zyro_session=${encodeURIComponent(tok)}` })), uid);
    assert.equal(session.getSessionUserId(req({ 'x-user-id': uid })), null, 'x-user-id header is ignored');
    const cookie = session.buildSessionCookie(tok, { secure: true });
    assert.match(cookie, /HttpOnly/);
    assert.match(cookie, /SameSite=Lax/);
    assert.match(cookie, /Secure/);
});

// ── 7. Webhook verification (GET handshake) ──────────────────────────────────
test('webhook challenge only with the right verify token', () => {
    const q = (o) => new URLSearchParams(o);
    assert.equal(verifyChallenge(q({ 'hub.mode': 'subscribe', 'hub.verify_token': 'verify-me', 'hub.challenge': '42' }), 'verify-me'), '42');
    assert.equal(verifyChallenge(q({ 'hub.mode': 'subscribe', 'hub.verify_token': 'nope', 'hub.challenge': '42' }), 'verify-me'), null);
    assert.equal(verifyChallenge(q({ 'hub.mode': 'subscribe', 'hub.verify_token': '', 'hub.challenge': '42' }), ''), null, 'unset token never verifies');
    assert.equal(verifyChallenge(q({ 'hub.mode': 'unsubscribe', 'hub.verify_token': 'verify-me', 'hub.challenge': '42' }), 'verify-me'), null);
});

// ── 8. Webhook signature validation ──────────────────────────────────────────
test('X-Hub-Signature-256 is verified against the raw body', () => {
    const body = '{"object":"page","entry":[]}';
    const good = 'sha256=' + crypto.createHmac('sha256', 'app-secret').update(body).digest('hex');
    assert.equal(verifySignature(body, good, 'app-secret'), true);
    assert.equal(verifySignature(body + ' ', good, 'app-secret'), false, 'body changed');
    assert.equal(verifySignature(body, good, 'other-secret'), false);
    assert.equal(verifySignature(body, good.replace('sha256=', 'sha1='), 'app-secret'), false);
    assert.equal(verifySignature(body, null, 'app-secret'), false);
    assert.equal(verifySignature(body, good, ''), false, 'no secret → reject');
});

test('deauthorize signed_request is verified', () => {
    const payload = Buffer.from(JSON.stringify({ algorithm: 'HMAC-SHA256', user_id: 'fbuser-1' })).toString('base64url');
    const sig = crypto.createHmac('sha256', 'app-secret').update(payload).digest('base64url');
    assert.equal(parseSignedRequest(`${sig}.${payload}`, 'app-secret').user_id, 'fbuser-1');
    assert.equal(parseSignedRequest(`${sig}.${payload}`, 'wrong'), null);
    assert.equal(parseSignedRequest('garbage', 'app-secret'), null);
});

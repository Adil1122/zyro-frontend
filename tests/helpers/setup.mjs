import crypto from 'node:crypto';
import { createFakeDb } from './fakeSupabase.mjs';
import { createMetaMock, APP_ID } from './mockMeta.mjs';

// Test-only secrets (never real)
process.env.SOCIAL_TOKEN_ENCRYPTION_KEY = 'test-encryption-key-0123456789-abcdefghijklmnop';
process.env.ZYRO_SESSION_SECRET = 'test-session-secret-0123456789-abcdefghijklmnop';

const { createGraphClient } = await import('../../lib/messenger/graph.js');
const { startOAuth, exchangeOAuthCode } = await import('../../lib/messenger/oauth.js');
const { connectPages } = await import('../../lib/messenger/connections.js');

export const APP_SECRET = 'test-app-secret';
export const MERCHANT_A = '11111111-1111-4111-8111-111111111111';
export const MERCHANT_B = '22222222-2222-4222-8222-222222222222';

export const config = {
    appId: APP_ID,
    appSecret: APP_SECRET,
    configId: '',
    graphVersion: 'v26.0',
    redirectUri: 'https://zyroocloud.com/messenger-callback',
    verifyToken: 'verify-me',
};

export function makeEnv(metaOpts) {
    const db = createFakeDb();
    const meta = createMetaMock(metaOpts);
    const graph = createGraphClient({ version: 'v26.0', appSecret: APP_SECRET, fetchImpl: meta.fetch });
    return { db, meta, graph };
}

/** Full OAuth → Page selection flow; returns per-page results */
export async function connectFlow(env, userId, pageIds) {
    const { state } = await startOAuth({ db: env.db, userId, config });
    await exchangeOAuthCode({ db: env.db, graph: env.graph, config, userId, code: 'good-code', state });
    return { state, results: await connectPages({ db: env.db, graph: env.graph, config, userId, state, pageIds }) };
}

export function sign(body, secret = APP_SECRET) {
    return 'sha256=' + crypto.createHmac('sha256', secret).update(body).digest('hex');
}

export function messageEvent(pageId, psid, mid, extra = {}, ts = Date.now()) {
    return { sender: { id: psid }, recipient: { id: pageId }, timestamp: ts, message: { mid, text: 'hello', ...extra } };
}

export function payload(pageId, events) {
    return { object: 'page', entry: [{ id: pageId, time: Date.now(), messaging: events }] };
}

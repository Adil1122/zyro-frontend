import crypto from 'node:crypto';
import { createFakeDb } from './fakeSupabase.mjs';
import { createInstagramMock, META_APP_ID } from './mockInstagram.mjs';

// Test-only secrets (never real)
process.env.SOCIAL_TOKEN_ENCRYPTION_KEY = 'test-encryption-key-0123456789-abcdefghijklmnop';
process.env.ZYRO_SESSION_SECRET = 'test-session-secret-0123456789-abcdefghijklmnop';

const { createGraphClient } = await import('../../lib/messenger/graph.js');
const { startInstagramOAuth, exchangeInstagramCode } = await import('../../lib/instagram/oauth.js');
const { connectInstagramAccounts } = await import('../../lib/instagram/connections.js');

export const META_APP_SECRET = 'test-meta-app-secret';
export const MERCHANT_A = '11111111-1111-4111-8111-111111111111';
export const MERCHANT_B = '22222222-2222-4222-8222-222222222222';

export const igConfig = {
    appId: META_APP_ID,
    appSecret: META_APP_SECRET,
    configId: '1040278095130717',
    graphVersion: 'v27.0',
    redirectUri: 'https://zyroocloud.com/instagram-callback',
    verifyToken: 'ig-verify-me',
    appUrl: 'https://zyroocloud.com',
};

export function makeIgEnv(opts) {
    const db = createFakeDb();
    const meta = createInstagramMock(opts);
    const graph = createGraphClient({ version: 'v27.0', appSecret: META_APP_SECRET, fetchImpl: meta.fetch });
    return { db, meta, graph };
}

/** Full start → callback exchange → connect flow; returns per-account results */
export async function connectIgFlow(env, userId, { code = 'good-code', now } = {}) {
    const { state } = await startInstagramOAuth({ db: env.db, userId, config: igConfig, now });
    const result = await exchangeInstagramCode({ db: env.db, graph: env.graph, config: igConfig, userId, code, state, now });
    const results = await connectInstagramAccounts({ db: env.db, graph: env.graph, config: igConfig, userId, ...result, now });
    return { state, results, connection: results.find((r) => r.ok)?.connection || null };
}

export function igSign(body, secret = META_APP_SECRET) {
    return 'sha256=' + crypto.createHmac('sha256', secret).update(body).digest('hex');
}

export function igPayload(accountId, events) {
    return { object: 'instagram', entry: [{ id: accountId, time: Date.now(), messaging: events }] };
}

export function igMessage(accountId, igsid, mid, extra = {}, ts = Date.now()) {
    return { sender: { id: igsid }, recipient: { id: accountId }, timestamp: ts, message: { mid, text: 'hi', ...extra } };
}

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeIgEnv, igConfig, connectIgFlow, MERCHANT_A, MERCHANT_B } from '../helpers/igSetup.mjs';
import { IG_ACCOUNT_ID, IG_SCOPED_USER_ID } from '../helpers/mockInstagram.mjs';

const { startInstagramOAuth, exchangeInstagramCode, buildAuthorizeUrl, cleanCode, parseShortTokenResponse } = await import('../../lib/instagram/oauth.js');
const { hashState } = await import('../../lib/messenger/oauth.js');
const {
    listConnections, verifyConnection, disconnectConnection, needsRefresh, refreshDueTokens,
    handleInstagramDeauthorize, handleInstagramDataDeletion,
} = await import('../../lib/instagram/connections.js');
const { decryptAccessToken } = await import('../../lib/messenger/tokenCrypto.js');

const DAY = 86400000;

test('IG start: Instagram authorize URL with Business Login scopes; only the state hash is stored', async () => {
    const { db } = makeIgEnv();
    const { url, state } = await startInstagramOAuth({ db, userId: MERCHANT_A, config: igConfig });
    const u = new URL(url);
    assert.equal(u.origin + u.pathname, 'https://www.instagram.com/oauth/authorize');
    assert.equal(u.searchParams.get('client_id'), igConfig.appId);
    assert.equal(u.searchParams.get('redirect_uri'), igConfig.redirectUri);
    assert.equal(u.searchParams.get('response_type'), 'code');
    assert.equal(u.searchParams.get('scope'), 'instagram_business_basic,instagram_business_manage_messages');
    assert.doesNotMatch(u.searchParams.get('scope'), /pages_|instagram_basic|instagram_manage_messages/, 'no Facebook Login scopes mixed in');
    const [row] = db.all('social_oauth_sessions');
    assert.equal(row.channel, 'instagram');
    assert.equal(row.state_hash, hashState(state));
    assert.ok(!JSON.stringify(row).includes(state));
    assert.equal(new URL(buildAuthorizeUrl(igConfig, 's', { forceReauth: true })).searchParams.get('force_reauth'), 'true');
});

test('IG helpers: "#_" stripped from code; both short-token response shapes parsed', () => {
    assert.equal(cleanCode('AQBx123#_'), 'AQBx123');
    assert.deepEqual(parseShortTokenResponse({ data: [{ access_token: 't', user_id: 5, permissions: 'a,b' }] }), { accessToken: 't', userId: '5', permissions: ['a', 'b'] });
    assert.deepEqual(parseShortTokenResponse({ access_token: 't', user_id: '5', permissions: ['a'] }), { accessToken: 't', userId: '5', permissions: ['a'] });
    assert.equal(parseShortTokenResponse({}), null);
});

test('IG connect: tokens exchanged server-side, stored encrypted, Connected only after webhook verified', async () => {
    const env = makeIgEnv();
    const { connection } = await connectIgFlow(env, MERCHANT_A);
    assert.equal(connection.status, 'connected');
    assert.equal(connection.username, 'daye.mens');
    assert.equal(connection.accountId, IG_ACCOUNT_ID);
    assert.equal(connection.authMethod, 'instagram_login');
    assert.ok(connection.webhookSubscribed);
    assert.ok(connection.webhookFields.includes('messages'));
    assert.ok(!JSON.stringify(connection).includes('IG_LONG_TOKEN'), 'public shape has no token');

    const [row] = env.db.all('social_connections');
    assert.match(row.encrypted_page_access_token, /^enc:v1:/);
    assert.equal(decryptAccessToken(row.encrypted_page_access_token), 'IG_LONG_TOKEN');
    assert.equal(row.instagram_user_id, IG_SCOPED_USER_ID);
    assert.ok(new Date(row.token_expires_at).getTime() > Date.now() + 59 * DAY);

    // code exchange: POST form to api.instagram.com, long-lived via graph.instagram.com
    const ex = env.meta.calls.find((c) => c.host === 'api.instagram.com');
    assert.equal(ex.method, 'POST');
    assert.equal(ex.body.grant_type, 'authorization_code');
    assert.equal(ex.body.client_secret, igConfig.appSecret);
    assert.ok(env.meta.calls.some((c) => c.path === 'access_token' && c.query.grant_type === 'ig_exchange_token'));
    // no appsecret_proof / Facebook endpoints with Instagram Login
    assert.ok(env.meta.calls.every((c) => !c.query.appsecret_proof && c.host !== 'graph.facebook.com'));

    const sess = env.db.all('social_oauth_sessions')[0];
    assert.equal(sess.status, 'completed');
    assert.equal(sess.encrypted_user_token, null);
});

test('IG connect: declined permission, personal account, bad code and reused state are rejected', async () => {
    let env = makeIgEnv({ permissions: 'instagram_business_basic' });
    await assert.rejects(connectIgFlow(env, MERCHANT_A), { code: 'permissions_declined' });
    assert.equal(env.db.all('social_connections').length, 0);

    env = makeIgEnv({ account: { account_type: 'PERSONAL' } });
    await assert.rejects(connectIgFlow(env, MERCHANT_A), { code: 'account_not_professional' });
    assert.equal(env.db.all('social_connections').length, 0);

    env = makeIgEnv({ account: { account_type: 'MEDIA_CREATOR' } });
    const { connection } = await connectIgFlow(env, MERCHANT_A);
    assert.equal(connection.status, 'connected', 'Creator accounts are supported');

    env = makeIgEnv();
    await assert.rejects(connectIgFlow(env, MERCHANT_A, { code: 'bad-code' }), { code: 'code_exchange_failed' });

    env = makeIgEnv();
    const { state } = await startInstagramOAuth({ db: env.db, userId: MERCHANT_A, config: igConfig });
    await exchangeInstagramCode({ db: env.db, graph: env.graph, config: igConfig, userId: MERCHANT_A, code: 'c', state });
    await assert.rejects(exchangeInstagramCode({ db: env.db, graph: env.graph, config: igConfig, userId: MERCHANT_A, code: 'c', state }), { code: 'state_used' });
    const { state: s2 } = await startInstagramOAuth({ db: env.db, userId: MERCHANT_A, config: igConfig });
    await assert.rejects(exchangeInstagramCode({ db: env.db, graph: env.graph, config: igConfig, userId: MERCHANT_B, code: 'c', state: s2 }), { code: 'invalid_state', status: 403 });
});

test('IG connect: state from a Messenger flow cannot complete an Instagram connection (and vice versa)', async () => {
    const env = makeIgEnv();
    const { startOAuth, exchangeOAuthCode } = await import('../../lib/messenger/oauth.js');
    const { state: fbState } = await startOAuth({ db: env.db, userId: MERCHANT_A, config: { ...igConfig, configId: '' } });
    await assert.rejects(exchangeInstagramCode({ db: env.db, graph: env.graph, config: igConfig, userId: MERCHANT_A, code: 'c', state: fbState }), { code: 'invalid_state' });
    const { state: igState } = await startInstagramOAuth({ db: env.db, userId: MERCHANT_A, config: igConfig });
    await assert.rejects(exchangeOAuthCode({ db: env.db, graph: env.graph, config: igConfig, userId: MERCHANT_A, code: 'c', state: igState }), { code: 'invalid_state' });
});

test('IG connect: webhook failure or missing confirmation never shows Connected', async () => {
    let env = makeIgEnv({ failSubscribe: true });
    await assert.rejects(connectIgFlow(env, MERCHANT_A), { code: 'webhook_subscribe_failed' });
    assert.equal(env.db.all('social_connections')[0].connection_status, 'error');

    env = makeIgEnv({ subscribeRead: 'silent' });
    await assert.rejects(connectIgFlow(env, MERCHANT_A), { code: 'webhook_not_confirmed' });
    assert.equal(env.db.all('social_connections')[0].connection_status, 'error');

    // Meta cannot read the subscription back → its explicit success:true is the confirmation
    env = makeIgEnv({ subscribeRead: 'unsupported' });
    const { connection } = await connectIgFlow(env, MERCHANT_A);
    assert.equal(connection.status, 'connected');
});

test('IG tenant isolation: an account live for merchant A cannot be taken by merchant B', async () => {
    const env = makeIgEnv();
    await connectIgFlow(env, MERCHANT_A);
    await assert.rejects(connectIgFlow(env, MERCHANT_B), { code: 'connected_elsewhere' });
    assert.equal((await listConnections(env.db, MERCHANT_B)).length, 0);
    assert.equal((await listConnections(env.db, MERCHANT_A))[0].status, 'connected');
    const id = env.db.all('social_connections')[0].id;
    await assert.rejects(disconnectConnection({ db: env.db, graph: env.graph, userId: MERCHANT_B, connectionId: id }), { status: 404 });
});

test('IG reconnect: same merchant reconnecting updates the existing row', async () => {
    const env = makeIgEnv();
    await connectIgFlow(env, MERCHANT_A);
    await connectIgFlow(env, MERCHANT_A);
    assert.equal(env.db.all('social_connections').length, 1);
});

test('IG verify: token invalid → token_invalid; disconnect wipes token and unsubscribes', async () => {
    const env = makeIgEnv();
    const { connection } = await connectIgFlow(env, MERCHANT_A);
    const ok = await verifyConnection({ db: env.db, graph: env.graph, config: igConfig, userId: MERCHANT_A, connectionId: connection.id });
    assert.equal(ok.status, 'connected');

    env.meta.state.invalidTokens.add('IG_LONG_TOKEN');
    const bad = await verifyConnection({ db: env.db, graph: env.graph, config: igConfig, userId: MERCHANT_A, connectionId: connection.id });
    assert.equal(bad.status, 'token_invalid');

    env.meta.state.invalidTokens.clear();
    const off = await disconnectConnection({ db: env.db, graph: env.graph, userId: MERCHANT_A, connectionId: connection.id });
    assert.equal(off.status, 'disconnected');
    assert.equal(env.db.all('social_connections')[0].encrypted_page_access_token, null);
    assert.ok(env.meta.calls.some((c) => c.method === 'DELETE' && c.path === 'me/subscribed_apps'));
});

test('IG token refresh: only ≥24h-old tokens near expiry are refreshed; expired ones marked token_invalid', async () => {
    const now = Date.now();
    assert.equal(needsRefresh({ token_expires_at: new Date(now + 50 * DAY).toISOString(), token_refreshed_at: new Date(now - 10 * DAY).toISOString() }, now), false, 'far from expiry');
    assert.equal(needsRefresh({ token_expires_at: new Date(now + 5 * DAY).toISOString(), token_refreshed_at: new Date(now - 1000).toISOString() }, now), false, 'younger than 24h');
    assert.equal(needsRefresh({ token_expires_at: new Date(now + 5 * DAY).toISOString(), token_refreshed_at: new Date(now - 55 * DAY).toISOString() }, now), true);
    assert.equal(needsRefresh({ token_expires_at: new Date(now - DAY).toISOString(), token_refreshed_at: new Date(now - 61 * DAY).toISOString() }, now), false, 'expired cannot refresh');

    const env = makeIgEnv();
    await connectIgFlow(env, MERCHANT_A, { now: now - 50 * DAY }); // expires in ~10 days
    const s1 = await refreshDueTokens({ db: env.db, graph: env.graph, now });
    assert.equal(s1.refreshed, 1);
    const row = env.db.all('social_connections')[0];
    assert.equal(decryptAccessToken(row.encrypted_page_access_token), 'IG_REFRESHED_1');
    assert.ok(new Date(row.token_expires_at).getTime() > now + 59 * DAY);

    const env2 = makeIgEnv();
    await connectIgFlow(env2, MERCHANT_A, { now: now - 61 * DAY });
    const s2 = await refreshDueTokens({ db: env2.db, graph: env2.graph, now });
    assert.equal(s2.expired, 1);
    assert.equal(env2.db.all('social_connections')[0].connection_status, 'token_invalid');
});

test('IG deauthorize + data deletion: revoke tokens; delete stored conversations', async () => {
    const env = makeIgEnv();
    const { connection } = await connectIgFlow(env, MERCHANT_A);
    env.db.tables.social_conversations = [{ id: 'c1', merchant_id: MERCHANT_A, connection_id: connection.id, channel: 'instagram', customer_psid: 'x' }];

    assert.equal(await handleInstagramDeauthorize(env.db, IG_SCOPED_USER_ID), 1);
    let row = env.db.all('social_connections')[0];
    assert.equal(row.connection_status, 'permission_revoked');
    assert.equal(row.encrypted_page_access_token, null);

    assert.equal(await handleInstagramDataDeletion(env.db, IG_SCOPED_USER_ID, 'abc'), 1);
    row = env.db.all('social_connections')[0];
    assert.equal(row.connection_status, 'disconnected');
    assert.equal(env.db.all('social_conversations').length, 0);
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeIgEnv, igConfig, connectIgFlow, MERCHANT_A, MERCHANT_B, META_APP_SECRET } from '../helpers/igSetup.mjs';
import { IG_ACCOUNT_ID, IG_ACCOUNT_2, SYSTEM_USER_ID, BUSINESS_ID } from '../helpers/mockInstagram.mjs';

const { startInstagramOAuth, exchangeInstagramCode, buildAuthorizeUrl, cleanCode } = await import('../../lib/instagram/oauth.js');
const { hashState } = await import('../../lib/messenger/oauth.js');
const { appSecretProof } = await import('../../lib/messenger/graph.js');
const {
    listConnections, verifyConnection, disconnectConnection, handleInstagramDeauthorize, handleInstagramDataDeletion,
} = await import('../../lib/instagram/connections.js');
const { decryptAccessToken } = await import('../../lib/messenger/tokenCrypto.js');

test('IG start: Meta dialog with the Unified Login config; only the state hash is stored', async () => {
    const { db } = makeIgEnv();
    const { url, state } = await startInstagramOAuth({ db, userId: MERCHANT_A, config: igConfig });
    const u = new URL(url);
    assert.equal(u.origin + u.pathname, 'https://www.facebook.com/v27.0/dialog/oauth');
    assert.equal(u.searchParams.get('client_id'), igConfig.appId);
    assert.equal(u.searchParams.get('config_id'), '1040278095130717');
    assert.equal(u.searchParams.get('redirect_uri'), igConfig.redirectUri);
    assert.equal(u.searchParams.get('response_type'), 'code');
    assert.equal(u.searchParams.get('override_default_response_type'), 'true');
    assert.equal(u.searchParams.get('scope'), null, 'permissions come from the configuration');
    const [row] = db.all('social_oauth_sessions');
    assert.equal(row.channel, 'instagram');
    assert.equal(row.state_hash, hashState(state));
    assert.ok(!JSON.stringify(row).includes(state));
    assert.equal(new URL(buildAuthorizeUrl(igConfig, 's', { forceReauth: true })).searchParams.get('prompt'), 'login');
    assert.equal(cleanCode('AQBx123#_'), 'AQBx123');
});

test('IG connect: code exchanged server-side, token encrypted, Connected only after webhook verified', async () => {
    const env = makeIgEnv();
    const { results, connection } = await connectIgFlow(env, MERCHANT_A);
    assert.equal(results.length, 1);
    assert.equal(connection.status, 'connected');
    assert.equal(connection.username, 'daye.mens');
    assert.equal(connection.accountId, IG_ACCOUNT_ID);
    assert.equal(connection.authMethod, 'unified_login');
    assert.equal(connection.tokenExpiresAt, null, 'system-user token does not expire');
    assert.ok(connection.webhookFields.includes('messages'));
    assert.ok(!JSON.stringify(results).includes('SUAT_TOKEN'), 'results carry no token');

    const [row] = env.db.all('social_connections');
    assert.match(row.encrypted_page_access_token, /^enc:v1:/);
    assert.equal(decryptAccessToken(row.encrypted_page_access_token), 'SUAT_TOKEN');
    assert.equal(row.facebook_user_id, SYSTEM_USER_ID);
    assert.equal(row.client_business_id, BUSINESS_ID);

    const ex = env.meta.calls.find((c) => c.path === 'oauth/access_token');
    assert.equal(ex.query.client_id, igConfig.appId);
    assert.equal(ex.query.client_secret, igConfig.appSecret);
    const sub = env.meta.calls.find((c) => c.method === 'POST' && c.path === `${IG_ACCOUNT_ID}/subscribed_apps`);
    assert.match(sub.query.subscribed_fields, /messages/);
    assert.equal(sub.query.appsecret_proof, appSecretProof('SUAT_TOKEN', META_APP_SECRET));
    assert.ok(env.meta.calls.every((c) => c.host === 'graph.facebook.com'), 'Unified Login never calls graph.instagram.com');
    assert.equal(env.db.all('social_oauth_sessions')[0].status, 'completed');
});

test('IG connect: every account selected in the Meta dialog is connected', async () => {
    const env = makeIgEnv({ accounts: [
        { id: IG_ACCOUNT_ID, username: 'daye.mens' },
        { id: IG_ACCOUNT_2, username: 'daye.outlet' },
    ] });
    const { results } = await connectIgFlow(env, MERCHANT_A);
    assert.deepEqual(results.map((r) => [r.username, r.ok]), [['daye.mens', true], ['daye.outlet', true]]);
    assert.equal((await listConnections(env.db, MERCHANT_A)).length, 2);
});

test('IG connect: declined permission, no shared account, bad code and reused state are rejected', async () => {
    let env = makeIgEnv({ permissions: ['instagram_basic'] });
    await assert.rejects(connectIgFlow(env, MERCHANT_A), { code: 'permissions_declined' });
    assert.equal(env.db.all('social_connections').length, 0);

    env = makeIgEnv({ accounts: [] });
    await assert.rejects(connectIgFlow(env, MERCHANT_A), { code: 'no_accounts' });

    env = makeIgEnv();
    await assert.rejects(connectIgFlow(env, MERCHANT_A, { code: 'bad-code' }), { code: 'code_exchange_failed' });

    env = makeIgEnv();
    const { state } = await startInstagramOAuth({ db: env.db, userId: MERCHANT_A, config: igConfig });
    await exchangeInstagramCode({ db: env.db, graph: env.graph, config: igConfig, userId: MERCHANT_A, code: 'c', state });
    await assert.rejects(exchangeInstagramCode({ db: env.db, graph: env.graph, config: igConfig, userId: MERCHANT_A, code: 'c', state }), { code: 'state_used' });
    const { state: s2 } = await startInstagramOAuth({ db: env.db, userId: MERCHANT_A, config: igConfig });
    await assert.rejects(exchangeInstagramCode({ db: env.db, graph: env.graph, config: igConfig, userId: MERCHANT_B, code: 'c', state: s2 }), { code: 'invalid_state', status: 403 });
});

test('IG connect: permissions not reported for system users → not recorded as granted, account+webhook checks decide', async () => {
    const env = makeIgEnv({ permissions: null });
    const { connection } = await connectIgFlow(env, MERCHANT_A);
    assert.equal(connection.status, 'connected');
    assert.deepEqual(connection.permissions, []);
});

test('IG connect: expiring token configuration is tracked', async () => {
    const env = makeIgEnv({ expiresIn: 5184000 });
    const { connection } = await connectIgFlow(env, MERCHANT_A);
    assert.ok(new Date(connection.tokenExpiresAt).getTime() > Date.now() + 59 * 86400000);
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
    let { results } = await connectIgFlow(env, MERCHANT_A);
    assert.equal(results[0].ok, false);
    assert.match(results[0].error, /Webhook subscription failed/);
    assert.equal(env.db.all('social_connections')[0].connection_status, 'error');
    assert.equal(env.db.all('social_oauth_sessions')[0].status, 'failed');

    env = makeIgEnv({ subscribeRead: 'silent' });
    ({ results } = await connectIgFlow(env, MERCHANT_A));
    assert.equal(results[0].ok, false);
    assert.equal(env.db.all('social_connections')[0].connection_status, 'error');

    // Meta cannot read the subscription back → its explicit success:true is the confirmation
    env = makeIgEnv({ subscribeRead: 'unsupported' });
    const { connection } = await connectIgFlow(env, MERCHANT_A);
    assert.equal(connection.status, 'connected');
});

test('IG tenant isolation: an account live for merchant A cannot be taken by merchant B', async () => {
    const env = makeIgEnv();
    await connectIgFlow(env, MERCHANT_A);
    const { results } = await connectIgFlow(env, MERCHANT_B);
    assert.equal(results[0].ok, false);
    assert.match(results[0].error, /another Zyro account/);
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

    env.meta.state.invalidTokens.add('SUAT_TOKEN');
    const bad = await verifyConnection({ db: env.db, graph: env.graph, config: igConfig, userId: MERCHANT_A, connectionId: connection.id });
    assert.equal(bad.status, 'token_invalid');

    env.meta.state.invalidTokens.clear();
    const off = await disconnectConnection({ db: env.db, graph: env.graph, userId: MERCHANT_A, connectionId: connection.id });
    assert.equal(off.status, 'disconnected');
    assert.equal(env.db.all('social_connections')[0].encrypted_page_access_token, null);
    assert.ok(env.meta.calls.some((c) => c.method === 'DELETE' && c.path === `${IG_ACCOUNT_ID}/subscribed_apps`));
});

test('IG verify: lost webhook subscription → Needs attention', async () => {
    const env = makeIgEnv();
    const { connection } = await connectIgFlow(env, MERCHANT_A);
    env.meta.state.subscriptions.clear();
    const v = await verifyConnection({ db: env.db, graph: env.graph, config: igConfig, userId: MERCHANT_A, connectionId: connection.id });
    assert.equal(v.status, 'error');
    assert.equal(v.webhookSubscribed, false);
});

test('IG deauthorize + data deletion: revoke tokens; delete stored conversations', async () => {
    const env = makeIgEnv();
    const { connection } = await connectIgFlow(env, MERCHANT_A);
    env.db.tables.social_conversations = [{ id: 'c1', merchant_id: MERCHANT_A, connection_id: connection.id, channel: 'instagram', customer_psid: 'x' }];

    assert.equal(await handleInstagramDeauthorize(env.db, SYSTEM_USER_ID), 1);
    let row = env.db.all('social_connections')[0];
    assert.equal(row.connection_status, 'permission_revoked');
    assert.equal(row.encrypted_page_access_token, null);

    assert.equal(await handleInstagramDataDeletion(env.db, IG_ACCOUNT_ID, 'abc'), 1);
    row = env.db.all('social_connections')[0];
    assert.equal(row.connection_status, 'disconnected');
    assert.equal(env.db.all('social_conversations').length, 0);
});

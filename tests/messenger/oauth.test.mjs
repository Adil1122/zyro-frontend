import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeEnv, config, connectFlow, MERCHANT_A, MERCHANT_B } from '../helpers/setup.mjs';
import { WEBHOOK_FIELDS_ALL } from '../helpers/mockMeta.mjs';

const { startOAuth, exchangeOAuthCode, listPagesForSession, buildDialogUrl, hashState } = await import('../../lib/messenger/oauth.js');
const { connectPages, listConnections } = await import('../../lib/messenger/connections.js');

// ── 1. OAuth initiation ──────────────────────────────────────────────────────
test('start: dialog URL has state + redirect, only the state hash is stored', async () => {
    const { db } = makeEnv();
    const { url, state } = await startOAuth({ db, userId: MERCHANT_A, config });
    const u = new URL(url);
    assert.equal(u.searchParams.get('client_id'), config.appId);
    assert.equal(u.searchParams.get('redirect_uri'), config.redirectUri);
    assert.equal(u.searchParams.get('state'), state);
    assert.equal(u.searchParams.get('response_type'), 'code');
    assert.match(u.searchParams.get('scope'), /pages_messaging/);
    const [row] = db.all('social_oauth_sessions');
    assert.equal(row.state_hash, hashState(state));
    assert.ok(!JSON.stringify(row).includes(state), 'raw state is never stored');
    assert.equal(row.user_id, MERCHANT_A);
});

test('start: Facebook Login for Business config and rerequest', () => {
    const u = new URL(buildDialogUrl({ ...config, configId: 'CFG1' }, 's', { rerequest: true }));
    assert.equal(u.searchParams.get('config_id'), 'CFG1');
    assert.equal(u.searchParams.get('override_default_response_type'), 'true');
    assert.equal(u.searchParams.get('scope'), null);
    assert.equal(u.searchParams.get('auth_type'), 'rerequest');
});

// ── 2. OAuth state validation ────────────────────────────────────────────────
test('state: malformed, other merchant, reused and expired are rejected', async () => {
    const env = makeEnv();
    const { state } = await startOAuth({ db: env.db, userId: MERCHANT_A, config });
    const ex = (userId, s, now) => exchangeOAuthCode({ db: env.db, graph: env.graph, config, userId, code: 'good-code', state: s, now });

    await assert.rejects(ex(MERCHANT_A, 'not-a-state'), { code: 'invalid_state' });
    await assert.rejects(ex(MERCHANT_B, state), { code: 'invalid_state', status: 403 }, 'state bound to merchant A');
    await ex(MERCHANT_A, state);
    await assert.rejects(ex(MERCHANT_A, state), { code: 'state_used' }, 'single use');

    const { state: s2 } = await startOAuth({ db: env.db, userId: MERCHANT_A, config });
    await assert.rejects(ex(MERCHANT_A, s2, Date.now() + 60 * 60 * 1000), { code: 'state_expired' });
});

// ── 3. Authorization callback ────────────────────────────────────────────────
test('callback: code → long-lived token stored encrypted with permissions', async () => {
    const env = makeEnv();
    const { state } = await startOAuth({ db: env.db, userId: MERCHANT_A, config });
    const res = await exchangeOAuthCode({ db: env.db, graph: env.graph, config, userId: MERCHANT_A, code: 'good-code', state });
    assert.ok(res.granted.includes('pages_messaging'));
    const [row] = env.db.all('social_oauth_sessions');
    assert.equal(row.status, 'authorized');
    assert.match(row.encrypted_user_token, /^enc:v1:/);
    assert.ok(!JSON.stringify(row).includes('LONG_USER_TOKEN'));
    assert.equal(row.facebook_user_id, 'fbuser-1');
    const exchange = env.meta.calls.find((c) => c.query.code === 'good-code');
    assert.equal(exchange.query.redirect_uri, config.redirectUri, 'same redirect_uri as the dialog');
});

test('callback: missing code, rejected code and declined permissions fail cleanly', async () => {
    const env = makeEnv();
    const s = async () => (await startOAuth({ db: env.db, userId: MERCHANT_A, config })).state;
    await assert.rejects(exchangeOAuthCode({ db: env.db, graph: env.graph, config, userId: MERCHANT_A, code: '', state: await s() }), { code: 'missing_code' });
    await assert.rejects(exchangeOAuthCode({ db: env.db, graph: env.graph, config, userId: MERCHANT_A, code: 'bad-code', state: await s() }), { code: 'code_exchange_failed' });

    const declined = makeEnv({ permissions: ['pages_show_list'], declined: ['pages_messaging', 'pages_manage_metadata'] });
    const { state } = await startOAuth({ db: declined.db, userId: MERCHANT_A, config });
    await assert.rejects(
        exchangeOAuthCode({ db: declined.db, graph: declined.graph, config, userId: MERCHANT_A, code: 'good-code', state }),
        (err) => err.code === 'permissions_declined' && err.details.missing.includes('pages_messaging'),
    );
    assert.equal(declined.db.all('social_oauth_sessions')[0].status, 'failed');
    assert.equal(declined.db.all('social_oauth_sessions')[0].encrypted_user_token, null);
});

// ── 4. Page discovery ────────────────────────────────────────────────────────
test('page discovery returns Pages without tokens and flags', async () => {
    const env = makeEnv({
        pages: [
            { id: '111', name: 'Shop One', access_token: 'PAGE_TOKEN_111', tasks: ['MANAGE'] },
            { id: '222', name: 'Analyst Page', access_token: 'PAGE_TOKEN_222', tasks: ['ANALYZE'] },
        ],
    });
    const { state } = await startOAuth({ db: env.db, userId: MERCHANT_A, config });
    await exchangeOAuthCode({ db: env.db, graph: env.graph, config, userId: MERCHANT_A, code: 'good-code', state });
    const { pages } = await listPagesForSession({ db: env.db, graph: env.graph, userId: MERCHANT_A, state });
    assert.equal(pages.length, 2);
    assert.ok(!JSON.stringify(pages).includes('PAGE_TOKEN'), 'no tokens to the browser');
    assert.equal(pages.find((p) => p.id === '222').canMessage, false);
    await assert.rejects(listPagesForSession({ db: env.db, graph: env.graph, userId: MERCHANT_B, state }), { code: 'invalid_state' });
});

// ── 5. Page selection ────────────────────────────────────────────────────────
test('page selection: connected only after Meta confirms the webhook subscription', async () => {
    const env = makeEnv();
    const { results } = await connectFlow(env, MERCHANT_A, ['111']);
    assert.equal(results[0].ok, true);
    const [conn] = env.db.all('social_connections');
    assert.equal(conn.connection_status, 'connected');
    assert.equal(conn.webhook_subscribed, true);
    assert.deepEqual(conn.webhook_fields, WEBHOOK_FIELDS_ALL);
    assert.match(conn.encrypted_page_access_token, /^enc:v1:/);
    assert.ok(conn.last_verified_at);
    const oauth = env.db.all('social_oauth_sessions')[0];
    assert.equal(oauth.status, 'completed');
    assert.equal(oauth.encrypted_user_token, null, 'user token wiped after selection');
    const listed = await listConnections(env.db, MERCHANT_A);
    assert.ok(!JSON.stringify(listed).includes('enc:v1'), 'connection list has no token');
});

test('page selection: subscription failure or unconfirmed subscription is never "connected"', async () => {
    const failing = makeEnv({ failSubscribe: true });
    const r1 = (await connectFlow(failing, MERCHANT_A, ['111'])).results[0];
    assert.equal(r1.ok, false);
    assert.equal(failing.db.all('social_connections')[0].connection_status, 'error');

    const silent = makeEnv({ subscribeSilently: true });
    const r2 = (await connectFlow(silent, MERCHANT_A, ['111'])).results[0];
    assert.equal(r2.ok, false);
    assert.equal(silent.db.all('social_connections')[0].connection_status, 'error');
});

test('page selection: Pages not shared in the dialog and bad ids are refused', async () => {
    const env = makeEnv();
    const { state } = await startOAuth({ db: env.db, userId: MERCHANT_A, config });
    await exchangeOAuthCode({ db: env.db, graph: env.graph, config, userId: MERCHANT_A, code: 'good-code', state });
    await assert.rejects(connectPages({ db: env.db, graph: env.graph, config, userId: MERCHANT_A, state, pageIds: ['abc'] }), { code: 'invalid_pages' });
    const results = await connectPages({ db: env.db, graph: env.graph, config, userId: MERCHANT_A, state, pageIds: ['999'] });
    assert.equal(results[0].ok, false);
    assert.equal(env.db.all('social_connections').length, 0);
});

// ── 13. Multiple Pages ───────────────────────────────────────────────────────
test('one merchant can connect several Pages', async () => {
    const env = makeEnv({
        pages: [
            { id: '111', name: 'Shop One', access_token: 'PAGE_TOKEN_111', tasks: ['MANAGE'] },
            { id: '222', name: 'Shop Two', access_token: 'PAGE_TOKEN_222', tasks: ['MESSAGING'] },
        ],
    });
    const { results } = await connectFlow(env, MERCHANT_A, ['111', '222']);
    assert.deepEqual(results.map((r) => r.ok), [true, true]);
    assert.equal((await listConnections(env.db, MERCHANT_A)).filter((c) => c.status === 'connected').length, 2);
});

// ── 15. Tenant isolation at connection time ──────────────────────────────────
test('a Page live for merchant A cannot be taken over by merchant B', async () => {
    const env = makeEnv();
    await connectFlow(env, MERCHANT_A, ['111']);
    const { results } = await connectFlow(env, MERCHANT_B, ['111']);
    assert.equal(results[0].ok, false);
    assert.match(results[0].error, /another Zyro account/);
    const live = env.db.all('social_connections').filter((c) => c.connection_status === 'connected');
    assert.equal(live.length, 1);
    assert.equal(live[0].merchant_id, MERCHANT_A);
    assert.equal((await listConnections(env.db, MERCHANT_B)).filter((c) => c.status === 'connected').length, 0);
});

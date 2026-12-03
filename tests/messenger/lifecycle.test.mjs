import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeEnv, connectFlow, config, payload, messageEvent, MERCHANT_A, MERCHANT_B } from '../helpers/setup.mjs';

const { processWebhookPayload } = await import('../../lib/messenger/webhook.js');
const { verifyConnection, disconnectConnection, handleDeauthorize, listConnections } = await import('../../lib/messenger/connections.js');
const inbox = await import('../../lib/messenger/inbox.js');

async function setup() {
    const env = makeEnv();
    await connectFlow(env, MERCHANT_A, ['111']);
    await processWebhookPayload({ db: env.db, graph: env.graph, payload: payload('111', [messageEvent('111', '900', 'mid.1')]) });
    return { env, conn: env.db.all('social_connections')[0], conv: env.db.all('social_conversations')[0] };
}

// ── 18. Disconnect and reconnect ─────────────────────────────────────────────
test('disconnect unsubscribes, wipes the token and keeps history', async () => {
    const { env, conn } = await setup();
    const res = await disconnectConnection({ db: env.db, graph: env.graph, userId: MERCHANT_A, connectionId: conn.id });
    assert.equal(res.status, 'disconnected');
    const row = env.db.all('social_connections')[0];
    assert.equal(row.encrypted_page_access_token, null);
    assert.equal(row.webhook_subscribed, false);
    assert.ok(env.meta.calls.some((c) => c.method === 'DELETE' && c.path === '111/subscribed_apps'));
    assert.equal(env.db.all('social_messages').length, 1, 'history kept');
});

test('reconnecting reuses the same connection row and goes live again', async () => {
    const { env, conn } = await setup();
    await disconnectConnection({ db: env.db, graph: env.graph, userId: MERCHANT_A, connectionId: conn.id });
    const { results } = await connectFlow(env, MERCHANT_A, ['111']);
    assert.equal(results[0].ok, true);
    const rows = env.db.all('social_connections');
    assert.equal(rows.length, 1);
    assert.equal(rows[0].id, conn.id);
    assert.equal(rows[0].connection_status, 'connected');
    assert.equal(rows[0].disconnected_at, null);
});

test('after merchant A disconnects, merchant B may connect the same Page', async () => {
    const { env, conn } = await setup();
    await disconnectConnection({ db: env.db, graph: env.graph, userId: MERCHANT_A, connectionId: conn.id });
    const { results } = await connectFlow(env, MERCHANT_B, ['111']);
    assert.equal(results[0].ok, true);
    // new events go to B; A's old conversation stays with A
    await processWebhookPayload({ db: env.db, graph: env.graph, payload: payload('111', [messageEvent('111', '900', 'mid.2')]) });
    const m2 = env.db.all('social_messages').find((m) => m.external_message_id === 'mid.2');
    assert.equal(m2.merchant_id, MERCHANT_B);
    assert.equal((await inbox.listConversations(env.db, MERCHANT_A)).length, 1);
    assert.equal((await inbox.listConversations(env.db, MERCHANT_B)).length, 1);
});

// ── verify / token expiration / revocation ───────────────────────────────────
test('verify confirms a healthy connection and detects an expired token', async () => {
    const { env, conn } = await setup();
    const ok = await verifyConnection({ db: env.db, graph: env.graph, config, userId: MERCHANT_A, connectionId: conn.id });
    assert.equal(ok.status, 'connected');
    env.meta.state.invalidTokens.add('PAGE_TOKEN_111');
    const bad = await verifyConnection({ db: env.db, graph: env.graph, config, userId: MERCHANT_A, connectionId: conn.id });
    assert.equal(bad.status, 'token_invalid');
});

test('verify flags a removed webhook subscription', async () => {
    const { env, conn } = await setup();
    env.meta.state.subscriptions.delete('111');
    const res = await verifyConnection({ db: env.db, graph: env.graph, config, userId: MERCHANT_A, connectionId: conn.id });
    assert.equal(res.status, 'error');
    assert.equal(res.webhookSubscribed, false);
});

test('deauthorize callback revokes every Page that Facebook user connected', async () => {
    const { env } = await setup();
    const n = await handleDeauthorize(env.db, 'fbuser-1');
    assert.equal(n, 1);
    assert.equal(env.db.all('social_connections')[0].connection_status, 'permission_revoked');
    assert.equal(await handleDeauthorize(env.db, 'someone-else'), 0);
});

// ── 15. Tenant isolation in the inbox ────────────────────────────────────────
test("merchant B can't see, read, update, annotate or verify merchant A's data", async () => {
    const { env, conn, conv } = await setup();
    assert.equal((await inbox.listConversations(env.db, MERCHANT_B)).length, 0);
    await assert.rejects(inbox.getConversationDetail(env.db, MERCHANT_B, conv.id), { status: 404 });
    await assert.rejects(inbox.updateConversation(env.db, MERCHANT_B, conv.id, { status: 'resolved' }), { status: 404 });
    await assert.rejects(inbox.addNote(env.db, MERCHANT_B, conv.id, 'peek'), { status: 404 });
    await assert.rejects(verifyConnection({ db: env.db, graph: env.graph, config, userId: MERCHANT_B, connectionId: conn.id }), { status: 404 });
    await assert.rejects(disconnectConnection({ db: env.db, graph: env.graph, userId: MERCHANT_B, connectionId: conn.id }), { status: 404 });
    assert.equal((await listConnections(env.db, MERCHANT_B)).length, 0);
    assert.equal(env.db.all('social_conversations')[0].conversation_status, 'open');
});

// ── conversation management ──────────────────────────────────────────────────
test('status, read/unread, notes, search', async () => {
    const { env, conv } = await setup();
    const r = await inbox.updateConversation(env.db, MERCHANT_A, conv.id, { status: 'pending', read: true });
    assert.equal(r.status, 'pending');
    assert.equal(r.unreadCount, 0);
    assert.equal((await inbox.updateConversation(env.db, MERCHANT_A, conv.id, { read: false })).unreadCount, 1);
    await assert.rejects(inbox.updateConversation(env.db, MERCHANT_A, conv.id, { status: 'archived' }), { code: 'invalid_status' });

    const note = await inbox.addNote(env.db, MERCHANT_A, conv.id, 'VIP customer');
    const detail = await inbox.getConversationDetail(env.db, MERCHANT_A, conv.id);
    assert.equal(detail.notes[0].id, note.id);
    assert.equal(detail.messages.length, 1);

    assert.equal((await inbox.listConversations(env.db, MERCHANT_A, { q: 'hello' })).length, 1);
    assert.equal((await inbox.listConversations(env.db, MERCHANT_A, { q: 'nothing-matches' })).length, 0);
    assert.equal((await inbox.listConversations(env.db, MERCHANT_A, { status: 'resolved' })).length, 0);
    assert.equal(inbox.sanitizeSearch('a,b(c)%'), 'a b c');
});

test('assignment only to the merchant’s own team members', async () => {
    const { env, conv } = await setup();
    env.db.tables.team_members = [
        { id: 'tm-a', owner_user_id: MERCHANT_A, name: 'Sara', email: 'sara@a.pk' },
        { id: 'tm-b', owner_user_id: MERCHANT_B, name: 'Bilal', email: 'bilal@b.pk' },
    ];
    assert.equal((await inbox.updateConversation(env.db, MERCHANT_A, conv.id, { assignedTo: 'tm-a' })).assignedTo, 'tm-a');
    await assert.rejects(inbox.updateConversation(env.db, MERCHANT_A, conv.id, { assignedTo: 'tm-b' }), { code: 'invalid_assignee' });
    assert.equal((await inbox.updateConversation(env.db, MERCHANT_A, conv.id, { assignedTo: null })).assignedTo, null);
});

test('24-hour window state', () => {
    const now = Date.now();
    assert.equal(inbox.windowState(null, now).open, false);
    assert.equal(inbox.windowState(new Date(now - 23 * 3600e3).toISOString(), now).open, true);
    assert.equal(inbox.windowState(new Date(now - 25 * 3600e3).toISOString(), now).open, false);
});

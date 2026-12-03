import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { makeEnv, connectFlow, payload, messageEvent, MERCHANT_A, MERCHANT_B } from '../helpers/setup.mjs';

const { processWebhookPayload } = await import('../../lib/messenger/webhook.js');
const { sendMessengerMessage } = await import('../../lib/messenger/send.js');

/** Connected Page 111 for merchant A with one conversation from PSID 900 */
async function withConversation(metaOpts, inboundAt = Date.now()) {
    const env = makeEnv(metaOpts);
    await connectFlow(env, MERCHANT_A, ['111']);
    await processWebhookPayload({ db: env.db, graph: env.graph, payload: payload('111', [messageEvent('111', '900', 'mid.in', {}, inboundAt)]) });
    return { env, conv: env.db.all('social_conversations')[0] };
}

const send = (env, conv, extra) => sendMessengerMessage({
    db: env.db, graph: env.graph, userId: MERCHANT_A, conversationId: conv.id, clientMessageId: crypto.randomUUID(), ...extra,
});
const sendCalls = (env) => env.meta.calls.filter((c) => c.method === 'POST' && /\/messages$/.test(c.path));

// ── 10. Outgoing messages ────────────────────────────────────────────────────
test('text reply inside the window is sent as RESPONSE and stored with the mid', async () => {
    const { env, conv } = await withConversation();
    const { message } = await send(env, conv, { text: 'Thanks for your order!' });
    assert.equal(message.status, 'sent');
    assert.equal(message.externalId, 'm_sent_1');
    const [call] = sendCalls(env);
    assert.equal(call.path, '111/messages');
    assert.deepEqual(call.body, { recipient: { id: '900' }, messaging_type: 'RESPONSE', message: { text: 'Thanks for your order!' } });
    assert.equal(call.token, 'PAGE_TOKEN_111', 'page token used server-side only');
    assert.ok(call.query.appsecret_proof, 'appsecret_proof sent');
    const stored = env.db.all('social_messages').find((m) => m.direction === 'outbound');
    assert.equal(stored.sent_by_user_id, MERCHANT_A);
    assert.equal(env.db.all('social_conversations')[0].last_message, 'Thanks for your order!');
});

test('outside the 24-hour window the send is refused before calling Meta', async () => {
    const { env, conv } = await withConversation({}, Date.now() - 25 * 60 * 60 * 1000);
    await assert.rejects(send(env, conv, { text: 'late reply' }), { code: 'window_closed', status: 403 });
    assert.equal(sendCalls(env).length, 0);
    assert.equal(env.db.all('social_messages').filter((m) => m.direction === 'outbound').length, 0);
});

test('Meta "outside allowed window" error is reported clearly', async () => {
    const { env, conv } = await withConversation({ sendError: { code: 10, error_subcode: 2018278, message: 'This message is sent outside of allowed window.', status: 400 } });
    await assert.rejects(send(env, conv, { text: 'hi' }), { code: 'window_closed' });
    const out = env.db.all('social_messages').find((m) => m.direction === 'outbound');
    assert.equal(out.delivery_status, 'failed');
    assert.match(out.error_message, /24-hour/);
});

test('retries with the same client id never send twice', async () => {
    const { env, conv } = await withConversation();
    const clientMessageId = crypto.randomUUID();
    const args = { db: env.db, graph: env.graph, userId: MERCHANT_A, conversationId: conv.id, clientMessageId, text: 'once' };
    const first = await sendMessengerMessage(args);
    const second = await sendMessengerMessage(args);
    assert.equal(second.duplicate, true);
    assert.equal(second.message.id, first.message.id);
    assert.equal(sendCalls(env).length, 1);
});

test('a failed message can be retried and is stored once', async () => {
    const { env, conv } = await withConversation({ sendError: { code: 2, message: 'Temporary', is_transient: true, status: 500 } });
    const clientMessageId = crypto.randomUUID();
    const args = { db: env.db, graph: env.graph, userId: MERCHANT_A, conversationId: conv.id, clientMessageId, text: 'try again' };
    await assert.rejects(sendMessengerMessage(args), (e) => e.code === 'send_failed' && e.details.retryable === true);
    env.meta.state.sendError = null;
    const ok = await sendMessengerMessage(args);
    assert.equal(ok.message.status, 'sent');
    assert.equal(env.db.all('social_messages').filter((m) => m.client_message_id === clientMessageId).length, 1);
});

test('echo arriving for our own send does not duplicate it', async () => {
    const { env, conv } = await withConversation();
    const { message } = await send(env, conv, { text: 'hello back' });
    const echo = { sender: { id: '111' }, recipient: { id: '900' }, timestamp: Date.now(), message: { mid: message.externalId, text: 'hello back', is_echo: true } };
    await processWebhookPayload({ db: env.db, graph: env.graph, payload: payload('111', [echo]) });
    assert.equal(env.db.all('social_messages').filter((m) => m.direction === 'outbound').length, 1);
});

test('validation: empty, too long, text+file together', async () => {
    const { env, conv } = await withConversation();
    await assert.rejects(send(env, conv, { text: '   ' }), { code: 'empty_message' });
    await assert.rejects(send(env, conv, { text: 'x'.repeat(2001) }), { code: 'text_too_long' });
    await assert.rejects(send(env, conv, { text: 'a', file: { bytes: Buffer.from('x'), name: 'a.txt', mime: 'text/plain' } }), { code: 'text_and_file' });
    await assert.rejects(sendMessengerMessage({ db: env.db, graph: env.graph, userId: MERCHANT_A, conversationId: conv.id, clientMessageId: 'nope', text: 'x' }), { code: 'invalid_client_id' });
});

// ── 11. Image and attachment handling (outbound) ─────────────────────────────
test('image attachment is uploaded as multipart with RESPONSE type', async () => {
    const { env, conv } = await withConversation();
    const { message } = await send(env, conv, { file: { bytes: Buffer.from([0xff, 0xd8, 0xff]), name: 'photo.jpg', mime: 'image/jpeg' } });
    assert.equal(message.type, 'image');
    const [call] = sendCalls(env);
    const form = call.body.form;
    assert.equal(JSON.parse(form.get('message')).attachment.type, 'image');
    assert.equal(form.get('messaging_type'), 'RESPONSE');
    assert.equal(JSON.parse(form.get('recipient')).id, '900');
    assert.equal(form.get('filedata').name, 'photo.jpg');
});

test('oversized attachment is rejected before upload', async () => {
    const { env, conv } = await withConversation();
    await assert.rejects(send(env, conv, { file: { bytes: Buffer.alloc(9 * 1024 * 1024), name: 'big.png', mime: 'image/png' } }), { code: 'file_too_large' });
    assert.equal(sendCalls(env).length, 0);
});

// ── 15. Tenant isolation when sending ────────────────────────────────────────
test("merchant B cannot send into merchant A's conversation", async () => {
    const { env, conv } = await withConversation();
    await assert.rejects(
        sendMessengerMessage({ db: env.db, graph: env.graph, userId: MERCHANT_B, conversationId: conv.id, clientMessageId: crypto.randomUUID(), text: 'hijack' }),
        { status: 404 },
    );
    assert.equal(sendCalls(env).length, 0);
});

// ── 16. Token expiration ─────────────────────────────────────────────────────
test('expired Page token marks the connection token_invalid and blocks further sends', async () => {
    const { env, conv } = await withConversation();
    env.meta.state.invalidTokens.add('PAGE_TOKEN_111');
    await assert.rejects(send(env, conv, { text: 'hello' }), (e) => /expired/i.test(e.message));
    assert.equal(env.db.all('social_connections')[0].connection_status, 'token_invalid');
    await assert.rejects(send(env, conv, { text: 'again' }), { code: 'page_not_connected' });
});

// ── 17. Permission revocation (Graph error) ──────────────────────────────────
test('permission error marks the connection permission_revoked', async () => {
    const { env, conv } = await withConversation();
    env.meta.state.revokedTokens.add('PAGE_TOKEN_111');
    await assert.rejects(send(env, conv, { text: 'hello' }), (e) => /permission/i.test(e.message));
    assert.equal(env.db.all('social_connections')[0].connection_status, 'permission_revoked');
});

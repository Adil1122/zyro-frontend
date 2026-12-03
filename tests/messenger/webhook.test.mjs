import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeEnv, connectFlow, payload, messageEvent, MERCHANT_A, MERCHANT_B } from '../helpers/setup.mjs';

const { processWebhookPayload, normalizeMessage } = await import('../../lib/messenger/webhook.js');

async function connected(metaOpts) {
    const env = makeEnv(metaOpts);
    await connectFlow(env, MERCHANT_A, ['111']);
    return env;
}

// ── 9. Incoming messages ─────────────────────────────────────────────────────
test('incoming message creates conversation + message, unread and 24h window', async () => {
    const env = await connected({ profiles: { 900: { first_name: 'Ali', last_name: 'Khan', profile_pic: 'https://cdn/ali.jpg' } } });
    const ts = Date.now();
    const summary = await processWebhookPayload({ db: env.db, graph: env.graph, payload: payload('111', [messageEvent('111', '900', 'mid.1', {}, ts)]) });
    assert.equal(summary.processed, 1);

    const [conv] = env.db.all('social_conversations');
    assert.equal(conv.merchant_id, MERCHANT_A);
    assert.equal(conv.customer_psid, '900');
    assert.equal(conv.customer_name, 'Ali Khan');
    assert.equal(conv.customer_profile_picture, 'https://cdn/ali.jpg');
    assert.equal(conv.unread_count, 1);
    assert.equal(conv.last_message, 'hello');
    assert.equal(conv.last_inbound_at, new Date(ts).toISOString());

    const [msg] = env.db.all('social_messages');
    assert.equal(msg.direction, 'inbound');
    assert.equal(msg.external_message_id, 'mid.1');
    assert.equal(msg.message_text, 'hello');
    assert.equal(msg.merchant_id, MERCHANT_A);
    assert.equal(env.db.all('social_webhook_events')[0].status, 'processed');
});

test('a resolved conversation re-opens when the customer writes again', async () => {
    const env = await connected();
    await processWebhookPayload({ db: env.db, graph: env.graph, payload: payload('111', [messageEvent('111', '900', 'mid.1')]) });
    env.db.all('social_conversations')[0].conversation_status = 'resolved';
    await processWebhookPayload({ db: env.db, graph: env.graph, payload: payload('111', [messageEvent('111', '900', 'mid.2')]) });
    const [conv] = env.db.all('social_conversations');
    assert.equal(conv.conversation_status, 'open');
    assert.equal(conv.unread_count, 2);
});

// ── 11. Image and attachment handling (inbound) ──────────────────────────────
test('attachments are normalized: image, video, file, sticker, fallback', () => {
    assert.equal(normalizeMessage({ attachments: [{ type: 'image', payload: { url: 'u' } }] }).type, 'image');
    assert.equal(normalizeMessage({ attachments: [{ type: 'video', payload: { url: 'u' } }] }).type, 'video');
    assert.equal(normalizeMessage({ attachments: [{ type: 'file', payload: { url: 'u' } }] }).type, 'file');
    assert.equal(normalizeMessage({ sticker_id: 369239263222822, attachments: [{ type: 'image', payload: { url: 'u', sticker_id: 369239263222822 } }] }).type, 'sticker');
    assert.equal(normalizeMessage({ attachments: [{ type: 'fallback', payload: {} }] }).type, 'fallback');
    assert.equal(normalizeMessage({}).type, 'unsupported');
});

test('incoming image is stored with its URL and a photo preview', async () => {
    const env = await connected();
    const ev = messageEvent('111', '900', 'mid.img', { text: undefined, attachments: [{ type: 'image', payload: { url: 'https://cdn/photo.jpg' } }] });
    delete ev.message.text;
    await processWebhookPayload({ db: env.db, graph: env.graph, payload: payload('111', [ev]) });
    const [msg] = env.db.all('social_messages');
    assert.equal(msg.message_type, 'image');
    assert.equal(msg.attachment_metadata[0].url, 'https://cdn/photo.jpg');
    assert.equal(env.db.all('social_conversations')[0].last_message, '📷 Photo');
});

// ── 12. Duplicate webhook prevention ─────────────────────────────────────────
test('the same webhook delivered twice is processed once', async () => {
    const env = await connected();
    const body = payload('111', [messageEvent('111', '900', 'mid.dup')]);
    await processWebhookPayload({ db: env.db, graph: env.graph, payload: body });
    const second = await processWebhookPayload({ db: env.db, graph: env.graph, payload: body });
    assert.equal(second.duplicates, 1);
    assert.equal(env.db.all('social_messages').length, 1);
    assert.equal(env.db.all('social_conversations')[0].unread_count, 1);
});

test('a failed event is re-processed when Meta retries it', async () => {
    const env = await connected();
    const body = payload('111', [messageEvent('111', '900', 'mid.retry')]);
    const realFrom = env.db.from.bind(env.db);
    let broken = true;
    env.db.from = (t) => {
        if (broken && t === 'social_messages') throw new Error('database unavailable');
        return realFrom(t);
    };
    const first = await processWebhookPayload({ db: env.db, graph: env.graph, payload: body });
    assert.equal(first.failed, 1);
    broken = false;
    const retry = await processWebhookPayload({ db: env.db, graph: env.graph, payload: body });
    assert.equal(retry.processed, 1);
    assert.equal(env.db.all('social_messages').length, 1);
    assert.equal(env.db.all('social_webhook_events')[0].attempts, 2);
});

// ── delivery, read, reaction, postback, referral, echo ───────────────────────
test('delivery and read events advance outgoing message status', async () => {
    const env = await connected();
    await processWebhookPayload({ db: env.db, graph: env.graph, payload: payload('111', [messageEvent('111', '900', 'mid.in')]) });
    const conv = env.db.all('social_conversations')[0];
    const sentAt = new Date(Date.now() - 1000).toISOString();
    env.db.tables.social_messages.push({
        id: 'out-1', merchant_id: MERCHANT_A, connection_id: conv.connection_id, conversation_id: conv.id,
        external_message_id: 'm_out', direction: 'outbound', delivery_status: 'sent', created_at: sentAt, reactions: [], attachment_metadata: [],
    });
    const base = { sender: { id: '900' }, recipient: { id: '111' }, timestamp: Date.now() };
    await processWebhookPayload({ db: env.db, graph: env.graph, payload: payload('111', [{ ...base, delivery: { mids: ['m_out'], watermark: Date.now() } }]) });
    assert.equal(env.db.all('social_messages').find((m) => m.id === 'out-1').delivery_status, 'delivered');
    await processWebhookPayload({ db: env.db, graph: env.graph, payload: payload('111', [{ ...base, read: { watermark: Date.now() } }]) });
    assert.equal(env.db.all('social_messages').find((m) => m.id === 'out-1').delivery_status, 'read');
});

test('reactions are added and removed', async () => {
    const env = await connected();
    await processWebhookPayload({ db: env.db, graph: env.graph, payload: payload('111', [messageEvent('111', '900', 'mid.r')]) });
    const base = { sender: { id: '900' }, recipient: { id: '111' } };
    await processWebhookPayload({ db: env.db, graph: env.graph, payload: payload('111', [{ ...base, timestamp: 1, reaction: { mid: 'mid.r', action: 'react', reaction: 'love', emoji: '❤' } }]) });
    assert.equal(env.db.all('social_messages')[0].reactions[0].emoji, '❤');
    await processWebhookPayload({ db: env.db, graph: env.graph, payload: payload('111', [{ ...base, timestamp: 2, reaction: { mid: 'mid.r', action: 'unreact' } }]) });
    assert.equal(env.db.all('social_messages')[0].reactions.length, 0);
});

test('postbacks open the window; referrals are logged', async () => {
    const env = await connected();
    const base = { sender: { id: '900' }, recipient: { id: '111' }, timestamp: Date.now() };
    await processWebhookPayload({ db: env.db, graph: env.graph, payload: payload('111', [
        { ...base, postback: { mid: 'pb.1', title: 'Track order', payload: 'TRACK' } },
        { ...base, timestamp: Date.now() + 1, referral: { ref: 'summer', source: 'SHORTLINK', type: 'OPEN_THREAD' } },
    ]) });
    const msgs = env.db.all('social_messages');
    assert.equal(msgs.find((m) => m.message_type === 'postback').message_text, 'Track order');
    assert.match(msgs.find((m) => m.message_type === 'referral').message_text, /SHORTLINK/);
    assert.ok(env.db.all('social_conversations')[0].last_inbound_at);
});

test('echo of a message sent from the Facebook inbox is stored as outbound, not unread', async () => {
    const env = await connected();
    await processWebhookPayload({ db: env.db, graph: env.graph, payload: payload('111', [messageEvent('111', '900', 'mid.in')]) });
    const echo = { sender: { id: '111' }, recipient: { id: '900' }, timestamp: Date.now() + 5, message: { mid: 'mid.echo', text: 'reply from FB inbox', is_echo: true, app_id: 123 } };
    await processWebhookPayload({ db: env.db, graph: env.graph, payload: payload('111', [echo]) });
    const out = env.db.all('social_messages').find((m) => m.external_message_id === 'mid.echo');
    assert.equal(out.direction, 'outbound');
    assert.equal(env.db.all('social_conversations')[0].unread_count, 1);
    assert.equal(env.db.all('social_conversations')[0].last_message, 'reply from FB inbox');
});

// ── 13/14/15. Multiple Pages, multiple merchants, tenant isolation ───────────
test('events are routed by Page to the right merchant only', async () => {
    const env = makeEnv({
        pages: [
            { id: '111', name: 'A shop', access_token: 'PAGE_TOKEN_111', tasks: ['MANAGE'] },
            { id: '222', name: 'B shop', access_token: 'PAGE_TOKEN_222', tasks: ['MANAGE'] },
        ],
    });
    await connectFlow(env, MERCHANT_A, ['111']);
    await connectFlow(env, MERCHANT_B, ['222']);

    await processWebhookPayload({ db: env.db, graph: env.graph, payload: {
        object: 'page',
        entry: [
            { id: '111', time: 1, messaging: [messageEvent('111', '900', 'mid.a')] },
            { id: '222', time: 1, messaging: [messageEvent('222', '901', 'mid.b')] },
        ],
    } });
    const msgs = env.db.all('social_messages');
    assert.equal(msgs.find((m) => m.external_message_id === 'mid.a').merchant_id, MERCHANT_A);
    assert.equal(msgs.find((m) => m.external_message_id === 'mid.b').merchant_id, MERCHANT_B);
    const convA = env.db.all('social_conversations').filter((c) => c.merchant_id === MERCHANT_A);
    assert.equal(convA.length, 1);
    assert.equal(convA[0].customer_psid, '900');
});

test('events for unknown or disconnected Pages, or not addressed to the Page, are ignored', async () => {
    const env = await connected();
    const r1 = await processWebhookPayload({ db: env.db, graph: env.graph, payload: payload('555', [messageEvent('555', '900', 'mid.x')]) });
    assert.equal(r1.ignored, 1);
    const spoof = messageEvent('999', '900', 'mid.spoof'); // entry says Page 111, recipient says 999
    const r2 = await processWebhookPayload({ db: env.db, graph: env.graph, payload: payload('111', [spoof]) });
    assert.equal(r2.ignored, 1);
    env.db.all('social_connections')[0].connection_status = 'disconnected';
    const r3 = await processWebhookPayload({ db: env.db, graph: env.graph, payload: payload('111', [messageEvent('111', '900', 'mid.late')]) });
    assert.equal(r3.ignored, 1);
    assert.equal(env.db.all('social_messages').length, 0);
});

test('non-page objects (e.g. WhatsApp payloads) are skipped', async () => {
    const env = await connected();
    const res = await processWebhookPayload({ db: env.db, graph: env.graph, payload: { object: 'whatsapp_business_account', entry: [] } });
    assert.equal(res.skipped, true);
});

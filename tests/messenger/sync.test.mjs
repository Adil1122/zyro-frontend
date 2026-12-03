import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { makeEnv, connectFlow, payload, messageEvent, MERCHANT_A, MERCHANT_B } from '../helpers/setup.mjs';

const { syncMerchantConversations, normalizeApiMessage } = await import('../../lib/messenger/sync.js');
const { processWebhookPayload } = await import('../../lib/messenger/webhook.js');
const { sendMessengerMessage } = await import('../../lib/messenger/send.js');

const iso = (msAgo) => new Date(Date.now() - msAgo).toISOString().replace('Z', '+0000');

// Graph returns messages newest first
function apiConversation(pageId, psid, name, messages) {
    return {
        id: `t_${psid}`,
        updated_time: iso(0),
        participants: { data: [{ id: psid, name }, { id: pageId, name: 'Shop One' }] },
        messages: { data: messages },
    };
}

const sampleConversation = () => apiConversation('111', '900', 'Ali Khan', [
    { id: 'm_3', created_time: iso(60_000), from: { id: '900' }, message: 'Is it in stock?' },
    { id: 'm_2', created_time: iso(120_000), from: { id: '111' }, message: 'Hello! How can we help?' },
    { id: 'm_1', created_time: iso(180_000), from: { id: '900' }, message: 'Hi' },
]);

async function connected(conversations) {
    const env = makeEnv({ conversations: { 111: conversations } });
    await connectFlow(env, MERCHANT_A, ['111']);
    return env;
}

test('sync imports conversations with direction, name, window and unread', async () => {
    const env = await connected([sampleConversation()]);
    const [r] = await syncMerchantConversations({ db: env.db, graph: env.graph, userId: MERCHANT_A });
    assert.equal(r.ok, true);
    assert.equal(r.conversations, 1);
    assert.equal(r.newMessages, 3);

    const [conv] = env.db.all('social_conversations');
    assert.equal(conv.customer_name, 'Ali Khan');
    assert.equal(conv.customer_psid, '900');
    assert.equal(conv.external_conversation_id, 't_900');
    assert.equal(conv.last_message, 'Is it in stock?');
    assert.equal(conv.unread_count, 1, 'only the message after the Page reply is unread');
    assert.ok(conv.last_inbound_at);

    const msgs = env.db.all('social_messages');
    assert.equal(msgs.find((m) => m.external_message_id === 'm_2').direction, 'outbound');
    assert.equal(msgs.find((m) => m.external_message_id === 'm_3').direction, 'inbound');
    assert.ok(msgs.every((m) => m.merchant_id === MERCHANT_A));

    const call = env.meta.calls.find((c) => c.path === '111/conversations');
    assert.equal(call.query.platform, 'messenger');
    assert.equal(call.token, 'PAGE_TOKEN_111');
});

test('running sync again does not duplicate anything', async () => {
    const env = await connected([sampleConversation()]);
    await syncMerchantConversations({ db: env.db, graph: env.graph, userId: MERCHANT_A });
    const [again] = await syncMerchantConversations({ db: env.db, graph: env.graph, userId: MERCHANT_A });
    assert.equal(again.newMessages, 0);
    assert.equal(env.db.all('social_messages').length, 3);
    assert.equal(env.db.all('social_conversations')[0].unread_count, 1);
});

test('sync and webhook share message ids, so they never duplicate each other', async () => {
    const env = await connected([sampleConversation()]);
    await syncMerchantConversations({ db: env.db, graph: env.graph, userId: MERCHANT_A });
    const res = await processWebhookPayload({ db: env.db, graph: env.graph, payload: payload('111', [messageEvent('111', '900', 'm_3')]) });
    assert.equal(res.ignored, 1);
    assert.equal(env.db.all('social_messages').length, 3);
});

test('after sync, replying inside the 24-hour window works', async () => {
    const env = await connected([sampleConversation()]);
    await syncMerchantConversations({ db: env.db, graph: env.graph, userId: MERCHANT_A });
    const conv = env.db.all('social_conversations')[0];
    const { message } = await sendMessengerMessage({ db: env.db, graph: env.graph, userId: MERCHANT_A, conversationId: conv.id, clientMessageId: crypto.randomUUID(), text: 'Yes, in stock!' });
    assert.equal(message.status, 'sent');
});

test('old conversations are imported but the reply window stays closed', async () => {
    const old = apiConversation('111', '901', 'Sara', [{ id: 'm_old', created_time: iso(3 * 24 * 3600e3), from: { id: '901' }, message: 'old question' }]);
    const env = await connected([old]);
    await syncMerchantConversations({ db: env.db, graph: env.graph, userId: MERCHANT_A });
    const conv = env.db.all('social_conversations')[0];
    await assert.rejects(
        sendMessengerMessage({ db: env.db, graph: env.graph, userId: MERCHANT_A, conversationId: conv.id, clientMessageId: crypto.randomUUID(), text: 'late' }),
        { code: 'window_closed' },
    );
});

test('sync only touches the merchant’s own Pages', async () => {
    const env = await connected([sampleConversation()]);
    await assert.rejects(syncMerchantConversations({ db: env.db, graph: env.graph, userId: MERCHANT_B }), { code: 'no_connection' });
    assert.equal(env.meta.calls.filter((c) => c.path.endsWith('/conversations')).length, 0);
});

test('expired token during sync marks the Page token_invalid', async () => {
    const env = await connected([sampleConversation()]);
    env.meta.state.invalidTokens.add('PAGE_TOKEN_111');
    const [r] = await syncMerchantConversations({ db: env.db, graph: env.graph, userId: MERCHANT_A });
    assert.equal(r.ok, false);
    assert.equal(env.db.all('social_connections')[0].connection_status, 'token_invalid');
});

test('Conversations API attachments are normalized', () => {
    assert.equal(normalizeApiMessage({ attachments: { data: [{ mime_type: 'image/jpeg', image_data: { url: 'u' } }] } }).type, 'image');
    assert.equal(normalizeApiMessage({ attachments: { data: [{ mime_type: 'video/mp4', video_data: { url: 'v' } }] } }).attachments[0].url, 'v');
    assert.equal(normalizeApiMessage({ attachments: { data: [{ mime_type: 'application/pdf', name: 'a.pdf', file_url: 'f' }] } }).type, 'file');
    assert.equal(normalizeApiMessage({ sticker: 'https://cdn/s.png' }).type, 'sticker');
    assert.equal(normalizeApiMessage({ message: 'hi' }).type, 'text');
});

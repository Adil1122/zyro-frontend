import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeIgEnv, connectIgFlow, igSign, igPayload, igMessage, MERCHANT_A, MERCHANT_B, IG_APP_SECRET, META_APP_SECRET } from '../helpers/igSetup.mjs';
import { IG_ACCOUNT_ID } from '../helpers/mockInstagram.mjs';

const { verifyInstagramSignature, processInstagramWebhook, normalizeInstagramMessage, previewText } = await import('../../lib/instagram/webhook.js');
const { processWebhookPayload } = await import('../../lib/messenger/webhook.js');

const CUSTOMER = '9988776655';

async function connected(opts) {
    const env = makeIgEnv({ profiles: { [CUSTOMER]: { name: 'Ali Khan', username: 'ali.k', profile_pic: 'https://cdn/ali.jpg' } }, ...opts });
    const { connection } = await connectIgFlow(env, MERCHANT_A);
    return { env, connection };
}

test('IG signature: valid with the Instagram or Meta app secret; tampered/unsigned rejected', () => {
    const body = JSON.stringify(igPayload(IG_ACCOUNT_ID, []));
    const secrets = [IG_APP_SECRET, META_APP_SECRET];
    assert.ok(verifyInstagramSignature(body, igSign(body), secrets));
    assert.ok(verifyInstagramSignature(body, igSign(body, META_APP_SECRET), secrets));
    assert.ok(!verifyInstagramSignature(body + ' ', igSign(body), secrets));
    assert.ok(!verifyInstagramSignature(body, igSign(body, 'attacker'), secrets));
    assert.ok(!verifyInstagramSignature(body, null, secrets));
    assert.ok(!verifyInstagramSignature(body, igSign(body), []), 'no secret configured → reject');
});

test('IG webhook: inbound DM creates conversation (username + picture), message, unread, 24h window', async () => {
    const { env, connection } = await connected();
    const ts = Date.now();
    const s = await processInstagramWebhook({ db: env.db, graph: env.graph, payload: igPayload(IG_ACCOUNT_ID, [igMessage(IG_ACCOUNT_ID, CUSTOMER, 'ig_m1', {}, ts)]) });
    assert.equal(s.processed, 1);
    const [conv] = env.db.all('social_conversations');
    assert.equal(conv.channel, 'instagram');
    assert.equal(conv.merchant_id, MERCHANT_A);
    assert.equal(conv.connection_id, connection.id);
    assert.equal(conv.customer_psid, CUSTOMER);
    assert.equal(conv.customer_username, 'ali.k');
    assert.equal(conv.customer_name, 'Ali Khan');
    assert.equal(conv.unread_count, 1);
    assert.equal(conv.last_inbound_at, new Date(ts).toISOString());
    const [msg] = env.db.all('social_messages');
    assert.equal(msg.channel, 'instagram');
    assert.equal(msg.direction, 'inbound');
    assert.equal(msg.external_message_id, 'ig_m1');
    assert.equal(msg.recipient_id, IG_ACCOUNT_ID);
});

test('IG webhook: duplicate deliveries are no-ops', async () => {
    const { env } = await connected();
    const p = igPayload(IG_ACCOUNT_ID, [igMessage(IG_ACCOUNT_ID, CUSTOMER, 'ig_dup')]);
    await processInstagramWebhook({ db: env.db, graph: env.graph, payload: p });
    const s2 = await processInstagramWebhook({ db: env.db, graph: env.graph, payload: p });
    assert.equal(s2.duplicates, 1);
    assert.equal(env.db.all('social_messages').length, 1);
    assert.equal(env.db.all('social_conversations')[0].unread_count, 1);
});

test('IG webhook: unknown account ignored; event for another account in entry ignored', async () => {
    const { env } = await connected();
    const s = await processInstagramWebhook({ db: env.db, graph: env.graph, payload: igPayload('17840000000099999', [igMessage('17840000000099999', CUSTOMER, 'x1')]) });
    assert.equal(s.ignored, 1);
    const s2 = await processInstagramWebhook({ db: env.db, graph: env.graph, payload: igPayload(IG_ACCOUNT_ID, [igMessage('17840000000099999', CUSTOMER, 'x2')]) });
    assert.equal(s2.ignored, 1);
    assert.equal(env.db.all('social_messages').length, 0);
});

test('IG webhook: echo from the Instagram app stored as outbound; read, reaction, edit, delete', async () => {
    const { env } = await connected();
    const t0 = Date.now() - 10000;
    await processInstagramWebhook({ db: env.db, graph: env.graph, payload: igPayload(IG_ACCOUNT_ID, [igMessage(IG_ACCOUNT_ID, CUSTOMER, 'in1', {}, t0)]) });
    const echo = { sender: { id: IG_ACCOUNT_ID }, recipient: { id: CUSTOMER }, timestamp: t0 + 1000, message: { mid: 'out1', text: 'Thanks!', is_echo: true } };
    await processInstagramWebhook({ db: env.db, graph: env.graph, payload: igPayload(IG_ACCOUNT_ID, [echo]) });
    let out = env.db.all('social_messages').find((m) => m.external_message_id === 'out1');
    assert.equal(out.direction, 'outbound');
    assert.equal(out.delivery_status, 'sent');
    assert.equal(env.db.all('social_conversations')[0].last_message, 'Thanks!');

    await processInstagramWebhook({ db: env.db, graph: env.graph, payload: igPayload(IG_ACCOUNT_ID, [
        { sender: { id: CUSTOMER }, recipient: { id: IG_ACCOUNT_ID }, timestamp: t0 + 2000, read: { mid: 'out1' } },
        { sender: { id: CUSTOMER }, recipient: { id: IG_ACCOUNT_ID }, timestamp: t0 + 3000, reaction: { mid: 'out1', action: 'react', reaction: 'love', emoji: '❤️' } },
        { sender: { id: CUSTOMER }, recipient: { id: IG_ACCOUNT_ID }, timestamp: t0 + 4000, message_edit: { mid: 'in1', text: 'hi (edited)', num_edit: 1 } },
    ]) });
    out = env.db.all('social_messages').find((m) => m.external_message_id === 'out1');
    assert.equal(out.delivery_status, 'read');
    assert.equal(out.reactions[0].emoji, '❤️');
    const edited = env.db.all('social_messages').find((m) => m.external_message_id === 'in1');
    assert.equal(edited.message_text, 'hi (edited)');

    await processInstagramWebhook({ db: env.db, graph: env.graph, payload: igPayload(IG_ACCOUNT_ID, [
        { sender: { id: CUSTOMER }, recipient: { id: IG_ACCOUNT_ID }, timestamp: t0 + 5000, message: { mid: 'in1', is_deleted: true } },
    ]) });
    const del = env.db.all('social_messages').find((m) => m.external_message_id === 'in1');
    assert.equal(del.message_text, null);
    assert.ok(del.attachment_metadata.some((a) => a.deleted));
});

test('IG normalize: images, shared posts/reels, story mentions and replies', () => {
    assert.equal(normalizeInstagramMessage({ attachments: [{ type: 'image', payload: { url: 'u' } }] }).type, 'image');
    assert.equal(normalizeInstagramMessage({ attachments: [{ type: 'ig_reel', payload: { url: 'u', reel_video_id: '1' } }] }).type, 'share');
    assert.equal(normalizeInstagramMessage({ attachments: [{ type: 'story_mention', payload: { url: 'u' } }] }).type, 'story_mention');
    const sr = normalizeInstagramMessage({ text: 'nice', reply_to: { story: { url: 'su', id: 's1' } } });
    assert.equal(sr.type, 'story_reply');
    assert.equal(sr.text, 'nice');
    assert.ok(sr.attachments.some((a) => a.type === 'story' && a.storyId === 's1'));
    assert.equal(normalizeInstagramMessage({ reply_to: { story: { url: 'su', id: 's1' } } }).type, 'story_reply');
    assert.equal(normalizeInstagramMessage({ is_unsupported: true }).type, 'unsupported');
    assert.equal(previewText('story_mention', null), '📣 Mentioned you in a story');
});

test('IG and Messenger processors ignore each other\'s payloads', async () => {
    const { env } = await connected();
    const ig = await processWebhookPayload({ db: env.db, payload: igPayload(IG_ACCOUNT_ID, [igMessage(IG_ACCOUNT_ID, CUSTOMER, 'm')]) });
    assert.ok(ig.skipped, 'Messenger processor skips instagram object');
    const fb = await processInstagramWebhook({ db: env.db, payload: { object: 'page', entry: [] } });
    assert.ok(fb.skipped, 'Instagram processor skips page object');
    assert.equal(env.db.all('social_messages').length, 0);
});

test('IG webhook: disconnected account no longer receives events', async () => {
    const { env, connection } = await connected();
    const { disconnectConnection } = await import('../../lib/instagram/connections.js');
    await disconnectConnection({ db: env.db, graph: env.graph, userId: MERCHANT_A, connectionId: connection.id });
    const s = await processInstagramWebhook({ db: env.db, graph: env.graph, payload: igPayload(IG_ACCOUNT_ID, [igMessage(IG_ACCOUNT_ID, CUSTOMER, 'late')]) });
    assert.equal(s.ignored, 1);
    assert.equal(env.db.all('social_messages').length, 0);
    // and merchant B cannot see A's data via listConnections
    const { listConnections } = await import('../../lib/instagram/connections.js');
    assert.equal((await listConnections(env.db, MERCHANT_B)).length, 0);
});

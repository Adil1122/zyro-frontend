import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { readFileSync } from 'node:fs';

/**
 * 19. WhatsApp regression checks — the Messenger work must not change WhatsApp behaviour.
 * Covers the WhatsApp modules that can run outside Next.js, and confirms the WhatsApp webhook
 * route and tables are separate from Messenger's.
 */

const media = await import('../../lib/whatsappMedia.js');
const signup = await import('../../lib/whatsappSignupChannel.js');
const { encryptToken, decryptToken } = await import('../../lib/whatsappCrypto.js');
const messengerWebhook = await import('../../lib/messenger/webhook.js');

test('WhatsApp media extraction (voice note, document, text)', () => {
    const voice = media.extractWhatsAppMedia({ type: 'audio', audio: { id: '123', mime_type: 'audio/ogg; codecs=opus', voice: true } });
    assert.deepEqual(voice, { messageType: 'audio', mediaId: '123', mimeType: 'audio/ogg; codecs=opus', filename: null, caption: null, isVoice: true });
    assert.equal(media.mediaDisplayText(voice), '🎤 Voice message');
    const doc = media.extractWhatsAppMedia({ type: 'document', document: { id: '9', filename: 'invoice.pdf' } });
    assert.equal(media.mediaDisplayText(doc), '📄 invoice.pdf');
    assert.equal(media.extractWhatsAppMedia({ type: 'text', text: { body: 'hi' } }), null);
    assert.deepEqual(media.mediaColumns(null), {});
});

test('WhatsApp insert falls back to text-only when media columns are missing', async () => {
    const inserted = [];
    const db = { from: () => ({ insert: async (row) => { inserted.push(row); return inserted.length === 1 ? { error: { message: 'column "media_id" does not exist' } } : { error: null }; } }) };
    await media.insertWaMessage(db, { message_text: 'x' }, { messageType: 'image', mediaId: '1' });
    assert.equal(inserted.length, 2);
    assert.equal(inserted[1].media_id, undefined);
});

test('WhatsApp Embedded Signup messages: only facebook.com origins accepted', () => {
    const data = JSON.stringify({ type: 'WA_EMBEDDED_SIGNUP', event: 'FINISH', data: { waba_id: '1' } });
    assert.equal(signup.parseEmbeddedSignupMessage({ origin: 'https://www.facebook.com', data }).event, 'FINISH');
    assert.equal(signup.parseEmbeddedSignupMessage({ origin: 'https://evil-facebook.com', data }), null);
    assert.equal(signup.parseEmbeddedSignupMessage({ origin: 'https://www.facebook.com', data: '{"type":"OTHER"}' }), null);
});

test('WhatsApp token encryption still round-trips (format unchanged)', () => {
    const enc = encryptToken('wa-token');
    assert.match(enc, /^enc:v1:/);
    assert.equal(decryptToken(enc), 'wa-token');
    assert.equal(decryptToken('legacy-plain'), 'legacy-plain', 'legacy plaintext WhatsApp tokens still readable');
});

test('Messenger processing ignores WhatsApp webhook payloads', async () => {
    const res = await messengerWebhook.processWebhookPayload({ db: null, payload: { object: 'whatsapp_business_account', entry: [{ id: '1' }] } });
    assert.equal(res.skipped, true);
});

test('WhatsApp webhook route is separate and untouched by Messenger code', () => {
    const wa = readFileSync(new URL('../../app/api/whatsapp/webhook/messages/route.js', import.meta.url), 'utf8');
    assert.ok(!/messenger|social_/i.test(wa), 'WhatsApp webhook does not reference Messenger tables');
    const fb = readFileSync(new URL('../../app/api/messenger/webhook/route.js', import.meta.url), 'utf8');
    assert.ok(!/wa_messages|wa_conversations|whatsapp_connections/.test(fb), 'Messenger webhook does not touch WhatsApp tables');
});

import crypto from 'node:crypto';

/**
 * AES-256-GCM encryption for Facebook Page / user access tokens.
 * Same serialized format as lib/whatsappCrypto.js ("enc:v1:<iv>:<tag>:<ciphertext>"), but the key
 * must come from the environment — there is deliberately NO fallback to the Meta app secret or
 * to a hardcoded value, so rotating the app secret never makes stored tokens unreadable.
 */

const ALGORITHM = 'aes-256-gcm';

function resolveKey(rawKey) {
    const raw = rawKey ?? (process.env.SOCIAL_TOKEN_ENCRYPTION_KEY || process.env.WHATSAPP_TOKEN_ENCRYPTION_KEY);
    if (!raw || raw.length < 32) {
        throw new Error('SOCIAL_TOKEN_ENCRYPTION_KEY is not configured (min 32 characters)');
    }
    if (/^[0-9a-fA-F]{64}$/.test(raw)) return Buffer.from(raw, 'hex');
    return crypto.createHash('sha256').update(raw, 'utf8').digest();
}

export function isTokenCryptoConfigured() {
    try { resolveKey(); return true; } catch { return false; }
}

export function encryptAccessToken(plaintext, rawKey) {
    if (!plaintext || typeof plaintext !== 'string') throw new Error('Nothing to encrypt');
    const key = resolveKey(rawKey);
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv(ALGORITHM, key, iv);
    const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
    return `enc:v1:${iv.toString('hex')}:${cipher.getAuthTag().toString('hex')}:${ciphertext.toString('hex')}`;
}

/** Decrypts a stored token. Throws on tampering or a wrong key; never accepts plaintext. */
export function decryptAccessToken(serialized, rawKey) {
    if (!serialized || typeof serialized !== 'string' || !serialized.startsWith('enc:v1:')) {
        throw new Error('Stored token is missing or not encrypted');
    }
    const parts = serialized.split(':');
    if (parts.length !== 5) throw new Error('Malformed encrypted token');
    const [, , ivHex, tagHex, dataHex] = parts;
    const decipher = crypto.createDecipheriv(ALGORITHM, resolveKey(rawKey), Buffer.from(ivHex, 'hex'));
    decipher.setAuthTag(Buffer.from(tagHex, 'hex'));
    return Buffer.concat([decipher.update(Buffer.from(dataHex, 'hex')), decipher.final()]).toString('utf8');
}

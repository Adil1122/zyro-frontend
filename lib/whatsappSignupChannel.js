/**
 * Browser-side plumbing for WhatsApp Embedded Signup between the Settings page (opener)
 * and /meta-callback (running in the Meta signup popup). Both are on the same origin.
 *
 * - Result channel: /meta-callback → Settings, via BroadcastChannel (window.opener can be
 *   severed by Facebook's Cross-Origin-Opener-Policy while the popup is on facebook.com).
 * - Session info: Meta posts `WA_EMBEDDED_SIGNUP` (waba_id, phone_number_id) to the OPENER
 *   window only, never in the redirect URL. Settings saves it to localStorage, keyed by the
 *   signup `state`, so /meta-callback can send it to the server with the code.
 */

export const WA_SIGNUP_CHANNEL = 'zyro-whatsapp-signup';
export const WA_SIGNUP_RESULT = 'WA_SIGNUP_RESULT';
const SESSION_INFO_KEY = 'zyro_wa_es_session_info';
const SESSION_INFO_MAX_AGE_MS = 15 * 60 * 1000; // matches server signup session expiry

/** @param {{ success: boolean, cancelled?: boolean, error?: string, displayPhoneNumber?: string }} result */
export function broadcastSignupResult(result) {
    if (typeof window === 'undefined' || typeof BroadcastChannel === 'undefined') return;
    try {
        const channel = new BroadcastChannel(WA_SIGNUP_CHANNEL);
        channel.postMessage({ type: WA_SIGNUP_RESULT, ...result });
        channel.close();
    } catch {
        // Older browsers: the Settings page falls back to polling the connection status
    }
}

/** Subscribe to signup results. Returns an unsubscribe function. */
export function onSignupResult(handler) {
    if (typeof window === 'undefined' || typeof BroadcastChannel === 'undefined') return () => {};
    const channel = new BroadcastChannel(WA_SIGNUP_CHANNEL);
    channel.onmessage = (event) => {
        if (event?.data?.type === WA_SIGNUP_RESULT) handler(event.data);
    };
    return () => channel.close();
}

function isFacebookOrigin(origin) {
    try {
        const host = new URL(origin).hostname;
        return host === 'facebook.com' || host.endsWith('.facebook.com');
    } catch {
        return false;
    }
}

/**
 * Parse a window `message` event from Meta's Embedded Signup.
 * Returns { event, data } (event: FINISH | CANCEL | ERROR | ...) or null if not an ES message.
 */
export function parseEmbeddedSignupMessage(event) {
    if (!event?.origin || !isFacebookOrigin(event.origin)) return null;
    try {
        const payload = typeof event.data === 'string' ? JSON.parse(event.data) : event.data;
        if (payload?.type !== 'WA_EMBEDDED_SIGNUP') return null;
        return { event: payload.event || null, data: payload.data || {} };
    } catch {
        return null;
    }
}

/** @param {{ state: string, wabaId?: string, phoneNumberId?: string, businessId?: string }} info */
export function saveSessionInfo(info) {
    try {
        localStorage.setItem(SESSION_INFO_KEY, JSON.stringify({ ...info, savedAt: Date.now() }));
    } catch {
        // Storage unavailable — server falls back to discovering the WABA from the token
    }
}

/** Read saved session info for this signup `state` (null if missing, stale or for another attempt). */
export function readSessionInfo(state) {
    try {
        const raw = localStorage.getItem(SESSION_INFO_KEY);
        if (!raw) return null;
        const info = JSON.parse(raw);
        if (!info?.savedAt || Date.now() - info.savedAt > SESSION_INFO_MAX_AGE_MS) return null;
        if (state && info.state !== state) return null;
        return info;
    } catch {
        return null;
    }
}

export function clearSessionInfo() {
    try {
        localStorage.removeItem(SESSION_INFO_KEY);
    } catch { }
}

/** Wait briefly for session info — Meta's FINISH message can land just after the redirect. */
export async function waitForSessionInfo(state, timeoutMs = 3000) {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
        const info = readSessionInfo(state);
        if (info || Date.now() >= deadline) return info;
        await new Promise((r) => setTimeout(r, 200));
    }
}

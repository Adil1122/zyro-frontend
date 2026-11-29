/**
 * Same-origin browser channel used by /meta-callback (running in the Meta signup popup)
 * to tell the Settings page the result of a WhatsApp Embedded Signup.
 *
 * BroadcastChannel is used instead of window.opener.postMessage because Facebook's pages
 * can sever the opener link (Cross-Origin-Opener-Policy) while the popup is on facebook.com.
 */

export const WA_SIGNUP_CHANNEL = 'zyro-whatsapp-signup';
export const WA_SIGNUP_RESULT = 'WA_SIGNUP_RESULT';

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

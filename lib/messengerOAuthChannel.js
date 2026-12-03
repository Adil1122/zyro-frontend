/**
 * Browser-side channel between the Facebook login popup (/messenger-callback) and the
 * Settings page. BroadcastChannel works even when Meta's COOP headers sever window.opener.
 * Only the OAuth `state` and permission names travel here — never tokens.
 */
const CHANNEL = 'zyro-messenger-oauth';

export function broadcastMessengerResult(result) {
    if (typeof window === 'undefined' || typeof BroadcastChannel === 'undefined') return false;
    try {
        const ch = new BroadcastChannel(CHANNEL);
        ch.postMessage({ ...result, at: Date.now() });
        ch.close();
        return true;
    } catch {
        return false;
    }
}

/** Subscribes to popup results; returns an unsubscribe function */
export function onMessengerResult(handler) {
    if (typeof window === 'undefined' || typeof BroadcastChannel === 'undefined') return () => {};
    const ch = new BroadcastChannel(CHANNEL);
    ch.onmessage = (e) => handler(e.data || {});
    return () => ch.close();
}

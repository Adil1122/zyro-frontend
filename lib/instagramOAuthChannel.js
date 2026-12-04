/**
 * Browser-side channel between the Instagram login popup (/instagram-callback) and Settings.
 * Only the result and the public connection summary travel here — never tokens.
 */
const CHANNEL = 'zyro-instagram-oauth';

export function broadcastInstagramResult(result) {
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
export function onInstagramResult(handler) {
    if (typeof window === 'undefined' || typeof BroadcastChannel === 'undefined') return () => {};
    const ch = new BroadcastChannel(CHANNEL);
    ch.onmessage = (e) => handler(e.data || {});
    return () => ch.close();
}

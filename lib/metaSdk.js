/**
 * Browser-side helpers for Meta's official WhatsApp Embedded Signup (JS SDK + FB.login).
 *
 * Flow (per Meta docs):
 *   1. Load https://connect.facebook.net/en_US/sdk.js and FB.init({ appId, version }).
 *   2. On a user click, call FB.login(cb, { config_id, response_type: 'code', override_default_response_type: true, extras: { setup: {} } }).
 *   3. Meta posts a `WA_EMBEDDED_SIGNUP` message (FINISH / CANCEL / ERROR) with waba_id + phone_number_id.
 *   4. The FB.login callback receives `authResponse.code` (valid 5 minutes) only when the user clicks Finish.
 *   5. The code is exchanged server-side (client_id + client_secret + code, no redirect_uri).
 */

export const META_APP_ID = process.env.NEXT_PUBLIC_META_APP_ID || '2070163980283029';
export const META_CONFIG_ID = process.env.NEXT_PUBLIC_META_CONFIG_ID || '2329644037853553';
export const META_SDK_VERSION = process.env.NEXT_PUBLIC_META_GRAPH_API_VERSION || 'v26.0';

let sdkPromise = null;

/** Load and initialise the Facebook JS SDK once. Resolves with window.FB. */
export function loadFacebookSdk() {
    if (typeof window === 'undefined') return Promise.reject(new Error('Facebook SDK can only load in the browser'));
    if (sdkPromise) return sdkPromise;

    sdkPromise = new Promise((resolve, reject) => {
        const init = () => {
            try {
                window.FB.init({
                    appId: META_APP_ID,
                    autoLogAppEvents: true,
                    xfbml: false,
                    version: META_SDK_VERSION,
                });
                resolve(window.FB);
            } catch (err) {
                sdkPromise = null;
                reject(err);
            }
        };

        if (window.FB) {
            init();
            return;
        }

        const script = document.createElement('script');
        script.id = 'facebook-jssdk';
        script.src = 'https://connect.facebook.net/en_US/sdk.js';
        script.async = true;
        script.defer = true;
        script.crossOrigin = 'anonymous';
        script.onload = () => {
            if (window.FB) init();
            else {
                sdkPromise = null;
                reject(new Error('Facebook SDK loaded but FB is unavailable'));
            }
        };
        script.onerror = () => {
            sdkPromise = null;
            reject(new Error('Could not load the Facebook SDK (blocked by an ad blocker or network?)'));
        };
        document.body.appendChild(script);
    });

    return sdkPromise;
}

export function isFacebookSdkReady() {
    return typeof window !== 'undefined' && Boolean(window.FB) && Boolean(sdkPromise);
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
 * Open Meta's Embedded Signup popup. MUST be called synchronously from a click handler
 * (after loadFacebookSdk() has resolved) or the browser may block the popup.
 *
 * Resolves with { code, wabaId, phoneNumberId, event } when the user clicks Finish.
 * Rejects with an Error (err.cancelled === true when the user abandoned the flow).
 */
export function launchWhatsAppEmbeddedSignup() {
    const FB = typeof window !== 'undefined' ? window.FB : null;
    if (!FB) return Promise.reject(new Error('Meta SDK is not loaded yet. Please try again in a moment.'));

    return new Promise((resolve, reject) => {
        let sessionEvent = null;
        let sessionData = null;

        const listener = (event) => {
            if (!event.origin || !isFacebookOrigin(event.origin)) return;
            try {
                const payload = typeof event.data === 'string' ? JSON.parse(event.data) : event.data;
                if (payload?.type !== 'WA_EMBEDDED_SIGNUP') return;
                sessionEvent = payload.event || null;
                sessionData = payload.data || {};
            } catch {
                // Non-JSON messages from the SDK are ignored
            }
        };
        window.addEventListener('message', listener);

        // NOTE: Meta's SDK rejects async callbacks, so this must stay a plain function.
        FB.login(
            (response) => {
                const code = response?.authResponse?.code || null;
                // The session-info message can arrive just after the callback — give it a moment.
                setTimeout(() => {
                    window.removeEventListener('message', listener);

                    if (code) {
                        resolve({
                            code,
                            wabaId: sessionData?.waba_id || null,
                            phoneNumberId: sessionData?.phone_number_id || null,
                            event: sessionEvent,
                        });
                        return;
                    }

                    if (sessionEvent === 'ERROR') {
                        reject(new Error(sessionData?.error_message || 'Meta reported an error during onboarding.'));
                        return;
                    }

                    const step = sessionData?.current_step ? ` (stopped at: ${sessionData.current_step})` : '';
                    const err = new Error(`Meta onboarding was not completed${step}.`);
                    err.cancelled = true;
                    reject(err);
                }, 800);
            },
            {
                config_id: META_CONFIG_ID,
                response_type: 'code',
                override_default_response_type: true,
                extras: { setup: {} },
            }
        );
    });
}

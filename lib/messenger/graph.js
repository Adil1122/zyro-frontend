import crypto from 'node:crypto';

/**
 * Minimal Meta Graph API client for Messenger.
 * - fetch is injectable (tests use mocked responses; nothing real is ever sent in tests)
 * - every call with a token carries appsecret_proof when the app secret is known
 * - Meta errors are normalized into MetaApiError with classification flags
 * - tokens are never included in thrown messages or logs
 */

export class MetaApiError extends Error {
    constructor(message, { status = 0, code = null, subcode = null, type = null, fbtraceId = null, transient = false } = {}) {
        super(message);
        this.name = 'MetaApiError';
        this.status = status;
        this.code = code;
        this.subcode = subcode;
        this.type = type;
        this.fbtraceId = fbtraceId;
        this.transient = transient;
    }

    /** Token expired, invalidated (password change, logout) or app removed */
    get isTokenInvalid() {
        return this.code === 190 || this.code === 102 || this.type === 'OAuthException' && [458, 460, 463, 464, 467].includes(this.subcode);
    }

    /** 24-hour window closed (Messenger 2018278, Instagram 2534022) */
    get isOutsideWindow() {
        return this.code === 10 && (this.subcode === 2018278 || this.subcode === 2534022);
    }

    /** Permission removed or never granted */
    get isPermissionError() {
        if (this.isOutsideWindow) return false;
        return this.code === 10 || this.code === 3 || (this.code >= 200 && this.code <= 299);
    }

    get isRateLimited() {
        return [4, 17, 32, 613, 80006].includes(this.code);
    }

    /** Safe to retry later */
    get isRetryable() {
        return this.transient || this.isRateLimited || this.code === 1 || this.code === 2 || this.code === 1200 || this.status >= 500;
    }
}

export function appSecretProof(accessToken, appSecret) {
    return crypto.createHmac('sha256', appSecret).update(accessToken).digest('hex');
}

export function createGraphClient({ version = 'v26.0', appSecret = '', fetchImpl = globalThis.fetch, timeoutMs = 15000, baseUrl = 'https://graph.facebook.com' } = {}) {
    const base = `${baseUrl.replace(/\/+$/, '')}/${version}`;

    async function call(method, path, { token, query = {}, body, form, timeout = timeoutMs } = {}) {
        const url = new URL(path.startsWith('http') ? path : `${base}/${path.replace(/^\/+/, '')}`);
        for (const [k, v] of Object.entries(query)) {
            if (v !== undefined && v !== null) url.searchParams.set(k, Array.isArray(v) ? v.join(',') : String(v));
        }
        const headers = {};
        if (token) {
            headers.Authorization = `Bearer ${token}`;
            if (appSecret) url.searchParams.set('appsecret_proof', appSecretProof(token, appSecret));
        }
        let payload;
        if (form) {
            payload = form; // FormData (attachment upload)
        } else if (body !== undefined) {
            headers['Content-Type'] = 'application/json';
            payload = JSON.stringify(body);
        }

        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), timeout);
        let res;
        try {
            res = await fetchImpl(url.toString(), { method, headers, body: payload, signal: controller.signal, cache: 'no-store' });
        } catch (err) {
            throw new MetaApiError(err.name === 'AbortError' ? 'Meta did not respond in time' : `Could not reach Meta: ${err.message}`, { transient: true });
        } finally {
            clearTimeout(timer);
        }

        let data = null;
        try { data = await res.json(); } catch { data = null; }

        if (!res.ok || data?.error) {
            // graph.* returns { error: {...} }; api.instagram.com returns { error_type, code, error_message }
            const e = (data?.error && typeof data.error === 'object') ? data.error
                : data?.error_message ? { message: data.error_message, code: data.code, type: data.error_type } : {};
            throw new MetaApiError(e.error_user_msg || e.message || `Meta request failed (${res.status})`, {
                status: res.status,
                code: e.code ?? null,
                subcode: e.error_subcode ?? null,
                type: e.type ?? null,
                fbtraceId: e.fbtrace_id ?? null,
                transient: Boolean(e.is_transient),
            });
        }
        return data;
    }

    return {
        get: (path, opts) => call('GET', path, opts),
        post: (path, opts) => call('POST', path, opts),
        delete: (path, opts) => call('DELETE', path, opts),
        /** Follows paging.next for list endpoints (bounded) */
        async getAll(path, opts = {}, maxPages = 10) {
            const items = [];
            let next = null;
            let page = await call('GET', path, opts);
            for (let i = 0; i < maxPages; i++) {
                items.push(...(page?.data || []));
                next = page?.paging?.next;
                if (!next) break;
                // paging.next already contains the query; only the token header is re-sent
                page = await call('GET', next, { token: opts.token });
            }
            return items;
        },
    };
}

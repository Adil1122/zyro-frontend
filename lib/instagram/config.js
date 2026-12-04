/**
 * Instagram Direct Messages — Instagram API with Instagram Login.
 * Environment only, no hardcoded credentials. Relative imports only (unit-tested with node:test).
 *
 * The Instagram App ID / secret are NOT the Meta App ID / secret: they are shown in the Meta app
 * dashboard under Instagram → API setup with Instagram login → Business login settings.
 */

// Business Login scopes for DMs (Instagram Login flow — not instagram_basic / pages_*)
export const INSTAGRAM_SCOPES = Object.freeze([
    'instagram_business_basic',
    'instagram_business_manage_messages',
]);
export const REQUIRED_SCOPES = INSTAGRAM_SCOPES;

// Account-level webhook fields Zyro subscribes each connected account to.
// Echoes of messages the business sends arrive on `messages` with is_echo: true.
export const WEBHOOK_FIELDS = Object.freeze([
    'messages',
    'messaging_postbacks',
    'messaging_seen',
    'message_reactions',
    'messaging_referral',
]);
export const REQUIRED_WEBHOOK_FIELDS = Object.freeze(['messages']);

// Instagram professional account types that can use the Messaging API
export const SUPPORTED_ACCOUNT_TYPES = Object.freeze(['BUSINESS', 'MEDIA_CREATOR']);

export const OAUTH_SESSION_TTL_MS = 20 * 60 * 1000;
export const MESSAGING_WINDOW_MS = 24 * 60 * 60 * 1000;

// Long-lived tokens last 60 days; refresh once a token is ≥24 h old and within this window of expiry
export const TOKEN_MIN_AGE_MS = 24 * 60 * 60 * 1000;
export const TOKEN_REFRESH_WINDOW_MS = 20 * 24 * 60 * 60 * 1000;

export const INSTAGRAM_GRAPH_BASE = 'https://graph.instagram.com';
export const INSTAGRAM_OAUTH_TOKEN_URL = 'https://api.instagram.com/oauth/access_token';
export const INSTAGRAM_AUTHORIZE_URL = 'https://www.instagram.com/oauth/authorize';

export function getInstagramConfig(env = process.env) {
    const appUrl = (env.NEXT_PUBLIC_APP_URL || 'https://www.zyroocloud.com').replace(/\/+$/, '');
    return {
        appId: env.INSTAGRAM_APP_ID || '',
        appSecret: env.INSTAGRAM_APP_SECRET || '',
        // Webhooks may be signed with the Meta app secret depending on dashboard setup; both are ours
        metaAppId: env.META_APP_ID || env.NEXT_PUBLIC_META_APP_ID || '',
        metaAppSecret: env.META_APP_SECRET || '',
        graphVersion: env.INSTAGRAM_GRAPH_API_VERSION || 'v27.0',
        redirectUri: env.INSTAGRAM_OAUTH_REDIRECT_URI || `${appUrl}/instagram-callback`,
        verifyToken: env.INSTAGRAM_WEBHOOK_VERIFY_TOKEN || '',
        appUrl,
    };
}

export function missingConfig(config, keys = ['appId', 'appSecret']) {
    return keys.filter((k) => !config[k]);
}

export const ENV_NAMES = Object.freeze({ appId: 'INSTAGRAM_APP_ID', appSecret: 'INSTAGRAM_APP_SECRET', verifyToken: 'INSTAGRAM_WEBHOOK_VERIFY_TOKEN' });

/**
 * Instagram Direct Messages — Instagram API with Unified Login.
 *
 * Unified Login = Facebook Login for Business with an "Instagram Login Compatible" configuration:
 * merchants log in with Instagram OR Facebook, choose their Instagram account(s) in Meta's dialog,
 * and Zyro receives a Business Integration System User token (non-expiring by default).
 * Calls go to graph.facebook.com with the Meta app (not graph.instagram.com).
 *
 * Environment only, no hardcoded credentials. Relative imports only (unit-tested with node:test).
 */

// Permissions the configuration must grant for DMs (set in the Meta dashboard configuration)
export const REQUIRED_SCOPES = Object.freeze(['instagram_basic', 'instagram_manage_messages']);

// Account-level webhook fields Zyro subscribes each connected Instagram account to
export const WEBHOOK_FIELDS = Object.freeze([
    'messages',
    'messaging_postbacks',
    'messaging_seen',
    'message_reactions',
    'messaging_referral',
]);
export const REQUIRED_WEBHOOK_FIELDS = Object.freeze(['messages']);

export const OAUTH_SESSION_TTL_MS = 20 * 60 * 1000;
export const MESSAGING_WINDOW_MS = 24 * 60 * 60 * 1000;

export const AUTH_METHOD = 'unified_login';

export function getInstagramConfig(env = process.env) {
    const appUrl = (env.NEXT_PUBLIC_APP_URL || 'https://www.zyroocloud.com').replace(/\/+$/, '');
    return {
        appId: env.META_APP_ID || env.NEXT_PUBLIC_META_APP_ID || '',
        appSecret: env.META_APP_SECRET || '',
        // Facebook Login for Business configuration labelled "Instagram Login Compatible"
        configId: env.META_INSTAGRAM_CONFIG_ID || '',
        graphVersion: env.INSTAGRAM_GRAPH_API_VERSION || 'v27.0',
        redirectUri: env.INSTAGRAM_OAUTH_REDIRECT_URI || `${appUrl}/instagram-callback`,
        verifyToken: env.INSTAGRAM_WEBHOOK_VERIFY_TOKEN || '',
        appUrl,
    };
}

export function missingConfig(config, keys = ['appId', 'appSecret', 'configId']) {
    return keys.filter((k) => !config[k]);
}

export const ENV_NAMES = Object.freeze({
    appId: 'NEXT_PUBLIC_META_APP_ID',
    appSecret: 'META_APP_SECRET',
    configId: 'META_INSTAGRAM_CONFIG_ID',
    verifyToken: 'INSTAGRAM_WEBHOOK_VERIFY_TOKEN',
});

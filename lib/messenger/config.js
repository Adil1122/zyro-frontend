/**
 * Facebook Messenger configuration — environment only, no hardcoded credentials.
 * Relative imports only (unit-tested with node:test).
 */

// Permissions needed for Page discovery, inbox messaging and webhook subscription
export const MESSENGER_SCOPES = Object.freeze([
    'pages_show_list',
    'pages_messaging',
    'pages_manage_metadata',
    'pages_read_engagement',
]);

// Without these two the integration cannot work at all
export const REQUIRED_SCOPES = Object.freeze(['pages_messaging', 'pages_manage_metadata']);

// Page webhook fields Zyro subscribes each connected Page to
export const WEBHOOK_FIELDS = Object.freeze([
    'messages',
    'message_echoes',
    'message_deliveries',
    'message_reads',
    'message_reactions',
    'messaging_postbacks',
    'messaging_referrals',
]);

// Fields that must be confirmed before a Page is shown as Connected
export const REQUIRED_WEBHOOK_FIELDS = Object.freeze(['messages']);

// Page tasks that allow replying to messages
export const MESSAGING_TASKS = Object.freeze(['MESSAGING', 'MODERATE', 'MANAGE']);

export const OAUTH_SESSION_TTL_MS = 20 * 60 * 1000;
export const MESSAGING_WINDOW_MS = 24 * 60 * 60 * 1000;

export function getMessengerConfig(env = process.env) {
    const appUrl = (env.NEXT_PUBLIC_APP_URL || 'https://www.zyroocloud.com').replace(/\/+$/, '');
    return {
        appId: env.META_APP_ID || env.NEXT_PUBLIC_META_APP_ID || '',
        appSecret: env.META_APP_SECRET || '',
        // Facebook Login for Business configuration (User access token, Pages permissions).
        // When empty, the classic scope-based dialog is used.
        configId: env.META_MESSENGER_CONFIG_ID || env.NEXT_PUBLIC_META_MESSENGER_CONFIG_ID || '',
        graphVersion: env.META_GRAPH_API_VERSION || 'v26.0',
        redirectUri: env.MESSENGER_OAUTH_REDIRECT_URI || `${appUrl}/messenger-callback`,
        verifyToken: env.MESSENGER_WEBHOOK_VERIFY_TOKEN || '',
    };
}

/** Lists missing settings so routes can fail with a clear message instead of a Meta error */
export function missingConfig(config, keys = ['appId', 'appSecret']) {
    return keys.filter((k) => !config[k]);
}

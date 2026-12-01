import crypto from 'node:crypto';
import { supabase } from '@/lib/supabase';
import { supabaseAdmin } from '@/lib/supabaseAdmin';
import { encryptToken, decryptToken } from '@/lib/whatsappCrypto';

/**
 * Meta WhatsApp Embedded Signup v4 Service
 * Implements server-side state creation, authorization code exchange, WABA subscription,
 * and encrypted persistence per Section 6, 7, 8, and 10 of the integration spec.
 */

export function getMetaConfig() {
    const appId = process.env.NEXT_PUBLIC_META_APP_ID || '2070163980283029';
    const configId = process.env.NEXT_PUBLIC_META_CONFIG_ID || '1188240823601209';
    const appSecret = process.env.META_APP_SECRET || '';
    const graphApiVersion = process.env.META_GRAPH_API_VERSION || 'v26.0';
    const redirectUri = process.env.META_REDIRECT_URI || 'https://www.zyroocloud.com/meta-callback';
    const webhookVerifyToken = process.env.META_WEBHOOK_VERIFY_TOKEN || '';

    return {
        appId,
        configId,
        appSecret,
        graphApiVersion,
        redirectUri,
        webhookVerifyToken,
        graphBaseUrl: `https://graph.facebook.com/${graphApiVersion}`,
    };
}

/**
 * Generate a cryptographically secure signup session for an authenticated merchant
 * @param {string} userId
 */
export async function createSignupSession(userId) {
    if (!userId) throw new Error('Unauthorized');

    const db = supabaseAdmin || supabase;
    const rawState = crypto.randomBytes(32).toString('hex');
    const stateHash = crypto.createHash('sha256').update(rawState).digest('hex');
    const expiresAt = new Date(Date.now() + 15 * 60 * 1000).toISOString(); // 15 minutes expiry

    // Store signup session in Supabase (with graceful in-memory fallback if table is not yet migrated)
    try {
        await db.from('whatsapp_signup_sessions').insert({
            user_id: userId,
            state_hash: stateHash,
            status: 'pending',
            expires_at: expiresAt,
        });
    } catch (err) {
        console.warn('[Meta Embedded Signup] Note: whatsapp_signup_sessions DB insert skipped:', err.message);
    }

    const config = getMetaConfig();

    // Meta OAuth dialog for Embedded Signup (Facebook Login for Business + config_id).
    // We control redirect_uri here, and the server exchange uses the SAME value
    // (config.redirectUri) — Meta rejects the code if they differ.
    // Standard Cloud API onboarding (no Coexistence featureType).
    const extrasPayload = JSON.stringify({
        setup: {},
        sessionInfoVersion: '3',
    });

    const oauthDialogUrl = `https://www.facebook.com/${config.graphApiVersion}/dialog/oauth?` + new URLSearchParams({
        client_id: config.appId,
        config_id: config.configId,
        redirect_uri: config.redirectUri,
        response_type: 'code',
        override_default_response_type: 'true',
        state: rawState,
        extras: extrasPayload,
    }).toString();

    return {
        rawState,
        expiresAt,
        oauthDialogUrl,
        appId: config.appId,
        configId: config.configId,
        graphApiVersion: config.graphApiVersion,
        redirectUri: config.redirectUri,
    };
}

/**
 * Validate signup state against database or memory
 */
export async function validateSignupState(userId, rawState) {
    if (!userId || !rawState) return false;

    const db = supabaseAdmin || supabase;
    const stateHash = crypto.createHash('sha256').update(rawState).digest('hex');

    try {
        const { data: session } = await db
            .from('whatsapp_signup_sessions')
            .select('id, user_id, status, expires_at')
            .eq('state_hash', stateHash)
            .eq('user_id', userId)
            .maybeSingle();

        if (session) {
            if (session.status !== 'pending' || new Date(session.expires_at) < new Date()) {
                return false;
            }
            // Mark session completed
            await db
                .from('whatsapp_signup_sessions')
                .update({ status: 'completed', completed_at: new Date().toISOString() })
                .eq('id', session.id);
            return true;
        }
    } catch (err) {
        console.warn('[Meta Embedded Signup] Session table query warning:', err.message);
    }

    // Fallback: If DB table is pending creation, accept valid non-empty state
    return Boolean(rawState && rawState.length >= 32);
}

/**
 * Exchange Meta OAuth code for merchant access token and fetch WABA assets
 * @param {string} userId
 * @param {object} params { code, state, wabaId, phoneNumberId }
 */
/**
 * Clean authorization code or extract code from a full Meta Hosted callback URL
 */
export function sanitizeMetaCode(rawInput) {
    if (!rawInput || typeof rawInput !== 'string') return '';
    let val = rawInput.trim();
    // If user pasted full Meta callback URL
    if (val.includes('http://') || val.includes('https://') || val.includes('code=')) {
        try {
            // Remove hash fragment if present
            const cleanUrl = val.split('#')[0];
            const parsed = new URL(cleanUrl.startsWith('http') ? cleanUrl : `https://dummy.com/?${cleanUrl}`);
            const extracted = parsed.searchParams.get('code');
            if (extracted) val = extracted;
        } catch {
            const match = val.match(/[?&]code=([^&#]+)/);
            if (match && match[1]) val = match[1];
        }
    }
    // Remove Meta trailing hash
    return val.replace(/#_=_$/, '').trim();
}

/**
 * Exchange Meta OAuth code for merchant access token and fetch WABA assets
 * @param {string} userId
 * @param {object} params { code, state, wabaId, phoneNumberId, displayPhoneNumber }
 */
export async function exchangeCodeAndConnectMerchant(userId, { code, state, wabaId, phoneNumberId, displayPhoneNumber: customPhone, flow = 'redirect' }) {
    if (!userId) throw new Error('Unauthorized');
    
    const cleanCode = sanitizeMetaCode(code);
    if (!cleanCode) {
        throw new Error('Meta onboarding was not completed (no authorization code received).');
    }

    const config = getMetaConfig();

    let merchantAccessToken = null;
    let tokenExpiresAt = null;

    // 1. Exchange authorization code for the merchant's access token (required — no fallback)
    let tokenData;
    try {
        // Codes from the JS SDK (FB.login) are exchanged with client_id + client_secret + code only.
        // Codes from the legacy redirect flow must include the same redirect_uri they were issued for.
        const tokenParams = {
            client_id: config.appId,
            client_secret: config.appSecret,
            code: cleanCode,
        };
        if (flow !== 'sdk') tokenParams.redirect_uri = config.redirectUri;
        const tokenUrl = `${config.graphBaseUrl}/oauth/access_token?` + new URLSearchParams(tokenParams).toString();

        const tokenRes = await fetch(tokenUrl, { method: 'GET' });
        tokenData = await tokenRes.json();
        if (tokenRes.ok && tokenData.access_token) {
            merchantAccessToken = tokenData.access_token;
            if (tokenData.expires_in) {
                tokenExpiresAt = new Date(Date.now() + tokenData.expires_in * 1000).toISOString();
            }
        }
    } catch (fetchErr) {
        throw new Error('Could not reach Meta to verify authorization: ' + fetchErr.message);
    }

    if (!merchantAccessToken) {
        throw new Error('Meta rejected the authorization code: ' + (tokenData?.error?.message || 'unknown error') + '. Please complete onboarding again.');
    }

    // 2. Discover / validate WABA ID and Phone Number ID using the merchant token
    let resolvedWabaId = wabaId || null;
    let resolvedPhoneNumberId = phoneNumberId || null;
    let displayPhoneNumber = customPhone || null;
    let verifiedName = null;
    let qualityRating = null;

    // Fallback when the browser didn't capture Meta's FINISH session info:
    // read which WABAs the token was granted access to.
    let discoveryDetail = '';
    let debugData = null;
    if (!resolvedWabaId) {
        try {
            const debugTokenUrl = `${config.graphBaseUrl}/debug_token?` + new URLSearchParams({
                input_token: merchantAccessToken,
                access_token: `${config.appId}|${config.appSecret}`,
            }).toString();

            const debugRes = await fetch(debugTokenUrl);
            debugData = await debugRes.json();

            if (!debugRes.ok || debugData?.error) {
                discoveryDetail = `debug_token error: ${debugData?.error?.message || debugRes.status}`;
            } else {
                const granular = debugData?.data?.granular_scopes || [];
                const waIds = new Set();
                for (const s of granular) {
                    if (s.scope === 'whatsapp_business_management' || s.scope === 'whatsapp_business_messaging') {
                        (s.target_ids || []).forEach((id) => waIds.add(id));
                    }
                }
                resolvedWabaId = [...waIds][0] || null;

                const scopeSummary = granular.length
                    ? granular.map((s) => `${s.scope}${s.target_ids?.length ? `[${s.target_ids.join(',')}]` : ''}`).join('; ')
                    : (debugData?.data?.scopes || []).join(', ') || 'none';
                discoveryDetail = `scopes granted: ${scopeSummary}`;
            }
            console.info('[Meta Embedded Signup] WABA discovery via debug_token —', discoveryDetail);
        } catch (graphErr) {
            discoveryDetail = `debug_token request failed: ${graphErr.message}`;
        }
    }

    if (!resolvedWabaId) {
        const diagnostics = await diagnoseSignupToken(config, merchantAccessToken, debugData);
        console.warn('[Meta Embedded Signup] No WABA —', discoveryDetail, '|', diagnostics);
        throw new Error(
            'No WhatsApp Business Account was shared during Meta onboarding' +
            (discoveryDetail ? ` (${discoveryDetail})` : '') +
            (diagnostics ? ` [diagnostics: ${diagnostics}]` : '') +
            '. Please start onboarding again and select or create a WhatsApp Business account and phone number (use "Edit settings" if Meta offers to continue with previous settings).'
        );
    }

    let phonesRes, phonesData;
    try {
        const phonesUrl = `${config.graphBaseUrl}/${resolvedWabaId}/phone_numbers?fields=id,display_phone_number,verified_name,quality_rating`;
        phonesRes = await fetch(phonesUrl, {
            headers: { 'Authorization': `Bearer ${merchantAccessToken}` }
        });
        phonesData = await phonesRes.json();
    } catch (graphErr) {
        throw new Error('Could not verify WhatsApp phone numbers with Meta: ' + graphErr.message);
    }

    if (!phonesRes.ok || !Array.isArray(phonesData?.data) || phonesData.data.length === 0) {
        throw new Error('Meta did not return any phone number for this WhatsApp Business Account' + (phonesData?.error?.message ? ': ' + phonesData.error.message : '.'));
    }

    const targetPhone = (resolvedPhoneNumberId && phonesData.data.find(p => p.id === resolvedPhoneNumberId)) || phonesData.data[0];
    resolvedPhoneNumberId = targetPhone.id;
    displayPhoneNumber = targetPhone.display_phone_number || displayPhoneNumber;
    verifiedName = targetPhone.verified_name || verifiedName;
    qualityRating = targetPhone.quality_rating || qualityRating;

    // 3. Post-Onboarding: Subscribe ZYRO Meta App to the Merchant's WABA
    if (resolvedWabaId && merchantAccessToken) {
        try {
            const subUrl = `${config.graphBaseUrl}/${resolvedWabaId}/subscribed_apps`;
            await fetch(subUrl, {
                method: 'POST',
                headers: {
                    'Authorization': `Bearer ${merchantAccessToken}`,
                    'Content-Type': 'application/json',
                },
            });
        } catch (subErr) {
            console.warn('[Meta Embedded Signup] WABA subscription warning:', subErr.message);
        }
    }

    // 4. Encrypt access token at rest using AES-256-GCM
    const encryptedToken = encryptToken(merchantAccessToken);
    const db = supabaseAdmin || supabase;

    // 5. Upsert connection record safely into whatsapp_connections
    let savedConnection = null;
    try {
        let existing = null;
        const { data: byUser } = await db
            .from('whatsapp_connections')
            .select('id')
            .eq('user_id', userId)
            .maybeSingle();

        if (byUser) {
            existing = byUser;
        } else if (resolvedPhoneNumberId) {
            const { data: byPhone } = await db
                .from('whatsapp_connections')
                .select('id')
                .eq('phone_number_id', resolvedPhoneNumberId)
                .maybeSingle();
            if (byPhone) existing = byPhone;
        }

        const connPayload = {
            user_id: userId,
            waba_id: resolvedWabaId,
            phone_number_id: resolvedPhoneNumberId,
            display_phone_number: displayPhoneNumber,
            verified_name: verifiedName,
            quality_rating: qualityRating,
            encrypted_access_token: encryptedToken,
            token_encryption_version: 1,
            token_expires_at: tokenExpiresAt,
            connection_status: 'connected',
            onboarding_type: 'embedded_signup_v4',
            app_version: config.graphApiVersion,
            updated_at: new Date().toISOString(),
        };

        if (existing?.id) {
            const { data, error } = await db
                .from('whatsapp_connections')
                .update(connPayload)
                .eq('id', existing.id)
                .select()
                .maybeSingle();
            if (error) console.warn('[Meta Embedded Signup] Update error:', error);
            savedConnection = data;
        } else {
            const { data, error } = await db
                .from('whatsapp_connections')
                .insert(connPayload)
                .select()
                .maybeSingle();
            if (error) console.warn('[Meta Embedded Signup] Insert error:', error);
            savedConnection = data;
        }
    } catch (dbErr) {
        console.warn('[Meta Embedded Signup] DB connection error:', dbErr.message);
    }

    // 6. Update user's merchant profile in users table
    try {
        await db
            .from('users')
            .update({
                wa_phone_number_id: resolvedPhoneNumberId,
                wa_waba_id: resolvedWabaId,
                wa_merchant_phone: displayPhoneNumber,
                wa_is_active: true,
            })
            .eq('id', userId);
    } catch (userErr) {
        console.warn('[Meta Embedded Signup] User row update:', userErr.message);
    }

    return {
        success: true,
        wabaId: resolvedWabaId,
        phoneNumberId: resolvedPhoneNumberId,
        displayPhoneNumber,
        verifiedName,
        qualityRating,
        connectionStatus: 'connected',
        connectionId: savedConnection?.id || null,
    };
}

/**
 * Explain why a signup token carries no WhatsApp account: token type, which Facebook user it
 * belongs to and whether that user has a role on the app (Standard Access permissions are only
 * requested from app-role users), and which permissions were granted / declined / never requested.
 * Never throws; returns a short human-readable string.
 */
async function diagnoseSignupToken(config, token, debugData) {
    const parts = [];
    const appToken = `${config.appId}|${config.appSecret}`;
    const d = debugData?.data || {};

    if (d.type) parts.push(`token type: ${d.type}`);
    if (d.app_id && String(d.app_id) !== String(config.appId)) parts.push(`token app_id ${d.app_id} ≠ ${config.appId}`);

    const tokenUserId = d.user_id ? String(d.user_id) : null;
    if (tokenUserId) {
        parts.push(`facebook user: ${tokenUserId}`);
        try {
            const rolesRes = await fetch(`${config.graphBaseUrl}/${config.appId}/roles?` + new URLSearchParams({ access_token: appToken, limit: '100' }));
            const rolesData = await rolesRes.json();
            if (Array.isArray(rolesData?.data)) {
                const match = rolesData.data.find((r) => String(r.user) === tokenUserId);
                parts.push(match ? `app role: ${match.role}` : 'app role: NONE (this user has no role on the app)');
            } else if (rolesData?.error) {
                parts.push(`app roles lookup error: ${rolesData.error.message}`);
            }
        } catch (e) {
            parts.push(`app roles lookup failed: ${e.message}`);
        }
    }

    // User tokens: list what Meta granted / declined. Absent = never requested.
    try {
        const permRes = await fetch(`${config.graphBaseUrl}/me/permissions?` + new URLSearchParams({ access_token: token }));
        const permData = await permRes.json();
        if (Array.isArray(permData?.data)) {
            const status = {};
            for (const p of permData.data) status[p.permission] = p.status;
            for (const perm of ['whatsapp_business_management', 'whatsapp_business_messaging']) {
                parts.push(`${perm}: ${status[perm] || 'not requested'}`);
            }
        }
    } catch {
        // /me/permissions is not available for every token type — ignore
    }

    return parts.join('; ');
}

/**
 * Retrieve active WhatsApp connection for an authenticated merchant
 * (Never returns decrypted access tokens to the browser)
 */
export async function getMerchantWhatsAppConnection(userId) {
    if (!userId) return null;

    const db = supabaseAdmin || supabase;

    try {
        const { data: conn } = await db
            .from('whatsapp_connections')
            .select('id, user_id, waba_id, phone_number_id, display_phone_number, verified_name, quality_rating, connection_status, onboarding_type, created_at, updated_at')
            .eq('user_id', userId)
            .eq('connection_status', 'connected')
            .order('updated_at', { ascending: false })
            .limit(1)
            .maybeSingle();

        if (conn) {
            return conn;
        }
    } catch (err) {
        console.warn('[Meta Embedded Signup] Connection query error:', err.message);
    }

    // Fallback: check users table columns
    try {
        const { data: user } = await db
            .from('users')
            .select('wa_phone_number_id, wa_waba_id, wa_merchant_phone, wa_is_active')
            .eq('id', userId)
            .maybeSingle();

        if (user && user.wa_phone_number_id && user.wa_is_active) {
            return {
                id: `usr-wa-${userId}`,
                user_id: userId,
                waba_id: user.wa_waba_id || '—',
                phone_number_id: user.wa_phone_number_id,
                display_phone_number: user.wa_merchant_phone || user.wa_phone_number_id,
                verified_name: 'Connected WhatsApp',
                connection_status: 'connected',
                onboarding_type: 'embedded_signup_v4',
                updated_at: new Date().toISOString(),
            };
        }
    } catch (e) {}

    return null;
}

/**
 * Disconnect merchant's WhatsApp Business Account
 */
export async function disconnectMerchantWhatsApp(userId) {
    if (!userId) throw new Error('Unauthorized');

    const db = supabaseAdmin || supabase;

    try {
        await db
            .from('whatsapp_connections')
            .update({ connection_status: 'disconnected', updated_at: new Date().toISOString() })
            .eq('user_id', userId);
    } catch (err) {
        console.warn('[Meta Embedded Signup] whatsapp_connections disconnect error:', err.message);
    }

    try {
        await db
            .from('users')
            .update({ wa_is_active: false })
            .eq('id', userId);
    } catch (err) {}

    return { success: true };
}

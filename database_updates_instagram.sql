-- ═══════════════════════════════════════════════════════════════════════════
-- Instagram Direct Messages inbox — extends the shared social_* model
-- Run in the Supabase SQL editor AFTER database_updates_messenger.sql. Safe to re-run.
--
-- * Messenger rows are unaffected: every new column is nullable or defaulted, and the
--   Messenger code only ever reads rows with channel = 'messenger'.
-- * WhatsApp tables are NOT touched.
-- * Auth method: Instagram API with Instagram Login (no Facebook Page required).
--   encrypted_page_access_token holds the merchant's long-lived Instagram user token
--   (AES-256-GCM, same key as Messenger) for channel = 'instagram'.
-- ═══════════════════════════════════════════════════════════════════════════

-- 1. Connections: allow the instagram channel + Instagram account columns
ALTER TABLE social_connections DROP CONSTRAINT IF EXISTS social_connections_channel_check;
ALTER TABLE social_connections
    ADD CONSTRAINT social_connections_channel_check CHECK (channel IN ('messenger', 'instagram'));

ALTER TABLE social_connections ALTER COLUMN facebook_page_id DROP NOT NULL;

ALTER TABLE social_connections
    ADD COLUMN IF NOT EXISTS instagram_account_id  TEXT,        -- Instagram professional account ID (webhook entry.id)
    ADD COLUMN IF NOT EXISTS instagram_user_id     TEXT,        -- app-scoped Instagram user ID (deauthorize / data deletion callbacks)
    ADD COLUMN IF NOT EXISTS instagram_username    TEXT,
    ADD COLUMN IF NOT EXISTS display_name          TEXT,
    ADD COLUMN IF NOT EXISTS account_type          TEXT,        -- Business | Media_Creator
    ADD COLUMN IF NOT EXISTS auth_method           TEXT,        -- facebook_login (Messenger) | instagram_login
    ADD COLUMN IF NOT EXISTS token_expires_at      TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS token_refreshed_at    TIMESTAMPTZ;

UPDATE social_connections SET auth_method = 'facebook_login' WHERE channel = 'messenger' AND auth_method IS NULL;

-- Each channel must carry its own external ID
ALTER TABLE social_connections DROP CONSTRAINT IF EXISTS social_connections_external_id_check;
ALTER TABLE social_connections
    ADD CONSTRAINT social_connections_external_id_check CHECK (
        (channel = 'messenger' AND facebook_page_id IS NOT NULL)
        OR (channel = 'instagram' AND instagram_account_id IS NOT NULL)
    );

-- One row per merchant + Instagram account (NULLs are distinct, so Messenger rows never collide)
ALTER TABLE social_connections DROP CONSTRAINT IF EXISTS social_connections_merchant_ig_uniq;
ALTER TABLE social_connections
    ADD CONSTRAINT social_connections_merchant_ig_uniq UNIQUE (merchant_id, channel, instagram_account_id);

-- An Instagram account can be live for only ONE merchant → webhooks can never reach two tenants
CREATE UNIQUE INDEX IF NOT EXISTS idx_social_connections_live_ig
    ON social_connections(channel, instagram_account_id)
    WHERE connection_status = 'connected' AND instagram_account_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_social_connections_ig_user ON social_connections(instagram_user_id);
-- Token refresh job
CREATE INDEX IF NOT EXISTS idx_social_connections_token_expiry
    ON social_connections(token_expires_at) WHERE channel = 'instagram' AND connection_status = 'connected';

-- 2. Conversations: Instagram usernames (customer_psid holds the Instagram-scoped ID / IGSID)
ALTER TABLE social_conversations ADD COLUMN IF NOT EXISTS customer_username TEXT;

-- 3. Messages: Instagram-specific types (shared posts/reels, story mentions/replies)
ALTER TABLE social_messages DROP CONSTRAINT IF EXISTS social_messages_message_type_check;
ALTER TABLE social_messages
    ADD CONSTRAINT social_messages_message_type_check CHECK (message_type IN (
        'text','image','video','audio','file','sticker','postback','referral','fallback','unsupported',
        'share','story_mention','story_reply'
    ));

NOTIFY pgrst, 'reload schema';

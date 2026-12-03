-- ═══════════════════════════════════════════════════════════════════════════
-- Facebook Messenger inbox — shared social_* messaging model
-- Run in the Supabase SQL editor. Safe to re-run.
--
-- * WhatsApp tables (wa_conversations, wa_messages, whatsapp_connections) are NOT touched.
-- * channel column is limited to 'messenger' for now; widen the CHECK when Instagram is added.
-- * RLS is ENABLED with NO policies: the anon/publishable key (shipped to browsers) cannot
--   read or write these tables. Only the server (SUPABASE_SERVICE_ROLE_KEY) can.
-- * Composite foreign keys (id, merchant_id) make it impossible for a conversation or message
--   to point at a connection/conversation that belongs to another merchant.
-- ═══════════════════════════════════════════════════════════════════════════

-- 1. OAuth sessions (CSRF state + short-lived holder of the user token between
--    "authorize" and "choose Pages"; the token is wiped when the flow completes)
CREATE TABLE IF NOT EXISTS social_oauth_sessions (
    id                       UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id                  UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    channel                  TEXT NOT NULL DEFAULT 'messenger',
    state_hash               TEXT NOT NULL UNIQUE,
    status                   TEXT NOT NULL DEFAULT 'pending'
                             CHECK (status IN ('pending','authorizing','authorized','completed','expired','failed')),
    encrypted_user_token     TEXT,
    facebook_user_id         TEXT,
    granted_permissions      TEXT[] NOT NULL DEFAULT '{}',
    declined_permissions     TEXT[] NOT NULL DEFAULT '{}',
    error                    TEXT,
    expires_at               TIMESTAMPTZ NOT NULL,
    created_at               TIMESTAMPTZ NOT NULL DEFAULT now(),
    completed_at             TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_social_oauth_user ON social_oauth_sessions(user_id);

-- 2. Connections (one row per merchant + Facebook Page)
CREATE TABLE IF NOT EXISTS social_connections (
    id                           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    merchant_id                  UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    channel                      TEXT NOT NULL DEFAULT 'messenger' CHECK (channel IN ('messenger')),
    facebook_page_id             TEXT NOT NULL,
    page_name                    TEXT,
    page_profile_picture         TEXT,
    facebook_user_id             TEXT,          -- who authorized it (used by the deauthorize callback)
    encrypted_page_access_token  TEXT,          -- NULL once disconnected
    token_encryption_version     INTEGER NOT NULL DEFAULT 1,
    connection_status            TEXT NOT NULL DEFAULT 'pending'
                                 CHECK (connection_status IN ('pending','connected','disconnected','token_invalid','permission_revoked','error')),
    permissions                  TEXT[] NOT NULL DEFAULT '{}',
    page_tasks                   TEXT[] NOT NULL DEFAULT '{}',
    webhook_subscribed           BOOLEAN NOT NULL DEFAULT false,
    webhook_fields               TEXT[] NOT NULL DEFAULT '{}',
    last_error                   TEXT,
    connected_at                 TIMESTAMPTZ,
    last_verified_at             TIMESTAMPTZ,
    disconnected_at              TIMESTAMPTZ,
    created_at                   TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at                   TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT social_connections_merchant_page_uniq UNIQUE (merchant_id, channel, facebook_page_id),
    CONSTRAINT social_connections_id_merchant_uniq UNIQUE (id, merchant_id)
);
-- A Page can be live for only ONE merchant at a time → webhook events can never be routed to two tenants
CREATE UNIQUE INDEX IF NOT EXISTS idx_social_connections_live_page
    ON social_connections(channel, facebook_page_id) WHERE connection_status = 'connected';
CREATE INDEX IF NOT EXISTS idx_social_connections_merchant ON social_connections(merchant_id);
CREATE INDEX IF NOT EXISTS idx_social_connections_fb_user ON social_connections(facebook_user_id);

-- 3. Conversations (one per Page + customer PSID)
CREATE TABLE IF NOT EXISTS social_conversations (
    id                         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    merchant_id                UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    connection_id              UUID NOT NULL,
    channel                    TEXT NOT NULL DEFAULT 'messenger',
    external_conversation_id   TEXT,
    customer_psid              TEXT NOT NULL,
    customer_name              TEXT,
    customer_profile_picture   TEXT,
    last_message               TEXT,
    last_message_at            TIMESTAMPTZ,
    last_inbound_at            TIMESTAMPTZ,      -- start of the 24-hour messaging window
    unread_count               INTEGER NOT NULL DEFAULT 0 CHECK (unread_count >= 0),
    conversation_status        TEXT NOT NULL DEFAULT 'open' CHECK (conversation_status IN ('open','pending','resolved')),
    assigned_to                TEXT,             -- team_members.id (validated in the API; no FK because the live id type is unconfirmed)
    created_at                 TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at                 TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT social_conversations_conn_fk FOREIGN KEY (connection_id, merchant_id)
        REFERENCES social_connections(id, merchant_id) ON DELETE CASCADE,
    CONSTRAINT social_conversations_psid_uniq UNIQUE (connection_id, customer_psid),
    CONSTRAINT social_conversations_id_merchant_uniq UNIQUE (id, merchant_id)
);
CREATE INDEX IF NOT EXISTS idx_social_conv_merchant_last ON social_conversations(merchant_id, last_message_at DESC);
CREATE INDEX IF NOT EXISTS idx_social_conv_status ON social_conversations(merchant_id, conversation_status);

-- 4. Messages
CREATE TABLE IF NOT EXISTS social_messages (
    id                    UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    merchant_id           UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    conversation_id       UUID NOT NULL,
    connection_id         UUID NOT NULL REFERENCES social_connections(id) ON DELETE CASCADE,
    channel               TEXT NOT NULL DEFAULT 'messenger',
    external_message_id   TEXT,                 -- Meta "mid"; NULL until Meta accepts an outgoing message
    client_message_id     TEXT,                 -- idempotency key for outgoing retries
    sender_id             TEXT,
    recipient_id          TEXT,
    message_text          TEXT,
    message_type          TEXT NOT NULL DEFAULT 'text'
                          CHECK (message_type IN ('text','image','video','audio','file','sticker','postback','referral','fallback','unsupported')),
    attachment_metadata   JSONB NOT NULL DEFAULT '[]'::jsonb,
    reactions             JSONB NOT NULL DEFAULT '[]'::jsonb,
    direction             TEXT NOT NULL CHECK (direction IN ('inbound','outbound')),
    delivery_status       TEXT NOT NULL DEFAULT 'received'
                          CHECK (delivery_status IN ('received','sending','sent','delivered','read','failed')),
    error_code            TEXT,
    error_message         TEXT,
    sent_by_user_id       UUID,
    created_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT social_messages_conv_fk FOREIGN KEY (conversation_id, merchant_id)
        REFERENCES social_conversations(id, merchant_id) ON DELETE CASCADE,
    -- NULLs are distinct, so failed/unsent rows without a mid never collide
    CONSTRAINT social_messages_mid_uniq UNIQUE (connection_id, external_message_id),
    CONSTRAINT social_messages_client_id_uniq UNIQUE (merchant_id, client_message_id)
);
CREATE INDEX IF NOT EXISTS idx_social_messages_conv_time ON social_messages(conversation_id, created_at);
CREATE INDEX IF NOT EXISTS idx_social_messages_merchant ON social_messages(merchant_id);

-- 5. Internal notes (never sent to the customer)
CREATE TABLE IF NOT EXISTS social_conversation_notes (
    id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    merchant_id      UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    conversation_id  UUID NOT NULL,
    author_user_id   UUID,
    body             TEXT NOT NULL CHECK (length(body) BETWEEN 1 AND 5000),
    created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT social_notes_conv_fk FOREIGN KEY (conversation_id, merchant_id)
        REFERENCES social_conversations(id, merchant_id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_social_notes_conv ON social_conversation_notes(conversation_id, created_at);

-- 6. Webhook events (idempotency + audit of every Meta delivery)
CREATE TABLE IF NOT EXISTS social_webhook_events (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    event_key       TEXT NOT NULL UNIQUE,
    channel         TEXT NOT NULL DEFAULT 'messenger',
    page_id         TEXT,
    merchant_id     UUID REFERENCES users(id) ON DELETE CASCADE,
    connection_id   UUID REFERENCES social_connections(id) ON DELETE SET NULL,
    event_type      TEXT NOT NULL,
    payload         JSONB NOT NULL,
    status          TEXT NOT NULL DEFAULT 'processing' CHECK (status IN ('processing','processed','ignored','failed')),
    error           TEXT,
    attempts        INTEGER NOT NULL DEFAULT 1,
    received_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
    processed_at    TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_social_events_merchant ON social_webhook_events(merchant_id, received_at DESC);
CREATE INDEX IF NOT EXISTS idx_social_events_status ON social_webhook_events(status) WHERE status IN ('failed','processing');

-- 7. Audit log
CREATE TABLE IF NOT EXISTS social_audit_logs (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    merchant_id     UUID REFERENCES users(id) ON DELETE CASCADE,
    actor_user_id   UUID,
    channel         TEXT NOT NULL DEFAULT 'messenger',
    action          TEXT NOT NULL,
    target_type     TEXT,
    target_id       TEXT,
    details         JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_social_audit_merchant ON social_audit_logs(merchant_id, created_at DESC);

-- 8. Atomic inbound bookkeeping (unread +1, preview, 24h window, re-open resolved chats)
CREATE OR REPLACE FUNCTION social_record_inbound(p_conversation_id UUID, p_merchant_id UUID, p_preview TEXT, p_at TIMESTAMPTZ)
RETURNS VOID LANGUAGE sql AS $$
    UPDATE social_conversations
       SET unread_count        = unread_count + 1,
           last_message        = CASE WHEN last_message_at IS NULL OR p_at >= last_message_at THEN p_preview ELSE last_message END,
           last_message_at     = GREATEST(COALESCE(last_message_at, p_at), p_at),
           last_inbound_at     = GREATEST(COALESCE(last_inbound_at, p_at), p_at),
           conversation_status = CASE WHEN conversation_status = 'resolved' THEN 'open' ELSE conversation_status END,
           updated_at          = now()
     WHERE id = p_conversation_id AND merchant_id = p_merchant_id;
$$;
REVOKE ALL ON FUNCTION social_record_inbound(UUID, UUID, TEXT, TIMESTAMPTZ) FROM PUBLIC, anon, authenticated;

-- 9. Lock the tables to the server: RLS on, no policies for anon/authenticated
ALTER TABLE social_oauth_sessions      ENABLE ROW LEVEL SECURITY;
ALTER TABLE social_connections         ENABLE ROW LEVEL SECURITY;
ALTER TABLE social_conversations       ENABLE ROW LEVEL SECURITY;
ALTER TABLE social_messages            ENABLE ROW LEVEL SECURITY;
ALTER TABLE social_conversation_notes  ENABLE ROW LEVEL SECURITY;
ALTER TABLE social_webhook_events      ENABLE ROW LEVEL SECURITY;
ALTER TABLE social_audit_logs          ENABLE ROW LEVEL SECURITY;

NOTIFY pgrst, 'reload schema';

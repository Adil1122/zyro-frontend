-- WhatsApp media messages (voice notes, audio, images, video, documents, stickers)
-- Run once in Supabase → SQL Editor. Safe to re-run.

ALTER TABLE wa_messages ADD COLUMN IF NOT EXISTS message_type   TEXT DEFAULT 'text';
ALTER TABLE wa_messages ADD COLUMN IF NOT EXISTS media_id       TEXT;
ALTER TABLE wa_messages ADD COLUMN IF NOT EXISTS media_mime     TEXT;
ALTER TABLE wa_messages ADD COLUMN IF NOT EXISTS media_filename TEXT;

-- Refresh PostgREST schema cache so the API sees the new columns immediately
NOTIFY pgrst, 'reload schema';

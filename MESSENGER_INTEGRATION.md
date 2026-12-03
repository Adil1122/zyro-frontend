# Facebook Messenger Integration

Merchants connect their Facebook Business Pages and handle Messenger conversations on a dedicated **Messenger** page in the sidebar, next to WhatsApp. Instagram is not included. The WhatsApp integration is unchanged.

Status (3 Dec 2026): built and deployed. One Page (Daye Mens) is connected and its webhook subscription is confirmed by Meta. **Not production-ready.** See [Production blockers](#10-production-blockers).

---

## 1. Architecture

```
Browser (Settings / Messenger page)
   │  httpOnly signed session cookie (zyro_session) — no tokens ever reach the browser
   ▼
/api/messenger/*  ── lib/messenger/routeHelpers.js  (session → merchant id, service-role DB, Graph client)
   │
   ├─ lib/messenger/oauth.js        Facebook Login → state → code exchange → Page discovery
   ├─ lib/messenger/connections.js  connect (encrypt token, subscribe webhooks, verify), verify, disconnect, deauthorize
   ├─ lib/messenger/webhook.js      signature, dedup, routing by Page, message/echo/delivery/read/reaction/postback/referral
   ├─ lib/messenger/inbox.js        conversations, messages, status, assignment, read/unread, notes
   ├─ lib/messenger/send.js         Send API, 24-hour window, idempotent retries
   ├─ lib/messenger/graph.js        Graph client (appsecret_proof, error classification, timeouts)
   └─ lib/messenger/tokenCrypto.js  AES-256-GCM token encryption (dedicated key)
   ▼
Supabase: social_* tables (RLS on, no anon/authenticated policies → service role only)
```

Main design decisions:

- **Tenant identity.** Messenger routes identify the merchant **only** from an HMAC-signed httpOnly cookie. The server issues it after checking the password itself (`POST /api/auth/session`). The `x-user-id` header used elsewhere in Zyro is ignored.
- **Separate tables.** The shared `social_*` model is used for Messenger and is ready for Instagram later. WhatsApp's `wa_*` and `whatsapp_connections` tables were not migrated or changed.
- **"Connected" means verified.** A Page is marked `connected` only after its token is encrypted and stored **and** Meta's `GET /{page}/subscribed_apps` confirms that the Zyro app is subscribed to `messages`.
- **Webhook processing runs inline.** Vercel has no job queue. Each event is a few indexed writes, and idempotent event keys make Meta's retries safe.
- **Live updates use polling.** The conversation list refreshes every 5 s and the open chat every 3 s, the same approach as the WhatsApp view.

## 2. Database migration

`database_updates_messenger.sql` is idempotent and has already been run in production.

| Table | Purpose | Key constraints |
|---|---|---|
| `social_oauth_sessions` | OAuth state (SHA-256 hash only); holds the encrypted user token between authorization and Page selection | `state_hash` unique; 20-minute expiry; single use |
| `social_connections` | One row per merchant and Page: encrypted Page token, permissions, tasks, webhook fields, status | unique `(merchant_id, channel, facebook_page_id)`; **partial unique `(channel, facebook_page_id)` where connected**, so a Page can be live for only one merchant |
| `social_conversations` | One row per Page and customer PSID: name, picture, last message, `last_inbound_at` (24-hour window), unread count, status, assignee | unique `(connection_id, customer_psid)`; composite FK `(connection_id, merchant_id)` |
| `social_messages` | Inbound and outbound messages, attachment metadata, reactions, delivery status | unique `(connection_id, external_message_id)`, unique `(merchant_id, client_message_id)`; composite FK `(conversation_id, merchant_id)` |
| `social_conversation_notes` | Internal notes | composite FK to the conversation and merchant |
| `social_webhook_events` | Every webhook event, used for deduplication and audit | `event_key` unique |
| `social_audit_logs` | Connect, verify, disconnect, revoke and send events | — |

`social_record_inbound()` atomically increments the unread count, updates the preview and the 24-hour window, and re-opens resolved conversations.

The composite foreign keys mean the database itself rejects a message or conversation that points at another merchant's data.

## 3. Backend API

All `/api/messenger/*` merchant routes require the session cookie. Without it they return **401** `session_required`.

| Method | Route | Purpose |
|---|---|---|
| POST | `/api/auth/session` | Server-side password check, then sets `zyro_session`. Called by login and signup. |
| GET / DELETE | `/api/auth/session` | Session status / logout |
| POST | `/api/messenger/oauth/start` | Returns the Facebook dialog URL and state. `{ rerequest }` asks again for declined permissions. |
| POST | `/api/messenger/oauth/exchange` | Called by `/messenger-callback`: validates the state, exchanges the code for a long-lived user token, checks permissions |
| GET | `/api/messenger/oauth/pages?state=` | Pages the merchant authorized (no tokens), with connected or blocked flags |
| GET / POST | `/api/messenger/connections` | List this merchant's Pages / connect the selected Page IDs |
| DELETE | `/api/messenger/connections/:id` | Disconnect: unsubscribe, wipe the token, keep history |
| POST | `/api/messenger/connections/:id/verify` | Re-check the token, permissions and webhook subscription |
| GET | `/api/messenger/conversations?status=&q=` | Inbox list |
| GET / PATCH | `/api/messenger/conversations/:id` | Messages and notes / `{ status, assignedTo, read }` |
| POST | `/api/messenger/conversations/:id/messages` | Send: JSON `{ clientMessageId, text }` or multipart `clientMessageId` + `file` (≤ 4 MB) |
| POST | `/api/messenger/conversations/:id/notes` | Add an internal note |
| GET | `/api/messenger/team` | Team members available for assignment |
| GET / POST | `/api/messenger/webhook` | Meta verification handshake / events (signature required) |
| POST | `/api/messenger/deauthorize` | Meta deauthorize callback (signed_request) |

## 4. Frontend

- `components/dashboard/settings/MessengerSettings.jsx`: **Settings → Facebook Messenger.** Shows connection status, Page name, picture and ID, connection date, last verification, permissions and webhook fields. Actions: Connect, Reconnect, Verify, Disconnect, Connect another Page, plus the Page picker.
- `app/messenger-callback/page.js`: the Facebook redirect target. Exchanges the code, then hands the state back to Settings over a BroadcastChannel. If the popup was blocked, it redirects back to Settings instead.
- `app/messenger/page.js` + `components/dashboard/pages/MessengerPage.jsx`: **sidebar → Messenger** (`/messenger`), with a header showing the connected Page and a link to Messenger Settings. The sidebar shows the number of conversations with unread messages, served by `/api/nav-badges` for the signed-in session.
- `components/dashboard/messenger/MessengerInbox.jsx`: the inbox on that page.
  - **List:** search, status filter, Messenger/WhatsApp badges, unread counts.
  - **Chat:** text and attachments, image/video/audio previews, ✓/✓✓/seen ticks, sending and failed states with Retry, and a 24-hour window indicator.
  - **Details:** Open/Pending/Resolved, assignment, read/unread, internal notes.
- The WhatsApp page (`WhatsAppPage.jsx`) is unchanged. The All/WhatsApp/Messenger tabs from Stage 2 were removed when Messenger got its own page.

## 5. OAuth connection flow

1. Settings calls `oauth/start`, which stores the SHA-256 of a random 32-byte state bound to the merchant, valid 20 minutes. The popup opens `facebook.com/v26.0/dialog/oauth` with `scope=pages_show_list,pages_messaging,pages_manage_metadata,pages_read_engagement`, or with `config_id` when `META_MESSENGER_CONFIG_ID` is set.
2. Facebook redirects to `/messenger-callback?code&state`, which calls `oauth/exchange`:
   - The state must belong to this merchant, be unexpired and still pending; it is claimed atomically.
   - The code is exchanged for a short-lived token, then a long-lived user token, using the **same** `redirect_uri`.
   - `GET /me/permissions` is checked. If `pages_messaging` or `pages_manage_metadata` was declined, the flow stops with a clear message.
   - The user token is stored encrypted on the OAuth session row.
3. Settings shows the merchant's Pages from `GET /me/accounts`; tokens are never sent to the browser. The merchant selects Pages.
4. `POST connections` re-fetches the Pages from Meta, so only Page IDs from the browser are trusted. For each Page:
   - check the merchant's tasks allow replying (MESSAGING, MODERATE or MANAGE)
   - check the Page isn't live for another merchant
   - encrypt the Page token and save the row as `pending`
   - `POST /{page}/subscribed_apps`, then `GET` it back to verify
   - only then set the status to `connected`

   Finally the user token is wiped and the OAuth session is marked completed.

## 6. Webhook

- **GET handshake:** `hub.verify_token` must equal `MESSENGER_WEBHOOK_VERIFY_TOKEN`, compared in constant time. An unset token never verifies.
- **Signature:** every POST must carry a valid `X-Hub-Signature-256` (HMAC-SHA256 of the raw body with `META_APP_SECRET`). Invalid requests get 401. If no secret is configured, the request is refused with 500 rather than accepted.
- **Routing:** `entry.id` (the Page ID) maps to the single live connection for that Page. Events for unknown or disconnected Pages, or whose recipient isn't that Page, are recorded as `ignored`.
- **Event handling:**
  - **Messages:** create the conversation, fetching the customer profile best-effort, store the message, and call `social_record_inbound`.
  - **Echoes:** messages sent from Facebook's own inbox are stored as outbound. Echoes of Zyro's own sends are not duplicated, and they fill in the hosted attachment URL.
  - **Delivery / read:** move outbound messages to `delivered` / `read`, using both the message IDs and the watermark.
  - **Reactions:** added or removed per sender.
  - **Postbacks:** stored as messages; they open the 24-hour window.
  - **Referrals:** logged as a system line.
- **Idempotency:** each event gets a deterministic `event_key` with a unique index. Duplicates are skipped. Failed events are re-processed when Meta retries.
- **Response time:** Meta's webhook guide asks for 200 OK within 5 seconds (the App Review page says 20). The profile lookup is capped at 1.5 s and Graph calls at 3 s.

## 7. Environment variables (Vercel)

| Variable | Required | Notes |
|---|---|---|
| `ZYRO_SESSION_SECRET` | yes | ≥ 32 characters; signs the session cookie |
| `SOCIAL_TOKEN_ENCRYPTION_KEY` | yes | ≥ 32 characters (64 hex = raw key). **Never change** it, or stored Page tokens become unreadable. |
| `MESSENGER_WEBHOOK_VERIFY_TOKEN` | yes | Must match the Meta dashboard |
| `META_APP_SECRET` | yes | Webhook signatures, code exchange, `appsecret_proof` |
| `NEXT_PUBLIC_META_APP_ID` (or `META_APP_ID`) | yes | `2070163980283029` |
| `SUPABASE_SERVICE_ROLE_KEY` | yes | The `social_*` tables are service-role only |
| `NEXT_PUBLIC_APP_URL` | yes | Builds the redirect URI. Currently `https://zyroocloud.com`, so the redirect is the non-www `/messenger-callback`. |
| `MESSENGER_OAUTH_REDIRECT_URI` | optional | Overrides the redirect URI |
| `META_MESSENGER_CONFIG_ID` | optional | Facebook Login for Business configuration ID; when set it replaces `scope` |
| `META_GRAPH_API_VERSION` | optional | Default `v26.0` |

## 8. Meta Developer Dashboard (app "Zyro", 2070163980283029)

1. **Use case:** add **"Engage with customers on Messenger from Meta"**. Permissions: `pages_show_list`, `pages_messaging`, `pages_manage_metadata`, `pages_read_engagement`. Feature: **Business Asset User Profile Access**, which provides customer names and pictures.
2. **Webhooks, Page object:**
   - callback `https://www.zyroocloud.com/api/messenger/webhook`
   - verify token: the value of `MESSENGER_WEBHOOK_VERIFY_TOKEN`
   - fields: `messages`, `message_echoes`, `message_deliveries`, `message_reads`, `message_reactions`, `messaging_postbacks`, `messaging_referrals`

   Do **not** change the WhatsApp Business Account object's callback (`/api/whatsapp/webhook/messages`).
3. **Facebook Login for Business → Settings:**
   - Client OAuth login and Web OAuth login set to Yes
   - Valid OAuth Redirect URIs include `https://zyroocloud.com/messenger-callback` and `https://www.zyroocloud.com/messenger-callback` (plus the existing `/meta-callback` for WhatsApp)
   - Deauthorize callback: `https://www.zyroocloud.com/api/messenger/deauthorize`
4. **Skip** "Generate access tokens" in Messenger API Setup. Zyro obtains Page tokens through the merchant's login.
5. **Testing (Standard Access):** only people with a role on the app (admin, developer or tester) can connect Pages, and only their messages are delivered. Testers must accept the invite at developers.facebook.com/requests.
   - **Meta does not deliver real webhook events while the app is unpublished.** Only the dashboard's Test button works. The app must be published (Live) to test receiving.
   - Publishing needs a privacy policy URL (`https://www.zyroocloud.com/privacy`), data deletion instructions, an icon and a category. It is not App Review.
6. **Production:**
   1. **Business Verification** of the Dayemens portfolio. Meta: "Advanced Access now requires Business Verification."
   2. **App Review → Advanced Access** for `pages_messaging`, `pages_manage_metadata`, `pages_show_list`, `pages_read_engagement` and Business Asset User Profile Access. Provide:
      - a screencast of the full flow: connect a Page in Settings, receive a message, reply from the Messenger page
      - test credentials for a Zyro account
      - a webhook that returns 200 OK promptly
   3. Tech Provider: Meta's Messenger documentation (checked 3 Dec 2026) doesn't mention it. It is a WhatsApp program, so expect Business Verification and App Review to be what Messenger needs. Confirm when submitting.
   4. **Human Agent** (a 7-day reply window) is a separate feature that needs its own review. It is not implemented, and outside 24 hours Zyro refuses to send.

## 9. Automated tests

Run with `npm test` (`node --test`, no new dependencies). All Meta calls are mocked (`tests/helpers/mockMeta.mjs`), and the database is an in-memory fake (`tests/helpers/fakeSupabase.mjs`) that enforces the migration's unique constraints. No real messages are sent.

**Result: 60 tests, 60 passing.** As a sanity check, deliberately breaking deduplication, webhook verification and the 24-hour check made 5 tests fail as expected; the code was then restored.

| Spec item | Tests |
|---|---|
| 1 OAuth initiation, 2 state validation, 3 callback, 4 Page discovery, 5 Page selection | `tests/messenger/oauth.test.mjs` |
| 6 token encryption, session cookie, 7 webhook verification, 8 signature validation, deauthorize signed_request | `tests/messenger/security.test.mjs` |
| 9 incoming, 11 inbound attachments, 12 duplicate prevention and retry, 13 multiple Pages, 14 multiple merchants, delivery/read/reaction/postback/referral/echo | `tests/messenger/webhook.test.mjs` |
| 10 outgoing, 11 outbound attachments, 24-hour window, idempotent retry, 15 send isolation, 16 token expiry, 17 permission revocation | `tests/messenger/send.test.mjs` |
| 15 inbox isolation, 17 deauthorize, 18 disconnect/reconnect, verify, status/assignment/notes/search | `tests/messenger/lifecycle.test.mjs` |
| 19 WhatsApp regression (media, signup message parsing, token crypto, separate webhook) | `tests/whatsapp/regression.test.mjs` |

Not covered by automated tests: the React UI and the Next.js route wrappers. The live flow has been checked manually: Page connection and the webhook handshake.

## 10. Production blockers

1. **Meta app unpublished.** No real webhook events are delivered. Publish the app; Standard Access still limits use to people with a role on the app.
2. **Business Verification (Dayemens) not completed.** This blocks Advanced Access and App Review, so other merchants cannot use Messenger. It is the same blocker as WhatsApp.
3. **App Review for the Pages permissions** has not been submitted.
4. **The rest of Zyro still trusts `x-user-id`.** Only Messenger uses the signed session. WhatsApp and the other routes can be spoofed by changing a header and should move to the session cookie. Users logged in before this change must sign in again to use Messenger.
5. **The Meta app secret is hardcoded in source** (WhatsApp webhook and `lib/whatsappCrypto.js` fallbacks) and is in git history. Rotate it in Meta, set the new `META_APP_SECRET`, and remove the fallbacks. Messenger never uses them.
6. **Attachment limits.** Uploads through Zyro are capped at 4 MB (Vercel body limit; Meta allows 8–25 MB). Inbound attachment URLs come from Meta's CDN and may expire. They are not copied to Zyro storage.
7. **No data deletion callback.** Only an instructions URL is configured. App Review may ask for a callback that deletes a user's Messenger data.
8. **Webhook timing.** Processing is inline. Very large batches combined with slow profile lookups could approach Meta's 5-second guideline. A queue (e.g. Vercel Queues or Supabase cron) would remove that risk.
9. **Rate limiting** on `/api/auth/session` is per serverless instance only (best effort).

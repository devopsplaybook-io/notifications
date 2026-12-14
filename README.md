# Notifications

Centralized notification service for the DevOpsPlaybook.io ecosystem.

## Features

- Fastify API for notification producers and consumers
- Single-tenant web UI with shared read state and push notifications
- API tokens for integrations and JWT sessions for the web UI
- Cross-device sign-in with a code: an unauthenticated device shows an 8-character code that an already signed-in browser previews and approves, so the new device gets a session without typing the password there (opt-in, see [Login with code](#login-with-code))
- Live feed: the unread badge polls every 60 s and the list refreshes automatically on tab focus/visibility change
- Frictionless sign-in: unauthenticated visitors get the login form directly on `/` and return to the notifications after signing in; the browser tab title shows the unread count (e.g. `(3) Notifications`)
- Push device management: Settings → Devices lists every subscribed browser (origin, user agent, subscribe date) with per-device revoke so a lost browser can be cut off remotely
- Search and filtering: case-insensitive text search over title/body, severity filter, source filter with per-source unread counts in the source dropdown
- Notification cards show a short body preview from the list; the full `body` (markdown) and `data` payload (key/value details, URLs become links) render on demand via `GET /api/notifications/:id`, with relative timestamps and an "Open" action for embedded URLs
- Deep links (`/?notification=<id>`) highlight, expand and mark the notification read; push taps land on the exact notification
- Configurable 90-day notification retention
- Consolidated Settings page (account, change password, theme, API keys, email rules)
- Email notification rules with SMTP configuration from environment variables
- Producer onboarding: creating an API key shows a copyable `curl` example (real instance URL, sample payload) and a "Send test notification" action that validates the token end-to-end from the browser
- Email delivery feedback: recent per-recipient delivery outcomes (sent/failed, attempts, last error) are visible under Settings → Email; queue-full and SMTP-not-configured drops are recorded as failures
- Severity threshold matching for email rules ("warning and above", "error and above"); exact match remains the default

## Architecture

- `notifications-server/` — Fastify backend, SQLite/Postgres persistence and OpenTelemetry
- `notifications-web/` — Nuxt single-page app and push service worker
- `notifications-proxy/` — Traefik reverse proxy for development

## API

All API routes are under `/api`. JSON routes accept and return JSON.

| Method and path | Authentication | Contract |
| --- | --- | --- |
| `GET /api/status` | none | `{ "started": true }` |
| `GET /api/users/status/initialization` | none | `{ "initialized": boolean }`; always 200; initial setup only |
| `POST /api/users` | none, first account only | `{ "name": string, "password": string }`; blocked after bootstrap. `name` is trimmed and capped at 100 characters; `password` must be at least 12 characters (400 otherwise) |
| `POST /api/users/session` | none or existing session | `{ "name": string, "password": string }`; returns `{ "success": true, "token": string }`. Requests with a valid session renew the token without consuming the login rate limit. |
| `POST /api/users/logout` | `Bearer <session>` | Revokes **all** sessions of the user (bumps the token version) |
| `PUT /api/users/password` | `Bearer <session>` | `{ "passwordOld": string, "password": string }`; the new password must be at least 12 characters (400 before the old password is checked); revokes other sessions and returns a fresh `token` for the current one |
| `GET /api/tokens` | `Bearer <session>` | Returns token names and dates, never token values |
| `POST /api/tokens` | `Bearer <session>` | `{ "name": string }`; trimmed and capped at 200 characters; the generated token is returned once |
| `DELETE /api/tokens/:id` | `Bearer <session>` | Revokes an API token; unknown IDs return 404 |
| `GET /api/users/login-codes/capabilities` | none | `{ enabled, available, codeLength, rotationSeconds, graceSeconds, ttlSeconds, pollIntervalMs, approveRequiresPassword, serverTime }`; `available` is false when the feature is disabled or the store is unreachable (never 5xx) |
| `POST /api/users/login-codes/` | none | `{ requestToken, code, codeExpiresAt, expiresAt, serverTime }` (201, note the trailing slash); `503 LOGIN_CODE_UNAVAILABLE` when disabled, `429 RATE_LIMITED` at the global pending cap or the per-IP create limit |
| `POST /api/users/login-codes/poll` | request token in body | `{ requestToken, refreshCode? }` → `status` `pending` (with a freshly rotated `code` only when this poll rotated it), `approved` (`token` + `user`), `expired`, `failed` or `cancelled`; `400 INVALID_CODE`, `409 ALREADY_USED` once consumed |
| `POST /api/users/login-codes/preview` | `Bearer <session>` | `{ code }` → `{ deviceLabel, userAgent, createdAt, expiresAt, userName, serverTime }`; API tokens are rejected (403) |
| `POST /api/users/login-codes/approve` | `Bearer <session>` | `{ code, password? }` → `{ approved: true, expiresAt, serverTime }`; `password` is required only when `LOGIN_CODE_APPROVE_REQUIRE_PASSWORD=true` (`400 PASSWORD_REQUIRED`); API tokens are rejected (403) |
| `POST /api/users/login-codes/cancel` | request token in body | `{ requestToken }` → `{ status: "cancelled", serverTime }` (idempotent); `409 ALREADY_USED` once approved or consumed |
| `GET /api/notifications` | session or `Bearer <API token>` | `limit` (1-200, default 50), `offset` (non-negative), `source`, `read` (`all`, `read`, `unread`), `severity` (case-insensitive exact match), `q` (case-insensitive substring on title/body, LIKE wildcards escaped); returns `{ "notifications": [], "total": number }`. List items are `{ "id", "title", "source", "severity", "createdAt", "read", "excerpt", "hasDetail" }` — they omit `body`/`data` and carry a bounded `excerpt` (first 280 characters) plus a `hasDetail` flag; fetch the full record via `GET /api/notifications/:id` |
| `GET /api/notifications/unread-count` | session or API token | Returns `{ "total": number }`, the unread count only (one COUNT query; used by the badge poller) |
| `GET /api/notifications/sources` | session or API token | Returns `{ "sources": string[], "unreadCounts": { [source]: number } }` (unread counts are global, not affected by filters) |
| `GET /api/notifications/:id` | session or API token | Returns the full notification including `body` and `data`; unknown IDs return 404 |
| `POST /api/notifications` | API token | Requires `title`; optional `body`, `source`, `severity`, and object-valued `data`. `data` may also be a JSON-encoded object string. `body` is capped at 256 KB and serialized `data` at 4 KB (both UTF-8); larger payloads return 400. Limited per API token to `NOTIFICATION_INGEST_RATE_LIMIT` requests per minute (default 120); beyond the limit returns 429 with `Retry-After: 60` |
| `PUT /api/notifications/:id/read` | `Bearer <session>` | `{ "read": boolean }`; unknown IDs return 404 |
| `PUT /api/notifications/read-all` | `Bearer <session>` | Optional `source`, `read`, `severity` and `q` filters |
| `DELETE /api/notifications/:id` | `Bearer <session>` | Unknown IDs return 404 |
| `DELETE /api/notifications` | `Bearer <session>` | Deletes notifications matching the optional `source`, `read`, `severity` and `q` filters (no filters = all) |
| `GET /api/push/publickey` | none | Returns the Web Push VAPID public key |
| `POST /api/push/subscribe` | `Bearer <session>` | `{ "subscription": PushSubscriptionJSON }`; the endpoint must be an `https` URL on an allowed Web Push service host (see `PUSH_ALLOWED_HOSTS`), and the encryption keys are validated. Re-subscribing the same user's endpoint updates it in place and refreshes the stored user agent while keeping the original subscribe date; an endpoint owned by another user returns 409 and is left untouched |
| `DELETE /api/push/subscribe` | `Bearer <session>` | `{ "endpoint": "https://..." }`; removes the browser's stored subscription only when the endpoint belongs to the session user. Unknown and foreign endpoints are a no-op returning 200 (ownership is not leaked) |
| `GET /api/push/subscriptions` | `Bearer <session>` | Returns `{ "subscriptions": [] }`; each entry is `{ "id", "endpointOrigin", "userAgent", "createdAt", "endpointHash" }` of the session user's devices (the full endpoint, which contains capability tokens, is never returned) |
| `DELETE /api/push/subscriptions/:id` | `Bearer <session>` | Revokes a push device by id; unknown or not-owned IDs return 404 |
| `GET /api/emails/rules` | `Bearer <session>` | Returns `{ "rules": [] }`; each rule is `{ "id", "source", "severity", "severityMode", "recipient", "createdAt" }` |
| `POST /api/emails/rules` | `Bearer <session>` | `{ "recipient": string }`; optional `source`, `severity` (empty or omitted = wildcard) and `severityMode` (`exact`, default, or `threshold` — matches the rule severity and everything above it in the `info < success < warning < error` escalation order; unknown severities never satisfy a threshold). Returns the created rule |
| `PUT /api/emails/rules/:id` | `Bearer <session>` | Same payload as creation; unknown IDs return 404 |
| `DELETE /api/emails/rules/:id` | `Bearer <session>` | Removes the rule; unknown IDs return 404 |
| `GET /api/emails/deliveries` | `Bearer <session>` | Returns `{ "deliveries": [] }`; the most recent 50 per-recipient delivery outcomes `{ "id", "recipient", "notificationId", "notificationTitle", "source", "severity", "status" ("sent"/"failed"), "attempts", "error", "createdAt" }`, pruned with the notification retention |
| `GET /api/emails/status` | `Bearer <session>` | Returns `{ "smtpConfigured": boolean }` |
| `POST /api/emails/test` | `Bearer <session>` | `{ "recipient": string }`; sends a test email, 502 on SMTP failure or timeout; limited to 5 requests per minute per user session (429 beyond) |

The login-code routes are mounted only while `LOGIN_CODE_ENABLED=true` (see [Login with code](#login-with-code)); when the flag is off they are not registered and answer 404.

Read routes (`GET /api/notifications`, `/unread-count`, `/sources` and `/:id`) accept either a user session or an API token; `POST /api/notifications` requires an API token; every mutating route (delete, read-state, account/user, push, email-rule management and login-code preview/approve) requires an interactive user session. API tokens are therefore read/ingest-scoped and cannot approve a login.

Missing or malformed API credentials are rejected with 401 (403 is only returned for policy denials such as closed registration or a wrong old password on a password change). Invalid notification fields and push subscriptions return 400; internal 5xx details are not returned to clients.

Push fan-out is asynchronous: `POST /api/notifications` enqueues the notification and returns immediately; a background in-memory queue delivers it with up to 3 attempts (exponential backoff, five-second timeout per send, ten concurrent sends). Delivery is best-effort: queued items are lost if the pod restarts (single replica, `Recreate` strategy). Push payloads are bounded — the title is truncated at 200 characters and the body at 1000 (with an ellipsis), the `data` object is not pushed, and the notification click opens the deep link `/?notification=<id>`, which fetches the full record, highlights and expands the card and marks the notification read. Expired 404/410 subscriptions are pruned; deliveries that exhaust their retries are logged and counted in the `push.failures` metric.

## Email notification rules

Email rules email a new notification to a recipient when its source ("service") and severity match the rule. Each rule selects a service, a severity and a recipient; an empty service and/or severity acts as a wildcard (for example "all errors from any service" or "everything from fluxcd"). Matching is case-insensitive; by default severities are compared exactly, and a rule saved with `severityMode: "threshold"` matches its severity and everything above it in the `info < success < warning < error` escalation order (so "warning and above" catches warnings and errors without creating two exact rules; unknown producer severities never satisfy a threshold). Several rules can point at the same recipient, in which case the notification is emailed once per recipient. Rules are evaluated at creation time only: no retroactive emails are sent for notifications stored before the rule.

Delivery follows the same best-effort pattern as push: a background in-memory queue with up to 3 attempts (exponential backoff, ten-second timeout per send, three concurrent sends); evaluation or delivery failures never fail the `POST /api/notifications` call and deliveries that exhaust their retries are counted in the `email.failures` metric. Each attempt is bounded to ten seconds: the SMTP connection, greeting and socket timeouts are configured on the transport, and a send that times out is recorded as `failed` and is **not retried automatically** because the server may already have accepted the message; the queue worker only moves on once the send has actually settled. Queued emails are lost if the pod restarts. The HTML part of the email renders the notification body as markdown (GitHub-flavored with line breaks, the same rendering as the web UI) and sanitizes it with an allowlist: no scripts, styles or event handlers survive and links are restricted to http/https/mailto. The title, severity and source remain escaped plain text, and the plain-text part contains the raw markdown body.

The SMTP configuration comes from environment variables and is never stored in the database nor returned by the API:

| Variable | Default | Purpose |
| --- | --- | --- |
| `SMTP_HOST` | empty | SMTP server host; empty disables the email feature (rules keep working, nothing is sent) |
| `SMTP_PORT` | `587` | SMTP server port |
| `SMTP_SECURE` | `false` | `true` for implicit TLS (port 465); `false` upgrades with STARTTLS |
| `SMTP_USER` | empty | SMTP user; empty disables authentication |
| `SMTP_PASSWORD` | empty | SMTP password (sensitive) |
| `SMTP_FROM` | empty | From address; required together with `SMTP_HOST` for deliveries |
| `APP_PUBLIC_URL` | `https://notifications.didierhoarau.cloud` | Link included in the email body |

Rules, the SMTP status, the recent delivery log (sent/failed outcomes with attempts and errors, answering "why didn't I get an email?") and a "send test email" action are managed in the web UI under Settings → Email. Test-email sends are recorded in the same log.

## Login with code

Cross-device sign-in (an RFC 8628-style device flow) lets a device without credentials start a login and finish it on a device where the user is already signed in. The unauthenticated device requests a short-lived code, displays it and polls; the signed-in browser previews the request (device label, user agent and time), approves it, and the first device redeems the approval for a normal JWT session of the approving account. The feature is disabled by default; this deployment enables it with `LOGIN_CODE_ENABLED=true` and mounts the routes at `/api/users/login-codes` (see the [API](#api) table). No dedicated migration is needed: the `users_login_codes` table ships with the common-utils migrations. Migration `init-0011` adds the partial index on `previousCodeHash` (`WHERE "previousCodeHash" IS NOT NULL`) that common-utils 2.17.0 uses for the rotation-grace lookup, so neither branch of its `codeHash = ? OR previousCodeHash = ?` query scans the table; it is idempotent and needs no backfill.

### Flow

1. The new device calls `POST /api/users/login-codes/` and shows the returned 8-character `code`, polling `POST /api/users/login-codes/poll` every `pollIntervalMs`.
2. On the signed-in browser the user enters the code, calls `POST /api/users/login-codes/preview` to see the requesting device, then `POST /api/users/login-codes/approve` (optionally with the account password when step-up is enabled).
3. The next poll returns `status: "approved"` with a `token` and `user`, and the device stores the token like any other login. The requesting device can instead cancel with `POST /api/users/login-codes/cancel`.

### Threat model

- **Code brute force** — 8 characters over the 20-symbol alphabet `BCDFGHJKLMNPQRSTVWXZ` (~34.6 bits), 5 wrong-code attempts per request, per-IP preview/approve limits, 30 s rotation and a 5-minute TTL bound guessing.
- **Secrets** — the code is HMAC-SHA256 hashed with `JWT_KEY` and never stored or logged in clear; the 256-bit request token is stored only as its SHA-256. The `[LoginCodes]` audit log carries only the request id, actor, device label and reason, never a code or token.
- **Replay and takeover** — only the current code and the previous one during its grace window are valid; approval is a compare-and-set (first approval wins) and redemption is single-use (`approved → consumed`, `409` after). Expired, failed and cancelled are terminal. A leaked code alone cannot mint a session: a live approving session is required, and the approver is re-read at redemption so a deleted user fails closed.
- **Consent** — the approver sees the requesting device and time before consenting; the device label is a heuristic (a user agent can be spoofed) and is never proof of identity. API tokens cannot approve a login (403).
- **Flooding** — per-IP create limit, a global pending cap of 100, a per-request-token poll limit and bounded lazy cleanup; only HMAC/SHA-256 run on the hot path (bcrypt only for the optional password step-up).

### Approver gate

There is no separate approver allowlist variable: any caller with a valid interactive JWT session may preview and approve a request, and in this single-tenant deployment that is the single account. API tokens are explicitly refused (403), so an automation credential cannot approve a human sign-in.

### Configuration

All login-code settings are read through the common-utils config loader; invalid values fall back to the defaults and numeric values are clamped.

| Variable | Default | Purpose |
| --- | --- | --- |
| `LOGIN_CODE_ENABLED` | `false` (this deployment: `true`) | Mount the routes; enabling or disabling requires a restart |
| `LOGIN_CODE_TTL_SECONDS` | `300` | Request lifetime (clamped 30–3600 s) |
| `LOGIN_CODE_ROTATION_SECONDS` | `30` | Code rotation interval (clamped 5–300 s; 5 s minimum) |
| `LOGIN_CODE_GRACE_SECONDS` | `60` | Grace period during which the rotated-out code stays valid (clamped 0–600 s) |
| `LOGIN_CODE_POLL_INTERVAL_MS` | `2000` | Client poll hint (clamped 250–60000 ms) |
| `LOGIN_CODE_MAX_ATTEMPTS` | `5` | Wrong-code attempts per request (clamped 1–100) |
| `LOGIN_CODE_MAX_PENDING` | `100` | Global pending-request cap (clamped 1–1000000) |
| `LOGIN_CODE_RATE_LIMIT_CREATE_MAX` | `10` | Per-IP creates per window; `0` disables |
| `LOGIN_CODE_RATE_LIMIT_POLL_MAX` | `120` | Per-request-token polls per window; `0` disables |
| `LOGIN_CODE_RATE_LIMIT_APPROVE_MAX` | `10` | Per-IP preview/approve/cancel per window; `0` disables |
| `LOGIN_CODE_APPROVE_REQUIRE_PASSWORD` | `false` | Require the account password on approval (step-up) |
| `AUTH_RATE_LIMIT_WINDOW_SECONDS` | `60` | Rate-limit window shared with the auth routes |

### Disabling

Set `LOGIN_CODE_ENABLED=false` (or remove it from the deployment) and restart: the routes are mounted at boot, so turning the feature off unregisters the endpoints (they answer 404) and the `users_login_codes` table stays inert. Because the flag is evaluated once at startup, changing it always requires a restart.

## Single-tenant setup and security

Create the initial account once through Settings → Profile (`/users` and `/tokens` redirect to their new Settings locations); account creation closes after the first user is stored. The web UI navigation has a Notifications entry and a single Settings entry with Profile (account, change password, theme), Devices (push subscription management), API Keys and Email tabs. Notifications and read state are deployment-wide, not user-specific. All sessions share notification visibility, read state, delete permissions and API-token management. Do not expose additional accounts as isolated users; this deployment intentionally has a single administrator-equivalent account.

Configure `JWT_KEY` with at least 32 characters. The service fails at startup if it is missing or weak. The key is read from the environment only and is never stored in the database (migration `init-0005` purges the legacy `metadata.auth_token` copy). Rotating `JWT_KEY` and restarting the service invalidates all existing sessions; clients simply log in again. Browser CORS is restricted to `https://notifications.didierhoarau.cloud`; API-token clients that do not use browsers are unaffected.

Client IP resolution trusts `X-Forwarded-For` only from the addresses/CIDRs listed in `TRUSTED_PROXIES` (default `127.0.0.1,::1,10.42.0.0/16`: loopback for the local Traefik dev proxy and the k3s pod network where the production cloudflared tunnel pods run). The value is read at startup because Fastify fixes `trustProxy` at boot, so changing it requires a restart; an empty value trusts no proxy. Other reverse proxies must set `TRUSTED_PROXIES` to their proxy network — trusting every private range would let any private peer spoof the client IP and bypass the per-IP limit. Login and registration are throttled per client IP and per username through a bounded in-memory limiter (60-second window, at most 10,000 buckets, with TTL eviction independent of the size cap and oldest-key eviction at the cap); token refreshes with a valid session are exempt.

Push subscription endpoints must be `https` URLs on allowed Web Push service hosts (`PUSH_ALLOWED_HOSTS`); IP literals, localhost and unknown hosts are rejected with 400, which prevents authenticated SSRF to arbitrary HTTPS endpoints. Existing rows pointing at a host that is no longer allowed are not deleted and push delivery keeps attempting them; owners can revoke such devices by id (`DELETE /api/push/subscriptions/:id`). Subscription management is owner-scoped: an endpoint cannot be deleted or taken over by another user. New and changed passwords must be at least 12 characters; existing shorter passwords keep working at login.

| Variable | Default | Purpose |
| --- | --- | --- |
| `TRUSTED_PROXIES` | `127.0.0.1,::1,10.42.0.0/16` | Comma-separated proxy addresses/CIDRs allowed to set `X-Forwarded-For`. Read at startup; set it to the reverse proxy network actually in front of the service and restart. Empty = trust no proxy |
| `PUSH_ALLOWED_HOSTS` | `fcm.googleapis.com,android.googleapis.com,push.services.mozilla.com,*.push.services.mozilla.com,*.notify.windows.com,*.wns.windows.com,web.push.apple.com,*.push.apple.com` | Comma-separated Web Push endpoint hosts; a leading `*.` matches strict subdomains. Extend it for self-hosted or custom push services |
| `NOTIFICATION_INGEST_RATE_LIMIT` | `120` | Maximum `POST /api/notifications` requests per API token per minute; non-positive or invalid values fall back to 120 |
| `JWT_VALIDITY_DURATION` | `2592000` (30 days) | Lifetime in seconds of the token issued at login or renewal |
| `JWT_SESSION_MAX_DURATION` | `7776000` (90 days) | Absolute session lifetime in seconds counted from the first login (`sessionStartedAt` claim); renewals never extend it, `<= 0` disables the cap |

Sessions slide for up to three months: the login token lives 30 days and every authenticated request older than 24 hours re-issues it through the `X-Renewed-Token` response header, while the web client renews proactively on app start, on tab focus/visibility and when less than 20% of the token lifetime remains (`POST /api/users/session`). The `sessionStartedAt` claim is preserved across re-issues and the server rejects any token once 90 days have elapsed since the first login, so the user re-authenticates at most every three months.

The single source of truth for the validity, absolute cap and renewal mechanism of every deployed application is the [common-utils auth session policy](https://github.com/devopsplaybook-io/common-utils/blob/main/docs/auth-session-policy.md). The server validates its effective values at startup (`AuthSessionPolicyLog`) and logs one `Auth session policy: app=notifications validity=2592000s cap=7776000s renewal=sliding status=ok` line.

> **Session-config pitfall**: `JWT_VALIDITY_DURATION` declared in a `Config` subclass is ignored unless re-registered with `addConfigField` after assignment when using common-utils `<= 2.9.2`; from 2.10.1 it is honoured. Renewal thresholds must stay below the token lifetime.

Sessions are bound to a per-user `tokenVersion`: changing the password or calling `/api/users/logout` revokes all of the user's sessions (tokens issued before this migration carry no version claim and count as version 0, so existing sessions stay valid until revoked). Security response headers are applied by the API, including a Content-Security-Policy that allows only same-origin resources plus the inline scripts and styles required by the static Nuxt build.

The Content-Security-Policy `img-src 'self' data:` blocks remote images inside rendered notification markdown in the web UI: only same-origin and `data:` images render, and third-party image URLs are refused. This is intentional defence-in-depth so a notification body cannot make the browser issue requests to an attacker-controlled host. Emails delivered over SMTP are rendered by the recipient's mail client and are not subject to this CSP (there is no in-app email preview).

Static assets are served with cache headers by the API itself: hashed Nuxt build output under `/_nuxt/` is served `public, max-age=31536000, immutable` (except `_nuxt/builds/latest.json`, which Nuxt fetches to detect new builds and is served `no-cache`); `index.html`, `manifest.json`, the service worker and every other static file are served `no-cache`; API JSON responses are unchanged. A reverse proxy in front of the service must preserve — not override — these `Cache-Control` values, otherwise hashed assets lose their long-lived caching or stale HTML builds are kept by browsers.

The runtime container runs as the non-root `node` user (uid 1000). Writable paths (`/data` for SQLite and backups, the web manifest rewritten from `APPLICATION_TITLE`) must be owned by uid 1000; when the volume was created by an older root-running image, run a one-off `chown -R 1000:1000 /data` (e.g. `kubectl exec`) before deploying this version, and after a PVC restore.

API token values are stored as SHA-256 hashes. The version 0.8.0 migration tags existing plaintext values before startup converts them to hashes. Existing integrations keep using their original token values; clients do not need to rotate during this migration. Newly created tokens are displayed only once. Back up the database before upgrading. An old application image cannot authenticate against the migrated token hashes, so rollback requires restoring the pre-upgrade database or rotating/reissuing integrations' tokens.

## Configuration reload

The watched config file is re-read when it changes, but only `NOTIFICATION_RETENTION_DAYS` is re-applied live; an invalid value is ignored and the previous known-good retention is kept. Everything a subsystem captures at startup keeps its boot value until the process restarts:

- **Email / SMTP** — the transport and envelope are built once in `EmailInit` from `SMTP_*`, `SMTP_FROM` and `APP_PUBLIC_URL`.
- **Web Push / VAPID** — `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY` and `VAPID_SUBJECT` are registered with the push library in `PushInit`.
- **Proxy trust** — `TRUSTED_PROXIES` fixes Fastify's `trustProxy` at boot.
- **Login codes** — the `LOGIN_CODE_*` feature and its configuration are read when the routes are mounted at boot.

Changing any of these (or `JWT_KEY`) therefore means updating the configuration and restarting the pod; changes to environment variables of a running process always require a restart. Rotating `JWT_KEY` also invalidates all existing sessions and any outstanding login codes.

## Retention and SQLite operations

Notifications are pruned on startup and daily after 90 days. Set `NOTIFICATION_RETENTION_DAYS` to a positive integer to change the age; set it to `0` to disable pruning. The value must be a non-negative integer: an invalid value at startup aborts the boot, and an invalid value after a config reload is ignored (the previous known-good value is kept and a warning is logged) so a misconfiguration can neither mass-delete notifications nor crash the pruning timer. SQLite/Postgres migrations add indexes for source and read-state filtering. Read state remains shared across the deployment. Postgres migration `init-0009` adds the primary key on `email_deliveries` that SQLite has declared since `init-0008` (existing databases get duplicate ids collapsed to one row per id first; rows with unique ids are preserved).

SQLite uses the default delete journal mode and an explicit 5-second busy timeout; WAL is intentionally not enabled because the deployment uses a single RWO database volume and snapshot backups. The application uses SQLite's online backup API on startup and every six hours to atomically refresh `/data/database.db.backup`. The existing Restic sidecar snapshots `/data`, including this consistent backup image. The SQLite migration and online-backup integrity check are covered by tests.

Before applying the schema/token migration, deploy the GitOps change that uses a `Recreate` strategy for the single-replica SQLite deployment. Do not run overlapping application pods against the volume. For a PVC restore, stop the application, restore the Restic snapshot, and use `database.db.backup` as the authoritative consistent database image if integrity-checking the live `database.db` fails. Retain the snapshot backup when changing or restoring SQLite journal settings.

## Development

```bash
cd notifications-server && npm ci && npm run build && npm run lint && npm test
cd ../notifications-web && npm ci && npm run build && npm run lint && npm test
```

## License

MIT

# Fua LMS API

Hono, Drizzle and libSQL API for the Fua laundry application.

## Local development

Copy `.env.example` to `.env`, set a strong `AUTH_SECRET`, install with `bun install --frozen-lockfile`, and run `bun run dev`. The API health endpoint is `/health`. Run `bun run typecheck` and `bun run test --run` for checks.

## Docker and a new database

Create `.env` from the example, use a random production `AUTH_SECRET` of at least 32 characters, and set `NODE_ENV=production`. Registration is closed in production unless a separate 32-character `SIGNUP_KEY` is configured; registration requests must send it in the `X-Signup-Key` header. Keep both secrets off clients and out of source control.

Build with `docker compose build`. **For a new, empty database only**, initialize the named volume using `docker compose run --rm api bun run src/db/migrate.ts`, then start with `docker compose up -d`. The container binds to localhost on `HOST_PORT` (default 9999); use a properly configured TLS reverse proxy for public access. Data persists in the `fua_data` volume. Back it up before upgrades.

The migration runner upgrades an empty database or an exact prefix of the known baseline journal. It rejects unknown migration histories. Before an existing-database upgrade, verify the target, take a consistent backup, test restore and rehearse on a copy; never apply the fresh baseline to an unrelated or historical database. Existing case-colliding user emails are retained, but sign-in fails closed for those identities until an administrator explicitly resolves the collision. New case-insensitive collisions are rejected by database triggers.

## WhatsApp notifications

Configure `OPENWA_BASE_URL`, `OPENWA_SESSION_ID`, and `OPENWA_API_KEY` together on the server; never put the key in the mobile app. Order creation and status changes enqueue messages in the database. A worker claims pending messages and sends them to OpenWA using a per-message idempotency key. `accepted` means OpenWA accepted a send, not that WhatsApp delivered it. `failed`, `unknown`, and `sending` require operator investigation; they are not automatically replayed because an uncertain send could already have reached the recipient. OpenWA's idempotency window is 24 hours. The current image allowlist permits only the Cloudinary location used by this app.

Customer tracking uses a random token in the URL fragment and an `X-Tracking-Token` request header. The public response masks the phone number and omits the token and payment details. Configure `TRACKING_BASE_URL` only after the updated tracking site is available; order messages then include the customer's private link. The former public order-number lookup is disabled. Share links only with their intended recipients.

The fresh database has no accounts. Provision the initial account through the server-side `src/db/create-user.ts` script, supplying a JSON object with `name`, `email`, and `password` on standard input. Do not put passwords in command arguments or logs. Bootstrap the intended existing administrator explicitly using `FUA_BOOTSTRAP_ADMIN_EMAIL=verified-admin@example.com bun run bootstrap:admin`, then manage accounts through the panel. Review the account identity and backup before running the bootstrap. New and reset accounts require a password change in a compatible mobile app.

## Authentication and recovery

Login has independent per-account and per-IP limits; password changes have an independent per-account limit. A production admin panel must share a separate `FUA_PANEL_RATE_LIMIT_SECRET` with this API, and its trusted reverse proxy must overwrite the client IP header. Signed panel headers are verified before they affect the limiter; untrusted or invalid headers are rejected. Never expose or log the secret. Direct clients still require the API edge to overwrite `X-Real-IP`.

Current mobile clients persist only the pending operation key and its scope, not customer or payment details. The authenticated `/operations/resolve` endpoint returns a committed result or atomically fences an uncommitted key against late writes. Older mobile clients lack this recovery protocol. Update the customer tracking site to handle unknown legacy item prices before deploying this API version.

## Payment modes

Payment modes belong to the authenticated user. `POST /payment-modes/setup` creates M-Pesa, Cash, Bank and Card once per account; the marker is retained when a mode is deleted, so retries do not restore deleted defaults. `GET /payment-modes`, `POST /payment-modes`, and `PATCH` or `DELETE /payment-modes/:id` operate only on that user's modes. Historical payments retain the method text saved with the payment. The updated mobile app uses these endpoints; it does not read, import or delete the older unscoped device-local payment-mode table.

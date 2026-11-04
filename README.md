# Fua LMS API

Hono, Drizzle and libSQL API for the Fua laundry application.

## Local development

Copy `.env.example` to `.env`, set a strong `AUTH_SECRET`, install with `bun install --frozen-lockfile`, and run `bun run dev`. The API health endpoint is `/health`. Run `bun run typecheck` and `bun run test --run` for checks.

## Docker and a new database

Create `.env` from the example, use a random production `AUTH_SECRET` of at least 32 characters, and set `NODE_ENV=production`. Registration is closed in production unless a separate 32-character `SIGNUP_KEY` is configured; registration requests must send it in the `X-Signup-Key` header. Keep both secrets off clients and out of source control.

Build with `docker compose build`. **For a new, empty database only**, initialize the named volume using `docker compose run --rm api bun run src/db/migrate.ts`, then start with `docker compose up -d`. The container binds to localhost on `HOST_PORT` (default 9999); use a properly configured TLS reverse proxy for public access. Data persists in the `fua_data` volume. Back it up before upgrades.

The fresh baseline does not migrate an existing Fua database. Historical migrations fail on a fresh database and require a separately reviewed, tested migration and backup strategy. Do not run the fresh baseline against an existing database.

## WhatsApp notifications

Configure `OPENWA_BASE_URL`, `OPENWA_SESSION_ID`, and `OPENWA_API_KEY` together on the server; never put the key in the mobile app. Order creation and status changes enqueue messages in the database. A worker claims pending messages and sends them to OpenWA using a per-message idempotency key. `accepted` means OpenWA accepted a send, not that WhatsApp delivered it. `failed`, `unknown`, and `sending` require operator investigation; they are not automatically replayed because an uncertain send could already have reached the recipient. OpenWA's idempotency window is 24 hours. The current image allowlist permits only the Cloudinary location used by this app.

Customer tracking uses a random token in the URL fragment and an `X-Tracking-Token` request header. The public response masks the phone number and omits the token and payment details. Configure `TRACKING_BASE_URL` only after the updated tracking site is available; order messages then include the customer's private link. The former public order-number lookup is disabled. Share links only with their intended recipients.

The fresh database has no accounts. Provision staff through the server-side `src/db/create-user.ts` script, supplying a JSON object with `name`, `email`, and `password` on standard input. Do not put passwords in command arguments or logs. All accounts currently have the same operational access; there is no role or approval system.

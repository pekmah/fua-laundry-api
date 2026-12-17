# Laundrio organisations and branches

Planning input: Astra (`gpt-6.3-astra`), 16 December 2026. Implementation is local; the existing working trees contain uncommitted work. The user requested end-to-end testing last.

## Target

Each business owns organisations, branches and explicitly assigned memberships. The authenticated user remains the real actor. Branch data, permissions, request recovery and audit must use an independently verified active membership; no user-supplied identifier grants access by itself. Existing order, item, payment, scan and tracking identifiers remain stable.

## Sequence

1. Add organisations, branches and active memberships. Keep new structures separate from legacy resource ownership while preparing an explicit, reviewable mapping. Existing public media and administrator routes are not tenant-isolated today.
2. Inventory and backfill every resource, including orders, services, payment modes, tracked units, machine loads, forecasts, notifications, reports and media. Refuse automatic mapping when ownership is ambiguous, missing or a catalog collision exists. Preserve history, balances, public tokens and outbox states. Apply the mapping atomically to an isolated copy after backup and reconciliation.
3. Resolve branch membership at authentication and enforce scope for every route, nested lookup, public token, export and outbox operation. Keep platform administration separate from business permissions. Scope idempotency, recovery and device caches to actor and branch. Shared operation must stay disabled until the entire boundary is enforced.
4. Add a deny-by-default owner/manager/cashier/processor permission matrix, expiring single-use invitations and immediate access revocation. No implicit support access.
5. Add guided business/branch setup, services, staff and receipt identity. Keep Nairobi timezone and KES as explicit defaults until reporting and currency conversion support alternatives. Subscription billing follows separate target segment, pricing and provider decisions.

## Verification and release gate

After implementation, use disposable fresh and historical database fixtures to compare row counts, identifiers, payment totals, balances, foreign keys, messages, tracking tokens and migration rollback. Verify access between two businesses and sibling branches across API, reports, exports, public links, media, workers and mobile caches; exercise revoked sessions and invitations. Run full device and shop flows at the end as requested. Sol reviews the resulting changes. Production and the existing shop database are untouched until a separate reviewed release.

The current Cloudinary upload path delivers public URLs. Do not claim private tenant media or enable shared business use until that boundary is addressed and tested.

## Disposable mapping preview

After applying the known migration baseline to an isolated database copy in the system temporary directory, supply a JSON file in this form, replacing all IDs with reviewed values:

```json
{
  "actorLabel": "migration reviewer",
  "assignments": [{ "userId": 1, "branchId": 1 }]
}
```

The user must already have an active membership of the assigned branch. Point `DATABASE_URL` at that existing disposable file and run `bun run src/db/tenancy-backfill.ts <mapping.json>` to preview. The optional `--apply` requires Python 3 with SQLite, makes a new SQLite-consistent copy in a private temporary directory, writes only that copy, and prints its path. The source must be a verified single-link file beneath the actual system temporary directory. The tool rejects unknown migration histories, ambiguous owners, active service name collisions and inconsistent relationships; it reads back assignments and reconciles order/payment totals before committing. It leaves messages and their states intact. Ownerless orders, services and tasks are hard blockers: this tool cannot assign individual ownerless records. Never use the tool against the live database.

For every legacy appointment, add an explicit entry to the mapping JSON, for example `"appointments": [{ "appointmentId": 42, "branchId": 3 }]`. Its branch must equal the mapped order branch, and its owner must match the order owner. Existing branch-assigned appointments are retained only when their branch matches the order; do not include those in `appointments`. Preview rejects missing, duplicate, unknown and conflicting entries. Apply verifies appointment assignments and preserves their other fields in the copied database. Historical media and other existing gates remain in force.

This assigns branch metadata only. Existing APIs still authorise by individual user and historical media remains public; registry creation, a successful backfill or a matching row count does not establish tenant isolation. No shared operation is enabled by the mapping tool. Its input must contain legacy-owned records only: a mixed snapshot containing already assigned branch-native services or orders (which deliberately have no legacy owner) is rejected. Ownerless and unassigned records require explicit resolution, not automatic guessing.

## Staged branch services and orders

The unmounted `branch-operations` router provides branch-scoped service management and minimal order reads for active owners and managers. Each data query checks live account, session, organisation, branch and membership state; write transactions repeat that check. Service writes require an actor-, branch-, action- and target-scoped request key. Replaying a committed key returns the service's current state, which may reflect later edits, rather than a historical response snapshot. The actor is recorded in the audit log; branch-native services have no legacy owner so that the old account-only service routes cannot grant their creator continuing access after membership revocation.

Migration 0018 adds branch-level active service name uniqueness while retaining the existing owner-level index. Until legacy data and routes are retired, this legacy index can still restrict names across branches for mapped services belonging to one owner. The backfill and migration must be rehearsed and reconciled on an isolated copy; neither authorises serving mapped historical records through the existing app. Those records still have legacy owners and remain reachable by the account-only routes. No branch routes are mounted, no staff data access is enabled, and public images and legacy operations still require isolation before cutover.

The staged order intake accepts only active services assigned to the branch, verifies the submitted expected prices, calculates the total from those prices, and preserves the separately negotiated amount used by the current app. It stores item name, unit and price snapshots and an audit actor. A branch-scoped recovery transaction fences an unresolved attempt before a later request can be started. New branch orders have no legacy owner, and customer tracking and notifications start disabled. The receipt preview reads saved snapshots and payment totals under the branch's live access check; missing historical snapshots remain null rather than being replaced with current prices. It uses the current business identity and current payment total, so it is a preview rather than a fixed issued receipt. Order creation, recovery and receipt preview are not mounted in the application.

The legacy administrator's service, order, payment, customer and notification views now exclude branch-assigned records. Admin order details retain historical line snapshots but do not attach a current branch-assigned service. This is a partial protection, not a tenant-isolation certification: legacy owner-scoped routes still access assigned historical data; the admin account-management and recovery model still needs a separate tenant boundary; the retained owner-wide service index can reveal name collisions in mixed legacy data; and historical links that were explicitly enabled remain usable. A branch order with missing tracking settings is denied by the public endpoint, but already-enabled historical links require a cutover policy. Do not serve a mapped or mixed database until all these paths are addressed.

## Local app connection and device verification

The mobile app now has a branch workspace for service creation, order intake, order details, manual payment recording, status changes, receipt preview and an order-date report. It checks the server capability and fresh membership before displaying data. It keeps pending request keys separate by server, account, branch and relevant order, and uses recovery before another write. It remounts and rechecks membership after backgrounding, leaving a branch or changing session. Customer-facing tracking, notifications, photos, payment-provider collection and the other existing account workflows are not connected to the branch workspace.

Branch payments record an already-received payment against the negotiated amount; they do not initiate a payment with a provider. A write transaction checks the live branch membership and outstanding balance, records the payment once and rejects overpayment. Completion and collection recheck packing, quality, machine and payment gates in the same transaction. Existing account-owned historical orders retain the untracked-order compatibility rule, while a new branch-native order cannot be marked ready or collected without tracked and inspected units. Branch-native garment labels, scanning, packing, inspection and rework are connected to the isolated branch screen; those operations remain fixture-only. The readiness query returns only the gate outcome and uses a read transaction. Reports filter order creation dates in the Nairobi time zone and include all payments on those selected orders, rather than claiming to report money received during the period. Receipt balances are clamped at zero; reports show the signed net balance, so reconcile historical overpayments before migration.

For isolated device verification, `src/branch-workspace-qa.ts --local-fixture` creates its own temporary migrated database, synthetic users and data, binds only to loopback and does not start the notification worker. Only that fixture mounts the branch router and reports `branchOrderPilotAvailable`; the ordinary application still reports it false and does not mount those routes. The optional keyed fixture fault replaces a committed response with a synthetic 503; it is intended for one serial test client and its control is not part of the normal server.

On 16 December 2026 the isolated app build was exercised on the attached device: service and order creation, a negotiated amount and receipt, switching branches, recovery from committed service and order requests whose responses were replaced, and revocation followed by background/foreground revalidation. Database readback found one record per recovered operation, disabled tracking and no queued notifications. The separate test app, temporary database and device forwarding rules were removed afterward; the existing app remains installed. These are local fixture results; the normal app's shared-branch rollout remains blocked by the boundaries listed above and no production data was migrated or deployed.

The later payment/status/report additions passed focused API checks and an isolated HTTP flow including a partial payment, ready status, unpaid-collection refusal, final payment, collection, reports and recovery after simulated error responses. The phone disconnected before the new mobile payment and report screens could be tested; an emulator was unavailable. Device verification of this later slice remains outstanding. The branch router remains fixture-only.

## Branch machine scheduling and pickup projections · 16 December 2026

The isolated branch router and mobile workspace connect branch machines, unit scheduling, current load proposals, load completion and interruption, and internal pickup projections. Programmes, measured weights, capacities and cycle and finishing times are entered by staff. Proposals are revalidated in the write transaction; interrupted loads release their units for replanning. Estimates remain pending with reasons when work or inspection information is incomplete. They are projections, not promises, and require real shop calibration. Branch forecast snapshots, historical accuracy, and customer publication are not yet implemented.

Scheduling writes use branch- and actor-scoped recoverable request keys. The scheduler and related legacy tracking, quality and forecast routes exclude branch-assigned records, including mapped records. This closes specific bypasses but does not establish full tenant isolation: other account-owned routes, legacy public tracking, administrator/account boundaries, media and migration still require a separate cutover review. Branch operations are mounted only by the local synthetic fixture, not the normal server. No migration or deployment is implied.

## Staff invitations and permissions · 16 December 2026

The isolated branch pilot supports owner-managed invitations and memberships, with manager, cashier and processor permissions enforced by the API. Processors use operational order views that exclude structured customer contact, pricing and payment data. Owners can revoke invitations or remove staff; active membership is rechecked when operations execute. Invitations are expiring, single-use bearer secrets stored as hashes. Joining requires a separate emailed code; accepting for an existing unverified account requires a new password and invalidates older sessions. The mobile app retains only a scoped recovery key, and the invitation flow is visible only when the explicit local pilot flag points to a loopback API.

The fixture sends codes only to an in-memory synthetic mailbox. A configured SMTP adapter is present but is not mounted or used by the normal app. The local implementation and focused synthetic checks do not establish physical-device acceptance, real email delivery, or production readiness. Shared operation, migration, historical links, admin/account routes and existing public media remain separate release gates.

## Branch customer progress · 16 December 2026

The isolated pilot provides explicitly enabled branch customer links, per-field visibility, recorded notification consent, branch-owned forecast snapshots and staff-reviewed estimate publication. Link secrets are returned once and their hashes stored; the normal legacy public endpoint rejects branch orders. The mobile controls and loopback-only customer web mode are connected. A separate branch outbox rechecks branch, consent, recipient and current source state on claim, and abandoned sends are marked unknown without automatic replay. The OpenWA adapter is unmounted; synthetic checks use only a fake sender.

Astra reviewed the API and interfaces, including stale forecasts, link visibility and interruption recovery. Focused checks and synthetic HTTP integration do not establish real delivery, browser/device acceptance or tenant-safe production operation. The normal server still does not mount branch operations or branch public tracking; legacy order/account boundaries, migration and public media remain release gates.

## Legacy isolation and migration safeguards · 16 December 2026

The local API fences branch-assigned records from the legacy account order, payment, status, service, payment-mode and operation-recovery paths. The unused global tasks router is unmounted. Platform administrators cannot reset branch-member credentials; a separately audited operation revokes platform privileges without changing branch membership and rechecks acting-admin authority in its transaction. Migration 0023 scopes legacy service uniqueness to unassigned records, and 0024 quarantines assigned orders against in-flight legacy sends and public historical media. Legacy public reads use a transaction; mobile recovery and session-bound requests were updated to avoid stale order data or cross-account writes.

The mapping tool checks effective branch relationships, preserves native branch records, compares individual records and balances on the disposable copy, and refuses unresolved sending states or public-media references. Focused synthetic isolation, migration and mobile recovery tests passed; Astra reviewed the local changes. The separate admin directory is not a Git repository; its Accounts UI, forms and actions were edited locally to expose platform privilege revocation.

This is not a production release. Existing public Cloudinary assets require an actual verified private migration and provider-side revocation; local metadata or filters cannot make already-public copies private. The real migration target, backup and restore, browser/device end-to-end flows, real SMTP and OpenWA delivery, and production account boundaries still require verification. Branch routes and invitations remain gated in the normal app; no deployment or production-data change was performed.

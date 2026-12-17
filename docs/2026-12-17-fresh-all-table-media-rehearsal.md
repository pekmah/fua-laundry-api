# Fresh disposable all-table and media rehearsal — 17 December 2026

The mapping ran from 19:50:41 to 19:51:28 UTC on a private disposable copy. It reported `productionAuthorized=false`. No live database or R2 object was modified.

A fresh production SQLite snapshot was streamed read-only from the API container into an owned private temporary directory; integrity and foreign-key checks passed. A copy was upgraded with the local migration command. For this rehearsal only, it was given a hypothetical Laundrio organisation, Main branch and owner memberships for account IDs 1 and 2. These are not production approvals. The same snapshot had 66 accepted legacy messages and no other legacy message statuses.

The service plan checked 69 duplicate pairs, each with one service owned by each account and identical unit and price. It kept account 1's service active and deactivated account 2's duplicate on a separate copy. The service candidate reported historical item references preserved. These are hypothetical choices.

The TypeScript mapping received SHA-256 pins for the exact service candidate and canonical plan, including the explicit label `disposable rehearsal`. It verified all 60 registered images using real, read-only R2 GET requests against the recorded sizes and hashes. Its all-table reconciliation passed before the audit insertion; the full `sqlite_master` schema comparison and separate assignment readback passed. The audit row was inserted but not independently read back in this run. Both assignment guards were checked against baseline and restored or retained. The mapped copy had 5 orders, zero unassigned orders, zero appointments needing assignment, SQLite integrity `ok`, and zero foreign-key violations.

The source snapshot, upgraded copy, service candidate, mapped copy and downloaded objects were removed by the script's cleanup. SHA-256 values of database snapshots and plans were not retained in this receipt. Accepted historical message payloads were preserved; existing public URLs are residual exposure, and this run did not contact the previous provider or establish link retirement. R2 reads are point-in-time; no exclusive production writer/sender fence or post-cutover recovery was demonstrated.

The run used uncommitted local source based on Git HEAD `b20ebc813270124652368197e878f8c19784cc88`; it was not a deployed artifact. Source file hashes observed immediately after completion:

- `src/db/tenancy-backfill.ts`: `420677ce424392e2a344b41efb31c1cc3237b17a64f437d1768f2ddc9225d1ca`
- `src/db/private-media-evidence.ts`: `e7297da8faed7d1b0da2a8a42497684ec983cd7d00aaefe3457f4c4cc57e4551`
- `scripts/media_s3_get.mjs`: `05c9630da4db3d74d83c72328d20a6740b5448047864f5c18f1034dbe4be7261`
- `scripts/service_collision_rehearsal.py`: `a8ce6e119af661a33ac05ed075d92a7d05e6b259695199e0295abe1b2d80fa84`

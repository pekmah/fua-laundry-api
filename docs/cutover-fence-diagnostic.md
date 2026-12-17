# Disposable SQLite fence rehearsal

This is a diagnostic experiment, not a production cutover tool. The CLI and its exported helpers accept only owned, single-link, mode-0600 SQLite files under an owned private directory within the system temporary directory. They refuse symlinks and non-temporary paths. No bypass is provided.

On a disposable copy, run `bun src/operator-cutover/sqlite-fence-cli.ts inspect /absolute/private/temp/copy.db`. The response provides a snapshot hash only if the database passes integrity checks and contains no pending, sending, unknown, or unrecognized message statuses. This inspection reserves a SQLite writer transaction briefly. The hash is a point-in-time pin, not evidence that external sends have drained.

Pass the hash to `bun src/operator-cutover/sqlite-fence-cli.ts install /absolute/private/temp/copy.db <snapshot-sha256>`. Installation rechecks the hash and message statuses under one write transaction, then adds persistent SQLite triggers blocking ordinary INSERT, UPDATE, and DELETE on every user table. `verify` checks the recognized marker and trigger coverage. `remove` refuses a changed fence and removes only the exact recognized fence. Each command runs in a separate process; replace the first word after the script path to select it.

This does not stop already claimed sends, external providers, privileged DDL, direct file writes, database replacement, writes to SQLite internal tables or a different database. It does not make a migration safe or authorize deployment. A real cutover still needs independently verified writer and sender shutdown, provider reconciliation, a durable cross-process fence, and a tested restore. The Bun source is not currently packaged as a production operator command.

CREATE TABLE `idempotency_keys` (
	`id` text PRIMARY KEY NOT NULL,
	`request_hash` text NOT NULL,
	`resource_id` integer NOT NULL,
	`created_at` integer NOT NULL
);

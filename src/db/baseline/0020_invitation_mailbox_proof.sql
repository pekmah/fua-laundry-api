CREATE TABLE `invitation_code_issuances` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`email` text NOT NULL,
	`issued_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `invitation_code_issuances_email_time_idx` ON `invitation_code_issuances` (`email`,`issued_at`);--> statement-breakpoint
ALTER TABLE `branch_invitations` ADD `challenge_nonce` text;--> statement-breakpoint
ALTER TABLE `branch_invitations` ADD `challenge_digest` text;--> statement-breakpoint
ALTER TABLE `branch_invitations` ADD `challenge_expires_at` integer;--> statement-breakpoint
ALTER TABLE `branch_invitations` ADD `challenge_issued_at` integer;--> statement-breakpoint
ALTER TABLE `branch_invitations` ADD `challenge_failures` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `branch_invitations` ADD `challenge_user_id` integer REFERENCES users(id);--> statement-breakpoint
ALTER TABLE `branch_invitations` ADD `challenge_version` integer;
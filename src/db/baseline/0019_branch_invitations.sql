CREATE TABLE `branch_invitations` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`branch_id` integer NOT NULL,
	`email` text NOT NULL,
	`role` text NOT NULL,
	`token_hash` text NOT NULL,
	`created_by` integer NOT NULL,
	`expires_at` integer NOT NULL,
	`created_at` integer NOT NULL,
	`accepted_at` integer,
	`accepted_by` integer,
	`revoked_at` integer,
	FOREIGN KEY (`branch_id`) REFERENCES `branches`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`created_by`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`accepted_by`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "branch_invitations_role_check" CHECK("branch_invitations"."role" IN ('manager','cashier','processor'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `branch_invitations_token_unique` ON `branch_invitations` (`token_hash`);--> statement-breakpoint
CREATE INDEX `branch_invitations_branch_email_idx` ON `branch_invitations` (`branch_id`,`email`);
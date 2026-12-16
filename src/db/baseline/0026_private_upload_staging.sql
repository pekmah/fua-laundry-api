CREATE TABLE `private_uploads` (
	`id` text PRIMARY KEY NOT NULL,
	`actor_id` integer NOT NULL,
	`branch_id` integer,
	`target_unit_id` integer,
	`purpose` text NOT NULL,
	`request_hash` text NOT NULL,
	`object_key` text NOT NULL,
	`content_type` text NOT NULL,
	`size_bytes` integer NOT NULL,
	`sha256` text NOT NULL,
	`state` text DEFAULT 'pending' NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`actor_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`branch_id`) REFERENCES `branches`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`target_unit_id`) REFERENCES `tracked_units`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "private_upload_purpose" CHECK("private_uploads"."purpose" IN ('order','quality')),
	CONSTRAINT "private_upload_state" CHECK("private_uploads"."state" IN ('pending','ready','claimed','deleting','deleted')),
	CONSTRAINT "private_upload_size" CHECK("private_uploads"."size_bytes">0 AND "private_uploads"."size_bytes"<=20971520)
);
--> statement-breakpoint
CREATE UNIQUE INDEX `private_upload_object_key` ON `private_uploads` (`object_key`);
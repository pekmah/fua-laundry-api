CREATE TABLE `unit_quality_events` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`unit_id` integer NOT NULL,
	`kind` text NOT NULL,
	`note` text,
	`photo_url` text,
	`photo_public_id` text,
	`recorded_by` integer NOT NULL,
	`recorded_at` integer NOT NULL,
	FOREIGN KEY (`unit_id`) REFERENCES `tracked_units`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`recorded_by`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "quality_event_kind_check" CHECK("unit_quality_events"."kind" IN ('condition', 'pass', 'fail', 'work_completed'))
);
--> statement-breakpoint
CREATE INDEX `unit_quality_events_unit_idx` ON `unit_quality_events` (`unit_id`);--> statement-breakpoint
CREATE TABLE `unit_rework_tasks` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`unit_id` integer NOT NULL,
	`failure_event_id` integer NOT NULL,
	`kind` text NOT NULL,
	`reason` text NOT NULL,
	`assigned_to` integer NOT NULL,
	`created_by` integer NOT NULL,
	`created_at` integer NOT NULL,
	`completed_at` integer,
	`completed_by` integer,
	FOREIGN KEY (`unit_id`) REFERENCES `tracked_units`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`failure_event_id`) REFERENCES `unit_quality_events`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`assigned_to`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`created_by`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`completed_by`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "rework_kind_check" CHECK("unit_rework_tasks"."kind" IN ('rewash', 'repair'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `unit_rework_one_open_idx` ON `unit_rework_tasks` (`unit_id`) WHERE "unit_rework_tasks"."completed_at" IS NULL;
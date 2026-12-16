CREATE TABLE `machine_load_units` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`load_id` integer NOT NULL,
	`unit_id` integer NOT NULL,
	`rework_task_id` integer,
	`weight_grams` integer NOT NULL,
	FOREIGN KEY (`load_id`) REFERENCES `machine_loads`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`unit_id`) REFERENCES `tracked_units`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`rework_task_id`) REFERENCES `unit_rework_tasks`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `machine_unit_initial_unique` ON `machine_load_units` (`unit_id`) WHERE "machine_load_units"."rework_task_id" IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX `machine_unit_rework_unique` ON `machine_load_units` (`rework_task_id`) WHERE "machine_load_units"."rework_task_id" IS NOT NULL;--> statement-breakpoint
CREATE TABLE `machine_loads` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`owner_id` integer NOT NULL,
	`machine_id` integer NOT NULL,
	`programme` text NOT NULL,
	`duration_minutes` integer NOT NULL,
	`started_at` integer NOT NULL,
	`completed_at` integer,
	FOREIGN KEY (`owner_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`machine_id`) REFERENCES `machines`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `machine_one_active_load_idx` ON `machine_loads` (`machine_id`) WHERE "machine_loads"."completed_at" IS NULL;--> statement-breakpoint
CREATE TABLE `machines` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`owner_id` integer NOT NULL,
	`name` text NOT NULL,
	`programme` text NOT NULL,
	`capacity_grams` integer NOT NULL,
	`available` integer DEFAULT true NOT NULL,
	FOREIGN KEY (`owner_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "machines_capacity_check" CHECK("machines"."capacity_grams" > 0)
);
--> statement-breakpoint
CREATE INDEX `machines_owner_idx` ON `machines` (`owner_id`);--> statement-breakpoint
CREATE TABLE `unit_schedule_requests` (
	`unit_id` integer PRIMARY KEY NOT NULL,
	`programme` text NOT NULL,
	`weight_grams` integer NOT NULL,
	`duration_minutes` integer NOT NULL,
	`finish_minutes` integer NOT NULL,
	`due_at` integer NOT NULL,
	`requested_at` integer NOT NULL,
	FOREIGN KEY (`unit_id`) REFERENCES `tracked_units`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "schedule_request_values_check" CHECK("unit_schedule_requests"."weight_grams" > 0 AND "unit_schedule_requests"."duration_minutes" > 0 AND "unit_schedule_requests"."finish_minutes" >= 0)
);

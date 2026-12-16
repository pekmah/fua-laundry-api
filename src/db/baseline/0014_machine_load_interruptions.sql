DROP INDEX `machine_unit_initial_unique`;--> statement-breakpoint
DROP INDEX `machine_unit_rework_unique`;--> statement-breakpoint
ALTER TABLE `machine_load_units` ADD `released_at` integer;--> statement-breakpoint
CREATE UNIQUE INDEX `machine_unit_initial_unique` ON `machine_load_units` (`unit_id`) WHERE "machine_load_units"."rework_task_id" IS NULL AND "machine_load_units"."released_at" IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX `machine_unit_rework_unique` ON `machine_load_units` (`rework_task_id`) WHERE "machine_load_units"."rework_task_id" IS NOT NULL AND "machine_load_units"."released_at" IS NULL;--> statement-breakpoint
DROP INDEX `machine_one_active_load_idx`;--> statement-breakpoint
ALTER TABLE `machine_loads` ADD `canceled_at` integer;--> statement-breakpoint
ALTER TABLE `machine_loads` ADD `cancellation_reason` text;--> statement-breakpoint
CREATE UNIQUE INDEX `machine_one_active_load_idx` ON `machine_loads` (`machine_id`) WHERE "machine_loads"."completed_at" IS NULL AND "machine_loads"."canceled_at" IS NULL;
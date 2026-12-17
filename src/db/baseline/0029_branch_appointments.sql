ALTER TABLE `appointments` ADD `branch_id` integer REFERENCES `branches`(`id`);
--> statement-breakpoint
CREATE INDEX `appointments_branch_schedule` ON `appointments` (`branch_id`, `scheduled_at`);

CREATE TABLE `unit_scans` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`expected_order_id` integer NOT NULL,
	`scanned_unit_id` integer,
	`scanned_label_id` integer,
	`checkpoint` text NOT NULL,
	`result` text NOT NULL,
	`scanned_by` integer NOT NULL,
	`scanned_at` integer NOT NULL,
	FOREIGN KEY (`expected_order_id`) REFERENCES `orders`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`scanned_unit_id`) REFERENCES `tracked_units`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`scanned_label_id`) REFERENCES `unit_labels`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`scanned_by`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "unit_scans_checkpoint_check" CHECK("unit_scans"."checkpoint" IN ('intake', 'packing')),
	CONSTRAINT "unit_scans_result_check" CHECK("unit_scans"."result" IN ('accepted', 'foreign_order', 'retired_label', 'wrong_stage', 'unknown_label'))
);
--> statement-breakpoint
CREATE INDEX `unit_scans_expected_order_idx` ON `unit_scans` (`expected_order_id`);--> statement-breakpoint
CREATE INDEX `unit_scans_unit_idx` ON `unit_scans` (`scanned_unit_id`);
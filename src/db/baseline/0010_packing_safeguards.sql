CREATE TABLE `scan_resolutions` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`scan_id` integer NOT NULL,
	`reason` text NOT NULL,
	`resolved_by` integer NOT NULL,
	`resolved_at` integer NOT NULL,
	FOREIGN KEY (`scan_id`) REFERENCES `unit_scans`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`resolved_by`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `scan_resolutions_scan_id_unique` ON `scan_resolutions` (`scan_id`);--> statement-breakpoint
ALTER TABLE `unit_scans` ADD `detail` text;
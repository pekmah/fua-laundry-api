CREATE TABLE `tracked_units` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`laundry_item_id` integer NOT NULL,
	`kind` text NOT NULL,
	`covered_quantity` integer NOT NULL,
	`condition_note` text,
	`state` text DEFAULT 'registered' NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`laundry_item_id`) REFERENCES `laundry_items`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "tracked_units_kind_check" CHECK("tracked_units"."kind" IN ('garment', 'bag')),
	CONSTRAINT "tracked_units_quantity_check" CHECK("tracked_units"."covered_quantity" > 0),
	CONSTRAINT "tracked_units_state_check" CHECK("tracked_units"."state" IN ('registered', 'intake_scanned', 'packed'))
);
--> statement-breakpoint
CREATE INDEX `tracked_units_item_idx` ON `tracked_units` (`laundry_item_id`);--> statement-breakpoint
CREATE TABLE `unit_label_print_requests` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`unit_label_id` integer NOT NULL,
	`requested_by` integer NOT NULL,
	`requested_at` integer NOT NULL,
	FOREIGN KEY (`unit_label_id`) REFERENCES `unit_labels`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`requested_by`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `unit_label_print_requests_label_idx` ON `unit_label_print_requests` (`unit_label_id`);--> statement-breakpoint
CREATE TABLE `unit_labels` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`tracked_unit_id` integer NOT NULL,
	`code` text NOT NULL,
	`reason` text NOT NULL,
	`issued_at` integer NOT NULL,
	`retired_at` integer,
	FOREIGN KEY (`tracked_unit_id`) REFERENCES `tracked_units`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `unit_labels_code_unique` ON `unit_labels` (`code`);--> statement-breakpoint
CREATE UNIQUE INDEX `unit_labels_active_unit_unique` ON `unit_labels` (`tracked_unit_id`) WHERE "unit_labels"."retired_at" IS NULL;
--> statement-breakpoint
CREATE TRIGGER `tracked_units_capacity_insert` BEFORE INSERT ON `tracked_units`
BEGIN
  SELECT CASE WHEN NEW.covered_quantity + COALESCE((SELECT SUM(covered_quantity) FROM tracked_units WHERE laundry_item_id = NEW.laundry_item_id), 0)
    > (SELECT quantity FROM laundry_items WHERE id = NEW.laundry_item_id)
    THEN RAISE(ABORT, 'tracked unit quantity exceeds order item') END;
END;

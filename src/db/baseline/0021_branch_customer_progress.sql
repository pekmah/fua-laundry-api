CREATE TABLE `branch_customer_consent_events` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`order_id` integer NOT NULL,
	`branch_id` integer NOT NULL,
	`kind` text NOT NULL,
	`actor_id` integer NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`order_id`) REFERENCES `orders`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`branch_id`) REFERENCES `branches`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`actor_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "branch_consent_kind_check" CHECK("branch_customer_consent_events"."kind" IN ('opt_in','opt_out'))
);
--> statement-breakpoint
CREATE INDEX `branch_consent_order_idx` ON `branch_customer_consent_events` (`order_id`);--> statement-breakpoint
CREATE TABLE `branch_customer_notifications` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`order_id` integer NOT NULL,
	`branch_id` integer NOT NULL,
	`update_id` integer NOT NULL,
	`kind` text NOT NULL,
	`recipient` text NOT NULL,
	`status` text DEFAULT 'pending' NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`order_id`) REFERENCES `orders`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`branch_id`) REFERENCES `branches`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`update_id`) REFERENCES `customer_tracking_updates`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "branch_notification_status_check" CHECK("branch_customer_notifications"."status" IN ('pending','sending','accepted','failed','unknown','canceled'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `branch_notification_update_unique` ON `branch_customer_notifications` (`update_id`);--> statement-breakpoint
CREATE INDEX `branch_notification_order_idx` ON `branch_customer_notifications` (`order_id`);--> statement-breakpoint
CREATE TABLE `branch_customer_settings` (
	`order_id` integer PRIMARY KEY NOT NULL,
	`branch_id` integer NOT NULL,
	`token_hash` text,
	`link_active` integer DEFAULT false NOT NULL,
	`show_milestones` integer DEFAULT false NOT NULL,
	`show_estimate` integer DEFAULT false NOT NULL,
	`show_payments` integer DEFAULT false NOT NULL,
	`notifications_enabled` integer DEFAULT false NOT NULL,
	`consent_at` integer,
	`consent_by` integer,
	`consent_recipient` text,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`order_id`) REFERENCES `orders`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`branch_id`) REFERENCES `branches`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`consent_by`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `branch_customer_token_unique` ON `branch_customer_settings` (`token_hash`);--> statement-breakpoint
CREATE INDEX `branch_customer_settings_branch_idx` ON `branch_customer_settings` (`branch_id`);--> statement-breakpoint
CREATE TABLE `branch_forecast_fingerprints` (
	`forecast_id` integer PRIMARY KEY NOT NULL,
	`branch_id` integer NOT NULL,
	`fingerprint` text NOT NULL,
	FOREIGN KEY (`forecast_id`) REFERENCES `schedule_forecasts`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`branch_id`) REFERENCES `branches`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE TRIGGER branch_customer_settings_insert_guard BEFORE INSERT ON branch_customer_settings
WHEN NOT EXISTS (SELECT 1 FROM orders o WHERE o.id=NEW.order_id AND o.branch_id=NEW.branch_id)
BEGIN SELECT RAISE(ABORT, 'branch customer order mismatch'); END;
--> statement-breakpoint
CREATE TRIGGER branch_customer_settings_update_guard BEFORE UPDATE OF order_id,branch_id ON branch_customer_settings
WHEN NOT EXISTS (SELECT 1 FROM orders o WHERE o.id=NEW.order_id AND o.branch_id=NEW.branch_id)
BEGIN SELECT RAISE(ABORT, 'branch customer order mismatch'); END;
--> statement-breakpoint
CREATE TRIGGER branch_consent_insert_guard BEFORE INSERT ON branch_customer_consent_events
WHEN NOT EXISTS (SELECT 1 FROM orders o WHERE o.id=NEW.order_id AND o.branch_id=NEW.branch_id)
BEGIN SELECT RAISE(ABORT, 'branch consent order mismatch'); END;
--> statement-breakpoint
CREATE TRIGGER branch_notification_insert_guard BEFORE INSERT ON branch_customer_notifications
WHEN NOT EXISTS (SELECT 1 FROM orders o JOIN customer_tracking_updates u ON u.order_id=o.id WHERE o.id=NEW.order_id AND o.branch_id=NEW.branch_id AND u.id=NEW.update_id)
BEGIN SELECT RAISE(ABORT, 'branch notification order mismatch'); END;
--> statement-breakpoint
CREATE TRIGGER branch_forecast_fingerprint_insert_guard BEFORE INSERT ON branch_forecast_fingerprints
WHEN NOT EXISTS (SELECT 1 FROM schedule_forecasts f WHERE f.id=NEW.forecast_id AND f.branch_id=NEW.branch_id)
BEGIN SELECT RAISE(ABORT, 'branch forecast mismatch'); END;

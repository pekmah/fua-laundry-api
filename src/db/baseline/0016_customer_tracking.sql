CREATE TABLE `customer_tracking_settings` (
	`order_id` integer PRIMARY KEY NOT NULL,
	`link_active` integer DEFAULT true NOT NULL,
	`show_milestones` integer DEFAULT true NOT NULL,
	`show_estimate` integer DEFAULT false NOT NULL,
	`show_payments` integer DEFAULT false NOT NULL,
	`notifications_enabled` integer DEFAULT false NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`order_id`) REFERENCES `orders`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE TABLE `customer_tracking_updates` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`order_id` integer NOT NULL,
	`kind` text NOT NULL,
	`source_log_id` integer,
	`forecast_order_id` integer,
	`estimate_at` integer,
	`reason` text,
	`message_id` integer,
	`actor_id` integer NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`order_id`) REFERENCES `orders`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`source_log_id`) REFERENCES `logs`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`forecast_order_id`) REFERENCES `schedule_forecast_orders`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`message_id`) REFERENCES `messages`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`actor_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `customer_tracking_updates_order_idx` ON `customer_tracking_updates` (`order_id`);
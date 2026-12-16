CREATE TABLE `schedule_forecast_orders` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`forecast_id` integer NOT NULL,
	`order_id` integer NOT NULL,
	`due_at` integer,
	`due_estimate` integer,
	`arrival_estimate` integer,
	FOREIGN KEY (`forecast_id`) REFERENCES `schedule_forecasts`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`order_id`) REFERENCES `orders`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `schedule_forecast_order_idx` ON `schedule_forecast_orders` (`forecast_id`,`order_id`);--> statement-breakpoint
CREATE TABLE `schedule_forecasts` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`owner_id` integer NOT NULL,
	`recorded_at` integer NOT NULL,
	FOREIGN KEY (`owner_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action
);

CREATE TABLE `appointments` (
 `id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
 `order_id` integer NOT NULL REFERENCES `orders`(`id`),
 `owner_id` integer NOT NULL REFERENCES `users`(`id`),
 `kind` text NOT NULL CHECK (`kind` IN ('pickup','delivery')),
 `scheduled_at` integer NOT NULL,
 `address` text NOT NULL CHECK (length(trim(`address`)) BETWEEN 1 AND 500),
 `status` text DEFAULT 'scheduled' NOT NULL CHECK (`status` IN ('scheduled','completed','cancelled')),
 `created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `appointments_owner_schedule` ON `appointments` (`owner_id`, `scheduled_at`);

CREATE TABLE `branch_customers` (
 `id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
 `branch_id` integer NOT NULL REFERENCES `branches`(`id`),
 `name` text NOT NULL,
 `phone` text NOT NULL,
 `active` integer DEFAULT 1 NOT NULL,
 `created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `branch_customers_branch_idx` ON `branch_customers` (`branch_id`, `id`);
--> statement-breakpoint
CREATE TABLE `branch_customer_orders` (
 `order_id` integer PRIMARY KEY NOT NULL REFERENCES `orders`(`id`),
 `customer_id` integer NOT NULL REFERENCES `branch_customers`(`id`),
 `branch_id` integer NOT NULL REFERENCES `branches`(`id`)
);

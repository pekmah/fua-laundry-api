CREATE TABLE `branch_memberships` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`branch_id` integer NOT NULL,
	`user_id` integer NOT NULL,
	`role` text NOT NULL,
	`active` integer DEFAULT true NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`branch_id`) REFERENCES `branches`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "branch_memberships_role_check" CHECK("branch_memberships"."role" IN ('owner','manager','cashier','processor'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `branch_memberships_user_branch_unique` ON `branch_memberships` (`user_id`,`branch_id`);--> statement-breakpoint
CREATE INDEX `branch_memberships_user_idx` ON `branch_memberships` (`user_id`);--> statement-breakpoint
CREATE TABLE `branches` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`organisation_id` integer NOT NULL,
	`name` text NOT NULL,
	`active` integer DEFAULT true NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`organisation_id`) REFERENCES `organisations`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `branches_org_name_unique` ON `branches` (`organisation_id`,lower(trim("name")));--> statement-breakpoint
CREATE TABLE `organisations` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`name` text NOT NULL,
	`timezone` text DEFAULT 'Africa/Nairobi' NOT NULL,
	`currency` text DEFAULT 'KES' NOT NULL,
	`active` integer DEFAULT true NOT NULL,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `tenancy_migration_runs` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`mapping_digest` text NOT NULL,
	`actor_label` text NOT NULL,
	`summary` text NOT NULL,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
ALTER TABLE `laundry_categories` ADD `branch_id` integer REFERENCES branches(id);--> statement-breakpoint
ALTER TABLE `orders` ADD `branch_id` integer REFERENCES branches(id);--> statement-breakpoint
ALTER TABLE `payment_mode_setup` ADD `branch_id` integer REFERENCES branches(id);--> statement-breakpoint
ALTER TABLE `payment_modes` ADD `branch_id` integer REFERENCES branches(id);--> statement-breakpoint
ALTER TABLE `machine_loads` ADD `branch_id` integer REFERENCES branches(id);--> statement-breakpoint
ALTER TABLE `machines` ADD `branch_id` integer REFERENCES branches(id);--> statement-breakpoint
ALTER TABLE `schedule_forecasts` ADD `branch_id` integer REFERENCES branches(id);
--> statement-breakpoint
CREATE TRIGGER `laundry_item_branch_insert` BEFORE INSERT ON `laundry_items`
WHEN EXISTS (SELECT 1 FROM orders o JOIN laundry_categories c ON c.id=NEW.laundry_category_id WHERE o.id=NEW.order_id AND o.branch_id IS NOT NULL AND c.branch_id IS NOT NULL AND o.branch_id<>c.branch_id)
BEGIN SELECT RAISE(ABORT, 'order and service branches differ'); END;
--> statement-breakpoint
CREATE TRIGGER `laundry_item_branch_update` BEFORE UPDATE OF `order_id`, `laundry_category_id` ON `laundry_items`
WHEN EXISTS (SELECT 1 FROM orders o JOIN laundry_categories c ON c.id=NEW.laundry_category_id WHERE o.id=NEW.order_id AND o.branch_id IS NOT NULL AND c.branch_id IS NOT NULL AND o.branch_id<>c.branch_id)
BEGIN SELECT RAISE(ABORT, 'order and service branches differ'); END;
--> statement-breakpoint
CREATE TRIGGER `order_branch_update` BEFORE UPDATE OF `branch_id` ON `orders`
WHEN NEW.branch_id IS NOT NULL AND EXISTS (SELECT 1 FROM laundry_items li JOIN laundry_categories c ON c.id=li.laundry_category_id WHERE li.order_id=NEW.id AND c.branch_id IS NOT NULL AND c.branch_id<>NEW.branch_id)
BEGIN SELECT RAISE(ABORT, 'order and service branches differ'); END;
--> statement-breakpoint
CREATE TRIGGER `service_branch_update` BEFORE UPDATE OF `branch_id` ON `laundry_categories`
WHEN NEW.branch_id IS NOT NULL AND EXISTS (SELECT 1 FROM laundry_items li JOIN orders o ON o.id=li.order_id WHERE li.laundry_category_id=NEW.id AND o.branch_id IS NOT NULL AND o.branch_id<>NEW.branch_id)
BEGIN SELECT RAISE(ABORT, 'order and service branches differ'); END;
--> statement-breakpoint
CREATE TRIGGER `machine_load_branch_insert` BEFORE INSERT ON `machine_loads`
WHEN NEW.branch_id IS NOT NULL AND EXISTS (SELECT 1 FROM machines m WHERE m.id=NEW.machine_id AND m.branch_id IS NOT NULL AND m.branch_id<>NEW.branch_id)
BEGIN SELECT RAISE(ABORT, 'load and machine branches differ'); END;
--> statement-breakpoint
CREATE TRIGGER `machine_load_branch_update` BEFORE UPDATE OF `branch_id`, `machine_id` ON `machine_loads`
WHEN NEW.branch_id IS NOT NULL AND EXISTS (SELECT 1 FROM machines m WHERE m.id=NEW.machine_id AND m.branch_id IS NOT NULL AND m.branch_id<>NEW.branch_id)
BEGIN SELECT RAISE(ABORT, 'load and machine branches differ'); END;
--> statement-breakpoint
CREATE TRIGGER `machine_branch_update` BEFORE UPDATE OF `branch_id` ON `machines`
WHEN NEW.branch_id IS NOT NULL AND EXISTS (SELECT 1 FROM machine_loads l WHERE l.machine_id=NEW.id AND l.branch_id IS NOT NULL AND l.branch_id<>NEW.branch_id)
BEGIN SELECT RAISE(ABORT, 'load and machine branches differ'); END;
--> statement-breakpoint
CREATE TRIGGER `load_unit_branch_insert` BEFORE INSERT ON `machine_load_units`
WHEN EXISTS (SELECT 1 FROM machine_loads l JOIN tracked_units u ON u.id=NEW.unit_id JOIN laundry_items li ON li.id=u.laundry_item_id JOIN orders o ON o.id=li.order_id WHERE l.id=NEW.load_id AND l.branch_id IS NOT NULL AND o.branch_id IS NOT NULL AND l.branch_id<>o.branch_id)
BEGIN SELECT RAISE(ABORT, 'load and unit branches differ'); END;
--> statement-breakpoint
CREATE TRIGGER `load_unit_branch_update` BEFORE UPDATE OF `load_id`, `unit_id` ON `machine_load_units`
WHEN EXISTS (SELECT 1 FROM machine_loads l JOIN tracked_units u ON u.id=NEW.unit_id JOIN laundry_items li ON li.id=u.laundry_item_id JOIN orders o ON o.id=li.order_id WHERE l.id=NEW.load_id AND l.branch_id IS NOT NULL AND o.branch_id IS NOT NULL AND l.branch_id<>o.branch_id)
BEGIN SELECT RAISE(ABORT, 'load and unit branches differ'); END;
--> statement-breakpoint
CREATE TRIGGER `load_branch_units_update` BEFORE UPDATE OF `branch_id` ON `machine_loads`
WHEN NEW.branch_id IS NOT NULL AND EXISTS (SELECT 1 FROM machine_load_units lu JOIN tracked_units u ON u.id=lu.unit_id JOIN laundry_items li ON li.id=u.laundry_item_id JOIN orders o ON o.id=li.order_id WHERE lu.load_id=NEW.id AND o.branch_id IS NOT NULL AND o.branch_id<>NEW.branch_id)
BEGIN SELECT RAISE(ABORT, 'load and unit branches differ'); END;
--> statement-breakpoint
CREATE TRIGGER `order_branch_loads_update` BEFORE UPDATE OF `branch_id` ON `orders`
WHEN NEW.branch_id IS NOT NULL AND EXISTS (SELECT 1 FROM laundry_items li JOIN tracked_units u ON u.laundry_item_id=li.id JOIN machine_load_units lu ON lu.unit_id=u.id JOIN machine_loads l ON l.id=lu.load_id WHERE li.order_id=NEW.id AND l.branch_id IS NOT NULL AND l.branch_id<>NEW.branch_id)
BEGIN SELECT RAISE(ABORT, 'load and unit branches differ'); END;
--> statement-breakpoint
CREATE TRIGGER `forecast_order_branch_insert` BEFORE INSERT ON `schedule_forecast_orders`
WHEN EXISTS (SELECT 1 FROM schedule_forecasts f JOIN orders o ON o.id=NEW.order_id WHERE f.id=NEW.forecast_id AND f.branch_id IS NOT NULL AND o.branch_id IS NOT NULL AND f.branch_id<>o.branch_id)
BEGIN SELECT RAISE(ABORT, 'forecast and order branches differ'); END;
--> statement-breakpoint
CREATE TRIGGER `forecast_order_branch_update` BEFORE UPDATE OF `forecast_id`, `order_id` ON `schedule_forecast_orders`
WHEN EXISTS (SELECT 1 FROM schedule_forecasts f JOIN orders o ON o.id=NEW.order_id WHERE f.id=NEW.forecast_id AND f.branch_id IS NOT NULL AND o.branch_id IS NOT NULL AND f.branch_id<>o.branch_id)
BEGIN SELECT RAISE(ABORT, 'forecast and order branches differ'); END;
--> statement-breakpoint
CREATE TRIGGER `forecast_branch_update` BEFORE UPDATE OF `branch_id` ON `schedule_forecasts`
WHEN NEW.branch_id IS NOT NULL AND EXISTS (SELECT 1 FROM schedule_forecast_orders fo JOIN orders o ON o.id=fo.order_id WHERE fo.forecast_id=NEW.id AND o.branch_id IS NOT NULL AND o.branch_id<>NEW.branch_id)
BEGIN SELECT RAISE(ABORT, 'forecast and order branches differ'); END;
--> statement-breakpoint
CREATE TRIGGER `order_branch_forecasts_update` BEFORE UPDATE OF `branch_id` ON `orders`
WHEN NEW.branch_id IS NOT NULL AND EXISTS (SELECT 1 FROM schedule_forecast_orders fo JOIN schedule_forecasts f ON f.id=fo.forecast_id WHERE fo.order_id=NEW.id AND f.branch_id IS NOT NULL AND f.branch_id<>NEW.branch_id)
BEGIN SELECT RAISE(ABORT, 'forecast and order branches differ'); END;
--> statement-breakpoint
CREATE TRIGGER `order_branch_immutable` BEFORE UPDATE OF `branch_id` ON `orders`
WHEN OLD.branch_id IS NOT NULL AND (NEW.branch_id IS NULL OR NEW.branch_id<>OLD.branch_id)
BEGIN SELECT RAISE(ABORT, 'assigned order branch cannot be changed'); END;
--> statement-breakpoint
CREATE TRIGGER `service_branch_immutable` BEFORE UPDATE OF `branch_id` ON `laundry_categories`
WHEN OLD.branch_id IS NOT NULL AND (NEW.branch_id IS NULL OR NEW.branch_id<>OLD.branch_id)
BEGIN SELECT RAISE(ABORT, 'assigned service branch cannot be changed'); END;
--> statement-breakpoint
CREATE TRIGGER `payment_mode_branch_immutable` BEFORE UPDATE OF `branch_id` ON `payment_modes`
WHEN OLD.branch_id IS NOT NULL AND (NEW.branch_id IS NULL OR NEW.branch_id<>OLD.branch_id)
BEGIN SELECT RAISE(ABORT, 'assigned payment mode branch cannot be changed'); END;
--> statement-breakpoint
CREATE TRIGGER `payment_setup_branch_immutable` BEFORE UPDATE OF `branch_id` ON `payment_mode_setup`
WHEN OLD.branch_id IS NOT NULL AND (NEW.branch_id IS NULL OR NEW.branch_id<>OLD.branch_id)
BEGIN SELECT RAISE(ABORT, 'assigned payment setup branch cannot be changed'); END;
--> statement-breakpoint
CREATE TRIGGER `machine_branch_immutable` BEFORE UPDATE OF `branch_id` ON `machines`
WHEN OLD.branch_id IS NOT NULL AND (NEW.branch_id IS NULL OR NEW.branch_id<>OLD.branch_id)
BEGIN SELECT RAISE(ABORT, 'assigned machine branch cannot be changed'); END;
--> statement-breakpoint
CREATE TRIGGER `load_branch_immutable` BEFORE UPDATE OF `branch_id` ON `machine_loads`
WHEN OLD.branch_id IS NOT NULL AND (NEW.branch_id IS NULL OR NEW.branch_id<>OLD.branch_id)
BEGIN SELECT RAISE(ABORT, 'assigned load branch cannot be changed'); END;
--> statement-breakpoint
CREATE TRIGGER `forecast_branch_immutable` BEFORE UPDATE OF `branch_id` ON `schedule_forecasts`
WHEN OLD.branch_id IS NOT NULL AND (NEW.branch_id IS NULL OR NEW.branch_id<>OLD.branch_id)
BEGIN SELECT RAISE(ABORT, 'assigned forecast branch cannot be changed'); END;
--> statement-breakpoint
CREATE TRIGGER `assigned_laundry_item_immutable` BEFORE UPDATE OF `order_id`, `laundry_category_id` ON `laundry_items`
WHEN (NEW.order_id<>OLD.order_id OR NEW.laundry_category_id<>OLD.laundry_category_id) AND EXISTS (SELECT 1 FROM orders o WHERE o.id IN (OLD.order_id, NEW.order_id) AND o.branch_id IS NOT NULL)
BEGIN SELECT RAISE(ABORT, 'assigned laundry item cannot be moved'); END;
--> statement-breakpoint
CREATE TRIGGER `assigned_tracked_unit_immutable` BEFORE UPDATE OF `laundry_item_id` ON `tracked_units`
WHEN NEW.laundry_item_id<>OLD.laundry_item_id AND EXISTS (SELECT 1 FROM laundry_items li JOIN orders o ON o.id=li.order_id WHERE li.id IN (OLD.laundry_item_id, NEW.laundry_item_id) AND o.branch_id IS NOT NULL)
BEGIN SELECT RAISE(ABORT, 'assigned tracked unit cannot be moved'); END;

DROP INDEX `laundry_categories_name_unique`;--> statement-breakpoint
ALTER TABLE `laundry_categories` ADD `owner_id` integer REFERENCES users(id);--> statement-breakpoint
CREATE UNIQUE INDEX `laundry_categories_owner_name_unique` ON `laundry_categories` (`owner_id`,lower(trim("name")));
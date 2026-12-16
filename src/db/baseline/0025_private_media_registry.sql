CREATE TABLE `private_media` (
	`id` text PRIMARY KEY NOT NULL,
	`object_key` text NOT NULL,
	`image_id` integer,
	`quality_event_id` integer,
	`content_type` text NOT NULL,
	`size_bytes` integer NOT NULL,
	`sha256` text NOT NULL,
	FOREIGN KEY (`image_id`) REFERENCES `images`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`quality_event_id`) REFERENCES `unit_quality_events`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "private_media_one_parent" CHECK(("private_media"."image_id" IS NOT NULL) <> ("private_media"."quality_event_id" IS NOT NULL)),
	CONSTRAINT "private_media_size" CHECK("private_media"."size_bytes" > 0 AND "private_media"."size_bytes" <= 20971520)
);
--> statement-breakpoint
CREATE UNIQUE INDEX `private_media_key_unique` ON `private_media` (`object_key`);--> statement-breakpoint
CREATE UNIQUE INDEX `private_media_image_unique` ON `private_media` (`image_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `private_media_quality_unique` ON `private_media` (`quality_event_id`);
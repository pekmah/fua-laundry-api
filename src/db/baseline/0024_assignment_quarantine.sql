-- A mapped order must not race a legacy provider claim, or carry public media
-- into branch use.  Existing uncertain outcomes are intentionally untouched.
CREATE TRIGGER `orders_assignment_quarantine_before` BEFORE UPDATE OF `branch_id` ON `orders`
WHEN OLD.`branch_id` IS NULL AND NEW.`branch_id` IS NOT NULL
BEGIN
  SELECT CASE WHEN EXISTS (SELECT 1 FROM `messages` WHERE `order_id`=OLD.`id` AND `status`='sending') THEN RAISE(ABORT, 'legacy notification is in flight') END;
  SELECT CASE WHEN EXISTS (SELECT 1 FROM `images` WHERE `order_id`=OLD.`id`) OR EXISTS (SELECT 1 FROM `unit_quality_events` q JOIN `tracked_units` u ON u.`id`=q.`unit_id` JOIN `laundry_items` li ON li.`id`=u.`laundry_item_id` WHERE li.`order_id`=OLD.`id` AND (q.`photo_url` IS NOT NULL OR q.`photo_public_id` IS NOT NULL)) OR EXISTS (SELECT 1 FROM `messages` m WHERE m.`order_id`=OLD.`id` AND CASE WHEN json_valid(m.`payload`)=0 THEN 1 WHEN json_extract(m.`payload`,'$.kind')='image' THEN 1 ELSE 0 END) THEN RAISE(ABORT, 'public media requires private migration') END;
END;
--> statement-breakpoint
CREATE TRIGGER `orders_assignment_quarantine_after` AFTER UPDATE OF `branch_id` ON `orders`
WHEN OLD.`branch_id` IS NULL AND NEW.`branch_id` IS NOT NULL
BEGIN
  UPDATE `messages` SET `status`='canceled' WHERE `order_id`=NEW.`id` AND `status`='pending';
  UPDATE `customer_tracking_settings` SET `link_active`=0, `notifications_enabled`=0 WHERE `order_id`=NEW.`id`;
END;

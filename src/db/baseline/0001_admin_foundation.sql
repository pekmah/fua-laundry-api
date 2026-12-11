ALTER TABLE users ADD COLUMN role TEXT NOT NULL DEFAULT 'staff';
--> statement-breakpoint
ALTER TABLE users ADD COLUMN active INTEGER NOT NULL DEFAULT 1;
--> statement-breakpoint
ALTER TABLE users ADD COLUMN token_version INTEGER NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE users ADD COLUMN must_change_password INTEGER NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE users ADD COLUMN password_expires_at INTEGER;
--> statement-breakpoint
ALTER TABLE laundry_categories ADD COLUMN active INTEGER NOT NULL DEFAULT 1;
--> statement-breakpoint
ALTER TABLE laundry_items ADD COLUMN service_name TEXT;
--> statement-breakpoint
ALTER TABLE laundry_items ADD COLUMN service_unit TEXT;
--> statement-breakpoint
ALTER TABLE laundry_items ADD COLUMN unit_price INTEGER;
--> statement-breakpoint
CREATE TABLE admin_audit (
  id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  actor_id INTEGER NOT NULL,
  action TEXT NOT NULL,
  target TEXT NOT NULL,
  details TEXT,
  created_at INTEGER NOT NULL
);

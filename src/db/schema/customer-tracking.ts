import { integer, sqliteTable, text, index } from "drizzle-orm/sqlite-core";
import { order, log, message } from "./order";
import { users } from "./auth";
import { scheduleForecastOrders } from "./scheduling";

export const customerTracking = sqliteTable("customer_tracking_settings", {
  orderId: integer("order_id").primaryKey().references(() => order.id),
  linkActive: integer("link_active", { mode: "boolean" }).notNull().default(true),
  showMilestones: integer("show_milestones", { mode: "boolean" }).notNull().default(true),
  showEstimate: integer("show_estimate", { mode: "boolean" }).notNull().default(false),
  showPayments: integer("show_payments", { mode: "boolean" }).notNull().default(false),
  notificationsEnabled: integer("notifications_enabled", { mode: "boolean" }).notNull().default(false),
  updatedAt: integer("updated_at", { mode: "timestamp" }).notNull().$defaultFn(() => new Date()),
});

export const customerUpdates = sqliteTable("customer_tracking_updates", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  orderId: integer("order_id").notNull().references(() => order.id),
  kind: text("kind", { enum: ["milestone", "estimate", "link_rotated", "link_revoked", "settings_changed"] }).notNull(),
  sourceLogId: integer("source_log_id").references(() => log.id),
  forecastOrderId: integer("forecast_order_id").references(() => scheduleForecastOrders.id),
  estimateAt: integer("estimate_at", { mode: "timestamp" }),
  reason: text("reason"),
  messageId: integer("message_id").references(() => message.id),
  actorId: integer("actor_id").notNull().references(() => users.id),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull().$defaultFn(() => new Date()),
}, t => [index("customer_tracking_updates_order_idx").on(t.orderId)]);

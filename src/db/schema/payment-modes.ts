import { integer, sqliteTable, text, index } from "drizzle-orm/sqlite-core";
import { branches } from "./tenancy";

// Payment labels are personal to the signed-in user. Existing payments keep
// their own string snapshot, so editing a label cannot rewrite payment history.
export const paymentModes = sqliteTable("payment_modes", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  userId: integer("user_id").notNull(),
  branchId: integer("branch_id").references(() => branches.id),
  name: text("name").notNull(),
  createdAt: text("created_at").notNull(),
}, table => [index("payment_modes_user_idx").on(table.userId)]);

// The marker prevents deleted defaults from reappearing on the next login.
export const paymentModeSetup = sqliteTable("payment_mode_setup", {
  userId: integer("user_id").primaryKey(),
  branchId: integer("branch_id").references(() => branches.id),
  createdAt: text("created_at").notNull(),
});

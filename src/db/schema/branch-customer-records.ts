import { integer, sqliteTable, text, index } from "drizzle-orm/sqlite-core";
import { branches } from "./tenancy";
import { order } from "./order";
export const branchCustomers = sqliteTable("branch_customers", {
 id: integer("id").primaryKey({ autoIncrement: true }), branchId: integer("branch_id").notNull().references(() => branches.id), name: text("name").notNull(), phone: text("phone").notNull(), active: integer("active", { mode: "boolean" }).notNull().default(true), createdAt: integer("created_at", { mode: "timestamp" }).notNull().$defaultFn(() => new Date()),
}, t => [index("branch_customers_branch_idx").on(t.branchId, t.id)]);
export const branchCustomerOrders = sqliteTable("branch_customer_orders", { orderId: integer("order_id").primaryKey().references(() => order.id), customerId: integer("customer_id").notNull().references(() => branchCustomers.id), branchId: integer("branch_id").notNull().references(() => branches.id) });

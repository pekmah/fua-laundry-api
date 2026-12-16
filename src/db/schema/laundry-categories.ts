import { relations } from "drizzle-orm";
import { integer, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";
import { sql } from "drizzle-orm";
import { createInsertSchema, createSelectSchema } from "drizzle-zod";
import { z } from "zod";

import { laundryItem } from "./order";
import { users } from "./auth";
import { branches } from "./tenancy";

export const laundryCategories = sqliteTable("laundry_categories", {
  id: integer("id", { mode: "number" })
    .primaryKey({ autoIncrement: true }),
  name: text("name")
    .notNull(),
  // Legacy entries remain unassigned until their owner is explicitly known.
  ownerId: integer("owner_id").references(() => users.id),
  branchId: integer("branch_id").references(() => branches.id),
  unit: text("unit")
    .notNull(),
  unitPrice: integer("unit_price", { mode: "number" })
    .notNull(),
  active: integer("active", { mode: "boolean" }).notNull().default(true),
  createdAt: integer("created_at", { mode: "timestamp" })
    .$defaultFn(() => new Date()),
  updatedAt: integer("updated_at", { mode: "timestamp" })
    .$defaultFn(() => new Date())
    .$onUpdate(() => new Date()),
}, table => [
  uniqueIndex("laundry_categories_owner_name_unique").on(table.ownerId, sql`lower(trim(${table.name}))`).where(sql`${table.active} = 1 AND ${table.branchId} IS NULL`),
  uniqueIndex("laundry_categories_branch_name_unique").on(table.branchId, sql`lower(trim(${table.name}))`).where(sql`${table.active} = 1 AND ${table.branchId} IS NOT NULL`),
]);

// laundryCategories relationship
export const laundryCategoriesRelationship = relations(
  laundryCategories,
  ({ many }) =>
    ({
      items: many(laundryItem),
    }),
);

export const selectLaundryCategoriesSchema = createSelectSchema(laundryCategories);

export const insertLaundryCategoriesSchema = createInsertSchema(laundryCategories).omit({
  id: true,
  createdAt: true,
  updatedAt: true,
  active: true,
  ownerId: true,
  branchId: true,
}).extend({ name: z.string().trim().min(1).max(120), unit: z.string().trim().min(1).max(40), unitPrice: z.number().int().min(0).max(100000000) });

export const patchLaundryCategoriesSchema = insertLaundryCategoriesSchema.partial();

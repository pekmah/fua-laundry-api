import { sql } from "drizzle-orm";
import { check, index, integer, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";
import { users } from "./auth";

// Registry records do not grant access to the legacy order routes. Shared
// access is enabled only after all resource boundaries have been migrated.
export const organisations = sqliteTable("organisations", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  name: text("name").notNull(),
  timezone: text("timezone").notNull().default("Africa/Nairobi"),
  currency: text("currency").notNull().default("KES"),
  active: integer("active", { mode: "boolean" }).notNull().default(true),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull().$defaultFn(() => new Date()),
});

export const branches = sqliteTable("branches", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  organisationId: integer("organisation_id").notNull().references(() => organisations.id),
  name: text("name").notNull(),
  active: integer("active", { mode: "boolean" }).notNull().default(true),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull().$defaultFn(() => new Date()),
}, t => [uniqueIndex("branches_org_name_unique").on(t.organisationId, sql`lower(trim(${t.name}))`)]);

export const branchMemberships = sqliteTable("branch_memberships", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  branchId: integer("branch_id").notNull().references(() => branches.id),
  userId: integer("user_id").notNull().references(() => users.id),
  role: text("role", { enum: ["owner", "manager", "cashier", "processor"] }).notNull(),
  active: integer("active", { mode: "boolean" }).notNull().default(true),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull().$defaultFn(() => new Date()),
}, t => [uniqueIndex("branch_memberships_user_branch_unique").on(t.userId, t.branchId), index("branch_memberships_user_idx").on(t.userId), check("branch_memberships_role_check", sql`${t.role} IN ('owner','manager','cashier','processor')`)]);

// Records the digest and totals of an explicitly supplied mapping. It contains
// no customer data or credentials and never creates or changes accounts.
export const tenancyMigrationRuns = sqliteTable("tenancy_migration_runs", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  mappingDigest: text("mapping_digest").notNull(),
  actorLabel: text("actor_label").notNull(),
  summary: text("summary").notNull(),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull().$defaultFn(() => new Date()),
});

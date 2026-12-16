import { sql } from "drizzle-orm";
import { check, index, integer, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";
import { users } from "./auth";
import { order } from "./order";
import { trackedUnits, reworkTasks } from "./tracked-units";
import { branches } from "./tenancy";

export const machines = sqliteTable("machines", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  ownerId: integer("owner_id").notNull().references(() => users.id),
  branchId: integer("branch_id").references(() => branches.id),
  name: text("name").notNull(),
  programme: text("programme").notNull(),
  capacityGrams: integer("capacity_grams").notNull(),
  available: integer("available", { mode: "boolean" }).notNull().default(true),
}, t => [index("machines_owner_idx").on(t.ownerId), check("machines_capacity_check", sql`${t.capacityGrams} > 0`)]);

// Each unit has an explicit physical weight: order quantity may mean pieces
// or kilograms and is never used as a substitute for measured load weight.
export const scheduleRequests = sqliteTable("unit_schedule_requests", {
  unitId: integer("unit_id").primaryKey().references(() => trackedUnits.id),
  programme: text("programme").notNull(),
  weightGrams: integer("weight_grams").notNull(),
  durationMinutes: integer("duration_minutes").notNull(),
  finishMinutes: integer("finish_minutes").notNull(),
  dueAt: integer("due_at", { mode: "timestamp" }).notNull(),
  requestedAt: integer("requested_at", { mode: "timestamp" }).notNull().$defaultFn(() => new Date()),
}, t => [check("schedule_request_values_check", sql`${t.weightGrams} > 0 AND ${t.durationMinutes} > 0 AND ${t.finishMinutes} >= 0`)]);

export const machineLoads = sqliteTable("machine_loads", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  ownerId: integer("owner_id").notNull().references(() => users.id),
  branchId: integer("branch_id").references(() => branches.id),
  machineId: integer("machine_id").notNull().references(() => machines.id),
  programme: text("programme").notNull(),
  durationMinutes: integer("duration_minutes").notNull(),
  startedAt: integer("started_at", { mode: "timestamp" }).notNull().$defaultFn(() => new Date()),
  completedAt: integer("completed_at", { mode: "timestamp" }),
  canceledAt: integer("canceled_at", { mode: "timestamp" }),
  cancellationReason: text("cancellation_reason"),
}, t => [uniqueIndex("machine_one_active_load_idx").on(t.machineId).where(sql`${t.completedAt} IS NULL AND ${t.canceledAt} IS NULL`)]);

export const machineLoadUnits = sqliteTable("machine_load_units", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  loadId: integer("load_id").notNull().references(() => machineLoads.id),
  unitId: integer("unit_id").notNull().references(() => trackedUnits.id),
  reworkTaskId: integer("rework_task_id").references(() => reworkTasks.id),
  weightGrams: integer("weight_grams").notNull(),
  releasedAt: integer("released_at", { mode: "timestamp" }),
}, t => [
  uniqueIndex("machine_unit_initial_unique").on(t.unitId).where(sql`${t.reworkTaskId} IS NULL AND ${t.releasedAt} IS NULL`),
  uniqueIndex("machine_unit_rework_unique").on(t.reworkTaskId).where(sql`${t.reworkTaskId} IS NOT NULL AND ${t.releasedAt} IS NULL`),
]);

export const scheduleForecasts = sqliteTable("schedule_forecasts", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  ownerId: integer("owner_id").notNull().references(() => users.id),
  branchId: integer("branch_id").references(() => branches.id),
  recordedAt: integer("recorded_at", { mode: "timestamp" }).notNull().$defaultFn(() => new Date()),
});

export const scheduleForecastOrders = sqliteTable("schedule_forecast_orders", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  forecastId: integer("forecast_id").notNull().references(() => scheduleForecasts.id),
  orderId: integer("order_id").notNull().references(() => order.id),
  dueAt: integer("due_at", { mode: "timestamp" }),
  dueEstimate: integer("due_estimate", { mode: "timestamp" }),
  arrivalEstimate: integer("arrival_estimate", { mode: "timestamp" }),
}, t => [uniqueIndex("schedule_forecast_order_idx").on(t.forecastId, t.orderId)]);

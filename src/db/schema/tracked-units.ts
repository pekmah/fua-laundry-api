import { relations, sql } from "drizzle-orm";
import { check, index, integer, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";

import { users } from "./auth";
import { laundryItem, order } from "./order";

// A unit is a physical garment or sealed bag. The parent item remains the
// source of quantity and price; coveredQuantity uses that item's service unit.
export const trackedUnits = sqliteTable("tracked_units", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  laundryItemId: integer("laundry_item_id").notNull().references(() => laundryItem.id),
  kind: text("kind", { enum: ["garment", "bag"] }).notNull(),
  coveredQuantity: integer("covered_quantity").notNull(),
  conditionNote: text("condition_note"),
  state: text("state", { enum: ["registered", "intake_scanned", "packed"] }).notNull().default("registered"),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull().$defaultFn(() => new Date()),
}, table => [
  index("tracked_units_item_idx").on(table.laundryItemId),
  check("tracked_units_kind_check", sql`${table.kind} IN ('garment', 'bag')`),
  check("tracked_units_quantity_check", sql`${table.coveredQuantity} > 0`),
  check("tracked_units_state_check", sql`${table.state} IN ('registered', 'intake_scanned', 'packed')`),
]);

// Replacing a damaged label retires its code without replacing the physical
// unit. Old codes remain in this table for audit, but cannot resolve as active.
export const unitLabels = sqliteTable("unit_labels", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  trackedUnitId: integer("tracked_unit_id").notNull().references(() => trackedUnits.id),
  code: text("code").notNull().unique(),
  reason: text("reason").notNull(),
  issuedAt: integer("issued_at", { mode: "timestamp" }).notNull().$defaultFn(() => new Date()),
  retiredAt: integer("retired_at", { mode: "timestamp" }),
}, table => [
  uniqueIndex("unit_labels_active_unit_unique").on(table.trackedUnitId).where(sql`${table.retiredAt} IS NULL`),
]);

export const unitLabelPrintRequests = sqliteTable("unit_label_print_requests", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  unitLabelId: integer("unit_label_id").notNull().references(() => unitLabels.id),
  requestedBy: integer("requested_by").notNull().references(() => users.id),
  requestedAt: integer("requested_at", { mode: "timestamp" }).notNull().$defaultFn(() => new Date()),
}, table => [index("unit_label_print_requests_label_idx").on(table.unitLabelId)]);

// Rejected scans are retained so a packing mismatch remains visible after the
// operator closes the camera. Unknown labels do not reveal another account.
export const unitScans = sqliteTable("unit_scans", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  expectedOrderId: integer("expected_order_id").notNull().references(() => order.id),
  scannedUnitId: integer("scanned_unit_id").references(() => trackedUnits.id),
  scannedLabelId: integer("scanned_label_id").references(() => unitLabels.id),
  checkpoint: text("checkpoint", { enum: ["intake", "packing"] }).notNull(),
  result: text("result", { enum: ["accepted", "foreign_order", "retired_label", "wrong_stage", "unknown_label"] }).notNull(),
  detail: text("detail", { enum: ["duplicate", "quality_hold", "machine_running"] }),
  scannedBy: integer("scanned_by").notNull().references(() => users.id),
  scannedAt: integer("scanned_at", { mode: "timestamp" }).notNull().$defaultFn(() => new Date()),
}, table => [
  index("unit_scans_expected_order_idx").on(table.expectedOrderId),
  index("unit_scans_unit_idx").on(table.scannedUnitId),
  check("unit_scans_checkpoint_check", sql`${table.checkpoint} IN ('intake', 'packing')`),
  check("unit_scans_result_check", sql`${table.result} IN ('accepted', 'foreign_order', 'retired_label', 'wrong_stage', 'unknown_label')`),
]);

export const scanResolutions = sqliteTable("scan_resolutions", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  scanId: integer("scan_id").notNull().unique().references(() => unitScans.id),
  reason: text("reason").notNull(),
  resolvedBy: integer("resolved_by").notNull().references(() => users.id),
  resolvedAt: integer("resolved_at", { mode: "timestamp" }).notNull().$defaultFn(() => new Date()),
});

export const qualityEvents = sqliteTable("unit_quality_events", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  unitId: integer("unit_id").notNull().references(() => trackedUnits.id),
  kind: text("kind", { enum: ["condition", "pass", "fail", "work_completed"] }).notNull(),
  note: text("note"),
  photoUrl: text("photo_url"),
  photoPublicId: text("photo_public_id"),
  recordedBy: integer("recorded_by").notNull().references(() => users.id),
  recordedAt: integer("recorded_at", { mode: "timestamp" }).notNull().$defaultFn(() => new Date()),
}, table => [index("unit_quality_events_unit_idx").on(table.unitId), check("quality_event_kind_check", sql`${table.kind} IN ('condition', 'pass', 'fail', 'work_completed')`)]);

export const reworkTasks = sqliteTable("unit_rework_tasks", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  unitId: integer("unit_id").notNull().references(() => trackedUnits.id),
  failureEventId: integer("failure_event_id").notNull().references(() => qualityEvents.id),
  kind: text("kind", { enum: ["rewash", "repair"] }).notNull(),
  reason: text("reason").notNull(),
  assignedTo: integer("assigned_to").notNull().references(() => users.id),
  createdBy: integer("created_by").notNull().references(() => users.id),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull().$defaultFn(() => new Date()),
  completedAt: integer("completed_at", { mode: "timestamp" }),
  completedBy: integer("completed_by").references(() => users.id),
  completionEventId: integer("completion_event_id").references(() => qualityEvents.id),
}, table => [
  uniqueIndex("unit_rework_one_open_idx").on(table.unitId).where(sql`${table.completedAt} IS NULL`),
  check("rework_kind_check", sql`${table.kind} IN ('rewash', 'repair')`),
]);

export const trackedUnitsRelations = relations(trackedUnits, ({ one, many }) => ({
  laundryItem: one(laundryItem, { fields: [trackedUnits.laundryItemId], references: [laundryItem.id] }),
  labels: many(unitLabels),
}));

export const unitLabelsRelations = relations(unitLabels, ({ one, many }) => ({
  trackedUnit: one(trackedUnits, { fields: [unitLabels.trackedUnitId], references: [trackedUnits.id] }),
  printRequests: many(unitLabelPrintRequests),
}));

export const unitLabelPrintRequestsRelations = relations(unitLabelPrintRequests, ({ one }) => ({
  unitLabel: one(unitLabels, { fields: [unitLabelPrintRequests.unitLabelId], references: [unitLabels.id] }),
}));

import { randomBytes, createHash } from "node:crypto";
import { and, eq, isNull } from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";

import db from "@/db";
import { idempotency, laundryItem, order } from "@/db/schema/order";
import { trackedUnits, unitLabels, unitLabelPrintRequests, unitScans, scanResolutions } from "@/db/schema/tracked-units";
import { createRouter } from "@/lib/create-app";
import { idempotencyKeyPattern, scopedOperationId } from "@/lib/idempotency";
import { packingReadiness } from "./packing-readiness";
import { unitPassedQuality } from "./quality.index";
import { unitHasActiveLoad } from "@/routes/scheduling/active-load";

const app = createRouter();
const actor = (c: any) => (c.get("user") as { id: number }).id;
const positiveId = z.coerce.number().int().positive();
const createBody = z.object({
  laundryItemId: z.number().int().positive(),
  kind: z.enum(["garment", "bag"]),
  coveredQuantity: z.number().int().positive(),
  conditionNote: z.string().trim().max(500).nullable().optional(),
}).strict();
const reissueBody = z.object({ reason: z.string().trim().min(3).max(200) }).strict();
const scanBody = z.object({ code: z.string().trim().regex(/^LDR-[A-Za-z0-9_-]{22}$/), checkpoint: z.enum(["intake", "packing"]) }).strict();
const newCode = () => `LDR-${randomBytes(16).toString("base64url")}`;

function requestKey(c: any, operation: string, payload: unknown) {
  const key = c.req.header("Idempotency-Key");
  if (!key || !idempotencyKeyPattern.test(key)) throw new HTTPException(400, { message: "A valid Idempotency-Key is required." });
  return {
    id: scopedOperationId(actor(c), operation, key),
    requestHash: createHash("sha256").update(JSON.stringify(payload)).digest("hex"),
  };
}

async function ownedUnit(tx: any, unitId: number, userId: number) {
  const [row] = await tx.select({ unit: trackedUnits, item: laundryItem, order })
    .from(trackedUnits)
    .innerJoin(laundryItem, eq(trackedUnits.laundryItemId, laundryItem.id))
    .innerJoin(order, eq(laundryItem.orderId, order.id))
    .where(and(eq(trackedUnits.id, unitId), eq(order.ownerId, userId), isNull(order.branchId)));
  return row;
}

app.post("/orders/:orderNumber/tracked-units", async c => {
  const input = createBody.safeParse(await c.req.json().catch(() => null));
  if (!input.success || (input.data.kind === "garment" && input.data.coveredQuantity !== 1)) {
    return c.json({ message: "Enter one garment or a positive quantity for a sealed bag." }, 422);
  }
  const orderNumber = c.req.param("orderNumber");
  const key = requestKey(c, `create-tracked-unit:${orderNumber}`, input.data);
  const result = await db.transaction(async tx => {
    const previous = await tx.query.idempotency.findFirst({ where: eq(idempotency.id, key.id) });
    if (previous) {
      if (previous.requestHash !== key.requestHash) throw new HTTPException(409, { message: "This request key was used for different unit details." });
      const existing = await ownedUnit(tx, previous.resourceId, actor(c));
      if (!existing || existing.order.orderNumber !== orderNumber) throw new HTTPException(409, { message: "Previous unit could not be found." });
      const [label] = await tx.select().from(unitLabels).where(and(eq(unitLabels.trackedUnitId, existing.unit.id), isNull(unitLabels.retiredAt)));
      return { unit: existing.unit, label };
    }
    const [item] = await tx.select({ item: laundryItem, order }).from(laundryItem)
      .innerJoin(order, eq(laundryItem.orderId, order.id))
      .where(and(eq(laundryItem.id, input.data.laundryItemId), eq(order.orderNumber, orderNumber), eq(order.ownerId, actor(c)), isNull(order.branchId)));
    if (!item) throw new HTTPException(404, { message: "Order item not found." });
    if (!["created", "processing"].includes(item.order.status)) throw new HTTPException(409, { message: "This order can no longer receive tracked units." });
    const existing = await tx.select({ coveredQuantity: trackedUnits.coveredQuantity }).from(trackedUnits).where(eq(trackedUnits.laundryItemId, item.item.id));
    if (existing.reduce((sum, unit) => sum + unit.coveredQuantity, 0) + input.data.coveredQuantity > item.item.quantity) {
      throw new HTTPException(409, { message: "Tracked units exceed the order item's quantity." });
    }
    const [unit] = await tx.insert(trackedUnits).values({
      laundryItemId: item.item.id,
      kind: input.data.kind,
      coveredQuantity: input.data.coveredQuantity,
      conditionNote: input.data.conditionNote ?? null,
    }).returning();
    const [label] = await tx.insert(unitLabels).values({ trackedUnitId: unit.id, code: newCode(), reason: "initial" }).returning();
    await tx.insert(idempotency).values({ ...key, resourceId: unit.id });
    return { unit, label };
  });
  return c.json({ ...result.unit, labelCode: result.label.code }, 201);
});

app.get("/orders/:orderNumber/tracked-units", async c => {
  const [ownedOrder] = await db.select({ id: order.id }).from(order)
    .where(and(eq(order.orderNumber, c.req.param("orderNumber")), eq(order.ownerId, actor(c)), isNull(order.branchId)));
  if (!ownedOrder) return c.json({ message: "Order not found." }, 404);
  const rows = await db.select({ unit: trackedUnits, labelCode: unitLabels.code })
    .from(trackedUnits)
    .innerJoin(laundryItem, eq(trackedUnits.laundryItemId, laundryItem.id))
    .leftJoin(unitLabels, and(eq(unitLabels.trackedUnitId, trackedUnits.id), isNull(unitLabels.retiredAt)))
    .where(eq(laundryItem.orderId, ownedOrder.id))
    .orderBy(trackedUnits.id);
  return c.json(rows.map(row => ({ ...row.unit, labelCode: row.labelCode })));
});

app.get("/unit-labels/:code", async c => {
  const [row] = await db.select({ unit: trackedUnits, label: unitLabels, orderNumber: order.orderNumber })
    .from(unitLabels)
    .innerJoin(trackedUnits, eq(unitLabels.trackedUnitId, trackedUnits.id))
    .innerJoin(laundryItem, eq(trackedUnits.laundryItemId, laundryItem.id))
    .innerJoin(order, eq(laundryItem.orderId, order.id))
    .where(and(eq(unitLabels.code, c.req.param("code")), isNull(unitLabels.retiredAt), eq(order.ownerId, actor(c)), isNull(order.branchId)));
  if (!row) return c.json({ message: "Active label not found." }, 404);
  return c.json({ ...row.unit, labelCode: row.label.code, orderNumber: row.orderNumber });
});

app.post("/tracked-units/:id/reissue-label", async c => {
  const id = positiveId.safeParse(c.req.param("id"));
  const input = reissueBody.safeParse(await c.req.json().catch(() => null));
  if (!id.success || !input.success) return c.json({ message: "Enter a valid unit and replacement reason." }, 422);
  const key = requestKey(c, `reissue-unit-label:${id.data}`, input.data);
  const label = await db.transaction(async tx => {
    const owned = await ownedUnit(tx, id.data, actor(c));
    if (!owned) throw new HTTPException(404, { message: "Tracked unit not found." });
    const previous = await tx.query.idempotency.findFirst({ where: eq(idempotency.id, key.id) });
    if (previous) {
      if (previous.requestHash !== key.requestHash) throw new HTTPException(409, { message: "This request key was used for a different replacement." });
      const [saved] = await tx.select().from(unitLabels).where(and(eq(unitLabels.id, previous.resourceId), eq(unitLabels.trackedUnitId, id.data)));
      if (!saved) throw new HTTPException(409, { message: "Previous label could not be found." });
      return saved;
    }
    const [active] = await tx.select().from(unitLabels).where(and(eq(unitLabels.trackedUnitId, id.data), isNull(unitLabels.retiredAt)));
    if (!active) throw new HTTPException(409, { message: "Active label not found." });
    await tx.update(unitLabels).set({ retiredAt: new Date() }).where(eq(unitLabels.id, active.id));
    const [replacement] = await tx.insert(unitLabels).values({ trackedUnitId: id.data, code: newCode(), reason: input.data.reason }).returning();
    await tx.insert(idempotency).values({ ...key, resourceId: replacement.id });
    return replacement;
  });
  return c.json({ trackedUnitId: id.data, labelCode: label.code, issuedAt: label.issuedAt }, 201);
});

app.post("/tracked-units/:id/label-print-requests", async c => {
  const id = positiveId.safeParse(c.req.param("id"));
  if (!id.success) return c.json({ message: "Invalid tracked unit." }, 422);
  const key = requestKey(c, `print-unit-label:${id.data}`, {});
  const result = await db.transaction(async tx => {
    const owned = await ownedUnit(tx, id.data, actor(c));
    if (!owned) throw new HTTPException(404, { message: "Tracked unit not found." });
    const previous = await tx.query.idempotency.findFirst({ where: eq(idempotency.id, key.id) });
    if (previous) {
      if (previous.requestHash !== key.requestHash) throw new HTTPException(409, { message: "This request key was used for a different print request." });
      const [saved] = await tx.select({ request: unitLabelPrintRequests, label: unitLabels })
        .from(unitLabelPrintRequests).innerJoin(unitLabels, eq(unitLabelPrintRequests.unitLabelId, unitLabels.id))
        .where(and(eq(unitLabelPrintRequests.id, previous.resourceId), eq(unitLabels.trackedUnitId, id.data)));
      if (!saved || saved.label.retiredAt) throw new HTTPException(409, { message: "The earlier label was replaced. Refresh before printing." });
      return saved;
    }
    const [label] = await tx.select().from(unitLabels).where(and(eq(unitLabels.trackedUnitId, id.data), isNull(unitLabels.retiredAt)));
    if (!label) throw new HTTPException(409, { message: "Active label not found." });
    const [request] = await tx.insert(unitLabelPrintRequests).values({ unitLabelId: label.id, requestedBy: actor(c) }).returning();
    await tx.insert(idempotency).values({ ...key, resourceId: request.id });
    return { request, label };
  });
  return c.json({ requestId: result.request.id, labelCode: result.label.code, requestedAt: result.request.requestedAt }, 201);
});

app.post("/orders/:orderNumber/unit-scans", async c => {
  const input = scanBody.safeParse(await c.req.json().catch(() => null));
  if (!input.success) return c.json({ message: "Scan a Laundrio label and select intake or packing." }, 422);
  const orderNumber = c.req.param("orderNumber");
  const key = requestKey(c, `scan-unit:${orderNumber}`, input.data);
  const scan = await db.transaction(async tx => {
    const [expected] = await tx.select().from(order).where(and(eq(order.orderNumber, orderNumber), eq(order.ownerId, actor(c)), isNull(order.branchId)));
    if (!expected) throw new HTTPException(404, { message: "Order not found." });
    const previous = await tx.query.idempotency.findFirst({ where: eq(idempotency.id, key.id) });
    if (previous) {
      if (previous.requestHash !== key.requestHash) throw new HTTPException(409, { message: "This request key was used for a different scan." });
      const [saved] = await tx.select().from(unitScans).where(and(eq(unitScans.id, previous.resourceId), eq(unitScans.expectedOrderId, expected.id)));
      if (!saved) throw new HTTPException(409, { message: "Previous scan could not be found." });
      return saved;
    }
    const [found] = await tx.select({ unit: trackedUnits, label: unitLabels, sourceOrderId: order.id })
      .from(unitLabels)
      .innerJoin(trackedUnits, eq(unitLabels.trackedUnitId, trackedUnits.id))
      .innerJoin(laundryItem, eq(trackedUnits.laundryItemId, laundryItem.id))
      .innerJoin(order, eq(laundryItem.orderId, order.id))
      .where(and(eq(unitLabels.code, input.data.code), eq(order.ownerId, actor(c)), isNull(order.branchId)));
    let result: "accepted" | "foreign_order" | "retired_label" | "wrong_stage" | "unknown_label";
    if (!found) result = "unknown_label";
    else if (found.sourceOrderId !== expected.id) result = "foreign_order";
    else if (found.label.retiredAt) result = "retired_label";
    else if (!["created", "processing"].includes(expected.status) || (input.data.checkpoint === "intake" && found.unit.state !== "registered") || (input.data.checkpoint === "packing" && found.unit.state !== "intake_scanned")) result = "wrong_stage";
    else if (input.data.checkpoint === "packing" && (await unitHasActiveLoad(tx, found.unit.id) || !(await unitPassedQuality(tx, found.unit.id)))) result = "wrong_stage";
    else result = "accepted";
    const [created] = await tx.insert(unitScans).values({
      expectedOrderId: expected.id,
      scannedUnitId: found?.unit.id,
      scannedLabelId: found?.label.id,
      checkpoint: input.data.checkpoint,
      result,
      detail: result === "wrong_stage" && found?.unit.state === (input.data.checkpoint === "packing" ? "packed" : "intake_scanned") ? "duplicate" : result === "wrong_stage" && input.data.checkpoint === "packing" && found?.unit.state === "intake_scanned" && ["created", "processing"].includes(expected.status) ? await unitHasActiveLoad(tx, found.unit.id) ? "machine_running" : "quality_hold" : null,
      scannedBy: actor(c),
    }).returning();
    if (result === "accepted") {
      await tx.update(trackedUnits).set({ state: input.data.checkpoint === "intake" ? "intake_scanned" : "packed" }).where(eq(trackedUnits.id, found!.unit.id));
    }
    await tx.insert(idempotency).values({ ...key, resourceId: created.id });
    return created;
  });
  return c.json({ id: scan.id, result: scan.result, detail: scan.detail, checkpoint: scan.checkpoint, trackedUnitId: scan.scannedUnitId, scannedAt: scan.scannedAt }, scan.result === "accepted" ? 201 : 409);
});

app.get("/orders/:orderNumber/packing-readiness", async c => {
  const [expected] = await db.select({ id: order.id }).from(order).where(and(eq(order.orderNumber, c.req.param("orderNumber")), eq(order.ownerId, actor(c)), isNull(order.branchId)));
  if (!expected) return c.json({ message: "Order not found." }, 404);
  return c.json(await db.transaction(tx => packingReadiness(tx, expected.id)));
});

app.post("/orders/:orderNumber/unit-scans/:scanId/resolve", async c => {
  const id = positiveId.safeParse(c.req.param("scanId"));
  const input = z.object({ reason: z.string().trim().min(5).max(500) }).strict().safeParse(await c.req.json().catch(() => null));
  if (!id.success || !input.success) return c.json({ message: "Enter a resolution of at least five characters." }, 422);
  const outcome = await db.transaction(async tx => {
    const [expected] = await tx.select().from(order).where(and(eq(order.orderNumber, c.req.param("orderNumber")), eq(order.ownerId, actor(c)), isNull(order.branchId)));
    if (!expected) return { error: "not_found" as const };
    const [scan] = await tx.select().from(unitScans).where(and(eq(unitScans.id, id.data), eq(unitScans.expectedOrderId, expected.id), eq(unitScans.checkpoint, "packing")));
    if (!scan || scan.result === "accepted") return { error: "not_found" as const };
    const [prior] = await tx.select().from(scanResolutions).where(eq(scanResolutions.scanId, scan.id));
    if (prior) return { resolution: prior };
    if (!["created", "processing", "completed"].includes(expected.status)) return { error: "invalid_stage" as const };
    const [resolution] = await tx.insert(scanResolutions).values({ scanId: scan.id, reason: input.data.reason, resolvedBy: actor(c) }).returning();
    return { resolution };
  });
  if (outcome.error === "not_found") return c.json({ message: "Packing exception not found." }, 404);
  if (outcome.error === "invalid_stage") return c.json({ message: "This order cannot be changed." }, 409);
  return c.json(outcome.resolution);
});

app.get("/orders/:orderNumber/unit-scans", async c => {
  const [expected] = await db.select({ id: order.id }).from(order)
    .where(and(eq(order.orderNumber, c.req.param("orderNumber")), eq(order.ownerId, actor(c)), isNull(order.branchId)));
  if (!expected) return c.json({ message: "Order not found." }, 404);
  const scans = await db.select({ scan: unitScans, resolution: scanResolutions }).from(unitScans).leftJoin(scanResolutions, eq(scanResolutions.scanId, unitScans.id)).where(eq(unitScans.expectedOrderId, expected.id)).orderBy(unitScans.id);
  return c.json(scans.map(({ scan: { scannedUnitId, ...scan }, resolution }) => ({ ...scan, trackedUnitId: scannedUnitId, resolution })));
});

export default app;

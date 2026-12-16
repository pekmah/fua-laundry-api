import { createHash, randomBytes } from "node:crypto";
import type { Client } from "@libsql/client";
import { and, eq, isNull } from "drizzle-orm";
import { drizzle } from "drizzle-orm/libsql";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";
import db from "@/db";
import { adminAudit } from "@/db/schema/auth";
import { idempotency, laundryItem, order } from "@/db/schema/order";
import { branches } from "@/db/schema/tenancy";
import { qualityEvents, reworkTasks, scanResolutions, trackedUnits, unitLabels, unitLabelPrintRequests, unitScans } from "@/db/schema/tracked-units";
import { branchAccessStillAllowed, branchIdFromParam, resolveBranchAccess, type BranchActor } from "@/lib/branch-access";
import { createRouter } from "@/lib/create-app";
import { idempotencyKeyPattern, scopedOperationId } from "@/lib/idempotency";
import { unitHasActiveLoad } from "@/routes/scheduling/active-load";
import { packingReadiness } from "@/routes/tracked-units/packing-readiness";
import { unitPassedQuality } from "@/routes/tracked-units/quality.index";

const app = createRouter();
const id = z.number().int().positive().safe();
const note = z.string().trim().max(500).optional();
const inputSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("register"), laundryItemId: id, kind: z.enum(["garment", "bag"]), coveredQuantity: id, conditionNote: note }).strict(),
  z.object({ action: z.literal("reissue_label"), unitId: id, reason: z.string().trim().min(3).max(200) }).strict(),
  z.object({ action: z.literal("label_print"), unitId: id }).strict(),
  z.object({ action: z.literal("scan"), code: z.string().trim().regex(/^LDR-[A-Za-z0-9_-]{22}$/), checkpoint: z.enum(["intake", "packing"]) }).strict(),
  z.object({ action: z.literal("inspect"), unitId: id, kind: z.enum(["condition", "pass", "fail"]), note, reworkKind: z.enum(["rewash", "repair"]).optional() }).strict(),
  z.object({ action: z.literal("complete_rework"), unitId: id, taskId: id, note }).strict(),
  z.object({ action: z.literal("resolve_exception"), scanId: id, reason: z.string().trim().min(5).max(500) }).strict(),
]);
export const trackingOperation = (branchId: number, orderId: number) => `branch:${branchId}:order:${orderId}:tracking`;
const scanDTO = (scan: typeof unitScans.$inferSelect) => ({ id: scan.id, result: scan.result, detail: scan.detail, checkpoint: scan.checkpoint });
async function access(c: any, write: boolean) {
  const actor = c.get("user") as BranchActor | undefined;
  if (!actor) throw new HTTPException(401, { message: "Authentication required." });
  return resolveBranchAccess(actor, branchIdFromParam(c.req.param("branchId")), write ? "orders:status" : "orders:read");
}
function orderId(c: any) {
  const value = c.req.param("orderId");
  if (!/^[1-9]\d*$/.test(value) || !Number.isSafeInteger(Number(value))) throw new HTTPException(404, { message: "Order not found." });
  return Number(value);
}
async function findOrder(tx: any, branch: number, id: number, allowed: any) {
  const [found] = await tx.select().from(order).where(and(eq(order.id, id), eq(order.branchId, branch), branchAccessStillAllowed(allowed))).limit(1);
  if (!found) throw new HTTPException(404, { message: "Order not found." });
  return found as typeof order.$inferSelect;
}
async function findUnit(tx: any, unitId: number, orderId: number) {
  const [found] = await tx.select({ unit: trackedUnits }).from(trackedUnits).innerJoin(laundryItem, eq(trackedUnits.laundryItemId, laundryItem.id)).where(and(eq(trackedUnits.id, unitId), eq(laundryItem.orderId, orderId))).limit(1);
  if (!found) throw new HTTPException(404, { message: "Unit not found." });
  return found.unit as typeof trackedUnits.$inferSelect;
}
app.get('/branches/:branchId/orders/:orderId/tracking', async c => {
  const a = await access(c, false), target = orderId(c);
  const raw = await db.$client.transaction('read');
  try {
    const tx = drizzle(raw as unknown as Client);
    const parent = await findOrder(tx, a.branchId, target, a);
    const items = await tx.select({ id: laundryItem.id, quantity: laundryItem.quantity, serviceName: laundryItem.serviceName }).from(laundryItem).where(eq(laundryItem.orderId, target));
    const rows = await tx.select({ unit: trackedUnits, labelCode: unitLabels.code }).from(trackedUnits).innerJoin(laundryItem, eq(trackedUnits.laundryItemId, laundryItem.id)).leftJoin(unitLabels, and(eq(unitLabels.trackedUnitId, trackedUnits.id), isNull(unitLabels.retiredAt))).where(eq(laundryItem.orderId, target)).orderBy(trackedUnits.id);
    const allTasks = await tx.select({ id: reworkTasks.id, unitId: reworkTasks.unitId, kind: reworkTasks.kind, reason: reworkTasks.reason, createdAt: reworkTasks.createdAt, completedAt: reworkTasks.completedAt }).from(reworkTasks).innerJoin(trackedUnits, eq(reworkTasks.unitId, trackedUnits.id)).innerJoin(laundryItem, eq(trackedUnits.laundryItemId, laundryItem.id)).where(eq(laundryItem.orderId, target)).orderBy(reworkTasks.id);
    const allEvents = await tx.select({ id: qualityEvents.id, unitId: qualityEvents.unitId, kind: qualityEvents.kind, note: qualityEvents.note, recordedAt: qualityEvents.recordedAt }).from(qualityEvents).innerJoin(trackedUnits, eq(qualityEvents.unitId, trackedUnits.id)).innerJoin(laundryItem, eq(trackedUnits.laundryItemId, laundryItem.id)).where(eq(laundryItem.orderId, target)).orderBy(qualityEvents.id);
    const taskMap = new Map<number, typeof allTasks>(); const eventMap = new Map<number, typeof allEvents>();
    for (const task of allTasks) { const list = taskMap.get(task.unitId) ?? []; list.push(task); taskMap.set(task.unitId, list); }
    for (const event of allEvents) { const list = eventMap.get(event.unitId) ?? []; list.push(event); eventMap.set(event.unitId, list); }
    const units = rows.map(row => { const tasks = taskMap.get(row.unit.id) ?? []; const events = eventMap.get(row.unit.id) ?? []; const openTasks = tasks.filter(task => !task.completedAt); const latest = [...events].reverse().find(e => e.kind !== 'condition'); return { ...row.unit, labelCode: row.labelCode, qualityStatus: openTasks.length ? 'on_hold' : latest?.kind === 'pass' ? 'passed' : 'awaiting_inspection', openTasks, tasks, qualityEvents: events }; });
    const readiness = await packingReadiness(tx, target);
    const unitIds = new Set(units.map(u => u.id));
    await raw.commit();
    return c.json({ items, units, readiness: { ...readiness, ready: readiness.ready && (parent.ownerId !== null || readiness.tracked), exceptions: readiness.exceptions.map((e: { id: number; result: string; detail: string | null; trackedUnitId: number | null; scannedAt: Date }) => ({ ...e, trackedUnitId: e.trackedUnitId && unitIds.has(e.trackedUnitId) ? e.trackedUnitId : null })) } });
  } catch (e) { try { await raw.rollback(); } catch {} throw e; } finally { raw.close(); }
});
app.post('/branches/:branchId/orders/:orderId/tracking', async c => {
  const a = await access(c, true), target = orderId(c);
  const parsed = inputSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) throw new HTTPException(422, { message: 'Check the tracking details.' });
  const data = parsed.data;
  if (data.action === 'register' && data.kind === 'garment' && data.coveredQuantity !== 1) throw new HTTPException(422, { message: 'One garment must cover one item.' });
  if (data.action === 'inspect' && ((data.kind === 'fail' && (!data.note || data.note.length < 3 || !data.reworkKind)) || (data.kind !== 'fail' && !!data.reworkKind) || (data.kind === 'condition' && !data.note))) throw new HTTPException(422, { message: 'Enter a valid inspection and reason.' });
  const rawKey = c.req.header('Idempotency-Key');
  if (!rawKey || !idempotencyKeyPattern.test(rawKey)) throw new HTTPException(400, { message: 'A valid Idempotency-Key is required.' });
  const key = { id: scopedOperationId(a.actorId, trackingOperation(a.branchId, target), rawKey), requestHash: createHash('sha256').update(JSON.stringify(data)).digest('hex') };
  const result = await db.transaction(async tx => {
    const parent = await findOrder(tx, a.branchId, target, a);
    const [previous] = await tx.select().from(idempotency).where(eq(idempotency.id, key.id));
    if (previous) {
      if (previous.requestHash !== key.requestHash) throw new HTTPException(409, { message: 'This request was already used.' });
      if (data.action === 'scan' && previous.resourceId < 0) {
        const [saved] = await tx.select().from(unitScans).where(and(eq(unitScans.id, -previous.resourceId / 2), eq(unitScans.expectedOrderId, target)));
        if (!saved) throw new HTTPException(409, { message: 'Scan unavailable.' });
        return { action: data.action, result: scanDTO(saved) };
      }
      if (data.action === 'label_print' && previous.resourceId < 0) {
        const [saved] = await tx.select({ request: unitLabelPrintRequests, label: unitLabels }).from(unitLabelPrintRequests).innerJoin(unitLabels, eq(unitLabelPrintRequests.unitLabelId, unitLabels.id)).innerJoin(trackedUnits, eq(unitLabels.trackedUnitId, trackedUnits.id)).innerJoin(laundryItem, eq(trackedUnits.laundryItemId, laundryItem.id)).where(and(eq(unitLabelPrintRequests.id, (-previous.resourceId - 1) / 2), eq(laundryItem.orderId, target), eq(trackedUnits.id, data.unitId)));
        if (!saved || saved.label.retiredAt) throw new HTTPException(409, { message: 'The label was replaced. Refresh before printing.' });
        return { action: data.action, result: { requestId: saved.request.id, labelCode: saved.label.code, requestedAt: saved.request.requestedAt } };
      }
      return { action: data.action, result: null };
    }
    if (!['created', 'processing'].includes(parent.status)) throw new HTTPException(409, { message: 'This order cannot be changed at this stage.' });
    let resourceId = target;
    let actionResult: ReturnType<typeof scanDTO> | { requestId: number; labelCode: string; requestedAt: Date } | null = null;
    if (data.action === 'register') {
      const [item] = await tx.select().from(laundryItem).where(and(eq(laundryItem.id, data.laundryItemId), eq(laundryItem.orderId, target)));
      if (!item) throw new HTTPException(404, { message: 'Order item not found.' });
      const existing = await tx.select({ quantity: trackedUnits.coveredQuantity }).from(trackedUnits).where(eq(trackedUnits.laundryItemId, item.id));
      if (existing.reduce((sum, x) => sum + x.quantity, 0) + data.coveredQuantity > item.quantity) throw new HTTPException(409, { message: 'Tracked quantity exceeds the order quantity.' });
      const [unit] = await tx.insert(trackedUnits).values({ laundryItemId: item.id, kind: data.kind, coveredQuantity: data.coveredQuantity, conditionNote: data.conditionNote || null }).returning();
      await tx.insert(unitLabels).values({ trackedUnitId: unit.id, code: `LDR-${randomBytes(16).toString('base64url')}`, reason: 'initial' });
      await tx.insert(adminAudit).values({ actorId: a.actorId, action: 'branch_unit.register', target: `order:${target}`, details: JSON.stringify({ branchId: a.branchId, unitId: unit.id }) });
    } else if (data.action === 'reissue_label') {
      const unit = await findUnit(tx, data.unitId, target);
      const [active] = await tx.select().from(unitLabels).where(and(eq(unitLabels.trackedUnitId, unit.id), isNull(unitLabels.retiredAt)));
      if (!active) throw new HTTPException(409, { message: 'Active label not found.' });
      await tx.update(unitLabels).set({ retiredAt: new Date() }).where(eq(unitLabels.id, active.id));
      await tx.insert(unitLabels).values({ trackedUnitId: unit.id, code: `LDR-${randomBytes(16).toString('base64url')}`, reason: data.reason });
      await tx.insert(adminAudit).values({ actorId: a.actorId, action: 'branch_unit.reissue', target: `order:${target}`, details: JSON.stringify({ branchId: a.branchId, unitId: unit.id }) });
    } else if (data.action === 'label_print') {
      const unit = await findUnit(tx, data.unitId, target);
      const [label] = await tx.select().from(unitLabels).where(and(eq(unitLabels.trackedUnitId, unit.id), isNull(unitLabels.retiredAt)));
      if (!label) throw new HTTPException(409, { message: 'Active label not found.' });
      const [request] = await tx.insert(unitLabelPrintRequests).values({ unitLabelId: label.id, requestedBy: a.actorId }).returning();
      resourceId = -2 * request.id - 1;
      actionResult = { requestId: request.id, labelCode: label.code, requestedAt: request.requestedAt };
    } else if (data.action === 'scan') {
      const [found] = await tx.select({ unit: trackedUnits, label: unitLabels, sourceOrderId: order.id }).from(unitLabels).innerJoin(trackedUnits, eq(unitLabels.trackedUnitId, trackedUnits.id)).innerJoin(laundryItem, eq(trackedUnits.laundryItemId, laundryItem.id)).innerJoin(order, eq(laundryItem.orderId, order.id)).where(and(eq(unitLabels.code, data.code), eq(order.branchId, a.branchId)));
      let state: typeof unitScans.$inferSelect.result;
      let detail: typeof unitScans.$inferSelect.detail = null;
      if (!found) state = 'unknown_label';
      else if (found.sourceOrderId !== target) state = 'foreign_order';
      else if (found.label.retiredAt) state = 'retired_label';
      else if (data.checkpoint === 'intake' && found.unit.state !== 'registered' || data.checkpoint === 'packing' && found.unit.state !== 'intake_scanned') { state = 'wrong_stage'; if (found.unit.state === (data.checkpoint === 'packing' ? 'packed' : 'intake_scanned')) detail = 'duplicate'; }
      else if (data.checkpoint === 'packing' && await unitHasActiveLoad(tx, found.unit.id)) { state = 'wrong_stage'; detail = 'machine_running'; }
      else if (data.checkpoint === 'packing' && !await unitPassedQuality(tx, found.unit.id)) { state = 'wrong_stage'; detail = 'quality_hold'; }
      else state = 'accepted';
      const [saved] = await tx.insert(unitScans).values({ expectedOrderId: target, scannedUnitId: found?.unit.id, scannedLabelId: found?.label.id, checkpoint: data.checkpoint, result: state, detail, scannedBy: a.actorId }).returning();
      if (state === 'accepted') await tx.update(trackedUnits).set({ state: data.checkpoint === 'intake' ? 'intake_scanned' : 'packed' }).where(eq(trackedUnits.id, found!.unit.id));
      resourceId = -2 * saved.id; actionResult = scanDTO(saved);
    } else if (data.action === 'inspect') {
      const unit = await findUnit(tx, data.unitId, target);
      if (data.kind !== 'condition' && unit.state === 'registered') throw new HTTPException(409, { message: 'Scan intake before inspection.' });
      if (data.kind !== 'condition' && await unitHasActiveLoad(tx, unit.id)) throw new HTTPException(409, { message: 'Finish the machine load first.' });
      const [open] = await tx.select().from(reworkTasks).where(and(eq(reworkTasks.unitId, unit.id), isNull(reworkTasks.completedAt)));
      if (data.kind !== 'condition' && open) throw new HTTPException(409, { message: 'Complete rework before inspection.' });
      const [event] = await tx.insert(qualityEvents).values({ unitId: unit.id, kind: data.kind, note: data.note || null, recordedBy: a.actorId }).returning();
      if (data.kind === 'fail') {
        await tx.insert(reworkTasks).values({ unitId: unit.id, failureEventId: event.id, kind: data.reworkKind!, reason: data.note!, assignedTo: a.actorId, createdBy: a.actorId });
        if (unit.state === 'packed') await tx.update(trackedUnits).set({ state: 'intake_scanned' }).where(eq(trackedUnits.id, unit.id));
      }
    } else if (data.action === 'complete_rework') {
      const unit = await findUnit(tx, data.unitId, target);
      if (await unitHasActiveLoad(tx, unit.id)) throw new HTTPException(409, { message: 'Finish the machine load first.' });
      const [task] = await tx.select().from(reworkTasks).where(and(eq(reworkTasks.id, data.taskId), eq(reworkTasks.unitId, unit.id), isNull(reworkTasks.completedAt)));
      if (!task) throw new HTTPException(409, { message: 'Open rework not found.' });
      const [event] = await tx.insert(qualityEvents).values({ unitId: unit.id, kind: 'work_completed', note: data.note || null, recordedBy: a.actorId }).returning();
      await tx.update(reworkTasks).set({ completedAt: new Date(), completedBy: a.actorId, completionEventId: event.id }).where(eq(reworkTasks.id, task.id));
    } else {
      const [scan] = await tx.select().from(unitScans).where(and(eq(unitScans.id, data.scanId), eq(unitScans.expectedOrderId, target), eq(unitScans.checkpoint, 'packing')));
      if (!scan || scan.result === 'accepted') throw new HTTPException(404, { message: 'Packing exception not found.' });
      const [prior] = await tx.select().from(scanResolutions).where(eq(scanResolutions.scanId, scan.id));
      if (!prior) await tx.insert(scanResolutions).values({ scanId: scan.id, reason: data.reason, resolvedBy: a.actorId });
    }
    await tx.insert(idempotency).values({ ...key, resourceId });
    return { action: data.action, result: actionResult };
  });
  return c.json(result);
});
export { scanDTO };
export default app;

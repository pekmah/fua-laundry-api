import { and, eq, isNull, ne } from "drizzle-orm";
import { laundryItem } from "@/db/schema/order";
import { qualityEvents, reworkTasks, scanResolutions, trackedUnits, unitScans } from "@/db/schema/tracked-units";
import { machineLoadUnits, machineLoads } from "@/db/schema/scheduling";

// Read all related records by order, in the caller's transaction. Avoid a
// round trip per unit; callers may have hundreds of separately labelled items.
export async function packingReadiness(tx: any, orderId: number) {
  const items: { id: number; quantity: number; serviceName: string | null }[] = await tx.select({ id: laundryItem.id, quantity: laundryItem.quantity, serviceName: laundryItem.serviceName }).from(laundryItem).where(eq(laundryItem.orderId, orderId));
  const units: { id: number; laundryItemId: number; coveredQuantity: number; state: string }[] = await tx.select({ id: trackedUnits.id, laundryItemId: trackedUnits.laundryItemId, coveredQuantity: trackedUnits.coveredQuantity, state: trackedUnits.state }).from(trackedUnits).innerJoin(laundryItem, eq(trackedUnits.laundryItemId, laundryItem.id)).where(eq(laundryItem.orderId, orderId));
  const exceptions = await tx.select({ id: unitScans.id, result: unitScans.result, detail: unitScans.detail, trackedUnitId: unitScans.scannedUnitId, scannedAt: unitScans.scannedAt }).from(unitScans).leftJoin(scanResolutions, eq(scanResolutions.scanId, unitScans.id)).where(and(eq(unitScans.expectedOrderId, orderId), eq(unitScans.checkpoint, "packing"), ne(unitScans.result, "accepted"), isNull(scanResolutions.id)));
  const events: { unitId: number; id: number; kind: string }[] = await tx.select({ unitId: qualityEvents.unitId, id: qualityEvents.id, kind: qualityEvents.kind }).from(qualityEvents).innerJoin(trackedUnits, eq(qualityEvents.unitId, trackedUnits.id)).innerJoin(laundryItem, eq(trackedUnits.laundryItemId, laundryItem.id)).where(eq(laundryItem.orderId, orderId)).orderBy(qualityEvents.id);
  const tasks: { unitId: number }[] = await tx.select({ unitId: reworkTasks.unitId }).from(reworkTasks).innerJoin(trackedUnits, eq(reworkTasks.unitId, trackedUnits.id)).innerJoin(laundryItem, eq(trackedUnits.laundryItemId, laundryItem.id)).where(and(eq(laundryItem.orderId, orderId), isNull(reworkTasks.completedAt)));
  const active: { unitId: number }[] = await tx.select({ unitId: machineLoadUnits.unitId }).from(machineLoadUnits).innerJoin(machineLoads, eq(machineLoadUnits.loadId, machineLoads.id)).innerJoin(trackedUnits, eq(machineLoadUnits.unitId, trackedUnits.id)).innerJoin(laundryItem, eq(trackedUnits.laundryItemId, laundryItem.id)).where(and(eq(laundryItem.orderId, orderId), isNull(machineLoadUnits.releasedAt), isNull(machineLoads.completedAt), isNull(machineLoads.canceledAt)));
  const latest = new Map<number, string>(); for (const e of events) if (e.kind !== 'condition') latest.set(e.unitId, e.kind);
  const held = new Set(tasks.map(x => x.unitId)), machines = new Set(active.map(x => x.unitId));
  const grouped = new Map<number, typeof units>(); for (const unit of units) { const group = grouped.get(unit.laundryItemId) ?? []; group.push(unit); grouped.set(unit.laundryItemId, group); }
  const missing = items.map(item => { const group = grouped.get(item.id) ?? []; return { itemId: item.id, name: item.serviceName, ordered: item.quantity, labelled: group.reduce((sum, unit) => sum + unit.coveredQuantity, 0), unpackedUnitIds: group.filter(unit => unit.state !== "packed").map(unit => unit.id) }; }).filter(item => item.labelled !== item.ordered || item.unpackedUnitIds.length > 0);
  const tracked = units.length > 0 || exceptions.length > 0;
  const uninspectedUnitIds = units.filter(unit => held.has(unit.id) || latest.get(unit.id) !== 'pass').map(unit => unit.id);
  const machineUnitIds = units.filter(unit => machines.has(unit.id)).map(unit => unit.id);
  return { tracked, ready: !tracked || (missing.length === 0 && exceptions.length === 0 && uninspectedUnitIds.length === 0 && machineUnitIds.length === 0), missing: tracked ? missing : [], uninspectedUnitIds, machineUnitIds, exceptions };
}

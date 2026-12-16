import { and, eq, isNull, ne } from "drizzle-orm";
import { laundryItem } from "@/db/schema/order";
import { scanResolutions, trackedUnits, unitScans } from "@/db/schema/tracked-units";
import { unitPassedQuality } from "./quality.index";
import { unitHasActiveLoad } from "@/routes/scheduling/active-load";

// Caller supplies the same transaction used for a status change, so packing
// checks and the transition see a consistent snapshot.
export async function packingReadiness(tx: any, orderId: number) {
  const items: { id: number; quantity: number; serviceName: string | null }[] = await tx.select({ id: laundryItem.id, quantity: laundryItem.quantity, serviceName: laundryItem.serviceName }).from(laundryItem).where(eq(laundryItem.orderId, orderId));
  const units: { id: number; laundryItemId: number; coveredQuantity: number; state: string }[] = await tx.select({ id: trackedUnits.id, laundryItemId: trackedUnits.laundryItemId, coveredQuantity: trackedUnits.coveredQuantity, state: trackedUnits.state }).from(trackedUnits).innerJoin(laundryItem, eq(trackedUnits.laundryItemId, laundryItem.id)).where(eq(laundryItem.orderId, orderId));
  const exceptions = await tx.select({ id: unitScans.id, result: unitScans.result, detail: unitScans.detail, trackedUnitId: unitScans.scannedUnitId, scannedAt: unitScans.scannedAt }).from(unitScans).leftJoin(scanResolutions, eq(scanResolutions.scanId, unitScans.id)).where(and(eq(unitScans.expectedOrderId, orderId), eq(unitScans.checkpoint, "packing"), ne(unitScans.result, "accepted"), isNull(scanResolutions.id)));
  const missing = items.map(item => ({
    itemId: item.id,
    name: item.serviceName,
    ordered: item.quantity,
    labelled: units.filter(unit => unit.laundryItemId === item.id).reduce((sum, unit) => sum + unit.coveredQuantity, 0),
    unpackedUnitIds: units.filter(unit => unit.laundryItemId === item.id && unit.state !== "packed").map(unit => unit.id),
  })).filter(item => item.labelled !== item.ordered || item.unpackedUnitIds.length > 0);
  const tracked = units.length > 0 || exceptions.length > 0;
  const uninspectedUnitIds: number[] = [];
  const machineUnitIds: number[] = [];
  for (const unit of units) if (!(await unitPassedQuality(tx, unit.id))) uninspectedUnitIds.push(unit.id);
  for (const unit of units) if (await unitHasActiveLoad(tx, unit.id)) machineUnitIds.push(unit.id);
  return { tracked, ready: !tracked || (missing.length === 0 && exceptions.length === 0 && uninspectedUnitIds.length === 0 && machineUnitIds.length === 0), missing: tracked ? missing : [], uninspectedUnitIds, machineUnitIds, exceptions };
}

import { createHash } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import { order, laundryItem } from '@/db/schema/order';
import { machines, machineLoads, machineLoadUnits, scheduleRequests } from '@/db/schema/scheduling';
import { qualityEvents, reworkTasks, trackedUnits } from '@/db/schema/tracked-units';

// Stable source state, not derived timestamps, so any scheduling or quality
// change invalidates a saved proposal before it can be published.
export async function branchForecastFingerprint(tx: any, branchId: number) {
 const orders=await tx.select({id:order.id,status:order.status}).from(order).where(eq(order.branchId,branchId)).orderBy(order.id);
 const items=await tx.select({id:laundryItem.id,orderId:laundryItem.orderId,quantity:laundryItem.quantity}).from(laundryItem).innerJoin(order,eq(laundryItem.orderId,order.id)).where(eq(order.branchId,branchId)).orderBy(laundryItem.id);
 const units=await tx.select({id:trackedUnits.id,itemId:trackedUnits.laundryItemId,quantity:trackedUnits.coveredQuantity,state:trackedUnits.state}).from(trackedUnits).innerJoin(laundryItem,eq(trackedUnits.laundryItemId,laundryItem.id)).innerJoin(order,eq(laundryItem.orderId,order.id)).where(eq(order.branchId,branchId)).orderBy(trackedUnits.id);
 const requests=await tx.select().from(scheduleRequests).innerJoin(trackedUnits,eq(scheduleRequests.unitId,trackedUnits.id)).innerJoin(laundryItem,eq(trackedUnits.laundryItemId,laundryItem.id)).innerJoin(order,eq(laundryItem.orderId,order.id)).where(eq(order.branchId,branchId)).orderBy(scheduleRequests.unitId);
 const events=await tx.select({id:qualityEvents.id,unitId:qualityEvents.unitId,kind:qualityEvents.kind}).from(qualityEvents).innerJoin(trackedUnits,eq(qualityEvents.unitId,trackedUnits.id)).innerJoin(laundryItem,eq(trackedUnits.laundryItemId,laundryItem.id)).innerJoin(order,eq(laundryItem.orderId,order.id)).where(eq(order.branchId,branchId)).orderBy(qualityEvents.id);
 const tasks=await tx.select({id:reworkTasks.id,unitId:reworkTasks.unitId,kind:reworkTasks.kind,completedAt:reworkTasks.completedAt}).from(reworkTasks).innerJoin(trackedUnits,eq(reworkTasks.unitId,trackedUnits.id)).innerJoin(laundryItem,eq(trackedUnits.laundryItemId,laundryItem.id)).innerJoin(order,eq(laundryItem.orderId,order.id)).where(eq(order.branchId,branchId)).orderBy(reworkTasks.id);
 const machineRows=await tx.select().from(machines).where(eq(machines.branchId,branchId)).orderBy(machines.id);
 const loads=await tx.select().from(machineLoads).innerJoin(machines,eq(machineLoads.machineId,machines.id)).where(and(eq(machineLoads.branchId,branchId),eq(machines.branchId,branchId))).orderBy(machineLoads.id);
 const links=await tx.select().from(machineLoadUnits).innerJoin(machineLoads,eq(machineLoadUnits.loadId,machineLoads.id)).innerJoin(machines,eq(machineLoads.machineId,machines.id)).innerJoin(trackedUnits,eq(machineLoadUnits.unitId,trackedUnits.id)).innerJoin(laundryItem,eq(trackedUnits.laundryItemId,laundryItem.id)).innerJoin(order,eq(laundryItem.orderId,order.id)).where(and(eq(machineLoads.branchId,branchId),eq(machines.branchId,branchId),eq(order.branchId,branchId))).orderBy(machineLoadUnits.id);
 return createHash('sha256').update(JSON.stringify({orders,items,units,requests,events,tasks,machineRows,loads,links})).digest('hex');
}

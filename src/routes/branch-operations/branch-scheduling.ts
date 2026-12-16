import { createHash } from 'node:crypto';
import type { Client } from '@libsql/client';
import { and, eq, isNull } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/libsql';
import { HTTPException } from 'hono/http-exception';
import { z } from 'zod';
import db from '@/db';
import { adminAudit } from '@/db/schema/auth';
import { idempotency, laundryItem, order } from '@/db/schema/order';
import { machineLoads, machineLoadUnits, machines, scheduleRequests, scheduleForecasts, scheduleForecastOrders } from '@/db/schema/scheduling';
import { branchForecastFingerprints } from '@/db/schema/branch-customer';
import { branchForecastFingerprint } from './branch-forecast';
import { branches } from '@/db/schema/tenancy';
import { trackedUnits } from '@/db/schema/tracked-units';
import { branchAccessStillAllowed, branchIdFromParam, resolveBranchAccess, type BranchActor } from '@/lib/branch-access';
import { createRouter } from '@/lib/create-app';
import { idempotencyKeyPattern, scopedOperationId } from '@/lib/idempotency';
import { snapshot } from '@/routes/scheduling/scheduling.index';

const app = createRouter();
const id = z.number().int().positive().safe();
const programme = z.string().trim().min(1).max(80).transform(v => v.toLowerCase());
const capacity = z.number().int().min(1).max(1000000);
const request = z.discriminatedUnion('action', [
  z.object({ action: z.literal('create_machine'), name: z.string().trim().min(1).max(80), programme, capacityGrams: capacity }).strict(),
  z.object({ action: z.literal('update_machine'), machineId: id, name: z.string().trim().min(1).max(80).optional(), programme: programme.optional(), capacityGrams: capacity.optional(), available: z.boolean().optional() }).strict(),
  z.object({ action: z.literal('configure_unit'), orderId: id, unitId: id, programme, weightGrams: capacity, durationMinutes: z.number().int().min(1).max(1440), finishMinutes: z.number().int().min(0).max(10080), dueAt: z.iso.datetime({ offset: true }) }).strict(),
  z.object({ action: z.literal('start_load'), machineId: id, programme, durationMinutes: z.number().int().min(1).max(1440), totalGrams: z.number().int().positive().safe(), units: z.array(z.object({ unitId: id, reworkTaskId: id.nullable(), weightGrams: capacity }).strict()).min(1).max(200) }).strict(),
  z.object({ action: z.literal('finish_load'), loadId: id, outcome: z.enum(['completed', 'interrupted']), reason: z.string().trim().max(500).optional() }).strict(),
  z.object({ action: z.literal('save_forecast') }).strict(),
]);
export const branchSchedulingOperation = (branch: number) => `branch:${branch}:scheduling`;
async function access(c: any, write: boolean) {
  const actor = c.get('user') as BranchActor | undefined;
  if (!actor) throw new HTTPException(401, { message: 'Authentication required.' });
  return resolveBranchAccess(actor, branchIdFromParam(c.req.param('branchId')), write ? 'scheduling:write' : 'scheduling:read');
}
app.get('/branches/:branchId/scheduling', async c => {
  const a = await access(c, false);
  const raw = await db.$client.transaction('read');
  try {
    const tx = drizzle(raw as unknown as Client);
    const [allowed] = await tx.select({ id: branches.id }).from(branches).where(and(eq(branches.id, a.branchId), branchAccessStillAllowed(a)));
    if (!allowed) throw new HTTPException(404, { message: 'Branch not found.' });
    const now = Date.now();
    const result = await snapshot(tx, a.actorId, now, a.branchId);
    await raw.commit(); return c.json({ ...result, machines: result.machines.map(({ ownerId: _ownerId, ...machine }) => machine), runningLoads: result.runningLoads.map(({ ownerId: _ownerId, ...load }) => load), loads: result.loads.map(load => ({ ...load, canStart: load.startAt <= now })) });
  } catch (e) { try { await raw.rollback(); } catch {} throw e; } finally { raw.close(); }
});
app.post('/branches/:branchId/scheduling', async c => {
  const a = await access(c, true);
  const parsed = request.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) throw new HTTPException(422, { message: 'Check the schedule details.' });
  const data = parsed.data;
  if (data.action === 'update_machine' && Object.keys(data).length < 3) throw new HTTPException(422, { message: 'Enter a machine change.' });
  if (data.action === 'configure_unit' && !Number.isFinite(Date.parse(data.dueAt))) throw new HTTPException(422, { message: 'Enter a valid due date.' });
  if (data.action === 'start_load' && new Set(data.units.map(u => u.unitId)).size !== data.units.length) throw new HTTPException(422, { message: 'A unit can only be selected once.' });
  if (data.action === 'finish_load' && data.outcome === 'interrupted' && (data.reason?.length ?? 0) < 5) throw new HTTPException(422, { message: 'Enter an interruption reason of at least five characters.' });
  const rawKey = c.req.header('Idempotency-Key');
  if (!rawKey || !idempotencyKeyPattern.test(rawKey)) throw new HTTPException(400, { message: 'A valid Idempotency-Key is required.' });
  const key = { id: scopedOperationId(a.actorId, branchSchedulingOperation(a.branchId), rawKey), requestHash: createHash('sha256').update(JSON.stringify(data)).digest('hex') };
  await db.transaction(async tx => {
    const [allowed] = await tx.select({ id: branches.id }).from(branches).where(and(eq(branches.id, a.branchId), branchAccessStillAllowed(a)));
    if (!allowed) throw new HTTPException(404, { message: 'Branch not found.' });
    const [prior] = await tx.select().from(idempotency).where(eq(idempotency.id, key.id));
    if (prior) {
      if (prior.requestHash !== key.requestHash || prior.resourceId !== a.branchId) throw new HTTPException(409, { message: 'This request cannot be reused.' });
      return;
    }
    let target = '';
    if (data.action === 'create_machine') {
      const [saved] = await tx.insert(machines).values({ ownerId: a.actorId, branchId: a.branchId, name: data.name, programme: data.programme, capacityGrams: data.capacityGrams }).returning(); target = `machine:${saved.id}`;
    } else if (data.action === 'update_machine') {
      const [machine] = await tx.select().from(machines).where(and(eq(machines.id, data.machineId), eq(machines.branchId, a.branchId)));
      if (!machine) throw new HTTPException(404, { message: 'Machine not found.' });
      const { action: _, machineId: __, ...values } = data;
      if (values.programme !== undefined || values.capacityGrams !== undefined) {
        const [running] = await tx.select({ id: machineLoads.id }).from(machineLoads).where(and(eq(machineLoads.machineId, machine.id), isNull(machineLoads.completedAt), isNull(machineLoads.canceledAt)));
        if (running) throw new HTTPException(409, { message: 'Finish or interrupt the active load first.' });
      }
      await tx.update(machines).set(values).where(and(eq(machines.id, machine.id), eq(machines.branchId, a.branchId))); target = `machine:${machine.id}`;
    } else if (data.action === 'configure_unit') {
      const [unit] = await tx.select({ id: trackedUnits.id, state: trackedUnits.state, status: order.status }).from(trackedUnits).innerJoin(laundryItem, eq(trackedUnits.laundryItemId, laundryItem.id)).innerJoin(order, eq(laundryItem.orderId, order.id)).where(and(eq(trackedUnits.id, data.unitId), eq(order.id, data.orderId), eq(order.branchId, a.branchId)));
      if (!unit) throw new HTTPException(404, { message: 'Unit not found.' });
      if (!['created', 'processing'].includes(unit.status)) throw new HTTPException(409, { message: 'This order cannot be scheduled.' });
      const [running] = await tx.select({ id: machineLoads.id }).from(machineLoadUnits).innerJoin(machineLoads, eq(machineLoadUnits.loadId, machineLoads.id)).where(and(eq(machineLoadUnits.unitId, unit.id), isNull(machineLoadUnits.releasedAt), isNull(machineLoads.completedAt), isNull(machineLoads.canceledAt)));
      if (running) throw new HTTPException(409, { message: 'Finish the active load before changing scheduling details.' });
      const values = { programme: data.programme, weightGrams: data.weightGrams, durationMinutes: data.durationMinutes, finishMinutes: data.finishMinutes, dueAt: new Date(data.dueAt) };
      await tx.insert(scheduleRequests).values({ ...values, unitId: unit.id }).onConflictDoUpdate({ target: scheduleRequests.unitId, set: values }); target = `order:${data.orderId}`;
    } else if (data.action === 'start_load') {
      const now = Date.now();
      const current = await snapshot(tx, a.actorId, now, a.branchId);
      const selected = current.loads.find(load => load.machineId === data.machineId && load.programme === data.programme && load.startAt <= now && load.totalGrams === data.totalGrams && load.units.length === data.units.length && load.units.every(u => u.durationMinutes === data.durationMinutes && data.units.some(x => x.unitId === u.unitId && x.reworkTaskId === u.reworkTaskId && x.weightGrams === u.weightGrams)));
      if (!selected) throw new HTTPException(409, { message: 'The proposed load changed. Refresh the schedule.' });
      const [saved] = await tx.insert(machineLoads).values({ ownerId: a.actorId, branchId: a.branchId, machineId: selected.machineId, programme: selected.programme, durationMinutes: data.durationMinutes, startedAt: new Date(now) }).returning();
      await tx.insert(machineLoadUnits).values(selected.units.map(u => ({ loadId: saved.id, unitId: u.unitId, reworkTaskId: u.reworkTaskId, weightGrams: u.weightGrams }))); target = `machine_load:${saved.id}`;
    } else if (data.action === 'save_forecast') {
      const plan = await snapshot(tx, a.actorId, Date.now(), a.branchId);
      const fingerprint = await branchForecastFingerprint(tx, a.branchId);
      const [saved] = await tx.insert(scheduleForecasts).values({ ownerId:a.actorId,branchId:a.branchId }).returning();
      await tx.insert(branchForecastFingerprints).values({ forecastId:saved.id,branchId:a.branchId,fingerprint });
      if(plan.orders.length) await tx.insert(scheduleForecastOrders).values(plan.orders.map(row=>({ forecastId:saved.id,orderId:row.orderId,dueAt:row.dueAt===null?null:new Date(row.dueAt),dueEstimate:row.estimate===null?null:new Date(row.estimate),arrivalEstimate:plan.arrivalOrders.find(o=>o.orderId===row.orderId)?.estimate == null ? null : new Date(plan.arrivalOrders.find(o=>o.orderId===row.orderId)!.estimate!) })));
      target = `forecast:${saved.id}`;
    } else {
      const [row] = await tx.select({ load: machineLoads }).from(machineLoads).innerJoin(machines, eq(machineLoads.machineId, machines.id)).where(and(eq(machineLoads.id, data.loadId), eq(machineLoads.branchId, a.branchId), eq(machines.branchId, a.branchId)));
      if (!row) throw new HTTPException(404, { message: 'Load not found.' });
      const load = row.load;
      if (load.completedAt || load.canceledAt) throw new HTTPException(409, { message: 'This load has already ended.' });
      const now = new Date();
      await tx.update(machineLoads).set(data.outcome === 'completed' ? { completedAt: now } : { canceledAt: now, cancellationReason: data.reason }).where(and(eq(machineLoads.id, load.id), eq(machineLoads.branchId, a.branchId)));
      if (data.outcome === 'interrupted') await tx.update(machineLoadUnits).set({ releasedAt: now }).where(eq(machineLoadUnits.loadId, load.id)); target = `machine_load:${load.id}`;
    }
    await tx.insert(adminAudit).values({ actorId: a.actorId, action: `branch_schedule.${data.action}`, target, details: JSON.stringify({ branchId: a.branchId }) });
    await tx.insert(idempotency).values({ ...key, resourceId: a.branchId });
  });
  return c.json({ action: data.action });
});
export default app;

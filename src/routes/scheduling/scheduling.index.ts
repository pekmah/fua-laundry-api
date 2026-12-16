import { createHash } from "node:crypto";
import { and, eq, inArray, isNull } from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";
import db from "@/db";
import { idempotency, laundryItem, log, order } from "@/db/schema/order";
import { machineLoads, machineLoadUnits, machines, scheduleForecastOrders, scheduleForecasts, scheduleRequests } from "@/db/schema/scheduling";
import { qualityEvents, reworkTasks, trackedUnits } from "@/db/schema/tracked-units";
import { createRouter } from "@/lib/create-app";
import { idempotencyKeyPattern, scopedOperationId } from "@/lib/idempotency";
import { planLoads, type Machine, type Work } from "./planner";

const app = createRouter();
const actor = (c: any) => (c.get("user") as { id: number }).id;
const id = z.coerce.number().int().positive().safe();
const programme = z.string().trim().min(1).max(80).transform(v => v.toLowerCase());
const machineInput = z.object({ name: z.string().trim().min(1).max(80), programme, capacityGrams: z.number().int().min(1).max(1000000) }).strict();
const requestInput = z.object({ programme, weightGrams: z.number().int().min(1).max(1000000), durationMinutes: z.number().int().min(1).max(1440), finishMinutes: z.number().int().min(0).max(10080), dueAt: z.iso.datetime({ offset: true }) }).strict();

function requestKey(c: any, operation: string, payload: unknown) {
  const key = c.req.header("Idempotency-Key");
  if (!key || !idempotencyKeyPattern.test(key)) throw new HTTPException(400, { message: "A valid Idempotency-Key is required." });
  return { id: scopedOperationId(actor(c), operation, key), requestHash: createHash("sha256").update(JSON.stringify(payload)).digest("hex") };
}

export async function snapshot(tx: any, userId: number, now: number, branchId?: number) {
  const ordersScope = branchId === undefined ? and(eq(order.ownerId, userId), isNull(order.branchId)) : eq(order.branchId, branchId);
  const machinesScope = branchId === undefined ? and(eq(machines.ownerId, userId), isNull(machines.branchId)) : eq(machines.branchId, branchId);
  const loadsScope = branchId === undefined ? and(eq(machineLoads.ownerId, userId), isNull(machineLoads.branchId)) : eq(machineLoads.branchId, branchId);
  const allMachines: any[] = await tx.select().from(machines).where(machinesScope);
  const orders: any[] = await tx.select().from(order).where(and(ordersScope, inArray(order.status, ["created", "processing"])));
  const items: any[] = await tx.select({ id: laundryItem.id, orderId: laundryItem.orderId, quantity: laundryItem.quantity }).from(laundryItem).innerJoin(order, eq(laundryItem.orderId, order.id)).where(and(ordersScope, inArray(order.status, ["created", "processing"])));
  const units: any[] = await tx.select({ unit: trackedUnits, orderId: order.id, orderNumber: order.orderNumber }).from(trackedUnits).innerJoin(laundryItem, eq(trackedUnits.laundryItemId, laundryItem.id)).innerJoin(order, eq(laundryItem.orderId, order.id)).where(and(ordersScope, inArray(order.status, ["created", "processing"])));
  const requests: any[] = await tx.select({ request: scheduleRequests }).from(scheduleRequests).innerJoin(trackedUnits, eq(scheduleRequests.unitId, trackedUnits.id)).innerJoin(laundryItem, eq(trackedUnits.laundryItemId, laundryItem.id)).innerJoin(order, eq(laundryItem.orderId, order.id)).where(ordersScope);
  const tasks: any[] = await tx.select({ task: reworkTasks }).from(reworkTasks).innerJoin(trackedUnits, eq(reworkTasks.unitId, trackedUnits.id)).innerJoin(laundryItem, eq(trackedUnits.laundryItemId, laundryItem.id)).innerJoin(order, eq(laundryItem.orderId, order.id)).where(and(ordersScope, isNull(reworkTasks.completedAt)));
  const events: any[] = await tx.select({ event: qualityEvents }).from(qualityEvents).innerJoin(trackedUnits, eq(qualityEvents.unitId, trackedUnits.id)).innerJoin(laundryItem, eq(trackedUnits.laundryItemId, laundryItem.id)).innerJoin(order, eq(laundryItem.orderId, order.id)).where(ordersScope).orderBy(qualityEvents.id);
  const loadRows: any[] = await tx.select({ load: machineLoads }).from(machineLoads).innerJoin(machines, eq(machineLoads.machineId, machines.id)).where(and(loadsScope, machinesScope));
  const loads = loadRows.map(row => row.load);
  const links: any[] = await tx.select({ link: machineLoadUnits }).from(machineLoadUnits).innerJoin(machineLoads, eq(machineLoadUnits.loadId, machineLoads.id)).innerJoin(machines, eq(machineLoads.machineId, machines.id)).innerJoin(trackedUnits, eq(machineLoadUnits.unitId, trackedUnits.id)).innerJoin(laundryItem, eq(trackedUnits.laundryItemId, laundryItem.id)).innerJoin(order, eq(laundryItem.orderId, order.id)).where(and(loadsScope, machinesScope, ordersScope, isNull(machineLoadUnits.releasedAt)));
  const machinesForPlan: Machine[] = allMachines.map(m => {
    const running = loads.find(l => l.machineId === m.id && !l.completedAt && !l.canceledAt);
    const expectedEnd = running ? +running.startedAt + running.durationMinutes * 60_000 : null;
    return { ...m, available: m.available && (!running || expectedEnd! > now), busyUntil: expectedEnd };
  });
  const pending: Work[] = [];
  const runningUnitEnds = new Map<number, number>();
  const blocked = new Map<number, string>();
  const finishedUnitEnds = new Map<number, number>();
  for (const row of units) {
    const unit = row.unit;
    const config = requests.find(r => r.request.unitId === unit.id)?.request;
    const open = tasks.find(t => t.task.unitId === unit.id)?.task;
    const event = events.filter(e => e.event.unitId === unit.id && e.event.kind !== "condition").at(-1)?.event;
    if (!config) { blocked.set(unit.id, "Enter programme, measured weight, duration and due time."); continue; }
    const related = links.filter(l => l.link.unitId === unit.id).map(l => ({ ...l.link, load: loads.find(x => x.id === l.link.loadId) })).filter(l => l.load && !l.load.canceledAt);
    const running = related.find(l => !l.load.completedAt);
    if (open?.kind === "repair") { blocked.set(unit.id, "Repair is open and needs manual completion."); continue; }
    if (running) {
      const machine = allMachines.find(m => m.id === running.load.machineId);
      if (!machine?.available) blocked.set(unit.id, "The running load is interrupted by an unavailable machine.");
      else if (+running.load.startedAt + running.load.durationMinutes * 60_000 <= now) blocked.set(unit.id, "The machine load is overdue; confirm when it finishes.");
      else if (open && running.reworkTaskId !== open.id) {
        // Rewash cannot start until this unit's current load ends, even when a
        // different compatible machine is free.
        blocked.set(unit.id, "A rewash is waiting for the current load to finish.");
      } else runningUnitEnds.set(unit.id, +running.load.startedAt + running.load.durationMinutes * 60_000 + config.finishMinutes * 60_000);
      continue;
    }
    if (open) {
      if (related.some(l => l.reworkTaskId === open.id && l.load.completedAt)) { blocked.set(unit.id, "Rewash finished; complete its task and inspect the unit."); continue; }
    } else if (branchId !== undefined && event?.kind === "work_completed") {
      blocked.set(unit.id, "Rework is complete; inspect the unit before promising pickup."); continue;
    } else if (unit.state === "packed" || event?.kind === "pass" || related.some(l => l.load.completedAt)) {
      if (branchId !== undefined && unit.state !== "packed" && event?.kind !== "pass") { blocked.set(unit.id, "Machine work is complete; inspect the unit before promising pickup."); continue; }
      const end = Math.max(0, ...related.filter(l => l.load.completedAt).map(l => +l.load.completedAt));
      finishedUnitEnds.set(unit.id, event?.kind === "pass" || unit.state === "packed" ? now : Math.max(now, end + config.finishMinutes * 60_000)); continue;
    }
    if (unit.state === "registered") { blocked.set(unit.id, "Scan the unit at intake before scheduling."); continue; }
    pending.push({ unitId: unit.id, orderId: row.orderId, orderNumber: row.orderNumber, reworkTaskId: open?.id ?? null, programme: config.programme, weightGrams: config.weightGrams, durationMinutes: config.durationMinutes, finishMinutes: config.finishMinutes, dueAt: +config.dueAt, requestedAt: +config.requestedAt });
  }
  const duePlan = planLoads(machinesForPlan, pending, now, "due");
  const arrivalPlan = planLoads(machinesForPlan, pending, now, "arrival");
  function estimates(plan: typeof duePlan) {
    const plannedEnds = new Map<number, number>();
    for (const load of plan.loads) for (const unit of load.units) plannedEnds.set(unit.unitId, load.endAt + unit.finishMinutes * 60_000);
    return orders.map(o => {
      const orderUnits = units.filter(u => u.orderId === o.id);
      const orderItems = items.filter(i => i.orderId === o.id);
      const reasons: string[] = [];
      if (!orderUnits.length || orderItems.some(item => orderUnits.filter(u => u.unit.laundryItemId === item.id).reduce((sum, u) => sum + u.unit.coveredQuantity, 0) !== item.quantity)) reasons.push("All order items need tracked units.");
      for (const row of orderUnits) {
        const reason = blocked.get(row.unit.id) ?? plan.unscheduled.find(u => u.unitId === row.unit.id)?.reason;
        if (reason) reasons.push(`Unit #${row.unit.id}: ${reason}`);
      }
      const ends = orderUnits.map(u => plannedEnds.get(u.unit.id) ?? runningUnitEnds.get(u.unit.id) ?? finishedUnitEnds.get(u.unit.id));
      if (ends.some(end => end === undefined)) reasons.push("Not every unit has a projected finish.");
      const dueTimes = orderUnits.map(u => requests.find(r => r.request.unitId === u.unit.id)?.request.dueAt).filter(Boolean).map(x => +x);
      const dueAt = dueTimes.length ? Math.min(...dueTimes) : null;
      const estimate = reasons.length || !ends.length ? null : Math.max(...ends as number[]);
      return { orderId: o.id, orderNumber: o.orderNumber, estimate, dueAt, late: estimate !== null && dueAt !== null ? estimate > dueAt : null, reasons: [...new Set(reasons)] };
    });
  }
  const dueEstimates = estimates(duePlan);
  const arrivalEstimates = estimates(arrivalPlan);
  return { units: units.map(row => ({ id: row.unit.id, orderId: row.orderId, orderNumber: row.orderNumber, state: row.unit.state, kind: row.unit.kind, coveredQuantity: row.unit.coveredQuantity, schedule: requests.find(r => r.request.unitId === row.unit.id)?.request ?? null })), machines: allMachines, runningLoads: loads.filter(l => !l.completedAt && !l.canceledAt).map(l => ({ ...l, units: links.filter(x => x.link.loadId === l.id).map(x => x.link) })), loads: duePlan.loads, unscheduled: duePlan.unscheduled, orders: dueEstimates, arrivalOrders: arrivalEstimates, comparison: { dueLate: dueEstimates.filter(x => x.late === true).length, arrivalLate: arrivalEstimates.filter(x => x.late === true).length, dueUnestimated: dueEstimates.filter(x => x.estimate === null).length, arrivalUnestimated: arrivalEstimates.filter(x => x.estimate === null).length } };
}

app.get("/scheduling", async c => c.json(await db.transaction(tx => snapshot(tx, actor(c), Date.now()))));

app.post("/scheduling/forecasts", async c => {
  const key = requestKey(c, "save-schedule-forecast", {});
  const result = await db.transaction(async tx => {
    const previous = await tx.query.idempotency.findFirst({ where: eq(idempotency.id, key.id) });
    if (previous) {
      const [saved] = await tx.select().from(scheduleForecasts).where(and(eq(scheduleForecasts.id, previous.resourceId), eq(scheduleForecasts.ownerId, actor(c)), isNull(scheduleForecasts.branchId)));
      if (!saved || previous.requestHash !== key.requestHash) throw new HTTPException(409, { message: "Previous forecast could not be found." });
      return saved;
    }
    const plan = await snapshot(tx, actor(c), Date.now());
    const [saved] = await tx.insert(scheduleForecasts).values({ ownerId: actor(c) }).returning();
    if (plan.orders.length) await tx.insert(scheduleForecastOrders).values(plan.orders.map(row => {
      const baseline = plan.arrivalOrders.find(o => o.orderId === row.orderId);
      return { forecastId: saved.id, orderId: row.orderId, dueAt: row.dueAt === null ? null : new Date(row.dueAt), dueEstimate: row.estimate === null ? null : new Date(row.estimate), arrivalEstimate: baseline?.estimate == null ? null : new Date(baseline.estimate) };
    }));
    await tx.insert(idempotency).values({ ...key, resourceId: saved.id });
    return saved;
  });
  return c.json(result, 201);
});

app.get("/scheduling/accuracy", async c => {
  const forecasts = await db.select({ forecast: scheduleForecasts, entry: scheduleForecastOrders }).from(scheduleForecastOrders).innerJoin(scheduleForecasts, eq(scheduleForecastOrders.forecastId, scheduleForecasts.id)).where(and(eq(scheduleForecasts.ownerId, actor(c)), isNull(scheduleForecasts.branchId))).orderBy(scheduleForecasts.id);
  const completions = await db.select({ orderId: log.orderId, at: log.createdAt }).from(log).innerJoin(order, eq(log.orderId, order.id)).where(and(eq(order.ownerId, actor(c)), isNull(order.branchId), eq(log.stage, "completed"))).orderBy(log.id);
  const pairs = completions.flatMap(completion => {
    if (!completion.at) return [];
    const choice = forecasts.filter(row => row.entry.orderId === completion.orderId && +row.forecast.recordedAt <= +completion.at! && row.entry.dueEstimate && row.entry.arrivalEstimate).at(-1);
    if (!choice) return [];
    return [{ dueError: Math.abs(+choice.entry.dueEstimate! - +completion.at!) / 60000, arrivalError: Math.abs(+choice.entry.arrivalEstimate! - +completion.at!) / 60000, actualLate: choice.entry.dueAt ? +completion.at! > +choice.entry.dueAt : null }];
  });
  return c.json({ comparableOrders: pairs.length, meanAbsoluteErrorMinutes: pairs.length ? { due: pairs.reduce((sum, x) => sum + x.dueError, 0) / pairs.length, arrival: pairs.reduce((sum, x) => sum + x.arrivalError, 0) / pairs.length } : null, actualLate: pairs.filter(x => x.actualLate === true).length, note: "Both forecasts are compared with the same observed ready time; this does not establish what would have happened under the alternative schedule." });
});

app.post("/machines", async c => {
  const input = machineInput.safeParse(await c.req.json().catch(() => null));
  if (!input.success) return c.json({ message: "Enter a machine name, programme and positive capacity." }, 422);
  const key = requestKey(c, "create-machine", input.data);
  const machine = await db.transaction(async tx => {
    const previous = await tx.query.idempotency.findFirst({ where: eq(idempotency.id, key.id) });
    if (previous) {
      if (previous.requestHash !== key.requestHash) throw new HTTPException(409, { message: "This request key was used for different machine details." });
      const [saved] = await tx.select().from(machines).where(and(eq(machines.id, previous.resourceId), eq(machines.ownerId, actor(c)), isNull(machines.branchId)));
      if (!saved) throw new HTTPException(409, { message: "Previous machine not found." });
      return saved;
    }
    const [created] = await tx.insert(machines).values({ ...input.data, ownerId: actor(c) }).returning();
    await tx.insert(idempotency).values({ ...key, resourceId: created.id });
    return created;
  });
  return c.json(machine, 201);
});

app.patch("/machines/:id", async c => {
  const machineId = id.safeParse(c.req.param("id"));
  const input = z.object({ name: z.string().trim().min(1).max(80).optional(), programme: programme.optional(), capacityGrams: z.number().int().min(1).max(1000000).optional(), available: z.boolean().optional() }).strict().refine(value => Object.keys(value).length > 0).safeParse(await c.req.json().catch(() => null));
  if (!machineId.success || !input.success) return c.json({ message: "Enter a valid machine and availability." }, 422);
  const updated = await db.transaction(async tx => {
    const [existing] = await tx.select().from(machines).where(and(eq(machines.id, machineId.data), eq(machines.ownerId, actor(c)), isNull(machines.branchId)));
    if (!existing) return null;
    if (input.data.capacityGrams !== undefined || input.data.programme !== undefined) {
      const [running] = await tx.select({ id: machineLoads.id }).from(machineLoads).where(and(eq(machineLoads.machineId, existing.id), isNull(machineLoads.completedAt), isNull(machineLoads.canceledAt)));
      if (running) throw new HTTPException(409, { message: "Finish or interrupt the active load before changing programme or capacity." });
    }
    const [saved] = await tx.update(machines).set(input.data).where(eq(machines.id, existing.id)).returning();
    return saved;
  });
  return updated ? c.json(updated) : c.json({ message: "Machine not found." }, 404);
});

app.put("/tracked-units/:id/schedule", async c => {
  const unitId = id.safeParse(c.req.param("id"));
  const input = requestInput.safeParse(await c.req.json().catch(() => null));
  if (!unitId.success || !input.success || !Number.isFinite(Date.parse(input.data.dueAt))) return c.json({ message: "Enter a programme, weight, duration, finishing time and valid due date." }, 422);
  const result = await db.transaction(async tx => {
    const [unit] = await tx.select({ id: trackedUnits.id, status: order.status }).from(trackedUnits).innerJoin(laundryItem, eq(trackedUnits.laundryItemId, laundryItem.id)).innerJoin(order, eq(laundryItem.orderId, order.id)).where(and(eq(trackedUnits.id, unitId.data), eq(order.ownerId, actor(c)), isNull(order.branchId)));
    if (!unit) throw new HTTPException(404, { message: "Tracked unit not found." });
    if (!["created", "processing"].includes(unit.status)) throw new HTTPException(409, { message: "This order cannot be scheduled." });
    const [running] = await tx.select({ id: machineLoads.id }).from(machineLoadUnits).innerJoin(machineLoads, eq(machineLoadUnits.loadId, machineLoads.id)).where(and(eq(machineLoadUnits.unitId, unitId.data), isNull(machineLoadUnits.releasedAt), isNull(machineLoads.completedAt), isNull(machineLoads.canceledAt)));
    if (running) throw new HTTPException(409, { message: "Wait for the current machine load to end before changing its details." });
    const values = { ...input.data, dueAt: new Date(input.data.dueAt) };
    const [saved] = await tx.insert(scheduleRequests).values({ ...values, unitId: unitId.data }).onConflictDoUpdate({ target: scheduleRequests.unitId, set: values }).returning();
    return saved;
  });
  return c.json(result);
});

app.post("/machine-loads", async c => {
  const input = z.object({ machineId: z.number().int().positive(), units: z.array(z.object({ unitId: z.number().int().positive(), reworkTaskId: z.number().int().positive().nullable() }).strict()).min(1).max(200) }).strict().safeParse(await c.req.json().catch(() => null));
  if (!input.success || new Set(input.data.units.map(u => u.unitId)).size !== input.data.units.length) return c.json({ message: "Select a valid proposed machine load." }, 422);
  const key = requestKey(c, "start-machine-load", input.data);
  const started = await db.transaction(async tx => {
    const previous = await tx.query.idempotency.findFirst({ where: eq(idempotency.id, key.id) });
    if (previous) {
      if (previous.requestHash !== key.requestHash) throw new HTTPException(409, { message: "This request key was used for a different load." });
      const [saved] = await tx.select().from(machineLoads).where(and(eq(machineLoads.id, previous.resourceId), eq(machineLoads.ownerId, actor(c)), isNull(machineLoads.branchId)));
      if (!saved) throw new HTTPException(409, { message: "Previous load not found." });
      return saved;
    }
    const now = Date.now();
    const current = await snapshot(tx, actor(c), now);
    const selected = current.loads.find(load => load.machineId === input.data.machineId && load.startAt <= now && load.units.length === input.data.units.length && load.units.every(u => input.data.units.some(x => x.unitId === u.unitId && x.reworkTaskId === u.reworkTaskId)));
    if (!selected) throw new HTTPException(409, { message: "This proposed load changed or the machine is busy. Refresh the schedule." });
    const [created] = await tx.insert(machineLoads).values({ ownerId: actor(c), machineId: selected.machineId, programme: selected.programme, durationMinutes: selected.units[0].durationMinutes, startedAt: new Date(now) }).returning();
    await tx.insert(machineLoadUnits).values(selected.units.map(u => ({ loadId: created.id, unitId: u.unitId, reworkTaskId: u.reworkTaskId, weightGrams: u.weightGrams })));
    await tx.insert(idempotency).values({ ...key, resourceId: created.id });
    return created;
  });
  return c.json(started, 201);
});

app.post("/machine-loads/:id/finish", async c => {
  const loadId = id.safeParse(c.req.param("id"));
  const input = z.object({ outcome: z.enum(["completed", "interrupted"]), reason: z.string().trim().max(500).optional() }).strict().safeParse(await c.req.json().catch(() => null));
  if (!loadId.success || !input.success || (input.data.outcome === "interrupted" && (input.data.reason?.length ?? 0) < 5)) return c.json({ message: "Enter a valid outcome and interruption reason." }, 422);
  const updated = await db.transaction(async tx => {
    const [load] = await tx.select().from(machineLoads).where(and(eq(machineLoads.id, loadId.data), eq(machineLoads.ownerId, actor(c)), isNull(machineLoads.branchId)));
    if (!load) throw new HTTPException(404, { message: "Machine load not found." });
    if (load.completedAt || load.canceledAt) {
      if ((input.data.outcome === "completed" && load.completedAt) || (input.data.outcome === "interrupted" && load.canceledAt && load.cancellationReason === input.data.reason)) return load;
      throw new HTTPException(409, { message: "This load already ended with a different outcome." });
    }
    const now = new Date();
    const [result] = await tx.update(machineLoads).set(input.data.outcome === "completed" ? { completedAt: now } : { canceledAt: now, cancellationReason: input.data.reason }).where(eq(machineLoads.id, load.id)).returning();
    if (input.data.outcome === "interrupted") await tx.update(machineLoadUnits).set({ releasedAt: now }).where(eq(machineLoadUnits.loadId, load.id));
    return result;
  });
  return c.json(updated);
});

export default app;

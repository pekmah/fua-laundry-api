import { execSync } from "node:child_process";
import { rmSync } from "node:fs";
import { eq } from "drizzle-orm";
import { sign } from "hono/jwt";
import { afterAll, beforeAll, expect, it } from "vitest";
import app from "@/app";
import db from "@/db";
import { users } from "@/db/schema/auth";
import { laundryCategories } from "@/db/schema/laundry-categories";
import { laundryItem, log, order } from "@/db/schema/order";
import { scheduleRequests } from "@/db/schema/scheduling";
import { trackedUnits, unitLabels } from "@/db/schema/tracked-units";
import env from "@/env";
import { planLoads } from "./planner";

let token: string;
let otherToken: string;
const req = (path: string, method = "GET", body?: unknown, key?: string, bearer = token) => app.request(path, { method, headers: { Authorization: `Bearer ${bearer}`, "Content-Type": "application/json", ...(key ? { "Idempotency-Key": key } : {}) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
beforeAll(async () => {
  execSync("bun drizzle-kit push", { stdio: "ignore" });
  await db.insert(users).values([{ id: 1, name: "Owner", email: "schedule@example.test", password: "unused" }, { id: 2, name: "Other", email: "schedule-other@example.test", password: "unused" }]);
  await db.insert(laundryCategories).values({ id: 1, ownerId: 1, name: "Wash", unit: "piece", unitPrice: 100 });
  token = await sign({ id: 1, exp: Math.floor(Date.now() / 1000) + 3600 }, env.AUTH_SECRET);
  otherToken = await sign({ id: 2, exp: Math.floor(Date.now() / 1000) + 3600 }, env.AUTH_SECRET);
});
afterAll(() => rmSync("test.db", { force: true }));

it("groups only compatible work within capacity and compares priority rules", () => {
  const now = 100000;
  const machine = { id: 1, name: "A", programme: "cotton", capacityGrams: 1000, available: true, busyUntil: null };
  const work = [
    { unitId: 1, orderId: 1, orderNumber: "A", reworkTaskId: null, programme: "cotton", weightGrams: 600, durationMinutes: 60, finishMinutes: 0, dueAt: now + 180 * 60000, requestedAt: now - 2000 },
    { unitId: 2, orderId: 2, orderNumber: "B", reworkTaskId: null, programme: "cotton", weightGrams: 400, durationMinutes: 60, finishMinutes: 0, dueAt: now + 80 * 60000, requestedAt: now - 1000 },
    { unitId: 3, orderId: 3, orderNumber: "C", reworkTaskId: null, programme: "cotton", weightGrams: 500, durationMinutes: 60, finishMinutes: 0, dueAt: now + 90 * 60000, requestedAt: now },
    { unitId: 4, orderId: 4, orderNumber: "D", reworkTaskId: null, programme: "wool", weightGrams: 200, durationMinutes: 60, finishMinutes: 0, dueAt: now, requestedAt: now },
  ];
  const plan = planLoads([machine], work, now);
  expect(plan.loads[0].units.map(u => u.unitId)).toEqual([2, 3]);
  expect(plan.loads.map(load => load.totalGrams)).toEqual([900, 600]);
  expect(plan.unscheduled).toMatchObject([{ unitId: 4 }]);
  expect(planLoads([machine], work, now, "arrival").loads[0].units.map(u => u.unitId)).toEqual([1, 2]);
});

it("splits 201 compatible units into loads the start endpoint accepts", () => {
  const now = 100000;
  const machine = { id: 1, name: "A", programme: "cotton", capacityGrams: 1000, available: true, busyUntil: null };
  const work = Array.from({ length: 201 }, (_, i) => ({ unitId: i + 1, orderId: i + 1, orderNumber: `O-${i + 1}`, reworkTaskId: null, programme: "cotton", weightGrams: 1, durationMinutes: 60, finishMinutes: 0, dueAt: now + 10000000, requestedAt: now }));
  const plan = planLoads([machine], work, now);
  expect(plan.loads.map(load => load.units.length)).toEqual([200, 1]);
  expect(plan.loads[0].startAt).toBe(now);
  expect(plan.loads[1].startAt).toBe(plan.loads[0].endAt);
  expect(plan.unscheduled).toEqual([]);
});

it("replans for outages and rewash while preserving load and ownership boundaries", async () => {
  const now = Date.now();
  const makeUnit = async (number: string) => {
    const [o] = await db.insert(order).values({ ownerId: 1, customerName: "Customer", customerPhone: "254700000000", totalAmount: 100, paymentAmount: 100, orderNumber: number, status: "created" }).returning();
    const [item] = await db.insert(laundryItem).values({ orderId: o.id, laundryCategoryId: 1, quantity: 1 }).returning();
    return (await db.insert(trackedUnits).values({ laundryItemId: item.id, kind: "garment", coveredQuantity: 1, state: "intake_scanned" }).returning())[0];
  };
  const first = await makeUnit(`${env.ORDER_PREFIX}246801`);
  const urgent = await makeUnit(`${env.ORDER_PREFIX}246802`);
  const code = `LDR-${"M".repeat(22)}`;
  await db.insert(unitLabels).values({ trackedUnitId: urgent.id, code, reason: "initial" });
  const machineBody = { name: "Washer", programme: "Cotton", capacityGrams: 1000 };
  const machine = await (await req("/machines", "POST", machineBody, "machine-create-key-123")).json();
  expect((await (await req("/machines", "POST", machineBody, "machine-create-key-123")).json()).id).toBe(machine.id);
  const config = (unitId: number, dueMinutes: number, bearer = token) => req(`/tracked-units/${unitId}/schedule`, "PUT", { programme: "cotton", weightGrams: 600, durationMinutes: 60, finishMinutes: 30, dueAt: new Date(now + dueMinutes * 60000).toISOString() }, undefined, bearer);
  expect((await config(first.id, 200, otherToken)).status).toBe(404);
  expect((await config(first.id, 200)).status).toBe(200);
  expect((await config(urgent.id, 100)).status).toBe(200);
  await db.update(scheduleRequests).set({ requestedAt: new Date(now - 120000) }).where(eq(scheduleRequests.unitId, first.id));
  const get = async () => (await req("/scheduling")).json();
  let schedule = await get();
  expect(schedule.loads[0].units[0].unitId).toBe(urgent.id);
  expect(schedule.comparison).toMatchObject({ dueLate: 0, arrivalLate: 1, dueUnestimated: 0 });
  const forecast = await (await req("/scheduling/forecasts", "POST", {}, "save-forecast-key-12345")).json();
  expect((await (await req("/scheduling/forecasts", "POST", {}, "save-forecast-key-12345")).json()).id).toBe(forecast.id);
  expect((await (await req("/scheduling/accuracy")).json()).comparableOrders).toBe(0);
  expect((await (await req("/scheduling", "GET", undefined, undefined, otherToken)).json()).machines).toHaveLength(0);
  const plan = schedule.loads[0];
  const body = { machineId: machine.id, units: plan.units.map((u: { unitId: number; reworkTaskId: number | null }) => ({ unitId: u.unitId, reworkTaskId: u.reworkTaskId })) };
  const start = await req("/machine-loads", "POST", body, "start-load-test-key-123");
  expect(start.status).toBe(201);
  const load = await start.json();
  expect((await (await req("/machine-loads", "POST", body, "start-load-test-key-123")).json()).id).toBe(load.id);
  expect((await req(`/tracked-units/${urgent.id}/quality`, "POST", { kind: "pass" }, "running-quality-key-123")).status).toBe(409);
  expect((await (await req(`/orders/${env.ORDER_PREFIX}246802/unit-scans`, "POST", { code, checkpoint: "packing" }, "running-scan-key-12345")).json()).detail).toBe("machine_running");
  expect((await req(`/machines/${machine.id}`, "PATCH", { capacityGrams: 1500 })).status).toBe(409);
  expect((await req(`/tracked-units/${urgent.id}/schedule`, "PUT", { programme: "cotton", weightGrams: 700, durationMinutes: 60, finishMinutes: 30, dueAt: new Date(now + 100 * 60000).toISOString() })).status).toBe(409);
  expect((await req(`/machines/${machine.id}`, "PATCH", { available: false }, undefined, otherToken)).status).toBe(404);
  expect((await req(`/machines/${machine.id}`, "PATCH", { available: false })).status).toBe(200);
  schedule = await get();
  expect(schedule.orders.find((o: { orderNumber: string }) => o.orderNumber.endsWith("246802")).estimate).toBeNull();
  expect(schedule.loads).toHaveLength(0);
  expect((await req(`/machine-loads/${load.id}/finish`, "POST", { outcome: "interrupted", reason: "Power failure" })).status).toBe(200);
  expect((await req(`/machines/${machine.id}`, "PATCH", { capacityGrams: 1000 })).status).toBe(200);
  expect((await req(`/machines/${machine.id}`, "PATCH", { available: true })).status).toBe(200);
  schedule = await get();
  expect(schedule.loads[0].units[0].unitId).toBe(urgent.id);
  const restart = await (await req("/machine-loads", "POST", body, "restart-load-key-12345")).json();
  expect(restart.id).not.toBe(load.id);
  expect((await req(`/machine-loads/${restart.id}/finish`, "POST", { outcome: "completed" })).status).toBe(200);
  expect((await req(`/tracked-units/${urgent.id}/quality`, "POST", { kind: "fail", note: "Stain remains", reworkKind: "rewash" }, "schedule-failure-key-123")).status).toBe(201);
  schedule = await get();
  const rewash = schedule.loads.flatMap((l: { units: { unitId: number; reworkTaskId: number | null }[] }) => l.units).find((u: { unitId: number }) => u.unitId === urgent.id);
  expect(rewash.reworkTaskId).toBeGreaterThan(0);
  expect(schedule.orders.find((o: { orderNumber: string }) => o.orderNumber.endsWith("246802")).estimate).toBeGreaterThan(now);
  const urgentOrder = schedule.orders.find((o: { orderNumber: string }) => o.orderNumber.endsWith("246802"));
  await db.insert(log).values({ orderId: urgentOrder.orderId, stage: "completed", description: "Fixture ready", createdAt: new Date(now + 90 * 60000) });
  const accuracy = await (await req("/scheduling/accuracy")).json();
  expect(accuracy.comparableOrders).toBe(1);
  expect(accuracy.meanAbsoluteErrorMinutes.due).toBeLessThan(1);
  expect(accuracy.meanAbsoluteErrorMinutes.arrival).toBeGreaterThan(59);
  expect((await (await req("/scheduling/accuracy", "GET", undefined, undefined, otherToken)).json()).comparableOrders).toBe(0);
});

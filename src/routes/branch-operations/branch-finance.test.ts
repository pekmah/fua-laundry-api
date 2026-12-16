import { execSync } from "node:child_process";
import { rmSync } from "node:fs";
import { and, eq } from "drizzle-orm";
import { sign } from "hono/jwt";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import app from "@/app";
import db from "@/db";
import { users } from "@/db/schema/auth";
import { customerTracking } from "@/db/schema/customer-tracking";
import { laundryCategories } from "@/db/schema/laundry-categories";
import { idempotency, laundryItem, message, order, payment } from "@/db/schema/order";
import { machineLoads, machineLoadUnits, machines } from "@/db/schema/scheduling";
import { branchMemberships, branches, organisations } from "@/db/schema/tenancy";
import { qualityEvents, scanResolutions, trackedUnits, unitScans } from "@/db/schema/tracked-units";
import env from "@/env";
import createApp from "@/lib/create-app";
import { scopedOperationId } from "@/lib/idempotency";
import { authMiddleware } from "@/middlewares/auth";
import branchOperations from "./branch-operations.index";

const fixture = await vi.hoisted(async () => {
  const { mkdtempSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { pathToFileURL } = await import("node:url");
  const directory = mkdtempSync(join(tmpdir(), "fua-branch-finance-test-"));
  const url = pathToFileURL(join(directory, "test.db")).href;
  const previousUrl = process.env.DATABASE_URL;
  process.env.DATABASE_URL = url;
  return { directory, url, previousUrl };
});
const harness = createApp();
harness.use("*", authMiddleware);
harness.route("/", branchOperations);
const tokens: Record<number, string> = {};
const get = (path: string, userId = 1) => harness.request(path, { headers: { Authorization: `Bearer ${tokens[userId]}` } });
const post = (path: string, body: unknown, key: string, userId = 1) => harness.request(path, { method: "POST", headers: { Authorization: `Bearer ${tokens[userId]}`, "Content-Type": "application/json", "Idempotency-Key": key }, body: JSON.stringify(body) });
const paymentPath = "/branches/1/orders/1/payments";
const statusPath = "/branches/1/orders/1/status";
const resolvePath = "/branches/1/operations/resolve";

beforeAll(async () => {
  if (env.DATABASE_URL !== fixture.url) throw new Error("Finance tests require their own disposable database.");
  execSync("bun run src/db/migrate.ts", { stdio: "ignore" });
  await db.insert(users).values([
    { id: 1, name: "Owner", email: "finance-owner@example.test", password: "unused" },
    { id: 2, name: "Other", email: "finance-other@example.test", password: "unused" },
    { id: 3, name: "Cashier", email: "finance-cashier@example.test", password: "unused" },
  ]);
  for (const id of [1, 2, 3]) tokens[id] = await sign({ id, version: 0, exp: Math.floor(Date.now() / 1000) + 3600 }, env.AUTH_SECRET);
  await db.insert(organisations).values([{ id: 1, name: "First" }, { id: 2, name: "Second" }]);
  await db.insert(branches).values([{ id: 1, organisationId: 1, name: "Main" }, { id: 2, organisationId: 2, name: "Other" }]);
  await db.insert(branchMemberships).values([{ userId: 1, branchId: 1, role: "owner" }, { userId: 1, branchId: 2, role: "owner" }, { userId: 2, branchId: 2, role: "owner" }, { userId: 3, branchId: 1, role: "cashier" }]);
  await db.insert(laundryCategories).values([{ id: 1, branchId: 1, name: "Wash", unit: "piece", unitPrice: 1000 }, { id: 2, branchId: 2, name: "Other wash", unit: "piece", unitPrice: 400 }]);
  await db.insert(order).values([
    { id: 1, branchId: 1, customerName: "Fixture", customerPhone: "254700000000", totalAmount: 1000, paymentAmount: 800, status: "created", orderNumber: "LND111111", createdAt: new Date("2026-01-01T21:00:00Z") },
    { id: 2, branchId: 2, customerName: "Other", customerPhone: "254700000001", totalAmount: 400, paymentAmount: 400, status: "created", orderNumber: "LND222222", createdAt: new Date("2026-01-01T21:00:00Z") },
    { id: 3, branchId: 1, customerName: "Earlier", customerPhone: "254700000002", totalAmount: 200, paymentAmount: 200, status: "created", orderNumber: "LND333333", createdAt: new Date("2026-01-01T20:59:59Z") },
  ]);
  await db.insert(laundryItem).values([{ id: 1, orderId: 1, laundryCategoryId: 1, quantity: 1, serviceName: "Wash", serviceUnit: "piece", unitPrice: 1000 }, { id: 2, orderId: 2, laundryCategoryId: 2, quantity: 1, serviceName: "Other wash", serviceUnit: "piece", unitPrice: 400 }]);
  await db.insert(customerTracking).values({ orderId: 1, notificationsEnabled: true });
});
afterAll(() => {
  db.$client.close(); rmSync(fixture.directory, { recursive: true, force: true });
  if (fixture.previousUrl === undefined) delete process.env.DATABASE_URL; else process.env.DATABASE_URL = fixture.previousUrl;
});

it("keeps the staged financial routes unmounted and branch scoped", async () => {
  expect((await app.request(paymentPath, { method: "POST", headers: { Authorization: `Bearer ${tokens[1]}` } })).status).toBe(404);
  expect((await post(paymentPath, { amount: 100, paymentMethod: "Cash" }, "foreign-payment-key-123", 2)).status).toBe(404);
  expect((await post(paymentPath, { amount: 0, paymentMethod: "Cash" }, "cashier-payment-key-123", 3)).status).toBe(422);
  expect((await get("/branches/1/orders/1/receipt", 3)).status).toBe(200);
  expect((await post("/branches/2/orders/1/payments", { amount: 100, paymentMethod: "Cash" }, "sibling-payment-key-123")).status).toBe(404);
  expect((await post(paymentPath, { amount: 0, paymentMethod: "Cash" }, "zero-payment-test-key-1")).status).toBe(422);
  expect((await post(paymentPath, { amount: 801, paymentMethod: "Cash" }, "excess-payment-test-key")).status).toBe(409);
  expect(await db.select().from(payment)).toEqual([]);
});

it("records and recovers a partial payment once against the negotiated amount", async () => {
  const input = { amount: 300, paymentMethod: "Cash" };
  const key = "partial-payment-key-123";
  const response = await post(paymentPath, input, key);
  expect(response.status).toBe(201);
  const created = await response.json();
  expect((await (await post(paymentPath, input, key)).json()).id).toBe(created.id);
  expect((await post(paymentPath, { ...input, amount: 301 }, key)).status).toBe(409);
  expect(await (await post(resolvePath, { kind: "payment", orderId: 1, key }, "placeholder-key-123456")).json()).toEqual({ state: "committed", orderId: 1, paymentId: created.id });
  expect((await (await get("/branches/1/orders/1")).json())).toMatchObject({ status: "processing", customerName: "Fixture", paymentAmount: 800 });
  expect((await (await get("/branches/1/orders/1/receipt")).json())).toMatchObject({ totalAmount: 1000, paid: 300, balance: 500, payments: [{ amount: 300, method: "Cash" }] });
  expect((await db.select().from(payment)).length).toBe(1);
  expect(await db.select().from(message)).toEqual([]);
  const late = "late-payment-fence-key-1";
  expect(await (await post(resolvePath, { kind: "payment", orderId: 1, key: late }, "placeholder-key-123456")).json()).toEqual({ state: "not_committed" });
  expect((await post(paymentPath, { amount: 100, paymentMethod: "Cash" }, late)).status).toBe(409);
});

it("keeps packing and inspection gates, prevents unpaid collection and records transitions once", async () => {
  expect((await post(statusPath, { status: "completed" }, "untracked-status-key-12")).status).toBe(409);
  const [unit] = await db.insert(trackedUnits).values({ laundryItemId: 1, kind: "garment", coveredQuantity: 1, state: "packed" }).returning();
  expect((await post(statusPath, { status: "completed" }, "unchecked-status-key-12")).status).toBe(409);
  await db.insert(qualityEvents).values({ unitId: unit.id, kind: "pass", recordedBy: 1 });
  const [exception] = await db.insert(unitScans).values({ expectedOrderId: 1, checkpoint: "packing", result: "unknown_label", scannedBy: 1 }).returning();
  expect((await post(statusPath, { status: "completed" }, "exception-status-key-12")).status).toBe(409);
  await db.insert(scanResolutions).values({ scanId: exception.id, reason: "Resolved", resolvedBy: 1 });
  const [machine] = await db.insert(machines).values({ ownerId: 1, branchId: 1, name: "Fixture machine", programme: "wash", capacityGrams: 1000 }).returning();
  const [load] = await db.insert(machineLoads).values({ ownerId: 1, branchId: 1, machineId: machine.id, programme: "wash", durationMinutes: 10 }).returning();
  await db.insert(machineLoadUnits).values({ loadId: load.id, unitId: unit.id, weightGrams: 100 });
  expect((await post(statusPath, { status: "completed" }, "active-load-status-key-1")).status).toBe(409);
  await db.update(machineLoads).set({ completedAt: new Date() }).where(eq(machineLoads.id, load.id));
  const spy = vi.spyOn(db.$client, "transaction");
  try {
    expect(await (await get("/branches/1/orders/1/readiness")).json()).toEqual({ tracked: true, ready: true });
    expect(spy).toHaveBeenCalledWith("read");
  } finally { spy.mockRestore(); }
  const readyKey = "ready-status-test-key-12";
  expect((await post(statusPath, { status: "completed" }, readyKey)).status).toBe(200);
  expect((await post(statusPath, { status: "completed" }, readyKey)).status).toBe(200);
  expect(await (await post(resolvePath, { kind: "order_status", orderId: 1, key: readyKey }, "placeholder-key-123456")).json()).toEqual({ state: "committed", orderId: 1 });
  expect((await post(statusPath, { status: "collected" }, "unpaid-collect-key-123")).status).toBe(409);
  expect((await post(paymentPath, { amount: 500, paymentMethod: "M-Pesa" }, "final-payment-test-key-1")).status).toBe(201);
  expect((await post(statusPath, { status: "collected" }, "collected-status-key-12")).status).toBe(200);
  expect((await post(paymentPath, { amount: 1, paymentMethod: "Cash" }, "after-collect-key-12345")).status).toBe(409);
  expect((await (await get("/branches/1/orders/1/receipt")).json())).toMatchObject({ status: "collected", paid: 800, balance: 0, payments: [{ amount: 300, method: "Cash" }, { amount: 500, method: "M-Pesa" }] });
  expect(await db.select().from(message)).toEqual([]);
});

it("reports by Nairobi order-creation dates and excludes other branches", async () => {
  const report = await (await get("/branches/1/reports/orders?from=2026-01-02&to=2026-01-02")).json();
  expect(report).toMatchObject({ from: "2026-01-02", to: "2026-01-02", timezone: "Africa/Nairobi", basis: "order_created", count: 1, totalAmount: 1000, paymentAmount: 800, paid: 800, balance: 0 });
  expect((await (await get("/branches/2/reports/orders")).json()).count).toBe(1);
  expect((await get("/branches/1/reports/orders?from=2026-02-30")).status).toBe(400);
  expect((await get("/branches/1/reports/orders", 2)).status).toBe(404);
});

it("does not overpay when two different payment requests compete", async () => {
  await db.insert(order).values({ id: 4, branchId: 1, customerName: "Concurrent", customerPhone: "254700000003", totalAmount: 100, paymentAmount: 100, status: "created", orderNumber: "LND444444", createdAt: new Date("2025-01-01T00:00:00Z") });
  const path = "/branches/1/orders/4/payments";
  const responses = await Promise.all([post(path, { amount: 80, paymentMethod: "Cash" }, "concurrent-payment-key-1"), post(path, { amount: 80, paymentMethod: "Cash" }, "concurrent-payment-key-2")]);
  expect(responses.map(response => response.status).sort()).toEqual([201, 409]);
  const saved = await db.select({ amount: payment.amount }).from(payment).where(eq(payment.orderId, 4));
  expect(saved).toEqual([{ amount: 80 }]);
});

it("finishes recovery without revealing a missing target", async () => {
  const missingId = 99999;
  const absentKey = "missing-payment-fence-key";
  expect(await (await post(resolvePath, { kind: "payment", orderId: missingId, key: absentKey }, "placeholder-key-123456")).json()).toEqual({ state: "not_committed" });
  const committedKey = "missing-payment-saved-key";
  await db.insert(idempotency).values({ id: scopedOperationId(1, `branch:1:order:${missingId}:payment`, committedKey), requestHash: "fixture-committed", resourceId: 1 });
  expect(await (await post(resolvePath, { kind: "payment", orderId: missingId, key: committedKey }, "placeholder-key-123456")).json()).toEqual({ state: "committed_unavailable" });
});

it("allows collection of a zero-payable order after its unit passes the safeguards", async () => {
  await db.insert(order).values({ id: 5, branchId: 1, customerName: "Zero", customerPhone: "254700000004", totalAmount: 100, paymentAmount: 0, status: "created", orderNumber: "LND555555", createdAt: new Date("2025-01-01T00:00:00Z") });
  const [item] = await db.insert(laundryItem).values({ orderId: 5, laundryCategoryId: 1, quantity: 1, serviceName: "Wash", serviceUnit: "piece", unitPrice: 100 }).returning();
  const [unit] = await db.insert(trackedUnits).values({ laundryItemId: item.id, kind: "garment", coveredQuantity: 1, state: "packed" }).returning();
  await db.insert(qualityEvents).values({ unitId: unit.id, kind: "pass", recordedBy: 1 });
  expect((await post("/branches/1/orders/5/status", { status: "completed" }, "zero-ready-status-key-1")).status).toBe(200);
  expect((await post("/branches/1/orders/5/status", { status: "collected" }, "zero-collected-status-key")).status).toBe(200);
  expect((await post("/branches/1/orders/5/payments", { amount: 1, paymentMethod: "Cash" }, "zero-payable-payment-key")).status).toBe(409);
});

it("returns controlled errors for invalid legacy money and unsafe sums", async () => {
  await db.update(order).set({ paymentAmount: -1, status: "completed", ownerId: 1 }).where(eq(order.id, 3));
  expect((await get("/branches/1/orders/3/receipt")).status).toBe(409);
  expect((await get("/branches/1/orders/3")).status).toBe(409);
  expect((await get("/branches/1/reports/orders")).status).toBe(409);
  expect((await post("/branches/1/orders/3/status", { status: "collected" }, "negative-collect-key-123")).status).toBe(409);
  await db.update(order).set({ paymentAmount: Number.MAX_SAFE_INTEGER }).where(eq(order.id, 3));
  await db.insert(payment).values([{ orderId: 3, paymentMethod: "Cash", amount: Number.MAX_SAFE_INTEGER }, { orderId: 3, paymentMethod: "Cash", amount: 1 }]);
  expect((await get("/branches/1/orders/3/receipt")).status).toBe(409);
  expect((await get("/branches/1/reports/orders")).status).toBe(409);
  expect((await post("/branches/1/orders/3/payments", { amount: 1, paymentMethod: "Cash" }, "unsafe-payment-test-key-1")).status).toBe(409);
  expect((await post("/branches/1/orders/3/status", { status: "collected" }, "unsafe-collect-test-key-1")).status).toBe(409);
});

it("denies reports and recovery immediately after branch access is revoked", async () => {
  await db.update(branchMemberships).set({ active: false }).where(and(eq(branchMemberships.userId, 1), eq(branchMemberships.branchId, 1)));
  expect((await get("/branches/1/reports/orders")).status).toBe(404);
  expect((await post(resolvePath, { kind: "payment", orderId: 1, key: "partial-payment-key-123" }, "placeholder-key-123456")).status).toBe(404);
});

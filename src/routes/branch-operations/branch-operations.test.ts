import { execSync } from "node:child_process";
import { rmSync } from "node:fs";
import { and, eq } from "drizzle-orm";
import { sign } from "hono/jwt";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import app from "@/app";
import db from "@/db";
import { adminAudit, users } from "@/db/schema/auth";
import { customerTracking } from "@/db/schema/customer-tracking";
import { branchCustomers, branchCustomerOrders } from "@/db/schema/branch-customer-records";
import { laundryCategories } from "@/db/schema/laundry-categories";
import { laundryItem, message, order, payment } from "@/db/schema/order";
import { branchMemberships, branches, organisations } from "@/db/schema/tenancy";
import env from "@/env";
import { branchAccessStillAllowed, resolveBranchAccess } from "@/lib/branch-access";
import createApp from "@/lib/create-app";
import { authMiddleware } from "@/middlewares/auth";
import branchOperations from "./branch-operations.index";

// Set the database before importing the app. Never inherit a caller's URL or
// reuse the working directory's test.db, even when the test run fails.
const fixture = await vi.hoisted(async () => {
  const { mkdtempSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { pathToFileURL } = await import("node:url");
  const directory = mkdtempSync(join(tmpdir(), "fua-branch-test-"));
  const url = pathToFileURL(join(directory, "test.db")).href;
  const previousUrl = process.env.DATABASE_URL;
  process.env.DATABASE_URL = url;
  return { directory, url, previousUrl };
});
const harness = createApp();
harness.use("*", authMiddleware);
harness.route("/", branchOperations);
const missingAuth = createApp().route("/", branchOperations);
const tokens: Record<number, string> = {};
let branchOrderId = 0;
const get = (path: string, userId: number) => harness.request(path, { headers: { Authorization: `Bearer ${tokens[userId]}` } });
const mutate = (path: string, userId: number, method: string, key: string, body?: unknown) => harness.request(path, { method, headers: { Authorization: `Bearer ${tokens[userId]}`, "Content-Type": "application/json", "Idempotency-Key": key }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });

beforeAll(async () => {
  if (env.DATABASE_URL !== fixture.url) throw new Error("Branch isolation tests require their own disposable database.");
  execSync("bun run src/db/migrate.ts", { stdio: "ignore" });
  await db.insert(users).values([
    { id: 1, name: "Owner", email: "read-owner@example.test", password: "unused" },
    { id: 2, name: "Manager", email: "read-manager@example.test", password: "unused" },
    { id: 3, name: "Admin", email: "read-admin@example.test", password: "unused", role: "admin" },
    { id: 4, name: "Cashier", email: "read-cashier@example.test", password: "unused" },
  ]);
  for (const id of [1, 2, 3, 4]) tokens[id] = await sign({ id, version: 0, exp: Math.floor(Date.now() / 1000) + 3600 }, env.AUTH_SECRET);
  await db.insert(organisations).values([{ id: 1, name: "First" }, { id: 2, name: "Second" }]);
  await db.insert(branches).values([{ id: 1, organisationId: 1, name: "Main" }, { id: 2, organisationId: 1, name: "East" }, { id: 3, organisationId: 2, name: "Main" }]);
  await db.insert(branchMemberships).values([
    { userId: 1, branchId: 1, role: "owner" }, { userId: 1, branchId: 2, role: "owner" },
    { userId: 2, branchId: 1, role: "manager" }, { userId: 4, branchId: 1, role: "cashier" },
  ]);
  await db.insert(laundryCategories).values([
    { id: 1, ownerId: 1, branchId: 1, name: "Main service", unit: "piece", unitPrice: 100 },
    { id: 2, ownerId: 2, branchId: 1, name: "Colleague service", unit: "piece", unitPrice: 200 },
    { id: 3, ownerId: 1, branchId: 2, name: "East service", unit: "piece", unitPrice: 300 },
    { id: 4, ownerId: 3, branchId: 3, name: "Other service", unit: "piece", unitPrice: 400 },
    { id: 5, ownerId: 1, name: "Unmapped service", unit: "piece", unitPrice: 500 },
  ]);
  await db.insert(order).values([
    { id: 1, ownerId: 1, branchId: 1, customerName: "Private name", customerPhone: "254700000001", totalAmount: 100, paymentAmount: 100, orderNumber: "MAIN-1" },
    { id: 2, ownerId: 2, branchId: 1, customerName: "Colleague", customerPhone: "254700000002", totalAmount: 200, paymentAmount: 200, orderNumber: "MAIN-2" },
    { id: 3, ownerId: 1, branchId: 2, customerName: "Sibling", customerPhone: "254700000003", totalAmount: 300, paymentAmount: 300, orderNumber: "EAST-1" },
    { id: 4, ownerId: 3, branchId: 3, customerName: "Other", customerPhone: "254700000004", totalAmount: 400, paymentAmount: 400, orderNumber: "OTHER-1" },
    { id: 5, ownerId: 1, customerName: "Unmapped", customerPhone: "254700000005", totalAmount: 500, paymentAmount: 500, orderNumber: "LEGACY-1" },
  ]);
});
afterAll(() => {
  db.$client.close();
  rmSync(fixture.directory, { recursive: true, force: true });
  if (fixture.previousUrl === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = fixture.previousUrl;
});


it("issues one immutable invoice and enforces branch access", async () => {
  const path = "/branches/1/orders/1/invoice";
  expect((await mutate(path, 1, "POST", "invoice-create-key-123")).status).toBe(409);
  await db.insert(laundryItem).values({ orderId: 1, laundryCategoryId: 1, quantity: 2, serviceName: "Original", serviceUnit: "piece", unitPrice: 50 });
  await db.update(laundryItem).set({ unitPrice: Number.MAX_SAFE_INTEGER }).where(eq(laundryItem.orderId, 1));
  expect((await mutate(path, 1, "POST", "invoice-overflow-key-123")).status).toBe(409);
  await db.update(laundryItem).set({ unitPrice: 49 }).where(eq(laundryItem.orderId, 1));
  expect((await mutate(path, 1, "POST", "invoice-mismatch-key-123")).status).toBe(409);
  await db.update(laundryItem).set({ unitPrice: 50 }).where(eq(laundryItem.orderId, 1));
  const first = await mutate(path, 1, "POST", "invoice-create-key-123");
  expect(first.status).toBe(200);
  const issued = await first.json();
  expect(issued.snapshot.lines[0].serviceName).toBe("Original");
  expect(issued.snapshot.currency).toBe("KES");
  await db.update(laundryItem).set({ serviceName: "Changed" }).where(eq(laundryItem.orderId, 1));
  await db.update(organisations).set({ currency: "USD" }).where(eq(organisations.id, 1));
  const retry = await (await mutate(path, 1, "POST", "invoice-retry-key-123")).json();
  expect(retry).toEqual(issued);
  await db.update(organisations).set({ currency: "KES" }).where(eq(organisations.id, 1));
  expect((await get("/branches/2/orders/1/invoice", 1)).status).toBe(404);
  await db.update(branchMemberships).set({ active: false }).where(and(eq(branchMemberships.userId, 2), eq(branchMemberships.branchId, 1)));
  expect((await get(path, 2)).status).toBe(404);
  expect((await mutate(path, 2, "POST", "invoice-revoked-key-123")).status).toBe(404);
  await db.update(branchMemberships).set({ active: true }).where(and(eq(branchMemberships.userId, 2), eq(branchMemberships.branchId, 1)));
  await db.delete(laundryItem).where(eq(laundryItem.orderId, 1));
});

it("keeps branch reads absent from the application and requires authentication in isolation", async () => {
  expect((await app.request("/branches/1/orders", { headers: { Authorization: `Bearer ${tokens[1]}` } })).status).toBe(404);
  expect((await missingAuth.request("/branches/1/orders")).status).toBe(401);
  expect((await harness.request("/branches/1/orders")).status).toBe(401);
});

it("returns only branch-assigned records for authorized colleagues without private order fields", async () => {
  for (const userId of [1, 2]) {
    const response = await get("/branches/1/orders", userId);
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    const body = await response.json();
    expect(body.items.map((item: any) => item.id)).toEqual([2, 1]);
    expect(body.nextBefore).toBeNull();
    expect(body.items[0]).not.toHaveProperty("customerPhone");
    expect(body.items[0]).not.toHaveProperty("customerName");
    expect(body.items[0]).not.toHaveProperty("trackingToken");
    expect((await (await get("/branches/1/services", userId)).json()).items.map((item: any) => item.id)).toEqual([2, 1]);
  }
  expect((await (await get("/branches/2/orders", 1)).json()).items.map((item: any) => item.id)).toEqual([3]);
  expect((await get("/branches/1/orders/3", 1)).status).toBe(404);
  expect((await get("/branches/1/orders/4", 1)).status).toBe(404);
  expect((await get("/branches/1/orders/5", 1)).status).toBe(404);
  expect((await get("/branches/2/orders", 2)).status).toBe(404);
  expect((await get("/branches/3/orders", 1)).status).toBe(404);
  expect((await get("/branches/1/orders", 3)).status).toBe(404);
  expect((await get("/branches/1/orders", 4)).status).toBe(200);
  expect((await get("/branches/01/orders", 1)).status).toBe(404);
  expect((await get("/branches/1/orders?before=0", 1)).status).toBe(400);
  expect((await (await get("/branches/1/orders?before=2", 1)).json()).items.map((item: any) => item.id)).toEqual([1]);
  const [legacy] = await db.select({ token: order.trackingToken }).from(order).where(eq(order.id, 5));
  expect((await app.request("/public/order", { headers: { "x-tracking-token": legacy.token } })).status).toBe(200);
});

it("scopes service changes and uniqueness to the branch and makes retries safe", async () => {
  const path = "/branches/1/services";
  const input = { name: "Ironing", unit: "piece", unitPrice: 90 };
  const key = "create-ironing-key-1234";
  const first = await mutate(path, 2, "POST", key, input);
  expect(first.status).toBe(201);
  const created = await first.json();
  expect((await (await mutate(path, 2, "POST", key, input)).json()).id).toBe(created.id);
  expect(await (await mutate("/branches/1/operations/resolve", 2, "POST", "unused-placeholder-key", { kind: "service_create", key })).json()).toEqual({ state: "committed", serviceId: created.id });
  const fencedKey = "service-create-fence-key-1";
  expect(await (await mutate("/branches/1/operations/resolve", 2, "POST", "unused-placeholder-key", { kind: "service_create", key: fencedKey })).json()).toEqual({ state: "not_committed" });
  expect((await mutate(path, 2, "POST", fencedKey, { ...input, name: "Fenced" })).status).toBe(409);
  expect((await mutate(path, 2, "POST", key, { ...input, unitPrice: 91 })).status).toBe(409);
  expect((await mutate(path, 1, "POST", "duplicate-service-key-123", { ...input, name: " ironing " })).status).toBe(409);
  expect((await mutate("/branches/2/services", 1, "POST", "other-branch-key-12345", input)).status).toBe(201);
  expect((await mutate(path, 4, "POST", "cashier-service-key-123", input)).status).toBe(404);
  expect((await mutate(path, 1, "POST", "spoofed-service-key-123", { ...input, branchId: 2 })).status).toBe(422);
  expect((await mutate(`/branches/2/services/${created.id}`, 1, "PATCH", "foreign-update-key-123", { unitPrice: 50 })).status).toBe(404);
  const updatePath = `${path}/${created.id}`;
  expect((await (await mutate(updatePath, 1, "PATCH", "update-service-key-123", { unitPrice: 110 })).json()).unitPrice).toBe(110);
  expect((await mutate(updatePath, 1, "DELETE", "disable-service-key-12")).status).toBe(200);
  expect((await (await mutate(updatePath, 1, "DELETE", "disable-service-key-12")).json()).active).toBe(false);
  expect((await mutate(path, 1, "POST", "replace-service-key-123", input)).status).toBe(201);
});

it("creates branch orders with verified service snapshots and a negotiated amount", async () => {
  const path = "/branches/1/orders";
  const key = "branch-order-create-key-1";
  const input = { customerName: "Example customer", customerPhone: "0700000000", paymentAmount: 150, laundryItems: [{ laundryCategoryId: 1, quantity: 2, expectedUnitPrice: 100 }, { laundryCategoryId: 2, quantity: 1, expectedUnitPrice: 200 }] };
  const response = await mutate(path, 2, "POST", key, input);
  expect(response.status).toBe(201);
  const created = await response.json();
  branchOrderId = created.id;
  expect(created).toMatchObject({ totalAmount: 400, paymentAmount: 150, status: "created" });
  expect(created).not.toHaveProperty("trackingToken");
  const [stored] = await db.select().from(order).where(eq(order.id, created.id));
  expect(stored).toMatchObject({ ownerId: null, branchId: 1, customerPhone: "254700000000" });
  const [item] = await db.select().from(laundryItem).where(eq(laundryItem.orderId, stored.id));
  expect(item).toMatchObject({ serviceName: "Main service", serviceUnit: "piece", unitPrice: 100, quantity: 2 });
  const [settings] = await db.select().from(customerTracking).where(eq(customerTracking.orderId, stored.id));
  expect(settings).toMatchObject({ linkActive: false, notificationsEnabled: false });
  expect(await db.select().from(message).where(eq(message.orderId, stored.id))).toEqual([]);
  expect((await app.request("/public/order", { headers: { "x-tracking-token": stored.trackingToken } })).status).toBe(404);
  await db.delete(customerTracking).where(eq(customerTracking.orderId, stored.id));
  expect((await app.request("/public/order", { headers: { "x-tracking-token": stored.trackingToken } })).status).toBe(404);
  expect((await app.request(`/orders/${stored.orderNumber}`, { headers: { Authorization: `Bearer ${tokens[2]}` } })).status).toBe(404);
  expect(await (await mutate("/branches/1/operations/resolve", 2, "POST", "unused-placeholder-key", { key })).json()).toEqual({ state: "committed", orderId: stored.id, orderNumber: stored.orderNumber });
  await db.update(laundryCategories).set({ unitPrice: 110 }).where(eq(laundryCategories.id, 1));
  expect((await (await mutate(path, 2, "POST", key, input)).json()).id).toBe(stored.id);
  expect((await mutate(path, 2, "POST", key, { ...input, paymentAmount: 151 })).status).toBe(409);
  expect((await mutate(path, 2, "POST", "stale-order-price-key-12", input)).status).toBe(409);
  await db.update(laundryCategories).set({ name: "Renamed service", active: false }).where(eq(laundryCategories.id, 1));
  const receipt = await (await get(`/branches/1/orders/${stored.id}/receipt`, 1)).json();
  expect(receipt).toMatchObject({ businessName: "First", branchName: "Main", currency: "KES", timezone: "Africa/Nairobi", totalAmount: 400, paymentAmount: 150, paid: 0, balance: 150, items: [{ serviceName: "Main service", serviceUnit: "piece", unitPrice: 100, quantity: 2 }, { serviceName: "Colleague service", serviceUnit: "piece", unitPrice: 200, quantity: 1 }] });
  expect(receipt).not.toHaveProperty("customerPhone");
  expect(receipt).not.toHaveProperty("trackingToken");
  expect((await get(`/branches/2/orders/${stored.id}/receipt`, 1)).status).toBe(404);
  await db.update(laundryCategories).set({ unitPrice: 100, name: "Main service", active: true }).where(eq(laundryCategories.id, 1));
});

it("rejects foreign, unassigned and unsafe order inputs without partial records", async () => {
  const path = "/branches/1/orders";
  const input = { customerName: "Customer", customerPhone: "0700000000", paymentAmount: 90, laundryItems: [{ laundryCategoryId: 3, quantity: 1, expectedUnitPrice: 300 }] };
  const count = (await db.select().from(order)).length;
  expect((await mutate(path, 1, "POST", "foreign-order-service-key", input)).status).toBe(400);
  expect((await mutate(path, 1, "POST", "unmapped-service-key-123", { ...input, laundryItems: [{ laundryCategoryId: 5, quantity: 1, expectedUnitPrice: 500 }] })).status).toBe(400);
  expect((await mutate(path, 1, "POST", "fake-order-branch-key-123", { ...input, branchId: 2 })).status).toBe(422);
  expect((await mutate(path, 1, "POST", "order-with-images-key-123", { ...input, images: [] })).status).toBe(422);
  expect((await mutate(path, 4, "POST", "cashier-order-create-key", input)).status).toBe(400);
  expect((await db.select().from(order)).length).toBe(count);
});

it("fences a delayed branch order when its earlier attempt is resolved", async () => {
  let release!: () => void;
  let entered!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const reached = new Promise<void>(resolve => { entered = resolve; });
  const original = db.transaction.bind(db);
  const spy = vi.spyOn(db, "transaction");
  spy.mockImplementationOnce((async (...args: Parameters<typeof db.transaction>) => { entered(); await gate; return original(...args); }) as typeof db.transaction);
  const input = { customerName: "Delayed", customerPhone: "0700000000", paymentAmount: 100, laundryItems: [{ laundryCategoryId: 1, quantity: 1, expectedUnitPrice: 100 }] };
  const key = "delayed-branch-order-key-1";
  const count = (await db.select().from(order)).length;
  try {
    const delayed = mutate("/branches/1/orders", 1, "POST", key, input);
    await reached;
    const result = await mutate("/branches/1/operations/resolve", 1, "POST", "unused-placeholder-key", { key });
    expect(await result.json()).toEqual({ state: "not_committed" });
    release();
    expect((await delayed).status).toBe(409);
    expect((await db.select().from(order)).length).toBe(count);
  } finally { release(); spy.mockRestore(); }
});

it("keeps branch business records out of legacy platform administrator views", async () => {
  await db.insert(payment).values([{ orderId: 1, paymentMethod: "cash", amount: 999 }, { orderId: 5, paymentMethod: "cash", amount: 50 }]);
  await db.insert(customerTracking).values({ orderId: 5, notificationsEnabled: true });
  await db.insert(laundryItem).values({ orderId: 5, laundryCategoryId: 1, quantity: 1, serviceName: "Historic service", serviceUnit: "piece", unitPrice: 30 });
  await db.insert(laundryItem).values({ orderId: 1, laundryCategoryId: 1, quantity: 1 });
  const [branchMessage, legacyMessage] = await db.insert(message).values([
    { orderId: 1, status: "failed", recipient: "254700000001", templateName: "order_completed", payload: JSON.stringify({ kind: "text", text: "Ready for pickup" }) },
    { orderId: 5, status: "failed", recipient: "254700000005", templateName: "order_completed", payload: JSON.stringify({ kind: "text", text: "Ready for pickup" }) },
  ]).returning();
  await db.insert(adminAudit).values([
    { actorId: 1, action: "service.created", target: "service:1", details: "branch private service" },
    { actorId: 1, action: "service.created", target: "service:5", details: "legacy service" },
    { actorId: 1, action: "unknown", target: "other:1", details: "unknown scope" },
  ]);
  const call = (path: string, options: RequestInit = {}) => app.request(path, { ...options, headers: { Authorization: `Bearer ${tokens[3]}`, "Content-Type": "application/json" } });
  const orders = await (await call("/admin/orders")).json();
  expect(orders.count).toBe(1);
  expect(orders.orders.map((item: any) => item.id)).toEqual([5]);
  expect((await call("/admin/orders/1")).status).toBe(404);
  const detail = await (await call("/admin/orders/5")).json();
  expect(detail.laundryItems[0]).toMatchObject({ serviceName: "Historic service", unitPrice: 30, laundryCategory: null });
  expect(await (await call("/admin/dashboard")).json()).toMatchObject({ count: 1, paid: 50, balance: 450, messagesNeedingReview: 1, statuses: [{ status: "pending", count: 1 }] });
  expect(await (await call("/admin/report")).json()).toMatchObject({ count: 1, paid: 50, balance: 450 });
  const historicReceipt = await (await get("/branches/1/orders/1/receipt", 1)).json();
  expect(historicReceipt).toMatchObject({ paid: 999, balance: 0, items: [{ serviceName: null, serviceUnit: null, unitPrice: null }] });
  expect((await (await call("/admin/customers")).json()).map((row: any) => row.phone)).toEqual(["254700000005"]);
  const notices = await (await call("/admin/messages")).json();
  expect(notices.map((row: any) => row.id)).toEqual([legacyMessage.id]);
  expect((await call(`/admin/messages/${branchMessage.id}/retry`, { method: "POST" })).status).toBe(409);
  expect((await call(`/admin/messages/${legacyMessage.id}/retry`, { method: "POST" })).status).toBe(200);
  expect((await (await call("/admin/services?ownerId=1")).json()).map((row: any) => row.id)).toEqual([5]);
  expect((await call("/admin/services/1", { method: "PATCH", body: JSON.stringify({ name: "Not allowed" }) })).status).toBe(404);
  const audit = await (await call("/admin/audit")).json();
  expect(audit.some((row: any) => row.details === "legacy service")).toBe(true);
  expect(audit.some((row: any) => row.details === "branch private service" || row.details === "unknown scope" || row.action.startsWith("branch_"))).toBe(false);
});

it("rechecks membership and session state inside the data query", async () => {
  const access = await resolveBranchAccess({ id: 2, version: 0 }, 1, "orders:status");
  const read = () => db.select({ id: order.id }).from(order).where(and(eq(order.branchId, 1), branchAccessStillAllowed(access)));
  expect((await read()).length).toBeGreaterThanOrEqual(2);
  await db.update(branchMemberships).set({ active: false }).where(and(eq(branchMemberships.userId, 2), eq(branchMemberships.branchId, 1)));
  expect(await read()).toEqual([]);
  expect((await get("/branches/1/orders", 2)).status).toBe(404);
  expect((await get(`/branches/1/orders/${branchOrderId}/receipt`, 2)).status).toBe(404);
  expect((await mutate("/branches/1/services", 2, "POST", "revoked-create-key-123", { name: "Blocked", unit: "piece", unitPrice: 1 })).status).toBe(404);
  expect(await db.select({ id: laundryCategories.id }).from(laundryCategories).where(eq(laundryCategories.name, "Blocked"))).toEqual([]);
  await db.update(branchMemberships).set({ active: true, role: "processor" }).where(and(eq(branchMemberships.userId, 2), eq(branchMemberships.branchId, 1)));
  expect(await read()).toEqual([]);
  await db.update(branchMemberships).set({ role: "manager" }).where(and(eq(branchMemberships.userId, 2), eq(branchMemberships.branchId, 1)));
  await db.update(users).set({ tokenVersion: 1 }).where(eq(users.id, 2));
  expect(await read()).toEqual([]);
  expect((await get("/branches/1/orders", 2)).status).toBe(401);
  await db.update(users).set({ tokenVersion: 0 }).where(eq(users.id, 2));
  await db.update(branches).set({ active: false }).where(eq(branches.id, 1));
  expect(await read()).toEqual([]);
  await db.update(branches).set({ active: true }).where(eq(branches.id, 1));
  await db.update(organisations).set({ active: false }).where(eq(organisations.id, 1));
  expect(await read()).toEqual([]);
  expect((await get("/branches/1/orders", 2)).status).toBe(404);
});

it("atomically links selected customers during order creation and recovers retries", async () => {
  await db.update(organisations).set({active:true}).where(eq(organisations.id,1));
  await db.update(laundryCategories).set({active:true}).where(eq(laundryCategories.id,1));
  const [customer] = await db.insert(branchCustomers).values({branchId:1,name:"Selected",phone:"254700000123"}).returning();
  const [foreign] = await db.insert(branchCustomers).values({branchId:2,name:"Foreign",phone:"254700000124"}).returning();
  const input = {customerId:customer.id,customerName:customer.name,customerPhone:customer.phone,paymentAmount:100,laundryItems:[{laundryCategoryId:1,quantity:1,expectedUnitPrice:100}]};
  const key = "atomic-customer-order-key-1";
  expect((await mutate('/branches/1/orders',4,'POST','cashier-customer-order-1',input)).status).toBe(404);
  expect((await mutate('/branches/1/orders',1,'POST','foreign-customer-order-1',{...input,customerId:foreign.id})).status).toBe(404);
  expect((await mutate('/branches/1/orders',1,'POST','stale-customer-order-123',{...input,customerName:'Old'})).status).toBe(409);
  const created = await mutate('/branches/1/orders',1,'POST',key,input);
  expect(created.status).toBe(201);
  const saved = await created.json();
  expect((await (await mutate('/branches/1/orders',1,'POST',key,input)).json()).id).toBe(saved.id);
  expect(await (await mutate('/branches/1/operations/resolve',2,'POST','placeholder-recovery-key',{kind:'order',key})).json()).toEqual({state:'not_committed'});
  expect(await (await mutate('/branches/1/operations/resolve',1,'POST','placeholder-recovery-key',{kind:'order',key})).json()).toMatchObject({state:'committed',orderId:saved.id});
  expect((await mutate('/branches/1/orders',1,'POST',key,{...input,customerId:foreign.id})).status).toBe(409);
  expect((await db.select().from(branchCustomerOrders).where(eq(branchCustomerOrders.orderId,saved.id)))).toMatchObject([{customerId:customer.id,branchId:1}]);
  await db.update(branchMemberships).set({active:false}).where(and(eq(branchMemberships.userId,1),eq(branchMemberships.branchId,1)));
  expect((await mutate('/branches/1/orders',1,'POST',key,input)).status).toBe(404);
  await db.update(branchMemberships).set({active:true}).where(and(eq(branchMemberships.userId,1),eq(branchMemberships.branchId,1)));
});

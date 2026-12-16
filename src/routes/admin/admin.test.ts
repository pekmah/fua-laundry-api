import { execSync } from "node:child_process";
import { rmSync } from "node:fs";
import { hashSync, genSaltSync } from "bcrypt-ts";
import { sign } from "hono/jwt";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import app from "@/app";
import db from "@/db";
import { users } from "@/db/schema/auth";
import { message } from "@/db/schema/order";
import { customerTracking } from "@/db/schema/customer-tracking";
import env from "@/env";

describe("administrator permissions and catalog history", () => {
  let admin: string;
  let staff: string;
  let createdId: number;
  let createdToken: string;
  let serviceId: number;
  const token = (id: number) => sign({ id, email: "test@example.com", exp: Math.floor(Date.now() / 1000) + 600, version: 0 }, env.AUTH_SECRET);
  const request = (path: string, bearer: string, method = "GET", data?: unknown, key?: string) => app.request(path, { method, headers: { Authorization: `Bearer ${bearer}`, "Content-Type": "application/json", ...(key ? { "Idempotency-Key": key } : {}) }, ...(data === undefined ? {} : { body: JSON.stringify(data) }) });
  beforeAll(async () => {
    execSync("bun drizzle-kit push", { stdio: "ignore" });
    await db.insert(users).values([
      { id: 1, name: "Admin", email: "admin@example.com", password: hashSync("admin-password-long", genSaltSync(4)), role: "admin" },
      { id: 2, name: "Staff", email: "staff@example.com", password: hashSync("staff-password-long", genSaltSync(4)), role: "staff" },
    ]);
    admin = await token(1);
    staff = await token(2);
  });
  afterAll(() => rmSync("test.db", { force: true }));

  it("enforces admin permissions on new and legacy endpoints", async () => {
    expect((await request("/admin/users", staff)).status).toBe(403);
    const owned = await request("/laundry/categories", staff, "POST", { name: "Owner item", unit: "piece", unitPrice: 10 });
    expect(owned.status).toBe(200);
    expect((await request(`/laundry/categories/${(await owned.json()).id}`, staff, "DELETE")).status).toBe(204);
    expect((await request("/admin/users/1", admin, "PATCH", { active: false })).status).toBe(409);
    const response = await request("/admin/users", admin);
    const rows = await response.json();
    expect(response.status).toBe(200);
    expect(rows[0].password).toBeUndefined();
    expect(rows[0].tokenVersion).toBeUndefined();
  });
  it("requires a password change and immediately revokes the old session", async () => {
    const response = await request("/admin/users", admin, "POST", { name: "New Staff", email: "new@example.com", role: "staff", password: "temporary-password-123" });
    expect(response.status).toBe(201);
    createdId = (await response.json()).id;
    const login = await app.request("/auth/login", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email: "new@example.com", password: "temporary-password-123" }) });
    const result = await login.json();
    expect(result.user.mustChangePassword).toBe(true);
    createdToken = result.token;
    expect((await request("/orders", createdToken)).status).toBe(403);
    expect((await request("/account/change-password", createdToken, "POST", { currentPassword: "temporary-password-123", newPassword: "different-password-456" })).status).toBe(200);
    expect((await request("/orders", createdToken)).status).toBe(401);
    const changed = await app.request("/auth/login", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email: "new@example.com", password: "different-password-456" }) });
    createdToken = (await changed.json()).token;
    expect((await request("/orders", createdToken)).status).toBe(200);
    expect((await request(`/admin/users/${createdId}`, admin, "PATCH", { active: false })).status).toBe(200);
    expect((await request("/orders", createdToken)).status).toBe(401);
  });
  it("rejects stale or inactive services and preserves the price and name on orders", async () => {
    const service = await request("/admin/services", admin, "POST", { ownerId: 2, name: "Shirts", unit: "piece", unitPrice: 100 });
    expect(service.status).toBe(201);
    serviceId = (await service.json()).id;
    expect((await request("/admin/services", admin, "POST", { ownerId: 2, name: "  shirts  ", unit: "piece", unitPrice: 100 })).status).toBe(409);
    const payload = { customerName: "Test", customerPhone: "0700000000", customerNotifications: true, totalAmount: 200, paymentAmount: 180, laundryItems: [{ laundryCategoryId: serviceId, quantity: 2, expectedUnitPrice: 99 }], images: [] };
    expect((await request("/orders", staff, "POST", payload)).status).toBe(400);
    payload.laundryItems[0].expectedUnitPrice = 100;
    const created = await request("/orders", staff, "POST", payload, "test-order-key-123456");
    expect(created.status).toBe(201);
    const order = (await created.json()).data;
    const repeated = await request("/orders", staff, "POST", payload, "test-order-key-123456");
    expect((await repeated.json()).data.id).toBe(order.id);
    expect((await request("/orders", staff, "POST", { ...payload, paymentAmount: 100 }, "test-order-key-123456")).status).toBe(409);
    const paymentPath = `/orders/${order.orderNumber}/payment`;
    const firstPayment = await request(paymentPath, staff, "POST", { amount: 50, paymentMethod: "cash" }, "test-payment-key-123456");
    expect(firstPayment.status).toBe(200);
    const paymentId = (await firstPayment.json()).id;
    const repeatedPayment = await request(paymentPath, staff, "POST", { amount: 50, paymentMethod: "cash" }, "test-payment-key-123456");
    expect((await repeatedPayment.json()).id).toBe(paymentId);
    expect((await request(paymentPath, staff, "POST", { amount: 60, paymentMethod: "cash" }, "test-payment-key-123456")).status).toBe(409);
    expect((await request(`/admin/services/${serviceId}`, admin, "PATCH", { name: "New name", unitPrice: 200, active: false })).status).toBe(200);
    expect((await request("/orders", staff, "POST", payload, "test-order-key-123456")).status).toBe(201);
    const detail = await request(`/orders/${order.orderNumber}`, staff);
    const body = await detail.json();
    expect(body.laundryItems[0].laundryCategory.name).toBe("Shirts");
    expect(body.laundryItems[0].laundryCategory.unitPrice).toBe(100);
    expect((await request("/orders", staff, "POST", payload)).status).toBe(400);
    const active = await (await request("/laundry/categories", staff)).json();
    expect(active).toHaveLength(0);
    const report = await (await request("/admin/report", admin)).json();
    expect(report).toMatchObject({ count: 1, orderValue: 200, payable: 180, paid: 50, balance: 130 });
  });
  it("only permits retrying a definite failure once", async () => {
    const [entry] = await db.select().from(message);
    await db.update(message).set({ status: "unknown" }).where(eq(message.id, entry.id));
    expect((await request(`/admin/messages/${entry.id}/retry`, admin, "POST")).status).toBe(409);
    await db.update(message).set({ status: "failed" }).where(eq(message.id, entry.id));
    expect((await request(`/admin/messages/${entry.id}/retry`, staff, "POST")).status).toBe(403);
    expect((await request(`/admin/messages/${entry.id}/retry`, admin, "POST")).status).toBe(200);
    expect((await request(`/admin/messages/${entry.id}/retry`, admin, "POST")).status).toBe(409);
    await db.update(message).set({ status: "failed" }).where(eq(message.id, entry.id));
    await db.update(customerTracking).set({ notificationsEnabled: false }).where(eq(customerTracking.orderId, entry.orderId));
    expect((await request(`/admin/messages/${entry.id}/retry`, admin, "POST")).status).toBe(409);
  });
  it("retains an administrator when two administrators demote each other concurrently", async () => {
    const [created] = await db.insert(users).values({ name: "Second Admin", email: "admin2@example.com", password: "not-used", role: "admin" }).returning();
    const second = await token(created.id);
    const results = await Promise.allSettled([request(`/admin/users/${created.id}`, admin, "PATCH", { role: "staff" }), request("/admin/users/1", second, "PATCH", { role: "staff" })]);
    expect(results.some(result => result.status === "fulfilled" && result.value.status === 200)).toBe(true);
    const admins = await db.select().from(users).where(eq(users.role, "admin"));
    expect(admins.filter(user => user.active).length).toBeGreaterThanOrEqual(1);
  });
});

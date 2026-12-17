import { execSync } from "node:child_process";
import { rmSync } from "node:fs";
import { sign } from "hono/jwt";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import app from "@/app";
import db from "@/db";
import { users } from "@/db/schema/auth";
import env from "@/env";

describe("account-specific laundry pricing", () => {
  let alice: string;
  let bob: string;
  let admin: string;
  const request = (path: string, token: string, method = "GET", body?: unknown) => app.request(path, { method, headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  beforeAll(async () => {
    execSync("bun drizzle-kit push", { stdio: "ignore" });
    await db.insert(users).values([
      { id: 1, name: "Alice", email: "alice@example.test", password: "unused" },
      { id: 2, name: "Bob", email: "bob@example.test", password: "unused" },
      { id: 3, name: "Admin", email: "admin@example.test", password: "unused", role: "admin" },
    ]);
    const token = (id: number) => sign({ id, email: "test@example.test", exp: Math.floor(Date.now() / 1000) + 3600 }, env.AUTH_SECRET);
    [alice, bob, admin] = await Promise.all([token(1), token(2), token(3)]);
  });
  afterAll(() => rmSync("test.db", { force: true }));

  it("isolates service names, prices and mutations, and preserves order snapshots", async () => {
    const first = await request("/laundry/categories", alice, "POST", { name: "Shirt", unit: "piece", unitPrice: 100 });
    const second = await request("/laundry/categories", bob, "POST", { name: "SHIRT", unit: "piece", unitPrice: 250 });
    expect(first.status).toBe(200); expect(second.status).toBe(200);
    const a = await first.json(), b = await second.json();
    expect(a.id).not.toBe(b.id);
    expect((await request("/laundry/categories", alice, "POST", { name: " shirt ", unit: "piece", unitPrice: 9 })).status).toBe(409);
    expect((await (await request("/laundry/categories", alice)).json()).map((v: any) => v.unitPrice)).toEqual([100]);
    expect((await (await request("/laundry/categories", bob)).json()).map((v: any) => v.unitPrice)).toEqual([250]);
    expect((await request(`/laundry/categories/${b.id}`, alice)).status).toBe(404);
    expect((await request(`/laundry/categories/${b.id}`, alice, "PATCH", { unitPrice: 1 })).status).toBe(404);
    expect((await request(`/laundry/categories/${b.id}`, alice, "DELETE")).status).toBe(404);
    const body = { customerName: "Synthetic", customerPhone: "0700000000", totalAmount: 250, paymentAmount: 250, laundryItems: [{ laundryCategoryId: b.id, quantity: 1, expectedUnitPrice: 250 }], images: [] };
    expect((await request("/orders", alice, "POST", body)).status).toBe(400);
    const created = await request("/orders", bob, "POST", body);
    expect(created.status).toBe(201);
    const order = (await created.json()).data;
    const aliceOrderResponse = await request("/orders", alice, "POST", { ...body, ownerId: 2, totalAmount: 100, paymentAmount: 100, laundryItems: [{ laundryCategoryId: a.id, quantity: 1, expectedUnitPrice: 100 }] });
    expect(aliceOrderResponse.status).toBe(201);
    const aliceOrder = (await aliceOrderResponse.json()).data;
    expect(aliceOrder.ownerId).toBe(1);
    expect((await (await request("/orders", alice)).json()).map((o: any) => o.id)).toEqual([aliceOrder.id]);
    expect((await (await request("/orders", bob)).json()).map((o: any) => o.id)).toEqual([order.id]);
    const report = await (await request("/orders/report", alice)).json();
    expect(report.meta.totalCount).toBe(1);
    expect(report.totalAmount).toBe(100);
    expect((await request(`/orders/${order.orderNumber}`, alice)).status).toBe(404);
    expect((await request(`/orders/${order.id}/laundry-items`, alice)).status).toBe(404);
    expect((await request(`/orders/${order.id}/payments`, alice)).status).toBe(404);
    expect((await request(`/orders/${order.orderNumber}/payment`, alice, "POST", { amount: 50, paymentMethod: "Cash" })).status).toBe(404);
    expect((await request(`/orders/${order.orderNumber}/status`, alice, "PUT", { status: "completed" })).status).toBe(404);
    expect((await request(`/orders/${order.id}/laundry-items`, bob)).status).toBe(200);
    expect((await request(`/orders/${order.orderNumber}/payment`, bob, "POST", { amount: 50, paymentMethod: "Cash" })).status).toBe(200);
    expect((await request(`/orders/${order.id}/payments`, bob)).status).toBe(200);
    const customers = await (await request("/admin/customers", admin)).json();
    expect(customers.filter((item: any) => item.phone === "254700000000").map((item: any) => item.ownerId).sort()).toEqual([1, 2]);
    expect((await (await request("/admin/orders?ownerId=1", admin)).json()).orders.map((item: any) => item.id)).toEqual([aliceOrder.id]);
    expect((await request(`/laundry/categories/${b.id}`, bob, "PATCH", { unitPrice: 300, name: "New shirt" })).status).toBe(200);
    const historical = await (await request(`/orders/${order.orderNumber}`, bob)).json();
    expect(historical.laundryItems[0].laundryCategory).toMatchObject({ name: "SHIRT", unitPrice: 250 });
    expect((await request("/orders", bob, "POST", body)).status).toBe(400);
    expect((await request(`/laundry/categories/${b.id}`, bob, "DELETE")).status).toBe(204);
    expect(await (await request("/laundry/categories", bob)).json()).toEqual([]);
    expect((await request("/laundry/categories", bob, "POST", { name: "New shirt", unit: "piece", unitPrice: 350 })).status).toBe(200);
    expect((await request(`/admin/services/${b.id}`, admin, "PATCH", { active: true })).status).toBe(409);
    expect((await (await request("/laundry/categories", alice)).json())[0].unitPrice).toBe(100);
    expect((await (await request("/admin/services?ownerId=2", admin)).json()).find((item: any) => item.id === b.id)).toMatchObject({ ownerId: 2, active: false });
    expect((await request("/admin/services?ownerId=2", alice)).status).toBe(403);
  });

  it("rejects order and service writes when the session changes after authentication", async () => {
    const service = await (await request("/laundry/categories", alice, "POST", { name: "Revocation fixture", unit: "piece", unitPrice: 100 })).json();
    const body = { customerName: "Synthetic", customerPhone: "0700000000", totalAmount: 100, paymentAmount: 100, laundryItems: [{ laundryCategoryId: service.id, quantity: 1 }], images: [], customerNotifications: false };
    const order = (await (await request("/orders", alice, "POST", body)).json()).data;
    const { Hono } = await import("hono");
    const { default: categories } = await import("./categories.index");
    const { default: orders } = await import("@/routes/laundry/orders/orders.index");
    const stale = new Hono();
    stale.use("*", async (c, next) => { c.set("user", { id: 1, version: 0 } as any); await next(); });
    stale.route("/", categories); stale.route("/", orders);
    const call = (path: string, method: string, data?: unknown) => stale.request(path, { method, headers: { "Content-Type": "application/json" }, ...(data === undefined ? {} : { body: JSON.stringify(data) }) });
    const counts = async () => Promise.all(["orders", "laundry_categories", "payments", "messages", "logs", "admin_audit", "idempotency_keys", "customer_tracking_settings", "customer_tracking_updates"].map(async table => (await db.$client.execute(`SELECT count(*) AS n FROM ${table}`)).rows[0].n));
    const before = await counts();
    try {
      for (const mutation of [{ tokenVersion: 1, active: true, mustChangePassword: false }, { tokenVersion: 0, active: false, mustChangePassword: false }, { tokenVersion: 0, active: true, mustChangePassword: true }]) {
      await db.update(users).set(mutation).where(eq(users.id, 1));
      expect((await call("/laundry/categories", "POST", { name: "Rejected", unit: "piece", unitPrice: 50 })).status).toBe(401);
      expect((await call("/laundry/categories", "POST", { name: "Revocation fixture", unit: "piece", unitPrice: 50 })).status).toBe(401);
      expect((await call(`/laundry/categories/${service.id}`, "PATCH", { unitPrice: 10 })).status).toBe(401);
      expect((await call(`/laundry/categories/${service.id}`, "DELETE")).status).toBe(401);
      expect((await call("/orders", "POST", body)).status).toBe(401);
      expect((await call(`/orders/${order.orderNumber}/payment`, "POST", { amount: 50, paymentMethod: "Cash" })).status).toBe(401);
      expect((await call(`/orders/${order.orderNumber}/status`, "PUT", { status: "completed" })).status).toBe(401);
      }
      expect(await counts()).toEqual(before);
      expect((await db.$client.execute({ sql: "SELECT active, unit_price FROM laundry_categories WHERE id = ?", args: [service.id] })).rows[0]).toMatchObject({ active: 1, unit_price: 100 });
      expect((await db.$client.execute({ sql: "SELECT status FROM orders WHERE id = ?", args: [order.id] })).rows[0].status).toBe(order.status);
    } finally {
      await db.update(users).set({ tokenVersion: 0, active: true, mustChangePassword: false }).where(eq(users.id, 1));
    }
  });
});

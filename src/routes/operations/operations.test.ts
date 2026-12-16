import { execSync } from "node:child_process";
import { rmSync } from "node:fs";
import { sign } from "hono/jwt";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import app from "@/app";
import db from "@/db";
import { users } from "@/db/schema/auth";
import { laundryCategories } from "@/db/schema/laundry-categories";
import { order, payment } from "@/db/schema/order";
import env from "@/env";

describe("durable operation recovery", () => {
  let token: string;
  let otherToken: string;
  const request = (path: string, body: unknown, key?: string, bearer = token) => app.request(path, { method: "POST", headers: { Authorization: `Bearer ${bearer}`, "Content-Type": "application/json", ...(key ? { "Idempotency-Key": key } : {}) }, body: JSON.stringify(body) });
  const payload = { customerName: "Synthetic customer", customerPhone: "0700000000", totalAmount: 1000, paymentAmount: 1000, laundryItems: [{ laundryCategoryId: 1, quantity: 1, expectedUnitPrice: 1000 }], images: [] };
  beforeAll(async () => {
    execSync("bun drizzle-kit push", { stdio: "ignore" });
    await db.insert(users).values([{ id: 1, name: "First", email: "first@example.test", password: "unused" }, { id: 2, name: "Second", email: "second@example.test", password: "unused" }]);
    await db.insert(laundryCategories).values({ id: 1, ownerId: 1, name: "Test", unit: "piece", unitPrice: 1000 });
    token = await sign({ id: 1, email: "first@example.test", exp: Math.floor(Date.now() / 1000) + 3600 }, env.AUTH_SECRET);
    otherToken = await sign({ id: 2, email: "second@example.test", exp: Math.floor(Date.now() / 1000) + 3600 }, env.AUTH_SECRET);
  });
  afterAll(() => { vi.restoreAllMocks(); rmSync("test.db", { force: true }); });

  it("requires authentication and validates the pending operation scope", async () => {
    expect((await app.request("/operations/resolve", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ kind: "order", key: "valid-key-1234567890" }) })).status).toBe(401);
    expect((await request("/operations/resolve", { kind: "order", key: "short" })).status).toBe(422);
    expect((await request("/operations/resolve", { kind: "payment", key: "valid-key-1234567890", orderNumber: "not-an-order" })).status).toBe(422);
  });

  it("fences a delayed order before reporting that it was not committed", async () => {
    let release!: () => void;
    let entered!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const reached = new Promise<void>(resolve => { entered = resolve; });
    const original = db.transaction.bind(db);
    const spy = vi.spyOn(db, "transaction");
    spy.mockImplementationOnce((async (...args: Parameters<typeof db.transaction>) => { entered(); await gate; return original(...args); }) as typeof db.transaction);
    const key = "delayed-order-test-key-123";
    try {
      const delayed = request("/orders", payload, key);
      await reached;
      const resolved = await request("/operations/resolve", { kind: "order", key });
      expect(await resolved.json()).toEqual({ state: "not_committed" });
      release();
      expect((await delayed).status).toBe(409);
      expect(await db.select().from(order)).toHaveLength(0);
      expect(await (await request("/operations/resolve", { kind: "order", key })).json()).toEqual({ state: "not_committed" });
    } finally { release(); spy.mockRestore(); }
  });

  it("finds a committed order after the response is lost", async () => {
    const key = "saved-order-test-key-12345";
    const response = await request("/orders", payload, key);
    expect(response.status).toBe(201);
    const created = (await response.json()).data;
    const recovered = await (await request("/operations/resolve", { kind: "order", key })).json();
    expect(recovered).toEqual({ state: "committed", orderId: created.id, orderNumber: created.orderNumber });
    expect((await (await request("/orders", payload, key)).json()).data.id).toBe(created.id);
    expect(await db.select().from(order)).toHaveLength(1);
    expect(await (await request("/operations/resolve", { kind: "order", key }, undefined, otherToken)).json()).toEqual({ state: "not_committed" });
  });

  it("recovers a recorded payment and fences a later request with an unused key", async () => {
    const [created] = await db.select().from(order);
    const key = "saved-payment-test-key-123";
    const paymentBody = { amount: 300, paymentMethod: "cash" };
    expect((await request(`/orders/${created.orderNumber}/payment`, paymentBody, key)).status).toBe(200);
    const recovered = await (await request("/operations/resolve", { kind: "payment", orderNumber: created.orderNumber, key })).json();
    expect(recovered).toMatchObject({ state: "committed", orderId: created.id, orderNumber: created.orderNumber, amount: 300 });
    expect((await request(`/orders/${created.orderNumber}/payment`, paymentBody, key)).status).toBe(200);
    const lateKey = "late-payment-test-key-1234";
    expect(await (await request("/operations/resolve", { kind: "payment", orderNumber: created.orderNumber, key: lateKey })).json()).toEqual({ state: "not_committed" });
    expect((await request(`/orders/${created.orderNumber}/payment`, paymentBody, lateKey)).status).toBe(409);
    expect(await db.select().from(payment)).toHaveLength(1);
  });
});

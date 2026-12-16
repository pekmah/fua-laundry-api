import { execSync } from "node:child_process";
import { rmSync } from "node:fs";
import { sign } from "hono/jwt";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import app from "@/app";
import db from "@/db";
import { laundryCategories } from "@/db/schema/laundry-categories";
import { users } from "@/db/schema/auth";
import { message } from "@/db/schema/order";
import { order } from "@/db/schema/order";
import env from "@/env";
import { dispatchPendingMessage } from "@/lib/message";
import { customerTracking } from "@/db/schema/customer-tracking";
import { eq } from "drizzle-orm";

describe("order notification outbox", () => {
  let token: string;
  beforeAll(async () => {
    execSync("bun drizzle-kit push", { stdio: "ignore" });
    await db.insert(users).values({ id: 1, name: "Test", email: "test@example.com", password: "not-used" });
    await db.insert(laundryCategories).values({ ownerId: 1, name: "Shirts", unit: "piece", unitPrice: 100 });
    token = await sign({ id: 1, email: "test@example.com", exp: Math.floor(Date.now() / 1000) + 60 }, env.AUTH_SECRET);
  });
  afterAll(() => { vi.restoreAllMocks(); rmSync("test.db", { force: true }); });

  it("queues order data atomically and sends it to the correct recipient", async () => {
    const response = await app.request("/orders", {
      method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ customerName: "A customer", customerPhone: "0700000000", customerNotifications: true, totalAmount: 100, paymentAmount: 90, laundryItems: [{ laundryCategoryId: 1, quantity: 1 }], images: [] }),
    });
    expect(response.status).toBe(201);
    const rows = await db.select().from(message);
    expect(rows).toHaveLength(1);
    expect(rows[0].status).toBe("pending");
    expect(rows[0].recipient).toBe("254700000000");
    expect(rows[0].payload).toContain("Order received");
    expect(rows[0].payload).not.toContain("Amount payable");

    env.OPENWA_BASE_URL = "https://openwa.invalid";
    env.OPENWA_SESSION_ID = "test-session";
    env.OPENWA_API_KEY = "test-key";
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(JSON.stringify({ messageId: "accepted-id" }), { status: 201 }));
    expect(await dispatchPendingMessage()).toBe(true);
    const [url, request] = fetchMock.mock.calls[0];
    expect(String(url)).toContain("/api/sessions/test-session/messages/send-text");
    expect(JSON.parse(String(request?.body)).chatId).toBe("254700000000@c.us");
    const [sent] = await db.select().from(message);
    expect(sent.status).toBe("accepted");
    expect(sent.whatsappId).toBe("accepted-id");
    expect(await dispatchPendingMessage()).toBe(false);
  });

  it("holds an uncertain send for investigation instead of sending it twice", async () => {
    const [existing] = await db.select().from(message);
    await db.insert(message).values({ orderId: existing.orderId, status: "pending", recipient: "254700000000", templateName: "order_completed", payload: JSON.stringify({ kind: "text", text: "Ready for pickup" }) });
    vi.mocked(fetch).mockRejectedValueOnce(new Error("connection lost"));
    expect(await dispatchPendingMessage()).toBe(true);
    const rows = await db.select().from(message);
    expect(rows[1].status).toBe("unknown");
    expect(await dispatchPendingMessage()).toBe(false);
  });

  it("requires a secret tracking token and masks private fields", async () => {
    const [created] = await db.select().from(order);
    const guessed = await app.request(`/public/orders/${created.orderNumber}`);
    expect(guessed.status).not.toBe(200);
    const invalid = await app.request("/public/order", { headers: { "X-Tracking-Token": "a".repeat(43) } });
    expect(invalid.status).toBe(404);
    const response = await app.request("/public/order", { headers: { "X-Tracking-Token": created.trackingToken } });
    expect(response.status).toBe(200);
    const tracked = await response.json();
    expect(tracked.orderNumber).toBe(created.orderNumber);
    expect(tracked.customerPhone).toBeUndefined();
    expect(tracked.customerName).toBeUndefined();
    expect(tracked.paymentSummary).toBeNull();
    expect(tracked.trackingToken).toBeUndefined();
    expect(response.headers.get("cache-control")).toBe("no-store");
  });

  it("checks consent again before claiming pending messages", async () => {
    const [created] = await db.select().from(order);
    await db.update(customerTracking).set({ notificationsEnabled: false }).where(eq(customerTracking.orderId, created.id));
    const [queued] = await db.insert(message).values({ orderId: created.id, status: "pending", recipient: "254700000000", templateName: "customer_milestone_completed", payload: JSON.stringify({ kind: "text", text: "Ready" }) }).returning();
    const calls = vi.mocked(fetch).mock.calls.length;
    expect(await dispatchPendingMessage()).toBe(true);
    expect(vi.mocked(fetch).mock.calls.length).toBe(calls);
    const [saved] = await db.select().from(message).where(eq(message.id, queued.id));
    expect(saved.status).toBe("canceled");
  });

  it("does not send a queued created message with a superseded tracking link", async () => {
    const [created] = await db.select().from(order);
    await db.update(customerTracking).set({ notificationsEnabled: true }).where(eq(customerTracking.orderId, created.id));
    const [queued] = await db.insert(message).values({ orderId: created.id, status: "pending", recipient: "254700000000", templateName: "order_created", payload: JSON.stringify({ kind: "text", text: `Old link https://example.test/track/#${"A".repeat(43)}` }) }).returning();
    const calls = vi.mocked(fetch).mock.calls.length;
    expect(await dispatchPendingMessage()).toBe(true);
    expect(vi.mocked(fetch).mock.calls.length).toBe(calls);
    expect((await db.select().from(message).where(eq(message.id, queued.id)))[0].status).toBe("canceled");
  });
});

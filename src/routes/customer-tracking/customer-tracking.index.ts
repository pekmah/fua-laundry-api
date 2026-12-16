import { createHash, randomBytes } from "node:crypto";
import { and, isNull, desc, eq, inArray } from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";
import db from "@/db";
import { customerTracking, customerUpdates } from "@/db/schema/customer-tracking";
import { idempotency, log, message, order } from "@/db/schema/order";
import { scheduleForecastOrders, scheduleForecasts } from "@/db/schema/scheduling";
import env from "@/env";
import { createRouter } from "@/lib/create-app";
import { idempotencyKeyPattern, scopedOperationId } from "@/lib/idempotency";

const app = createRouter();
const actor = (c: any) => (c.get("user") as { id: number }).id;
const defaults = { linkActive: true, showMilestones: true, showEstimate: false, showPayments: false, notificationsEnabled: false };
const settingsInput = z.object({ showMilestones: z.boolean(), showEstimate: z.boolean(), showPayments: z.boolean(), notificationsEnabled: z.boolean() }).strict();
const estimateInput = z.object({ forecastOrderId: z.number().int().positive(), reason: z.string().trim().min(5).max(500) }).strict();

async function owned(tx: any, number: string, userId: number) {
  const [found] = await tx.select().from(order).where(and(eq(order.orderNumber, number), eq(order.ownerId, userId), isNull(order.branchId)));
  return found;
}
function keyFor(c: any, operation: string, payload: unknown) {
  const key = c.req.header("Idempotency-Key");
  if (!key || !idempotencyKeyPattern.test(key)) throw new HTTPException(400, { message: "A valid Idempotency-Key is required." });
  return { id: scopedOperationId(actor(c), operation, key), requestHash: createHash("sha256").update(JSON.stringify(payload)).digest("hex") };
}
function linkFor(token: string) { return env.TRACKING_BASE_URL ? `${env.TRACKING_BASE_URL.replace(/\/$/, "")}/#${token}` : null; }

app.get("/orders/:orderNumber/tracking", async c => {
  const found = await owned(db, c.req.param("orderNumber"), actor(c));
  if (!found) return c.json({ message: "Order not found." }, 404);
  const [settings] = await db.select().from(customerTracking).where(eq(customerTracking.orderId, found.id));
  const events = await db.select({ update: customerUpdates, milestone: log.stage, messageStatus: message.status }).from(customerUpdates).leftJoin(message, eq(customerUpdates.messageId, message.id)).leftJoin(log, eq(customerUpdates.sourceLogId, log.id)).where(eq(customerUpdates.orderId, found.id)).orderBy(desc(customerUpdates.id));
  const [forecast] = await db.select({ id: scheduleForecastOrders.id, estimate: scheduleForecastOrders.dueEstimate, recordedAt: scheduleForecasts.recordedAt }).from(scheduleForecastOrders).innerJoin(scheduleForecasts, eq(scheduleForecastOrders.forecastId, scheduleForecasts.id)).where(and(eq(scheduleForecastOrders.orderId, found.id), eq(scheduleForecasts.ownerId, actor(c)), isNull(scheduleForecasts.branchId))).orderBy(desc(scheduleForecasts.id)).limit(1);
  const config = settings ?? { ...defaults, orderId: found.id };
  c.header("Cache-Control", "no-store");
  return c.json({ settings: config, legacyNotifications: !settings, link: config.linkActive ? linkFor(found.trackingToken) : null, trackingConfigured: !!env.TRACKING_BASE_URL, events: events.map(row => ({ ...row, update: { ...row.update, reason: row.update.kind === "link_rotated" ? null : row.update.reason } })), forecast: forecast ?? null });
});

app.put("/orders/:orderNumber/tracking", async c => {
  const input = settingsInput.safeParse(await c.req.json().catch(() => null));
  if (!input.success) return c.json({ message: "Check the tracking settings." }, 422);
  const settings = await db.transaction(async tx => {
    const found = await owned(tx, c.req.param("orderNumber"), actor(c));
    if (!found) throw new HTTPException(404, { message: "Order not found." });
    const [saved] = await tx.insert(customerTracking).values({ orderId: found.id, ...input.data }).onConflictDoUpdate({ target: customerTracking.orderId, set: { ...input.data, updatedAt: new Date() } }).returning();
    await tx.insert(customerUpdates).values({ orderId: found.id, kind: "settings_changed", reason: JSON.stringify(input.data), actorId: actor(c) });
    // A message already claimed for sending cannot be recalled. Never replay
    // unknown outcomes; only pending entries are canceled on opt-out.
    if (!input.data.notificationsEnabled) await tx.update(message).set({ status: "canceled" }).where(and(eq(message.orderId, found.id), eq(message.status, "pending")));
    else {
      if (!input.data.showMilestones) await tx.update(message).set({ status: "canceled" }).where(and(eq(message.orderId, found.id), eq(message.status, "pending"), inArray(message.templateName, ["customer_milestone_created", "customer_milestone_processing", "customer_milestone_completed", "customer_milestone_collected"])));
      if (!input.data.showEstimate) await tx.update(message).set({ status: "canceled" }).where(and(eq(message.orderId, found.id), eq(message.status, "pending"), eq(message.templateName, "customer_estimate")));
    }
    return saved;
  });
  return c.json(settings);
});

app.post("/orders/:orderNumber/tracking/revoke", async c => {
  const found = await db.transaction(async tx => {
    const current = await owned(tx, c.req.param("orderNumber"), actor(c));
    if (!current) throw new HTTPException(404, { message: "Order not found." });
    const [existing] = await tx.select().from(customerTracking).where(eq(customerTracking.orderId, current.id));
    if (existing?.linkActive === false) return current;
    await tx.insert(customerTracking).values({ orderId: current.id, linkActive: false }).onConflictDoUpdate({ target: customerTracking.orderId, set: { linkActive: false, updatedAt: new Date() } });
    await tx.insert(customerUpdates).values({ orderId: current.id, kind: "link_revoked", actorId: actor(c) });
    await tx.update(message).set({ status: "canceled" }).where(and(eq(message.orderId, current.id), eq(message.status, "pending"), inArray(message.templateName, ["order_created", "customer_milestone_created"])));
    return current;
  });
  return c.json({ orderNumber: found.orderNumber, linkActive: false });
});

app.post("/orders/:orderNumber/tracking/rotate", async c => {
  const number = c.req.param("orderNumber");
  const key = keyFor(c, `rotate-tracking:${number}`, {});
  const current = await db.transaction(async tx => {
    const found = await owned(tx, number, actor(c));
    if (!found) throw new HTTPException(404, { message: "Order not found." });
    const [previous] = await tx.select().from(idempotency).where(eq(idempotency.id, key.id));
    if (previous) {
      const [saved] = await tx.select().from(customerUpdates).where(and(eq(customerUpdates.id, previous.resourceId), eq(customerUpdates.orderId, found.id), eq(customerUpdates.kind, "link_rotated")));
      if (!saved || saved.reason !== createHash("sha256").update(found.trackingToken).digest("hex")) throw new HTTPException(409, { message: "This link was subsequently replaced. Refresh tracking controls." });
      const [settings] = await tx.select().from(customerTracking).where(eq(customerTracking.orderId, found.id));
      if (settings?.linkActive === false) throw new HTTPException(409, { message: "This link was subsequently revoked. Refresh tracking controls." });
      return found;
    }
    const token = randomBytes(32).toString("base64url");
    const [updated] = await tx.update(order).set({ trackingToken: token }).where(eq(order.id, found.id)).returning();
    await tx.insert(customerTracking).values({ orderId: found.id, linkActive: true }).onConflictDoUpdate({ target: customerTracking.orderId, set: { linkActive: true, updatedAt: new Date() } });
    const [event] = await tx.insert(customerUpdates).values({ orderId: found.id, kind: "link_rotated", actorId: actor(c), reason: createHash("sha256").update(token).digest("hex") }).returning();
    await tx.insert(idempotency).values({ ...key, resourceId: event.id });
    await tx.update(message).set({ status: "canceled" }).where(and(eq(message.orderId, found.id), eq(message.status, "pending"), inArray(message.templateName, ["order_created", "customer_milestone_created"])));
    return updated;
  });
  c.header("Cache-Control", "no-store");
  return c.json({ linkActive: true, link: linkFor(current.trackingToken), trackingConfigured: !!env.TRACKING_BASE_URL });
});

app.post("/orders/:orderNumber/tracking/publish-estimate", async c => {
  const input = estimateInput.safeParse(await c.req.json().catch(() => null));
  if (!input.success) return c.json({ message: "Select a saved forecast and describe why the estimate changed." }, 422);
  const number = c.req.param("orderNumber");
  const key = keyFor(c, `publish-estimate:${number}`, input.data);
  const result = await db.transaction(async tx => {
    const found = await owned(tx, number, actor(c));
    if (!found) throw new HTTPException(404, { message: "Order not found." });
    const [previous] = await tx.select().from(idempotency).where(eq(idempotency.id, key.id));
    if (previous) {
      if (previous.requestHash !== key.requestHash) throw new HTTPException(409, { message: "This request key was used for different details." });
      const [saved] = await tx.select().from(customerUpdates).where(and(eq(customerUpdates.id, previous.resourceId), eq(customerUpdates.orderId, found.id)));
      if (!saved) throw new HTTPException(409, { message: "Previous update not found." });
      return saved;
    }
    if (!["created", "processing"].includes(found.status)) throw new HTTPException(409, { message: "This order is no longer awaiting pickup." });
    const [forecast] = await tx.select({ id: scheduleForecastOrders.id, estimate: scheduleForecastOrders.dueEstimate }).from(scheduleForecastOrders).innerJoin(scheduleForecasts, eq(scheduleForecastOrders.forecastId, scheduleForecasts.id)).where(and(eq(scheduleForecastOrders.orderId, found.id), eq(scheduleForecasts.ownerId, actor(c)), isNull(scheduleForecasts.branchId))).orderBy(desc(scheduleForecasts.id)).limit(1);
    if (!forecast || forecast.id !== input.data.forecastOrderId || !forecast.estimate) throw new HTTPException(409, { message: "The forecast changed or has no estimate. Save a new forecast and refresh." });
    const [settings] = await tx.select().from(customerTracking).where(eq(customerTracking.orderId, found.id));
    if (!settings?.showEstimate) throw new HTTPException(409, { message: "Enable pickup estimates in tracking settings first." });
    let messageId: number | null = null;
    if (settings.notificationsEnabled) {
      const [queued] = await tx.insert(message).values({ orderId: found.id, status: "pending", recipient: found.customerPhone, templateName: "customer_estimate", payload: JSON.stringify({ kind: "text", text: `Laundrio order ${found.orderNumber}: your pickup estimate has changed. Please check your tracking page or contact the laundry.` }) }).returning();
      messageId = queued.id;
    }
    const [event] = await tx.insert(customerUpdates).values({ orderId: found.id, kind: "estimate", forecastOrderId: forecast.id, estimateAt: forecast.estimate, reason: input.data.reason, actorId: actor(c), messageId }).returning();
    await tx.insert(idempotency).values({ ...key, resourceId: event.id });
    return event;
  });
  return c.json(result, 201);
});

export default app;

import branchCustomerRecords from "./branch-customer-records";
import { createHash } from "node:crypto";
import type { Client } from "@libsql/client";
import { and, desc, eq, gte, lt, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/libsql";
import { HTTPException } from "hono/http-exception";
import type { Context } from "hono";
import { z } from "zod";
import db from "@/db";
import { adminAudit } from "@/db/schema/auth";
import { customerTracking, customerUpdates } from "@/db/schema/customer-tracking";
import { branchCustomers, branchCustomerOrders } from "@/db/schema/branch-customer-records";
import { laundryCategories } from "@/db/schema/laundry-categories";
import { idempotency, laundryItem, log, order, payment } from "@/db/schema/order";
import { branches, organisations } from "@/db/schema/tenancy";
import { branchAccessStillAllowed, branchIdFromParam, resolveBranchAccess, type BranchActor, type BranchPermission } from "@/lib/branch-access";
import { createRouter } from "@/lib/create-app";
import { abandonedRequestHash, idempotencyKeyPattern, scopedOperationId } from "@/lib/idempotency";
import { isPricingConflict } from "@/lib/pricing-conflict";
import { ORDER_STAGES } from "@/lib/stages";
import { generateOrderId, validatePhoneNumber } from "@/lib/utils";
import { packingReadiness } from "@/routes/tracked-units/packing-readiness";
import type { AppBindings } from "@/lib/types";
import branchInvoices from "./branch-invoices";
import branchAppointments from "@/routes/appointments/branch-appointments";
import branchTracking, { scanDTO, trackingOperation } from "./branch-tracking";
import branchScheduling, { branchSchedulingOperation } from "./branch-scheduling";
import branchStaff, { staffOperation } from "./branch-staff";
import branchCustomer, { branchCustomerOperation, queueBranchUpdate } from "./branch-customer";
import { unitScans, unitLabelPrintRequests, unitLabels, trackedUnits } from "@/db/schema/tracked-units";

// Intentionally not mounted in app.ts. These operations are a development slice,
// not permission to switch on shared access while legacy routes and media
// are still account-scoped or public.
const app = createRouter();
const pageSize = 50;
app.use("*", async (c, next) => {
  c.header("Cache-Control", "private, no-store");
  await next();
});

function positiveId(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  if (!/^[1-9]\d*$/.test(raw)) throw new HTTPException(400, { message: "Invalid cursor." });
  const value = Number(raw);
  if (!Number.isSafeInteger(value)) throw new HTTPException(400, { message: "Invalid cursor." });
  return value;
}

async function accessFor(c: Context<AppBindings>, permission: BranchPermission) {
  const actor = c.get("user") as unknown as BranchActor | undefined;
  if (!actor) throw new HTTPException(401, { message: "Authentication required." });
  return resolveBranchAccess(actor, branchIdFromParam(c.req.param("branchId")), permission);
}

const orderColumns = { id: order.id, orderNumber: order.orderNumber, status: order.status, totalAmount: order.totalAmount, paymentAmount: order.paymentAmount, createdAt: order.createdAt };
const serviceColumns = { id: laundryCategories.id, name: laundryCategories.name, unit: laundryCategories.unit, unitPrice: laundryCategories.unitPrice, active: laundryCategories.active };
const serviceInput = z.object({ name: z.string().trim().min(1).max(120), unit: z.string().trim().min(1).max(40), unitPrice: z.number().int().min(0).max(100000000) }).strict();
const orderInput = z.object({
  customerName: z.string().trim().min(1).max(200),
  customerPhone: z.string().trim().min(1).max(20),
  customerId: z.number().int().positive().safe().optional(),
  paymentAmount: z.number().int().nonnegative().safe(),
  laundryItems: z.array(z.object({
    laundryCategoryId: z.number().int().positive().safe(),
    quantity: z.number().int().positive().max(1000000),
    expectedUnitPrice: z.number().int().nonnegative().safe(),
  }).strict()).min(1).max(100),
}).strict();
const orderRecoveryInput = z.object({ kind: z.enum(["order", "service_create", "payment", "order_status", "tracking", "scheduling", "staff", "customer"]).default("order"), key: z.string().regex(idempotencyKeyPattern), orderId: z.number().int().positive().safe().optional() }).strict().superRefine((value, ctx) => {
  const needsOrder = value.kind === "payment" || value.kind === "order_status" || value.kind === "tracking" || value.kind === "customer";
  if (needsOrder !== (value.orderId !== undefined)) ctx.addIssue({ code: "custom", message: "A valid order is required for this operation." });
});
const orderOperation = (branchId: number) => `branch:${branchId}:order:create`;
const paymentOperation = (branchId: number, orderId: number) => `branch:${branchId}:order:${orderId}:payment`;
const statusOperation = (branchId: number, orderId: number) => `branch:${branchId}:order:${orderId}:status`;
const paymentInput = z.object({ amount: z.number().int().positive().safe(), paymentMethod: z.string().trim().min(1).max(100), otherDetails: z.string().trim().max(200).optional() }).strict();
const statusInput = z.object({ status: z.enum(["completed", "collected"]) }).strict();

function writeKey(c: Context<AppBindings>, actorId: number, operation: string, input: unknown) {
  const key = c.req.header("Idempotency-Key");
  if (!key || !idempotencyKeyPattern.test(key)) throw new HTTPException(400, { message: "A valid Idempotency-Key is required." });
  return { id: scopedOperationId(actorId, operation, key), requestHash: createHash("sha256").update(JSON.stringify(input)).digest("hex") };
}

async function guardedFinancialRead<T>(read: () => Promise<T>): Promise<T> {
  try { return await read(); }
  catch (error) {
    let current: unknown = error;
    for (let i = 0; i < 6 && current instanceof Error; i++, current = current.cause) {
      if (/integer overflow|Received integer which cannot be safely represented as a JavaScript number/i.test(current.message)) throw new HTTPException(409, { message: "The financial totals need review." });
    }
    throw error;
  }
}

// Mutations recheck authorization inside their write transaction. The request
// key includes actor, branch and action so an interrupted create cannot be
// replayed into a different branch or under another account.
async function mutateService(c: Context<AppBindings>, action: "create" | "update" | "disable") {
  const access = await accessFor(c, "services:write");
  let serviceId: number | undefined;
  if (action !== "create") {
    serviceId = positiveId(c.req.param("serviceId"));
    if (serviceId === undefined) throw new HTTPException(404, { message: "Service not found." });
  }
  const raw = action === "disable" ? {} : await c.req.json().catch(() => null);
  const parsed = (action === "create" ? serviceInput : serviceInput.partial().refine(value => Object.keys(value).length > 0)).safeParse(raw);
  if (!parsed.success && action !== "disable") throw new HTTPException(422, { message: "Enter valid service details." });
  const values = action === "disable" ? {} : parsed.data!;
  const key = c.req.header("Idempotency-Key");
  if (!key || !idempotencyKeyPattern.test(key)) throw new HTTPException(400, { message: "A valid Idempotency-Key is required." });
  const operation = `branch:${access.branchId}:service:${action}:${serviceId ?? "new"}`;
  const requestId = scopedOperationId(access.actorId, operation, key);
  const requestHash = createHash("sha256").update(JSON.stringify(values)).digest("hex");

  try {
    return await db.transaction(async tx => {
      const [allowed] = await tx.select({ id: branches.id }).from(branches).where(and(eq(branches.id, access.branchId), branchAccessStillAllowed(access))).limit(1);
      if (!allowed) throw new HTTPException(404, { message: "Branch not found." });
      const [prior] = await tx.select().from(idempotency).where(eq(idempotency.id, requestId));
      if (prior) {
        if (prior.requestHash !== requestHash) throw new HTTPException(409, { message: "This request key was used for different service details." });
        const [saved] = await tx.select(serviceColumns).from(laundryCategories).where(and(eq(laundryCategories.id, prior.resourceId), eq(laundryCategories.branchId, access.branchId))).limit(1);
        if (!saved || (serviceId !== undefined && saved.id !== serviceId)) throw new HTTPException(409, { message: "Previous service could not be found." });
        return saved;
      }
      let saved: typeof laundryCategories.$inferSelect;
      if (action === "create") {
        // Branch-native records have no legacy owner. The actor is recorded in
        // the audit entry; otherwise old account-only routes could expose them
        // after that actor loses membership of this branch.
        [saved] = await tx.insert(laundryCategories).values({ ...(values as z.infer<typeof serviceInput>), ownerId: null, branchId: access.branchId }).returning();
      } else {
        const [existing] = await tx.select().from(laundryCategories).where(and(eq(laundryCategories.id, serviceId!), eq(laundryCategories.branchId, access.branchId), eq(laundryCategories.active, true))).limit(1);
        if (!existing) throw new HTTPException(404, { message: "Service not found." });
        [saved] = await tx.update(laundryCategories).set(action === "disable" ? { active: false } : values)
          .where(and(eq(laundryCategories.id, serviceId!), eq(laundryCategories.branchId, access.branchId), eq(laundryCategories.active, true))).returning();
        if (!saved) throw new HTTPException(404, { message: "Service not found." });
      }
      await tx.insert(adminAudit).values({ actorId: access.actorId, action: `branch_service.${action}`, target: `service:${saved.id}`, details: JSON.stringify({ branchId: access.branchId, changes: action === "disable" ? { active: false } : values }) });
      await tx.insert(idempotency).values({ id: requestId, requestHash, resourceId: saved.id });
      return { id: saved.id, name: saved.name, unit: saved.unit, unitPrice: saved.unitPrice, active: saved.active };
    });
  } catch (error) {
    if (isPricingConflict(error)) throw new HTTPException(409, { message: "A service with this name already exists in this branch." });
    throw error;
  }
}

app.get("/branches/:branchId/services", async c => {
  const access = await accessFor(c, "services:read");
  const before = positiveId(c.req.query("before"));
  const rows = await db.select({ id: laundryCategories.id, name: laundryCategories.name, unit: laundryCategories.unit, unitPrice: laundryCategories.unitPrice })
    .from(laundryCategories)
    .where(and(eq(laundryCategories.branchId, access.branchId), eq(laundryCategories.active, true), before === undefined ? undefined : lt(laundryCategories.id, before), branchAccessStillAllowed(access)))
    .orderBy(desc(laundryCategories.id)).limit(pageSize + 1);
  const items = rows.slice(0, pageSize);
  return c.json({ items, nextBefore: rows.length > pageSize ? items[items.length - 1].id : null });
});

app.post("/branches/:branchId/services", async c => c.json(await mutateService(c, "create"), 201));
app.patch("/branches/:branchId/services/:serviceId", async c => c.json(await mutateService(c, "update")));
app.delete("/branches/:branchId/services/:serviceId", async c => c.json(await mutateService(c, "disable")));

app.get("/branches/:branchId/orders", async c => {
  const access = await accessFor(c, "orders:read");
  const before = positiveId(c.req.query("before"));
  const rows = await guardedFinancialRead(async () => await db.select(orderColumns).from(order)
    .where(and(eq(order.branchId, access.branchId), before === undefined ? undefined : lt(order.id, before), branchAccessStillAllowed(access)))
    .orderBy(desc(order.id)).limit(pageSize + 1));
  if (rows.some(row => !Number.isSafeInteger(row.totalAmount) || row.totalAmount < 0 || !Number.isSafeInteger(row.paymentAmount) || row.paymentAmount < 0)) throw new HTTPException(409, { message: "The financial totals need review." });
  const items = rows.slice(0, pageSize);
  return c.json({ items, nextBefore: rows.length > pageSize ? items[items.length - 1].id : null });
});

// Processors need order identity and progress, not customer or financial data.
app.get("/branches/:branchId/operational-orders", async c => {
  const access = await accessFor(c, "orders:operational");
  const before = positiveId(c.req.query("before"));
  const rows = await db.select({ id: order.id, orderNumber: order.orderNumber, status: order.status, createdAt: order.createdAt }).from(order)
    .where(and(eq(order.branchId, access.branchId), before === undefined ? undefined : lt(order.id, before), branchAccessStillAllowed(access))).orderBy(desc(order.id)).limit(pageSize + 1);
  const items = rows.slice(0, pageSize);
  return c.json({ items, nextBefore: rows.length > pageSize ? items[items.length - 1].id : null });
});
app.get("/branches/:branchId/operational-orders/:orderId", async c => {
  const access = await accessFor(c, "orders:operational"), id = positiveId(c.req.param("orderId"));
  if (!id) throw new HTTPException(404, { message: "Order not found." });
  const [found] = await db.select({ id: order.id, orderNumber: order.orderNumber, status: order.status, createdAt: order.createdAt }).from(order).where(and(eq(order.id, id), eq(order.branchId, access.branchId), branchAccessStillAllowed(access))).limit(1);
  if (!found) throw new HTTPException(404, { message: "Order not found." });
  return c.json(found);
});

app.post("/branches/:branchId/orders", async c => {
  const access = await accessFor(c, "orders:create");
  const input = orderInput.safeParse(await c.req.json().catch(() => null));
  if (!input.success) throw new HTTPException(422, { message: "Enter valid order details and services." });
  const customerAccess = input.data.customerId ? await accessFor(c, "customer:manage") : null;
  const phone = validatePhoneNumber(input.data.customerPhone);
  if (phone.status !== "ok") throw new HTTPException(400, { message: "Invalid phone number." });
  const key = c.req.header("Idempotency-Key");
  if (!key || !idempotencyKeyPattern.test(key)) throw new HTTPException(400, { message: "A valid Idempotency-Key is required." });
  const normalized = { ...input.data, customerPhone: phone.phone };
  const requestId = scopedOperationId(access.actorId, orderOperation(access.branchId), key);
  const requestHash = createHash("sha256").update(JSON.stringify(normalized)).digest("hex");

  const saved = await guardedFinancialRead(async () => await db.transaction(async tx => {
    const [allowed] = await tx.select({ id: branches.id }).from(branches).where(and(eq(branches.id, access.branchId), branchAccessStillAllowed(access))).limit(1);
    if (!allowed) throw new HTTPException(404, { message: "Branch not found." });
    const [prior] = await tx.select().from(idempotency).where(eq(idempotency.id, requestId));
    if (prior) {
      if (prior.requestHash !== requestHash) throw new HTTPException(409, { message: "This request cannot be used for these order details." });
      const [found] = await tx.select(orderColumns).from(order).where(and(eq(order.id, prior.resourceId), eq(order.branchId, access.branchId))).limit(1);
      if (!found) throw new HTTPException(409, { message: "Previous order could not be found." });
      return found;
    }
    if (normalized.customerId && customerAccess) {
      const [customer] = await tx.select().from(branchCustomers).where(and(eq(branchCustomers.id, normalized.customerId), eq(branchCustomers.branchId, access.branchId), eq(branchCustomers.active, true), branchAccessStillAllowed(customerAccess))).limit(1);
      if (!customer) throw new HTTPException(404, { message: "Customer unavailable." });
      if (customer.name !== normalized.customerName || customer.phone !== normalized.customerPhone) throw new HTTPException(409, { message: "Customer details changed. Select the customer again." });
    }
    const services = await Promise.all(normalized.laundryItems.map(async item => {
      const [service] = await tx.select().from(laundryCategories).where(and(eq(laundryCategories.id, item.laundryCategoryId), eq(laundryCategories.branchId, access.branchId), eq(laundryCategories.active, true))).limit(1);
      return service;
    }));
    if (services.some(service => !service)) throw new HTTPException(400, { message: "A selected service is unavailable. Refresh and try again." });
    if (normalized.laundryItems.some((item, index) => item.expectedUnitPrice !== services[index]!.unitPrice)) throw new HTTPException(409, { message: "A service price changed. Refresh and review the order." });
    const totalAmount = normalized.laundryItems.reduce((total, item, index) => total + item.quantity * services[index]!.unitPrice, 0);
    if (!Number.isSafeInteger(totalAmount)) throw new HTTPException(400, { message: "The calculated total is too large." });

    let created: typeof order.$inferSelect | undefined;
    for (let attempt = 0; attempt < 5 && !created; attempt++) {
      [created] = await tx.insert(order).values({ ownerId: null, branchId: access.branchId, customerName: normalized.customerName, customerPhone: phone.phone, totalAmount, paymentAmount: normalized.paymentAmount, status: ORDER_STAGES[1], orderNumber: generateOrderId() }).onConflictDoNothing({ target: order.orderNumber }).returning();
    }
    if (!created) throw new HTTPException(503, { message: "Could not allocate an order number. Try again." });
    if (normalized.customerId) await tx.insert(branchCustomerOrders).values({ orderId: created.id, branchId: access.branchId, customerId: normalized.customerId });
    await tx.insert(laundryItem).values(normalized.laundryItems.map((item, index) => ({ orderId: created!.id, laundryCategoryId: item.laundryCategoryId, quantity: item.quantity, serviceName: services[index]!.name, serviceUnit: services[index]!.unit, unitPrice: services[index]!.unitPrice })));
    const [createdLog] = await tx.insert(log).values({ orderId: created.id, stage: ORDER_STAGES[1], description: "Order created" }).returning();
    // Public tracking and outgoing messages remain off until their branch
    // isolation and consent controls are ready. Settings are atomic with order.
    await tx.insert(customerTracking).values({ orderId: created.id, linkActive: false, notificationsEnabled: false });
    await tx.insert(customerUpdates).values({ orderId: created.id, kind: "milestone", sourceLogId: createdLog.id, actorId: access.actorId });
    await tx.insert(adminAudit).values({ actorId: access.actorId, action: "branch_order.create", target: `order:${created.id}`, details: JSON.stringify({ branchId: access.branchId }) });
    await tx.insert(idempotency).values({ id: requestId, requestHash, resourceId: created.id });
    return { id: created.id, orderNumber: created.orderNumber, status: created.status, totalAmount: created.totalAmount, paymentAmount: created.paymentAmount, createdAt: created.createdAt };
  }));
  return c.json(saved, 201);
});

app.post("/branches/:branchId/orders/:orderId/payments", async c => {
  const access = await accessFor(c, "payments:write");
  const orderId = positiveId(c.req.param("orderId"));
  const input = paymentInput.safeParse(await c.req.json().catch(() => null));
  if (!orderId || !input.success) throw new HTTPException(422, { message: "Enter a valid payment amount and method." });
  const key = writeKey(c, access.actorId, paymentOperation(access.branchId, orderId), input.data);
  const saved = await guardedFinancialRead(async () => await db.transaction(async tx => {
    const [allowed] = await tx.select({ id: branches.id }).from(branches).where(and(eq(branches.id, access.branchId), branchAccessStillAllowed(access))).limit(1);
    if (!allowed) throw new HTTPException(404, { message: "Branch not found." });
    const [found] = await tx.select().from(order).where(and(eq(order.id, orderId), eq(order.branchId, access.branchId))).limit(1);
    if (!found) throw new HTTPException(404, { message: "Order not found." });
    const [prior] = await tx.select().from(idempotency).where(eq(idempotency.id, key.id));
    if (prior) {
      if (prior.requestHash !== key.requestHash) throw new HTTPException(409, { message: "This request cannot be used for these payment details." });
      const [previous] = await tx.select({ id: payment.id, orderId: payment.orderId, paymentMethod: payment.paymentMethod, amount: payment.amount, createdAt: payment.createdAt }).from(payment).where(and(eq(payment.id, prior.resourceId), eq(payment.orderId, orderId))).limit(1);
      if (!previous) throw new HTTPException(409, { message: "Previous payment could not be found." });
      return previous;
    }
    if (["cancelled", "collected"].includes(found.status)) throw new HTTPException(409, { message: "Payments cannot be added to this order." });
    const previous = await tx.select({ amount: payment.amount }).from(payment).where(eq(payment.orderId, orderId));
    const paid = previous.reduce((total, entry) => total + entry.amount, 0);
    if (previous.some(entry => !Number.isSafeInteger(entry.amount) || entry.amount <= 0) || !Number.isSafeInteger(paid) || !Number.isSafeInteger(found.paymentAmount) || paid < 0 || found.paymentAmount < 0 || !Number.isSafeInteger(found.paymentAmount - paid)) throw new HTTPException(409, { message: "The payment balance needs review." });
    const balance = found.paymentAmount - paid;
    if (balance <= 0) throw new HTTPException(409, { message: "This order is already paid." });
    if (input.data.amount > balance) throw new HTTPException(409, { message: "Payment exceeds the outstanding balance." });
    const [created] = await tx.insert(payment).values({ ...input.data, orderId }).returning();
    if (previous.length === 0 && found.status === "created") {
      await tx.update(order).set({ status: "processing" }).where(and(eq(order.id, orderId), eq(order.branchId, access.branchId)));
      const [entry] = await tx.insert(log).values({ orderId, stage: "processing", description: `KES ${input.data.amount} payment recorded and order is processing.` }).returning();
      const [update] = await tx.insert(customerUpdates).values({ orderId, kind: "milestone", sourceLogId: entry.id, actorId: access.actorId }).returning();
      await queueBranchUpdate(tx, access.branchId, orderId, update.id, 'milestone');
    }
    await tx.insert(adminAudit).values({ actorId: access.actorId, action: "branch_payment.create", target: `order:${orderId}`, details: JSON.stringify({ branchId: access.branchId, paymentId: created.id, amount: created.amount }) });
    await tx.insert(idempotency).values({ ...key, resourceId: created.id });
    return { id: created.id, orderId: created.orderId, paymentMethod: created.paymentMethod, amount: created.amount, createdAt: created.createdAt };
  }));
  return c.json(saved, 201);
});

app.post("/branches/:branchId/orders/:orderId/status", async c => {
  const access = await accessFor(c, "orders:status");
  const orderId = positiveId(c.req.param("orderId"));
  const input = statusInput.safeParse(await c.req.json().catch(() => null));
  if (!orderId || !input.success) throw new HTTPException(422, { message: "Choose a valid order status." });
  const key = writeKey(c, access.actorId, statusOperation(access.branchId, orderId), input.data);
  const result = await guardedFinancialRead(async () => await db.transaction(async tx => {
    const [allowed] = await tx.select({ id: branches.id }).from(branches).where(and(eq(branches.id, access.branchId), branchAccessStillAllowed(access))).limit(1);
    if (!allowed) throw new HTTPException(404, { message: "Branch not found." });
    const [found] = await tx.select().from(order).where(and(eq(order.id, orderId), eq(order.branchId, access.branchId))).limit(1);
    if (!found) throw new HTTPException(404, { message: "Order not found." });
    const [prior] = await tx.select().from(idempotency).where(eq(idempotency.id, key.id));
    if (prior) {
      if (prior.requestHash !== key.requestHash || prior.resourceId !== orderId) throw new HTTPException(409, { message: "This request cannot be used for that status." });
      return { id: found.id, status: found.status };
    }
    if (found.status === input.data.status) {
      await tx.insert(idempotency).values({ ...key, resourceId: orderId });
      return { id: found.id, status: found.status };
    }
    if (input.data.status === "completed" && !["created", "processing"].includes(found.status)) throw new HTTPException(409, { message: "Invalid order status transition." });
    if (input.data.status === "collected" && found.status !== "completed") throw new HTTPException(409, { message: "The order must be completed before collection." });
    const readiness = await packingReadiness(tx, orderId);
    // Historical account-owned orders may predate unit tracking. New branch
    // orders must not use that legacy exception to bypass packing or quality.
    if (!readiness.ready || (found.ownerId === null && !readiness.tracked)) throw new HTTPException(409, { message: "Packing and quality inspection must be complete before changing this status." });
    if (input.data.status === "collected") {
      const amounts = await tx.select({ amount: payment.amount }).from(payment).where(eq(payment.orderId, orderId));
      const paid = amounts.reduce((total, entry) => total + entry.amount, 0);
      if (amounts.some(entry => !Number.isSafeInteger(entry.amount) || entry.amount <= 0) || !Number.isSafeInteger(paid) || paid < 0 || !Number.isSafeInteger(found.paymentAmount) || found.paymentAmount < 0 || !Number.isSafeInteger(found.paymentAmount - paid)) throw new HTTPException(409, { message: "The payment balance needs review." });
      if (paid < found.paymentAmount) throw new HTTPException(409, { message: "The order must be fully paid before collection." });
    }
    const [updated] = await tx.update(order).set({ status: input.data.status }).where(and(eq(order.id, orderId), eq(order.branchId, access.branchId))).returning({ id: order.id, status: order.status });
    const [entry] = await tx.insert(log).values({ orderId, stage: input.data.status, description: input.data.status === "completed" ? "Order completed and ready for pickup." : "Order collected by customer." }).returning();
    const [update] = await tx.insert(customerUpdates).values({ orderId, kind: "milestone", sourceLogId: entry.id, actorId: access.actorId }).returning();
    await queueBranchUpdate(tx, access.branchId, orderId, update.id, 'milestone');
    await tx.insert(adminAudit).values({ actorId: access.actorId, action: "branch_order.status", target: `order:${orderId}`, details: JSON.stringify({ branchId: access.branchId, status: updated.status }) });
    await tx.insert(idempotency).values({ ...key, resourceId: orderId });
    return updated;
  }));
  return c.json(result);
});

// A missing request is fenced in the same write transaction, so a delayed
// create cannot commit after the app has started a new attempt.
app.post("/branches/:branchId/operations/resolve", async c => {
  const input = orderRecoveryInput.safeParse(await c.req.json().catch(() => null));
  if (!input.success) throw new HTTPException(422, { message: "Invalid operation details." });
  const permission: BranchPermission = input.data.kind === "order" ? "orders:create" : input.data.kind === "service_create" ? "services:write" : input.data.kind === "payment" ? "payments:write" : input.data.kind === "scheduling" ? "scheduling:write" : input.data.kind === "tracking" ? "units:write" : input.data.kind === "staff" ? "staff:manage" : input.data.kind === "customer" ? "customer:manage" : "orders:status";
  const access = await accessFor(c, permission);
  const operation = input.data.kind === "order" ? orderOperation(access.branchId) : input.data.kind === "service_create" ? `branch:${access.branchId}:service:create:new` : input.data.kind === "payment" ? paymentOperation(access.branchId, input.data.orderId!) : input.data.kind === "tracking" ? trackingOperation(access.branchId, input.data.orderId!) : input.data.kind === "scheduling" ? branchSchedulingOperation(access.branchId) : input.data.kind === "staff" ? staffOperation(access.branchId) : input.data.kind === "customer" ? branchCustomerOperation(access.branchId,input.data.orderId!) : statusOperation(access.branchId, input.data.orderId!);
  const requestId = scopedOperationId(access.actorId, operation, input.data.key);
  const result = await db.transaction(async tx => {
    const [allowed] = await tx.select({ id: branches.id }).from(branches).where(and(eq(branches.id, access.branchId), branchAccessStillAllowed(access))).limit(1);
    if (!allowed) throw new HTTPException(404, { message: "Branch not found." });
    const [prior] = await tx.select().from(idempotency).where(eq(idempotency.id, requestId));
    if (!prior) {
      await tx.insert(idempotency).values({ id: requestId, requestHash: abandonedRequestHash, resourceId: 0 });
      return { state: "not_committed" as const };
    }
    if (prior.requestHash === abandonedRequestHash) return { state: "not_committed" as const };
    if (input.data.orderId) {
      const [target] = await tx.select({ id: order.id }).from(order).where(and(eq(order.id, input.data.orderId), eq(order.branchId, access.branchId))).limit(1);
      // The key is scoped to this actor, branch and target. A missing target
      // must not leave a committed attempt blocking all future branch work.
      if (!target) return { state: "committed_unavailable" as const };
    }
    if (input.data.kind === "scheduling") return prior.resourceId === access.branchId ? { state: "committed" as const } : { state: "committed_unavailable" as const };
    if (input.data.kind === "staff") return prior.resourceId < 0 ? { state: "committed" as const, invitationId: -prior.resourceId, secretUnavailable: true } : prior.resourceId === access.branchId ? { state: "committed" as const } : { state: "committed_unavailable" as const };
    if (input.data.kind === "service_create") {
      const [found] = await tx.select({ serviceId: laundryCategories.id }).from(laundryCategories).where(and(eq(laundryCategories.id, prior.resourceId), eq(laundryCategories.branchId, access.branchId))).limit(1);
      return found ? { state: "committed" as const, ...found } : { state: "committed_unavailable" as const };
    }
    if (input.data.kind === "payment") {
      const [found] = await tx.select({ paymentId: payment.id, orderId: payment.orderId }).from(payment).where(and(eq(payment.id, prior.resourceId), eq(payment.orderId, input.data.orderId!))).limit(1);
      return found ? { state: "committed" as const, ...found } : { state: "committed_unavailable" as const };
    }
    if (input.data.kind === "tracking") {
      if (prior.resourceId < 0 && prior.resourceId % 2 === 0) {
        const [scan] = await tx.select().from(unitScans).where(and(eq(unitScans.id, -prior.resourceId / 2), eq(unitScans.expectedOrderId, input.data.orderId!))).limit(1);
        return scan ? { state: "committed" as const, orderId: input.data.orderId, action: "scan" as const, result: scanDTO(scan) } : { state: "committed_unavailable" as const };
      }
      if (prior.resourceId < 0) {
        const [saved] = await tx.select({ request: unitLabelPrintRequests, label: unitLabels }).from(unitLabelPrintRequests).innerJoin(unitLabels, eq(unitLabelPrintRequests.unitLabelId, unitLabels.id)).innerJoin(trackedUnits, eq(unitLabels.trackedUnitId, trackedUnits.id)).innerJoin(laundryItem, eq(trackedUnits.laundryItemId, laundryItem.id)).where(and(eq(unitLabelPrintRequests.id, (-prior.resourceId - 1) / 2), eq(laundryItem.orderId, input.data.orderId!))).limit(1);
        return saved && !saved.label.retiredAt ? { state: "committed" as const, orderId: input.data.orderId, action: "label_print" as const, result: { requestId: saved.request.id, labelCode: saved.label.code, requestedAt: saved.request.requestedAt } } : { state: "committed_unavailable" as const };
      }
      return prior.resourceId === input.data.orderId ? { state: "committed" as const, orderId: input.data.orderId } : { state: "committed_unavailable" as const };
    }
    if (input.data.kind === "customer") return prior.resourceId === input.data.orderId ? {state:"committed" as const,orderId:input.data.orderId} : {state:"committed_unavailable" as const};
    if (input.data.kind === "order_status") {
      return prior.resourceId === input.data.orderId ? { state: "committed" as const, orderId: input.data.orderId } : { state: "committed_unavailable" as const };
    }
    const [found] = await tx.select({ orderId: order.id, orderNumber: order.orderNumber }).from(order).where(and(eq(order.id, prior.resourceId), eq(order.branchId, access.branchId))).limit(1);
    return found ? { state: "committed" as const, ...found } : { state: "committed_unavailable" as const };
  });
  return c.json(result);
});

// A downgraded member may no longer have permission to inspect the original
// resource, but must still be able to fence their own delayed request. This
// response deliberately reveals only the outcome, never resource details.
app.post("/branches/:branchId/operations/resolve-outcome", async c => {
  const input = orderRecoveryInput.safeParse(await c.req.json().catch(() => null));
  if (!input.success) throw new HTTPException(422, { message: "Invalid operation details." });
  const access = await accessFor(c, "orders:operational");
  const operation = input.data.kind === "order" ? orderOperation(access.branchId) : input.data.kind === "service_create" ? `branch:${access.branchId}:service:create:new` : input.data.kind === "payment" ? paymentOperation(access.branchId, input.data.orderId!) : input.data.kind === "tracking" ? trackingOperation(access.branchId, input.data.orderId!) : input.data.kind === "scheduling" ? branchSchedulingOperation(access.branchId) : input.data.kind === "staff" ? staffOperation(access.branchId) : input.data.kind === "customer" ? branchCustomerOperation(access.branchId,input.data.orderId!) : statusOperation(access.branchId, input.data.orderId!);
  const requestId = scopedOperationId(access.actorId, operation, input.data.key);
  const result = await db.transaction(async tx => {
    const [allowed] = await tx.select({ id: branches.id }).from(branches).where(and(eq(branches.id, access.branchId), branchAccessStillAllowed(access))).limit(1);
    if (!allowed) throw new HTTPException(404, { message: "Branch not found." });
    const [prior] = await tx.select().from(idempotency).where(eq(idempotency.id, requestId));
    if (!prior) { await tx.insert(idempotency).values({ id: requestId, requestHash: abandonedRequestHash, resourceId: 0 }); return { state: "not_committed" as const }; }
    return { state: prior.requestHash === abandonedRequestHash ? "not_committed" as const : "committed" as const };
  });
  return c.json(result);
});

app.get("/branches/:branchId/orders/:orderId/readiness", async c => {
  const access = await accessFor(c, "orders:operational");
  const orderId = positiveId(c.req.param("orderId"));
  if (!orderId) throw new HTTPException(404, { message: "Order not found." });
  // Drizzle's libSQL transaction helper always starts a write transaction.
  // Use an explicit read transaction so readiness checks don't reserve the
  // writer lock. Only query methods are used on this transaction adapter.
  const raw = await db.$client.transaction("read");
  try {
    const reader = drizzle(raw as unknown as Client);
    const [found] = await reader.select({ id: order.id, ownerId: order.ownerId }).from(order).where(and(eq(order.id, orderId), eq(order.branchId, access.branchId), branchAccessStillAllowed(access))).limit(1);
    if (!found) throw new HTTPException(404, { message: "Order not found." });
    const readiness = await packingReadiness(reader, orderId);
    await raw.commit();
    return c.json({ tracked: readiness.tracked, ready: readiness.ready && (found.ownerId !== null || readiness.tracked) });
  } catch (error) {
    try { await raw.rollback(); } catch { /* Transaction already closed. */ }
    throw error;
  } finally { raw.close(); }
});

// Receipt preview uses only stored line snapshots, never today's service
// prices. A single query pins the parent and all children to the authorized
// branch so the live membership check covers the whole response.
app.get("/branches/:branchId/orders/:orderId/receipt", async c => {
  const access = await accessFor(c, "orders:read");
  const id = positiveId(c.req.param("orderId"));
  if (id === undefined) throw new HTTPException(404, { message: "Order not found." });
  const [found] = await guardedFinancialRead(async () => await db.select({
    id: order.id, orderNumber: order.orderNumber, status: order.status, createdAt: order.createdAt,
    totalAmount: order.totalAmount, paymentAmount: order.paymentAmount,
    businessName: organisations.name, branchName: branches.name, currency: organisations.currency, timezone: organisations.timezone,
    paid: sql<number>`coalesce((SELECT sum(${payment.amount}) FROM ${payment} WHERE ${payment.orderId} = ${order.id}), 0)`,
    itemsJson: sql<string>`coalesce((SELECT json_group_array(json_object('id', line.id, 'quantity', line.quantity, 'serviceName', line.service_name, 'serviceUnit', line.service_unit, 'unitPrice', line.unit_price)) FROM (SELECT id, quantity, service_name, service_unit, unit_price FROM ${laundryItem} WHERE ${laundryItem.orderId} = ${order.id} ORDER BY id) line), '[]')`,
    paymentsJson: sql<string>`coalesce((SELECT json_group_array(json_object('id', entry.id, 'amount', entry.amount, 'method', entry.payment_method)) FROM (SELECT id, amount, payment_method FROM ${payment} WHERE ${payment.orderId} = ${order.id} ORDER BY id) entry), '[]')`,
  }).from(order).innerJoin(branches, eq(order.branchId, branches.id)).innerJoin(organisations, eq(branches.organisationId, organisations.id))
    .where(and(eq(order.id, id), eq(order.branchId, access.branchId), branchAccessStillAllowed(access))).limit(1));
  if (!found) throw new HTTPException(404, { message: "Order not found." });
  const payments = JSON.parse(found.paymentsJson) as Array<{ amount: number }>;
  if (!Number.isSafeInteger(found.paid) || found.paid < 0 || !Number.isSafeInteger(found.paymentAmount) || found.paymentAmount < 0 || !Number.isSafeInteger(found.totalAmount) || found.totalAmount < 0 || !Number.isSafeInteger(found.paymentAmount - found.paid) || payments.some(entry => !Number.isSafeInteger(entry.amount) || entry.amount <= 0)) throw new HTTPException(409, { message: "The payment balance needs review." });
  const { itemsJson, paymentsJson, ...summary } = found;
  return c.json({ ...summary, balance: Math.max(0, found.paymentAmount - found.paid), items: JSON.parse(itemsJson), payments });
});

function validReportDate(value: string) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

// Dates filter order creation time in Nairobi; paid is the current total of
// payments on those orders, not a cash-received-during-the-period report.
app.get("/branches/:branchId/reports/orders", async c => {
  const access = await accessFor(c, "reports:read");
  const from = c.req.query("from");
  const to = c.req.query("to");
  if ((from && !validReportDate(from)) || (to && !validReportDate(to)) || (from && to && from > to)) throw new HTTPException(400, { message: "Enter a valid date range." });
  const start = from ? new Date(`${from}T00:00:00+03:00`) : undefined;
  const end = to ? new Date(new Date(`${to}T00:00:00+03:00`).getTime() + 86400000) : undefined;
  const [summary] = await guardedFinancialRead(async () => await db.select({
    timezone: organisations.timezone,
    count: sql<number>`count(${order.id})`,
    totalAmount: sql<number>`coalesce(sum(${order.totalAmount}), 0)`,
    paymentAmount: sql<number>`coalesce(sum(${order.paymentAmount}), 0)`,
    paid: sql<number>`coalesce(sum((SELECT coalesce(sum(${payment.amount}), 0) FROM ${payment} WHERE ${payment.orderId} = ${order.id})), 0)`,
    invalid: sql<number>`coalesce(sum(CASE WHEN ${order.id} IS NULL THEN 0 WHEN typeof(${order.totalAmount}) <> 'integer' OR ${order.totalAmount} < 0 OR ${order.totalAmount} > 9007199254740991 OR typeof(${order.paymentAmount}) <> 'integer' OR ${order.paymentAmount} < 0 OR ${order.paymentAmount} > 9007199254740991 OR EXISTS (SELECT 1 FROM ${payment} WHERE ${payment.orderId} = ${order.id} AND (typeof(${payment.amount}) <> 'integer' OR ${payment.amount} <= 0 OR ${payment.amount} > 9007199254740991)) THEN 1 ELSE 0 END), 0)`,
  }).from(branches).innerJoin(organisations, eq(branches.organisationId, organisations.id))
    .leftJoin(order, and(eq(order.branchId, branches.id), start ? gte(order.createdAt, start) : undefined, end ? lt(order.createdAt, end) : undefined))
    .where(and(eq(branches.id, access.branchId), branchAccessStillAllowed(access))).groupBy(branches.id, organisations.timezone).limit(1));
  if (!summary) throw new HTTPException(404, { message: "Branch not found." });
  if (summary.timezone !== "Africa/Nairobi") throw new HTTPException(409, { message: "Reports are not available for this time zone yet." });
  const { invalid, ...totals } = summary;
  const balance = totals.paymentAmount - totals.paid;
  if (invalid || [totals.count, totals.totalAmount, totals.paymentAmount, totals.paid, balance].some(value => !Number.isSafeInteger(value))) throw new HTTPException(409, { message: "The report totals need review." });
  return c.json({ from: from ?? null, to: to ?? null, basis: "order_created" as const, ...totals, balance });
});

app.get("/branches/:branchId/orders/:orderId", async c => {
  const access = await accessFor(c, "orders:read");
  const id = positiveId(c.req.param("orderId"));
  if (id === undefined) throw new HTTPException(404, { message: "Order not found." });
  const [found] = await guardedFinancialRead(async () => await db.select({ ...orderColumns, customerName: order.customerName, customerPhone: order.customerPhone }).from(order)
    .where(and(eq(order.id, id), eq(order.branchId, access.branchId), branchAccessStillAllowed(access))).limit(1));
  if (!found) throw new HTTPException(404, { message: "Order not found." });
  if (!Number.isSafeInteger(found.totalAmount) || found.totalAmount < 0 || !Number.isSafeInteger(found.paymentAmount) || found.paymentAmount < 0) throw new HTTPException(409, { message: "The financial totals need review." });
  return c.json(found);
});

app.route("/", branchInvoices);
app.route("/", branchAppointments);
app.route("/", branchTracking);
app.route("/", branchScheduling);
app.route("/", branchStaff);
app.route("/", branchCustomer);
app.route("/", branchCustomerRecords);
export default app;

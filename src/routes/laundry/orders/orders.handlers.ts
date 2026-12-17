import { and, desc, eq, exists, gte, isNull, lte, sql } from "drizzle-orm";
import type { Client } from "@libsql/client";
import { drizzle } from "drizzle-orm/libsql";
import * as HttpStatusCodes from "stoker/http-status-codes";

import type { AppRouteHandler } from "@/lib/types";

import db from "@/db";
import env from "@/env";
import { idempotency, image, laundryItem, log, message, order, payment } from "@/db/schema/order";
import { laundryCategories } from "@/db/schema/laundry-categories";
import { HTTPException } from "hono/http-exception";
import { requireCurrentSession } from "@/lib/current-session";
import { createHash } from "node:crypto";
import { ORDER_STAGES } from "@/lib/stages";
import { generateOrderId, validatePhoneNumber } from "@/lib/utils";
import { idempotencyKeyPattern, scopedOperationId } from "@/lib/idempotency";
import { packingReadiness } from "@/routes/tracked-units/packing-readiness";
import { customerTracking, customerUpdates } from "@/db/schema/customer-tracking";
import { attachPrivateUpload } from '@/routes/private-media/private-upload';
import { MAX_WHATSAPP_IMAGE_BYTES } from '@/routes/private-media/delivery-limits';
import { customerMilestones, recordMilestone } from "@/routes/customer-tracking/customer-events";

import type { Create, GetOne, GetPublic, GetReport, List, ListLaundryItems, ListPayments, MakePayment, UpdateStatus } from "./orders.routes";

// Legacy rows have no historical price. Keep it null instead of substituting
// today's price, which could misstate what was charged at the time.
function historicalItems<T extends { laundryItems: Array<any> }>(value: T, userId: number): T {
  return { ...value, laundryItems: value.laundryItems.map(item => {
    const category = item.laundryCategory;
    if (!category) return { ...item, laundryCategory: null };
    if (category.branchId !== null || category.ownerId !== userId) return { ...item, laundryCategory: { id: item.laundryCategoryId, name: item.serviceName ?? "Service unavailable", unit: item.serviceUnit ?? "item", unitPrice: item.unitPrice } };
    return { ...item, laundryCategory: { ...category, name: item.serviceName ?? category.name, unit: item.serviceUnit ?? category.unit, unitPrice: item.unitPrice } };
  }) };
}
function requestKey(c: any, operation: string, payload: unknown) {
  const key = c.req.header("Idempotency-Key");
  if (!key) return null; // Backward compatibility for older mobile releases.
  if (!idempotencyKeyPattern.test(key)) throw new HTTPException(400, { message: "Invalid idempotency key" });
  const actor = c.get("user") as { id: number };
  return { id: scopedOperationId(actor.id, operation, key), requestHash: createHash("sha256").update(JSON.stringify(payload)).digest("hex") };
}
const owner = (c: any) => (c.get("user") as { id: number }).id;

export const create: AppRouteHandler<Create> = async (c) => {
  const { laundryItems, images, customerNotifications, ...data } = c.req.valid("json");
  const validatedPhoneNumber = validatePhoneNumber(data.customerPhone);

  if (validatedPhoneNumber.status === "error") {
    return c.json(
      {
        message: "Invalid phone number",
      },
      HttpStatusCodes.BAD_REQUEST,
    );
  }

  // OpenWA fetches image URLs server-side. Only accept the configured app's
  // public Cloudinary upload location, never arbitrary internal URLs.
  const pilot=c.get('privateMediaPilotAvailable' as never) === true;
  const staged=(img:{url:string;publicId:string}) => pilot && img.url==='private://staged' && /^private-stage:[a-f0-9]{64}$/.test(img.publicId);
  if (images.some((img) => {
    if(staged(img)) return false;
    try {
      const url = new URL(img.url);
      return url.protocol !== "https:" || url.hostname !== "res.cloudinary.com" || !url.pathname.startsWith("/dce9cwtpw/");
    }
    catch { return true; }
  })) return c.json({ message: "Invalid image URL." }, HttpStatusCodes.BAD_REQUEST);

  const orderId = generateOrderId();
  const key = requestKey(c, "create-order", { data, laundryItems, images, customerNotifications: customerNotifications ?? 'legacy-omitted' });
  const oldOmittedKey = customerNotifications === undefined ? requestKey(c, "create-order", { data, laundryItems, images, customerNotifications: false }) : null;
  const legacyImplicit = customerNotifications === undefined && !images.some(staged);
  const legacyNotifications = legacyImplicit || customerNotifications === true;

  const _order = await db.transaction(async (tx) => {
    await requireCurrentSession(tx, c);
    if (key) {
      const previous = await tx.query.idempotency.findFirst({ where: eq(idempotency.id, key.id) });
      if (previous) {
        if (previous.requestHash !== key.requestHash && previous.requestHash !== oldOmittedKey?.requestHash) throw new HTTPException(409, { message: "This request was already used for different order details. Check your orders before retrying." });
        const existing = await tx.query.order.findFirst({ where: and(eq(order.id, previous.resourceId), eq(order.ownerId, owner(c)), isNull(order.branchId)) });
        if (!existing) throw new HTTPException(409, { message: "Previous order could not be found" });
        return existing;
      }
    }
    // Existing keyed requests must remain recoverable after a cutover, but a
    // private-media deployment must not create new public photo references.
    if (pilot && images.some(img => !staged(img))) throw new HTTPException(400, { message: "Upload photos again using the current app before saving this order." });
    const userId = (c.get("user") as unknown as { id: number }).id;
    const categories = await Promise.all(laundryItems.map(item => tx.query.laundryCategories.findFirst({ where: and(eq(laundryCategories.id, item.laundryCategoryId), eq(laundryCategories.ownerId, userId), isNull(laundryCategories.branchId)) })));
    if (categories.some(category => !category || !category.active)) throw new HTTPException(400, { message: "A selected service is unavailable. Refresh and try again." });
    if (laundryItems.some((item, index) => item.expectedUnitPrice !== undefined && item.expectedUnitPrice !== categories[index]!.unitPrice)) throw new HTTPException(400, { message: "A service price changed. Refresh and review your order." });
    const calculatedTotal = laundryItems.reduce((sum, item, index) => sum + item.quantity * categories[index]!.unitPrice, 0);
    if (!Number.isSafeInteger(calculatedTotal) || calculatedTotal !== data.totalAmount) throw new HTTPException(400, { message: "The service total changed. Refresh and review your order." });
    const [created] = await tx.insert(order).values({ ...data, ownerId: userId, customerPhone: validatedPhoneNumber.phone, orderNumber: orderId, status: ORDER_STAGES[1] }).returning();
    const [createdLog] = await tx.insert(log).values({ orderId: created.id, stage: ORDER_STAGES[1], description: "Order created" }).returning();
    if (!legacyImplicit) {
      await tx.insert(customerTracking).values({ orderId: created.id, notificationsEnabled: customerNotifications === true });
      await tx.insert(customerUpdates).values({ orderId: created.id, kind: "settings_changed", reason: JSON.stringify({ showMilestones: true, showEstimate: false, showPayments: false, notificationsEnabled: customerNotifications === true }), actorId: userId });
    }
    if (laundryItems.length) {
      await tx.insert(laundryItem).values(laundryItems.map((item, index) => ({ laundryCategoryId: item.laundryCategoryId, quantity: item.quantity, orderId: created.id, serviceName: categories[index]!.name, serviceUnit: categories[index]!.unit, unitPrice: categories[index]!.unitPrice })));
    }
    const privateImageIds: string[] = [];
    if (images.length) {
      for(const img of images) {
        const [saved]=await tx.insert(image).values({ ...img, orderId:created.id }).returning();
        if(staged(img)) {
          const attached=await attachPrivateUpload(tx,{id:img.publicId.slice('private-stage:'.length),actor:c.get('user') as unknown as {id:number;version?:number},branchId:null,target:{imageId:saved.id}});
          if(customerNotifications && env.PRIVATE_IMAGE_DELIVERY_ENABLED === 'true' && attached.sizeBytes > MAX_WHATSAPP_IMAGE_BYTES) throw new HTTPException(400,{message:'Images sent through WhatsApp must be 17 MiB or smaller. Choose a smaller image or turn off customer notifications.'});
          await tx.update(image).set({url:`/private-media/${attached.id}`,publicId:`private:${attached.id}`}).where(eq(image.id,saved.id));
          privateImageIds.push(attached.id);
        }
      }
    }
    const trackingLink = env.TRACKING_BASE_URL ? `${env.TRACKING_BASE_URL.replace(/\/$/, "")}/#${created.trackingToken}` : undefined;
    await recordMilestone(tx, { orderId: created.id, orderNumber: created.orderNumber, phone: validatedPhoneNumber.phone, stage: "created", logId: createdLog.id, actorId: userId, trackingLink });
    if(legacyImplicit) {
      const text = [`Hello ${data.customerName}, your laundry order ${created.orderNumber} has been created.`, ...laundryItems.map((item, index) => `${categories[index]!.name}: ${item.quantity}`), `Total: KES ${data.totalAmount}`, `Amount payable: KES ${data.paymentAmount}`, ...(trackingLink ? [`Track your order: ${trackingLink}`] : [])].join('\n');
      await tx.insert(message).values({orderId:created.id,recipient:validatedPhoneNumber.phone,templateName:'order_created',status:'pending',payload:JSON.stringify({kind:'text',text})});
    }
    const legacyImages=images.filter(img=>!staged(img));
    if(legacyNotifications && legacyImages.length) await tx.insert(message).values(legacyImages.map(img=>({orderId:created.id,recipient:validatedPhoneNumber.phone,templateName:'order_image',status:'pending',payload:JSON.stringify({kind:'image',url:img.url,caption:`Laundry order ${created.orderNumber}`})})));
    if(customerNotifications && env.PRIVATE_IMAGE_DELIVERY_ENABLED === 'true' && privateImageIds.length) await tx.insert(message).values(privateImageIds.map(mediaId=>({orderId:created.id,recipient:validatedPhoneNumber.phone,templateName:'private_image',status:'pending',payload:JSON.stringify({kind:'private_image',mediaId,caption:'Your laundry order image'})})));
    if (key) await tx.insert(idempotency).values({ ...key, resourceId: created.id });
    return created;
  });

  // Refetch the order with related data to return
  const orderWithDetails = await db.query.order.findFirst({
    where: and(eq(order.id, _order.id), eq(order.ownerId, owner(c)), isNull(order.branchId)),
    with: {
      laundryItems: {
        with: {
          laundryCategory: true, // Include the related laundryCategory
        },
      },
      payments: true,
      logs: true,
      images: true,
    },
  });

  if (!orderWithDetails) {
    throw new HTTPException(409, { message: "The order is no longer available in this account." });
  }

  return c.json({ message: "Order created successfuly!", data: historicalItems(orderWithDetails, owner(c)) }, HttpStatusCodes.CREATED);
};

export const makePayment: AppRouteHandler<MakePayment> = async (c) => {
  const { id } = c.req.valid("param");
  const data = c.req.valid("json");
  const key = requestKey(c, `payment:${id}`, data);

  const result = await db.transaction(async (tx) => {
    await requireCurrentSession(tx, c);
    if (key) {
      const previous = await tx.query.idempotency.findFirst({ where: eq(idempotency.id, key.id) });
      if (previous) {
        if (previous.requestHash !== key.requestHash) throw new HTTPException(409, { message: "This request was already used for different payment details. Check the order before retrying." });
        const existing = await tx.query.payment.findFirst({ where: eq(payment.id, previous.resourceId), with: { order: true } });
        if (!existing || existing.order?.ownerId !== owner(c) || existing.order.branchId !== null || existing.order.orderNumber !== id) throw new HTTPException(409, { message: "Previous payment could not be found" });
        return { payment: existing };
      }
    }
    const existingOrder = await tx.query.order.findFirst({
      where: and(eq(order.orderNumber, id), eq(order.ownerId, owner(c)), isNull(order.branchId)),
    });
    if (!existingOrder) return { error: "not_found" as const };

    const existingPayments = await tx.query.payment.findMany({
      where: eq(payment.orderId, existingOrder.id),
    });
    const paid = existingPayments.reduce((sum, item) => sum + item.amount, 0);
    const balance = existingOrder.paymentAmount - paid;
    if (balance <= 0) return { error: "paid" as const };
    if (data.amount > balance) return { error: "overpayment" as const };

    const [inserted] = await tx.insert(payment).values({ ...data, orderId: existingOrder.id }).returning();
    if (key) await tx.insert(idempotency).values({ ...key, resourceId: inserted.id });
    if (existingPayments.length === 0 && existingOrder.status === ORDER_STAGES[1]) {
      await tx.update(order).set({ status: ORDER_STAGES[2] }).where(and(eq(order.id, existingOrder.id), eq(order.ownerId, owner(c)), isNull(order.branchId)));
      const [processingLog] = await tx.insert(log).values({
        orderId: existingOrder.id,
        stage: ORDER_STAGES[2],
        description: `KES ${data.amount} payment made and order is processing.`,
      }).returning();
      await recordMilestone(tx, { orderId: existingOrder.id, orderNumber: existingOrder.orderNumber, phone: existingOrder.customerPhone, stage: "processing", logId: processingLog.id, actorId: owner(c) });
    }
    return { payment: inserted };
  });

  if (result.error === "not_found") return c.json({ message: "Order not found." }, HttpStatusCodes.NOT_FOUND);
  if (result.error === "paid") return c.json({ message: "Order already paid." }, HttpStatusCodes.BAD_REQUEST);
  if (result.error === "overpayment") return c.json({ message: "Payment exceeds the outstanding balance." }, HttpStatusCodes.BAD_REQUEST);
  return c.json(result.payment, HttpStatusCodes.OK);
};

export const list: AppRouteHandler<List> = async (c) => {
  const orders = await db.query.order.findMany({
    where: and(eq(order.ownerId, owner(c)), isNull(order.branchId)),
    with: {
      laundryItems: {
        with: {
          laundryCategory: true, // Include the related laundryCategory
        },
      },
      payments: true,
      logs: true,
      images: true,
    },
    orderBy(fields, { desc }) {
      return desc(fields.createdAt);
    },
  });

  return c.json(orders.map(value => historicalItems(value, owner(c))), HttpStatusCodes.OK);
};

export const listLaundryItems: AppRouteHandler<ListLaundryItems> = async (c) => {
  const { id } = c.req.valid("param");

  if (!await db.query.order.findFirst({ where: and(eq(order.id, id), eq(order.ownerId, owner(c)), isNull(order.branchId)) })) throw new HTTPException(404, { message: "Order not found." });

  const currentOrderItems = await db.query.laundryItem.findMany({
    where(fields, operators) {
      return and(operators.eq(fields.orderId, id), exists(db.select({ id: order.id }).from(order).where(and(eq(order.id, fields.orderId), eq(order.ownerId, owner(c)), isNull(order.branchId)))));
    },
    with: {
      laundryCategory: true,
    },
  });

  return c.json(historicalItems({ laundryItems: currentOrderItems }, owner(c)).laundryItems, HttpStatusCodes.OK);
};

export const listPayments: AppRouteHandler<ListPayments> = async (c) => {
  const { id } = c.req.valid("param");

  if (!await db.query.order.findFirst({ where: and(eq(order.id, id), eq(order.ownerId, owner(c)), isNull(order.branchId)) })) throw new HTTPException(404, { message: "Order not found." });

  const currentOrderPayments = await db.query.payment.findMany({
    where(fields, operators) {
      return and(operators.eq(fields.orderId, id), exists(db.select({ id: order.id }).from(order).where(and(eq(order.id, fields.orderId), eq(order.ownerId, owner(c)), isNull(order.branchId)))));
    },
  });

  return c.json(currentOrderPayments, HttpStatusCodes.OK);
};

export const getOne: AppRouteHandler<GetOne> = async (c) => {
  const { id } = c.req.valid("param");

  const orderExists = await db.query.order.findFirst({
    where: and(eq(order.orderNumber, id), eq(order.ownerId, owner(c)), isNull(order.branchId)),
    with: {
      laundryItems: {
        with: {
          laundryCategory: true, // Include the related laundryCategory
        },
      },
      payments: true,
      logs: true,
      images: true,
    },
  });

  if (!orderExists) {
    return c.json(
      {
        message: "Order not found.",
      },
      HttpStatusCodes.NOT_FOUND,
    );
  }

  return c.json(historicalItems(orderExists, owner(c)), HttpStatusCodes.OK);
};

export const getPublic: AppRouteHandler<GetPublic> = async (c) => {
  const { "x-tracking-token": token } = c.req.valid("header");
  c.header("Cache-Control", "no-store");
  const raw = await db.$client.transaction("read");
  try {
    const tx = drizzle(raw as unknown as Client);
    const [found] = await tx.select().from(order).where(and(eq(order.trackingToken, token), isNull(order.branchId)));
    if (!found) { await raw.commit(); return c.json({ message: "Order not found." }, HttpStatusCodes.NOT_FOUND); }
    const [settings] = await tx.select().from(customerTracking).where(eq(customerTracking.orderId, found.id));
    if (settings && !settings.linkActive) { await raw.commit(); return c.json({ message: "Order not found." }, HttpStatusCodes.NOT_FOUND); }
    const logs = (settings?.showMilestones ?? true) ? await tx.select().from(log).where(eq(log.orderId, found.id)) : [];
    const events = logs.filter(entry => customerMilestones[entry.stage]).map(entry => ({ stage: entry.stage, description: customerMilestones[entry.stage], createdAt: entry.createdAt }));
    const updates = settings?.showEstimate ? await tx.select().from(customerUpdates).where(and(eq(customerUpdates.orderId, found.id), eq(customerUpdates.kind, "estimate"))).orderBy(desc(customerUpdates.id)).limit(1) : [];
    const payments = settings?.showPayments ? await tx.select().from(payment).where(eq(payment.orderId, found.id)) : [];
    const paid = payments.reduce((sum, item) => sum + item.amount, 0);
    await raw.commit();
    return c.json({ orderNumber: found.orderNumber, createdAt: (settings?.showMilestones ?? true) ? found.createdAt : null, milestones: events, pickupEstimate: updates[0]?.estimateAt ?? null, paymentSummary: settings?.showPayments ? { amountDue: found.paymentAmount, paid, balance: Math.max(0, found.paymentAmount - paid) } : null }, HttpStatusCodes.OK);
  } catch (error) { try { await raw.rollback(); } catch {} throw error; } finally { raw.close(); }
};

// report
export const getReport: AppRouteHandler<GetReport> = async (c) => {
  const { from, to, page = 1, limit = 10 } = c.req.valid("query");

  const offset = (page - 1) * limit;

  const whereConditions = [eq(order.ownerId, owner(c)), isNull(order.branchId)];

  // validate from and to dates overlapping
  if (from && to) {
    const fromDate = new Date(from);
    const toDate = new Date(to);

    if (fromDate > toDate) {
      return c.json(
        {
          message: "Invalid date range: 'from' date cannot be after 'to' date.",
        },
        HttpStatusCodes.BAD_REQUEST,
      );
    }
  }

  // Ensure `from` and `to` are valid ISO date strings before using them
  if (from) {
    const fromDate = new Date(from);
    if (!Number.isNaN(fromDate.getTime())) {
      whereConditions.push(gte(order.createdAt, fromDate)); // Use ISO string for database comparison
    }
  }

  if (to) {
    const toDate = new Date(to);
    if (!Number.isNaN(toDate.getTime())) {
      whereConditions.push(lte(order.createdAt, toDate)); // Use Date object for database comparison
    }
  }

  const whereClause = whereConditions.length > 0 ? and(...whereConditions) : undefined;

  // Get total count
  const totalCountResult = await db
    .select({ count: sql<number>`count(*)` })
    .from(order)
    .where(whereClause);

  const totalCount = totalCountResult[0]?.count ?? 0;
  const totalPages = Math.ceil(totalCount / limit);

  // Get paginated orders
  const paginatedOrders = await db
    .select()
    .from(order)
    .where(whereClause)
    .limit(limit)
    .offset(offset)
    .orderBy(desc(order.paymentAmount));

  // Fetch total amount of matching orders
  const totalAmountResult = await db
    .select({ totalAmount: sql<number>`sum(${order.paymentAmount})` })
    .from(order)
    .where(whereClause);

  const totalAmount = totalAmountResult[0]?.totalAmount ?? 0;

  return c.json(
    {
      orders: paginatedOrders,
      totalAmount,
      meta: {
        pageSize: limit,
        currentPage: page,
        totalPages,
        totalCount,
      },
    },
    HttpStatusCodes.OK,
  );
};

export const updateStatus: AppRouteHandler<UpdateStatus> = async (c) => {
  const { id } = c.req.valid("param");
  const { status } = c.req.valid("json");

  const result = await db.transaction(async (tx) => {
    await requireCurrentSession(tx, c);
    const existing = await tx.query.order.findFirst({ where: and(eq(order.orderNumber, id), eq(order.ownerId, owner(c)), isNull(order.branchId)) });
    if (!existing) return { error: "not_found" as const };
    if (existing.status === status) return { updated: existing };
    if (status === "completed" && !["created", "processing"].includes(existing.status)) return { error: "invalid_stage" as const };
    if ((status === "completed" || status === "collected") && !(await packingReadiness(tx, existing.id)).ready) return { error: "packing_incomplete" as const };
    if (status === "collected") {
      if (existing.status !== "completed") return { error: "invalid_stage" as const };
      const payments = await tx.query.payment.findMany({ where: eq(payment.orderId, existing.id) });
      if (payments.reduce((sum, item) => sum + item.amount, 0) < existing.paymentAmount) return { error: "unpaid" as const };
    }
    const [updated] = await tx.update(order).set({ status }).where(and(eq(order.id, existing.id), eq(order.ownerId, owner(c)), isNull(order.branchId))).returning();
    const description = status === "completed" ? "Order completed and ready for pickup." : "Order collected by customer.";
    const [statusLog] = await tx.insert(log).values({ orderId: existing.id, stage: status, description }).returning();
    const phone = validatePhoneNumber(existing.customerPhone);
    if (phone.status === "ok") {
      await recordMilestone(tx, { orderId: existing.id, orderNumber: existing.orderNumber, phone: phone.phone, stage: status, logId: statusLog.id, actorId: owner(c) });
    }
    return { updated };
  });
  if (result.error === "not_found") return c.json({ message: "Order not found." }, HttpStatusCodes.NOT_FOUND);
  if (result.error === "unpaid") return c.json({ message: "Order payment not cleared. Cannot collect the order." }, HttpStatusCodes.BAD_REQUEST);
  if (result.error === "invalid_stage") return c.json({ message: "Invalid order status transition." }, HttpStatusCodes.BAD_REQUEST);
  if (result.error === "packing_incomplete") return c.json({ message: "Packing is incomplete. Check missing units and resolve packing exceptions before updating this order." }, HttpStatusCodes.BAD_REQUEST);
  return c.json({ message: "Order status updated successfully!", data: result.updated }, HttpStatusCodes.OK);
};

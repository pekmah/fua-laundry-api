import { and, desc, eq, gte, lte, sql } from "drizzle-orm";
import * as HttpStatusCodes from "stoker/http-status-codes";

import type { AppRouteHandler } from "@/lib/types";

import db from "@/db";
import env from "@/env";
import { idempotency, image, laundryItem, log, message, order, payment } from "@/db/schema/order";
import { laundryCategories } from "@/db/schema/laundry-categories";
import { HTTPException } from "hono/http-exception";
import { createHash } from "node:crypto";
import { ORDER_STAGES } from "@/lib/stages";
import { generateOrderId, validatePhoneNumber } from "@/lib/utils";
import { idempotencyKeyPattern, scopedOperationId } from "@/lib/idempotency";

import type { Create, GetOne, GetPublic, GetReport, List, ListLaundryItems, ListPayments, MakePayment, UpdateStatus } from "./orders.routes";

// Legacy rows have no historical price. Keep it null instead of substituting
// today's price, which could misstate what was charged at the time.
function historicalItems<T extends { laundryItems: Array<any> }>(value: T): T {
  return { ...value, laundryItems: value.laundryItems.map(item => ({ ...item, laundryCategory: item.laundryCategory && { ...item.laundryCategory, name: item.serviceName ?? item.laundryCategory.name, unit: item.serviceUnit ?? item.laundryCategory.unit, unitPrice: item.unitPrice } })) };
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
  const { laundryItems, images, ...data } = c.req.valid("json");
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
  if (images.some((img) => {
    try {
      const url = new URL(img.url);
      return url.protocol !== "https:" || url.hostname !== "res.cloudinary.com" || !url.pathname.startsWith("/dce9cwtpw/");
    }
    catch { return true; }
  })) return c.json({ message: "Invalid image URL." }, HttpStatusCodes.BAD_REQUEST);

  const orderId = generateOrderId();
  const key = requestKey(c, "create-order", { data, laundryItems, images });

  const _order = await db.transaction(async (tx) => {
    if (key) {
      const previous = await tx.query.idempotency.findFirst({ where: eq(idempotency.id, key.id) });
      if (previous) {
        if (previous.requestHash !== key.requestHash) throw new HTTPException(409, { message: "This request was already used for different order details. Check your orders before retrying." });
        const existing = await tx.query.order.findFirst({ where: and(eq(order.id, previous.resourceId), eq(order.ownerId, owner(c))) });
        if (!existing) throw new HTTPException(409, { message: "Previous order could not be found" });
        return existing;
      }
    }
    const userId = (c.get("user") as unknown as { id: number }).id;
    const categories = await Promise.all(laundryItems.map(item => tx.query.laundryCategories.findFirst({ where: and(eq(laundryCategories.id, item.laundryCategoryId), eq(laundryCategories.ownerId, userId)) })));
    if (categories.some(category => !category || !category.active)) throw new HTTPException(400, { message: "A selected service is unavailable. Refresh and try again." });
    if (laundryItems.some((item, index) => item.expectedUnitPrice !== undefined && item.expectedUnitPrice !== categories[index]!.unitPrice)) throw new HTTPException(400, { message: "A service price changed. Refresh and review your order." });
    const calculatedTotal = laundryItems.reduce((sum, item, index) => sum + item.quantity * categories[index]!.unitPrice, 0);
    if (!Number.isSafeInteger(calculatedTotal) || calculatedTotal !== data.totalAmount) throw new HTTPException(400, { message: "The service total changed. Refresh and review your order." });
    const [created] = await tx.insert(order).values({ ...data, ownerId: userId, customerPhone: validatedPhoneNumber.phone, orderNumber: orderId, status: ORDER_STAGES[1] }).returning();
    await tx.insert(log).values({ orderId: created.id, stage: ORDER_STAGES[1], description: "Order created" });
    if (laundryItems.length) {
      await tx.insert(laundryItem).values(laundryItems.map((item, index) => ({ laundryCategoryId: item.laundryCategoryId, quantity: item.quantity, orderId: created.id, serviceName: categories[index]!.name, serviceUnit: categories[index]!.unit, unitPrice: categories[index]!.unitPrice })));
    }
    if (images.length) {
      await tx.insert(image).values(images.map(img => ({ ...img, orderId: created.id })));
    }
    const categoryNames = laundryItems.map((item, index) => `${categories[index]!.name}: ${item.quantity}`);
    const trackingLink = env.TRACKING_BASE_URL ? `${env.TRACKING_BASE_URL.replace(/\/$/, "")}/#${created.trackingToken}` : undefined;
    const text = [`Hello ${data.customerName}, your laundry order ${created.orderNumber} has been created.`, ...categoryNames, `Total: KES ${data.totalAmount}`, `Amount payable: KES ${data.paymentAmount}`, ...(trackingLink ? [`Track your order: ${trackingLink}`] : [])].join("\n");
    await tx.insert(message).values({ orderId: created.id, status: "pending", recipient: validatedPhoneNumber.phone, templateName: "order_created", payload: JSON.stringify({ kind: "text", text }) });
    if (images.length) {
      await tx.insert(message).values(images.map(img => ({ orderId: created.id, status: "pending", recipient: validatedPhoneNumber.phone, templateName: "order_image", payload: JSON.stringify({ kind: "image", url: img.url, caption: `Laundry order ${created.orderNumber}` }) })));
    }
    if (key) await tx.insert(idempotency).values({ ...key, resourceId: created.id });
    return created;
  });

  // Refetch the order with related data to return
  const orderWithDetails = await db.query.order.findFirst({
    where: eq(order.id, _order.id),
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
    return c.json({ message: "Order not found.", data: _order }, HttpStatusCodes.CREATED);
  }

  return c.json({ message: "Order created successfuly!", data: historicalItems(orderWithDetails) }, HttpStatusCodes.CREATED);
};

export const makePayment: AppRouteHandler<MakePayment> = async (c) => {
  const { id } = c.req.valid("param");
  const data = c.req.valid("json");
  const key = requestKey(c, `payment:${id}`, data);

  const result = await db.transaction(async (tx) => {
    if (key) {
      const previous = await tx.query.idempotency.findFirst({ where: eq(idempotency.id, key.id) });
      if (previous) {
        if (previous.requestHash !== key.requestHash) throw new HTTPException(409, { message: "This request was already used for different payment details. Check the order before retrying." });
        const existing = await tx.query.payment.findFirst({ where: eq(payment.id, previous.resourceId), with: { order: true } });
        if (!existing || existing.order?.ownerId !== owner(c) || existing.order.orderNumber !== id) throw new HTTPException(409, { message: "Previous payment could not be found" });
        return { payment: existing };
      }
    }
    const existingOrder = await tx.query.order.findFirst({
      where: and(eq(order.orderNumber, id), eq(order.ownerId, owner(c))),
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
      await tx.update(order).set({ status: ORDER_STAGES[2] }).where(eq(order.id, existingOrder.id));
      await tx.insert(log).values({
        orderId: existingOrder.id,
        stage: ORDER_STAGES[2],
        description: `KES ${data.amount} payment made and order is processing.`,
      });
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
    where: eq(order.ownerId, owner(c)),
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

  return c.json(orders.map(historicalItems), HttpStatusCodes.OK);
};

export const listLaundryItems: AppRouteHandler<ListLaundryItems> = async (c) => {
  const { id } = c.req.valid("param");

  if (!await db.query.order.findFirst({ where: and(eq(order.id, id), eq(order.ownerId, owner(c))) })) throw new HTTPException(404, { message: "Order not found." });

  const currentOrderItems = await db.query.laundryItem.findMany({
    where(fields, operators) {
      return operators.eq(fields.orderId, id);
    },
    with: {
      laundryCategory: true,
    },
  });

  return c.json(historicalItems({ laundryItems: currentOrderItems }).laundryItems, HttpStatusCodes.OK);
};

export const listPayments: AppRouteHandler<ListPayments> = async (c) => {
  const { id } = c.req.valid("param");

  if (!await db.query.order.findFirst({ where: and(eq(order.id, id), eq(order.ownerId, owner(c))) })) throw new HTTPException(404, { message: "Order not found." });

  const currentOrderPayments = await db.query.payment.findMany({
    where(fields, operators) {
      return operators.eq(fields.orderId, id);
    },
  });

  return c.json(currentOrderPayments, HttpStatusCodes.OK);
};

export const getOne: AppRouteHandler<GetOne> = async (c) => {
  const { id } = c.req.valid("param");

  const orderExists = await db.query.order.findFirst({
    where: and(eq(order.orderNumber, id), eq(order.ownerId, owner(c))),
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

  return c.json(historicalItems(orderExists), HttpStatusCodes.OK);
};

export const getPublic: AppRouteHandler<GetPublic> = async (c) => {
  const { "x-tracking-token": token } = c.req.valid("header");
  const found = await db.query.order.findFirst({
    where: eq(order.trackingToken, token),
    with: { laundryItems: { with: { laundryCategory: true } }, payments: true, logs: true, images: true },
  });
  c.header("Cache-Control", "no-store");
  if (!found) return c.json({ message: "Order not found." }, HttpStatusCodes.NOT_FOUND);
  const { trackingToken: _trackingToken, ownerId: _ownerId, ...safeOrder } = historicalItems(found);
  return c.json({
    ...safeOrder,
    customerPhone: `***${found.customerPhone.slice(-3)}`,
    payments: found.payments.map(({ otherDetails: _otherDetails, ...item }) => item),
  }, HttpStatusCodes.OK);
};

// report
export const getReport: AppRouteHandler<GetReport> = async (c) => {
  const { from, to, page = 1, limit = 10 } = c.req.valid("query");

  const offset = (page - 1) * limit;

  const whereConditions = [eq(order.ownerId, owner(c))];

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
    const existing = await tx.query.order.findFirst({ where: and(eq(order.orderNumber, id), eq(order.ownerId, owner(c))) });
    if (!existing) return { error: "not_found" as const };
    if (existing.status === status) return { updated: existing };
    if (status === "completed" && !["created", "processing"].includes(existing.status)) return { error: "invalid_stage" as const };
    if (status === "collected") {
      if (existing.status !== "completed") return { error: "invalid_stage" as const };
      const payments = await tx.query.payment.findMany({ where: eq(payment.orderId, existing.id) });
      if (payments.reduce((sum, item) => sum + item.amount, 0) < existing.paymentAmount) return { error: "unpaid" as const };
    }
    const [updated] = await tx.update(order).set({ status }).where(eq(order.id, existing.id)).returning();
    const description = status === "completed" ? "Order completed and ready for pickup." : "Order collected by customer.";
    await tx.insert(log).values({ orderId: existing.id, stage: status, description });
    const phone = validatePhoneNumber(existing.customerPhone);
    if (phone.status === "ok") {
      const text = `Hello ${existing.customerName}, your laundry order ${existing.orderNumber} is ${status === "completed" ? "ready for pickup" : "marked as collected"}.`;
      await tx.insert(message).values({ orderId: existing.id, status: "pending", recipient: phone.phone, templateName: `order_${status}`, payload: JSON.stringify({ kind: "text", text }) });
    }
    return { updated };
  });
  if (result.error === "not_found") return c.json({ message: "Order not found." }, HttpStatusCodes.NOT_FOUND);
  if (result.error === "unpaid") return c.json({ message: "Order payment not cleared. Cannot collect the order." }, HttpStatusCodes.BAD_REQUEST);
  if (result.error === "invalid_stage") return c.json({ message: "Invalid order status transition." }, HttpStatusCodes.BAD_REQUEST);
  return c.json({ message: "Order status updated successfully!", data: result.updated }, HttpStatusCodes.OK);
};

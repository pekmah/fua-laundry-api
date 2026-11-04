import { and, desc, eq, gte, lte, sql } from "drizzle-orm";
import * as HttpStatusCodes from "stoker/http-status-codes";

import type { AppRouteHandler } from "@/lib/types";

import db from "@/db";
import env from "@/env";
import { image, laundryItem, log, message, order, payment } from "@/db/schema/order";
import { ORDER_STAGES } from "@/lib/stages";
import { generateOrderId, validatePhoneNumber } from "@/lib/utils";

import type { Create, GetOne, GetPublic, GetReport, List, ListLaundryItems, ListPayments, MakePayment, UpdateStatus } from "./orders.routes";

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

  const _order = await db.transaction(async (tx) => {
    const [created] = await tx.insert(order).values({ ...data, customerPhone: validatedPhoneNumber.phone, orderNumber: orderId, status: ORDER_STAGES[1] }).returning();
    await tx.insert(log).values({ orderId: created.id, stage: ORDER_STAGES[1], description: "Order created" });
    if (laundryItems.length) {
      await tx.insert(laundryItem).values(laundryItems.map(item => ({ ...item, orderId: created.id })));
    }
    if (images.length) {
      await tx.insert(image).values(images.map(img => ({ ...img, orderId: created.id })));
    }
    const categoryNames = await Promise.all(laundryItems.map(async (item) => {
      const category = await tx.query.laundryCategories.findFirst({ where: (fields, operators) => operators.eq(fields.id, item.laundryCategoryId) });
      return `${category?.name ?? `Item ${item.laundryCategoryId}`}: ${item.quantity}`;
    }));
    const trackingLink = env.TRACKING_BASE_URL ? `${env.TRACKING_BASE_URL.replace(/\/$/, "")}/#${created.trackingToken}` : undefined;
    const text = [`Hello ${data.customerName}, your laundry order ${created.orderNumber} has been created.`, ...categoryNames, `Total: KES ${data.totalAmount}`, `Amount payable: KES ${data.paymentAmount}`, ...(trackingLink ? [`Track your order: ${trackingLink}`] : [])].join("\n");
    await tx.insert(message).values({ orderId: created.id, status: "pending", recipient: validatedPhoneNumber.phone, templateName: "order_created", payload: JSON.stringify({ kind: "text", text }) });
    if (images.length) {
      await tx.insert(message).values(images.map(img => ({ orderId: created.id, status: "pending", recipient: validatedPhoneNumber.phone, templateName: "order_image", payload: JSON.stringify({ kind: "image", url: img.url, caption: `Laundry order ${created.orderNumber}` }) })));
    }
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

  return c.json({ message: "Order created successfuly!", data: orderWithDetails }, HttpStatusCodes.CREATED);
};

export const makePayment: AppRouteHandler<MakePayment> = async (c) => {
  const { id } = c.req.valid("param");
  const data = c.req.valid("json");

  const result = await db.transaction(async (tx) => {
    const existingOrder = await tx.query.order.findFirst({
      where: eq(order.orderNumber, id),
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

  return c.json(orders, HttpStatusCodes.OK);
};

export const listLaundryItems: AppRouteHandler<ListLaundryItems> = async (c) => {
  const { id } = c.req.valid("param");

  const currentOrderItems = await db.query.laundryItem.findMany({
    where(fields, operators) {
      return operators.eq(fields.orderId, id);
    },
    with: {
      laundryCategory: true,
    },
  });

  return c.json(currentOrderItems, HttpStatusCodes.OK);
};

export const listPayments: AppRouteHandler<ListPayments> = async (c) => {
  const { id } = c.req.valid("param");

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
    where(fields, operators) {
      return operators.eq(fields.orderNumber, id);
    },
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

  return c.json(orderExists, HttpStatusCodes.OK);
};

export const getPublic: AppRouteHandler<GetPublic> = async (c) => {
  const { "x-tracking-token": token } = c.req.valid("header");
  const found = await db.query.order.findFirst({
    where: eq(order.trackingToken, token),
    with: { laundryItems: { with: { laundryCategory: true } }, payments: true, logs: true, images: true },
  });
  c.header("Cache-Control", "no-store");
  if (!found) return c.json({ message: "Order not found." }, HttpStatusCodes.NOT_FOUND);
  const { trackingToken: _trackingToken, ...safeOrder } = found;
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

  const whereConditions = [];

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
    const existing = await tx.query.order.findFirst({ where: eq(order.orderNumber, id) });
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

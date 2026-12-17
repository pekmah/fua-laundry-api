import { compareSync, genSaltSync, hashSync } from "bcrypt-ts";
import { and, desc, eq, gt, gte, isNull, lt, like, ne, notExists, or, inArray, sql } from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";
import db from "@/db";
import { adminAudit, users } from "@/db/schema/auth";
import { laundryCategories } from "@/db/schema/laundry-categories";
import { log, message, order, payment } from "@/db/schema/order";
import { branchMemberships } from "@/db/schema/tenancy";
import { createRouter } from "@/lib/create-app";
import { messagePermitted } from "@/lib/message-preferences";
import { isEmailConflict, normalizeEmail } from "@/lib/email-identity";
import { isPricingConflict } from "@/lib/pricing-conflict";

const app = createRouter();
const actor = (c: any) => c.get("user") as { id: number; role: string; version?: number };
const publicUser = { id: users.id, name: users.name, email: users.email, role: users.role, active: users.active, mustChangePassword: users.mustChangePassword, createdAt: users.createdAt };
const password = z.string().min(12).max(72).refine(s => Buffer.byteLength(s) <= 72, "Password must be at most 72 bytes");
const account = z.object({ name: z.string().trim().min(1).max(100), email: z.string().trim().email().max(254).transform(s => s.toLowerCase()), role: z.enum(["admin", "staff"]), password });
const changes = account.omit({ password: true }).partial().extend({ active: z.boolean().optional() }).strict();
const service = z.object({ name: z.string().trim().min(1).max(120), unit: z.string().trim().min(1).max(40), unitPrice: z.number().int().min(0).max(100000000), active: z.boolean().optional() }).strict();
const idOf = (value: string) => /^\d+$/.test(value) && Number.isSafeInteger(Number(value)) && Number(value) > 0 ? Number(value) : 0;
const readBody = async (c: any) => c.req.json().catch(() => null);
const audit = (actorId: number, action: string, target: string, details?: object) => ({ actorId, action, target, details: details ? JSON.stringify(details) : null });

// Revalidate the principal inside every privileged write transaction. Middleware
// alone cannot protect a request that was already in flight during revocation.
export async function requireLiveAdmin(tx: Parameters<Parameters<typeof db.transaction>[0]>[0], principal: { id: number; version?: number }) {
  const [live] = await tx.select({ id: users.id }).from(users).where(and(eq(users.id, principal.id), eq(users.role, "admin"), eq(users.active, true), eq(users.mustChangePassword, false), eq(users.tokenVersion, principal.version ?? 0)));
  if (!live) throw new HTTPException(401, { message: "Your administrator session has changed" });
}


app.post("/account/change-password", async (c) => {
  const input = z.object({ currentPassword: z.string().min(1).max(72), newPassword: password }).safeParse(await readBody(c));
  if (!input.success) return c.json({ message: "A current password and new password of at least 12 characters are required" }, 422);
  const user = await db.query.users.findFirst({ where: eq(users.id, actor(c).id) });
  if (!user || !compareSync(input.data.currentPassword, user.password)) return c.json({ message: "Invalid current password" }, 400);
  if (user.mustChangePassword && user.passwordExpiresAt && user.passwordExpiresAt.getTime() <= Date.now()) return c.json({ message: "Temporary password expired" }, 401);
  if (compareSync(input.data.newPassword, user.password)) return c.json({ message: "Choose a different password" }, 400);
  const newHash = hashSync(input.data.newPassword, genSaltSync(10));
  const changed = await db.transaction(async tx => {
    // The reset or deactivation may have happened after the middleware and
    // password check. Only the exact account state we verified may be changed.
    const [updated] = await tx.update(users).set({ password: newHash, mustChangePassword: false, passwordExpiresAt: null, tokenVersion: sql`${users.tokenVersion} + 1` }).where(and(
      eq(users.id, user.id), eq(users.active, true), eq(users.password, user.password),
      eq(users.tokenVersion, actor(c).version ?? 0),
      or(eq(users.mustChangePassword, false), isNull(users.passwordExpiresAt), gt(users.passwordExpiresAt, new Date())),
    )).returning({ id: users.id });
    if (updated) await tx.insert(adminAudit).values(audit(user.id, "password.changed", `user:${user.id}`));
    return !!updated;
  });
  if (!changed) return c.json({ message: "Your account or session changed. Sign in again or contact an administrator." }, 409);
  return c.json({ message: "Password changed. Sign in again." });
});

app.get("/admin/me", async c => {
  const [user] = await db.select(publicUser).from(users).where(eq(users.id, actor(c).id));
  return c.json(user);
});

app.get("/admin/users", async c => {
  const q = (c.req.query("q") || "").trim().slice(0, 100);
  return c.json(await db.select(publicUser).from(users).where(and(notExists(db.select({id:branchMemberships.id}).from(branchMemberships).where(eq(branchMemberships.userId,users.id))),q ? or(like(users.name, `%${q}%`), like(users.email, `%${q}%`)) : undefined)).orderBy(users.name));
});

// Platform privileges are independent of branch membership and credentials.
// Return only account IDs here: the regular account directory excludes branch
// members, and this endpoint must not reveal their contact or branch details.
app.get("/admin/platform-admins", async c => c.json(await db.select({ id: users.id }).from(users).where(and(eq(users.role, "admin"), eq(users.active, true))).orderBy(users.id)));

app.post("/admin/platform-admins/:id/revoke", async c => {
  const id = idOf(c.req.param("id"));
  if (!id) return c.json({ message: "Invalid account" }, 422);
  if (id === actor(c).id) return c.json({ message: "You cannot demote your own account" }, 409);
  const result = await db.transaction(async tx => {
    // Recheck the acting session while holding the transaction, so a recently
    // demoted administrator cannot race another privilege change.
    await requireLiveAdmin(tx, actor(c));
    const [updated] = await tx.update(users).set({ role: "staff", tokenVersion: sql`${users.tokenVersion} + 1` }).where(and(eq(users.id, id), eq(users.role, "admin"), eq(users.active, true), sql`(SELECT count(*) FROM users WHERE role = 'admin' AND active = 1) > 1`)).returning({ id: users.id });
    if (!updated) return "missing" as const;
    await tx.insert(adminAudit).values(audit(actor(c).id, "platform_admin.revoked", `user:${id}`, { before: "admin", after: "staff" }));
    return "revoked" as const;
  });
  if (result === "missing") return c.json({ message: "Active administrator not found or last administrator protected" }, 404);
  return c.json({ message: "Platform administrator privileges revoked" });
});

app.post("/admin/users", async c => {
  const input = account.safeParse(await readBody(c));
  if (!input.success) return c.json({ message: "Enter a valid name, email, role and temporary password of at least 12 characters" }, 422);
  if (await db.query.users.findFirst({ where: sql`lower(trim(${users.email})) = ${input.data.email}` })) return c.json({ message: "An account with this email already exists" }, 409);
  try {
    const result = await db.transaction(async tx => {
      await requireLiveAdmin(tx, actor(c));
      const [created] = await tx.insert(users).values({ ...input.data, password: hashSync(input.data.password, genSaltSync(10)), mustChangePassword: true, passwordExpiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000) }).returning(publicUser);
      await tx.insert(adminAudit).values(audit(actor(c).id, "user.created", `user:${created.id}`, { role: created.role }));
      return created;
    });
    return c.json(result, 201);
  } catch (error) {
    if (isEmailConflict(error)) return c.json({ message: "An account with this email already exists" }, 409);
    throw error;
  }
});

app.patch("/admin/users/:id", async c => {
  const id = idOf(c.req.param("id"));
  const input = changes.safeParse(await readBody(c));
  if (!id || !input.success || !Object.keys(input.data).length) return c.json({ message: "Invalid account changes" }, 422);
  if (id === actor(c).id && (input.data.active === false || input.data.role === "staff")) return c.json({ message: "You cannot disable or demote your own account" }, 409);
  try {
    const result = await db.transaction(async tx => {
      await requireLiveAdmin(tx, actor(c));
      const existing = await tx.query.users.findFirst({ where: eq(users.id, id) });
      if (!existing) return "missing" as const;
      const [branchMember] = await tx.select({id:branchMemberships.id}).from(branchMemberships).where(eq(branchMemberships.userId,id)).limit(1);
      if (branchMember) return "missing" as const;
      if (input.data.email && normalizeEmail(input.data.email) !== normalizeEmail(existing.email)) {
        const [membership] = await tx.select({ id: branchMemberships.id }).from(branchMemberships).where(eq(branchMemberships.userId, id)).limit(1);
        if (membership) throw new HTTPException(409, { message: "Branch account email changes require a verified transfer." });
        const collision = await tx.query.users.findFirst({ where: and(ne(users.id, id), sql`lower(trim(${users.email})) = ${input.data.email}`) });
        if (collision) return "duplicate" as const;
      }
      const reducingAdmins = existing.active && existing.role === "admin" && (input.data.active === false || input.data.role === "staff");
      const conditions = reducingAdmins ? and(eq(users.id, id), sql`(SELECT count(*) FROM users WHERE role = 'admin' AND active = 1) > 1`) : eq(users.id, id);
      const revoke = (input.data.active !== undefined && input.data.active !== existing.active) || (input.data.role !== undefined && input.data.role !== existing.role) || (input.data.email !== undefined && input.data.email !== existing.email);
      const [updated] = await tx.update(users).set({ ...input.data, ...(revoke ? { tokenVersion: sql`${users.tokenVersion} + 1` } : {}) }).where(conditions).returning(publicUser);
      if (!updated) return "last_admin" as const;
      await tx.insert(adminAudit).values(audit(actor(c).id, "user.updated", `user:${id}`, { before: { name: existing.name, email: existing.email, role: existing.role, active: existing.active }, after: input.data }));
      return updated;
    });
    if (result === "missing") return c.json({ message: "Account not found" }, 404);
    if (result === "duplicate") return c.json({ message: "An account with this email already exists" }, 409);
    if (result === "last_admin") return c.json({ message: "At least one active administrator is required" }, 409);
    return c.json(result);
  } catch (error) {
    if (isEmailConflict(error)) return c.json({ message: "An account with this email already exists" }, 409);
    throw error;
  }
});

app.post("/admin/users/:id/reset-password", async c => {
  const id = idOf(c.req.param("id"));
  const input = z.object({ password }).safeParse(await readBody(c));
  if (!id || !input.success) return c.json({ message: "A temporary password of at least 12 characters is required" }, 422);
  if (id === actor(c).id) return c.json({ message: "Use change password for your own account" }, 409);
  const changed = await db.transaction(async tx => {
    await requireLiveAdmin(tx, actor(c));
    const [branchMember] = await tx.select({id:branchMemberships.id}).from(branchMemberships).where(eq(branchMemberships.userId,id)).limit(1);
    if (branchMember) return null;
    const [updated] = await tx.update(users).set({ password: hashSync(input.data.password, genSaltSync(10)), mustChangePassword: true, passwordExpiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000), tokenVersion: sql`${users.tokenVersion} + 1` }).where(eq(users.id, id)).returning({ id: users.id });
    if (updated) await tx.insert(adminAudit).values(audit(actor(c).id, "user.password_reset", `user:${id}`));
    return updated;
  });
  return changed ? c.json({ message: "Temporary password set" }) : c.json({ message: "Account not found" }, 404);
});

app.get("/admin/services", async c => {
  const q = (c.req.query("q") || "").trim().slice(0, 100);
  const rawOwner = c.req.query("ownerId");
  const ownerId = rawOwner ? idOf(rawOwner) : actor(c).id;
  if (!ownerId) return c.json({ message: "Invalid account" }, 422);
  return c.json(await db.select().from(laundryCategories).where(and(eq(laundryCategories.ownerId, ownerId), isNull(laundryCategories.branchId), q ? like(laundryCategories.name, `%${q}%`) : undefined)).orderBy(laundryCategories.name));
});

app.post("/admin/services", async c => {
  const input = service.extend({ ownerId: z.number().int().positive().safe().optional() }).safeParse(await readBody(c));
  if (!input.success) return c.json({ message: "Enter a valid name, unit and price" }, 422);
  const { ownerId: requestedOwner, ...values } = input.data;
  const ownerId = requestedOwner ?? actor(c).id;
  try {
    const created = await db.transaction(async tx => {
      await requireLiveAdmin(tx, actor(c));
      const owner = await tx.query.users.findFirst({ where: eq(users.id, ownerId) });
      if (!owner) throw new HTTPException(404, { message: "Account not found" });
      const duplicate = values.active === false ? null : await tx.query.laundryCategories.findFirst({ where: and(eq(laundryCategories.ownerId, ownerId), isNull(laundryCategories.branchId), eq(laundryCategories.active, true), sql`lower(trim(${laundryCategories.name})) = lower(trim(${values.name}))`) });
      if (duplicate) throw new HTTPException(409, { message: "A service with this name already exists" });
      const [item] = await tx.insert(laundryCategories).values({ ...values, ownerId }).returning();
      await tx.insert(adminAudit).values(audit(actor(c).id, "service.created", `service:${item.id}`, { ...values, ownerId }));
      return item;
    });
    return c.json(created, 201);
  } catch (error) {
    if (isPricingConflict(error)) return c.json({ message: "A service with this name already exists" }, 409);
    throw error;
  }
});

app.patch("/admin/services/:id", async c => {
  const id = idOf(c.req.param("id"));
  const input = service.partial().safeParse(await readBody(c));
  if (!id || !input.success || !Object.keys(input.data).length) return c.json({ message: "Invalid service changes" }, 422);
  try {
    const result = await db.transaction(async tx => {
      await requireLiveAdmin(tx, actor(c));
      const before = await tx.query.laundryCategories.findFirst({ where: and(eq(laundryCategories.id, id), isNull(laundryCategories.branchId)) });
      if (!before) return null;
      if (before.ownerId === null) throw new HTTPException(409, { message: "This legacy service needs an identified owner before it can be edited" });
      if ((input.data.active ?? before.active) && (input.data.name || input.data.active === true)) {
        const targetName = input.data.name ?? before.name;
        const duplicate = await tx.query.laundryCategories.findFirst({ where: and(eq(laundryCategories.ownerId, before.ownerId), isNull(laundryCategories.branchId), eq(laundryCategories.active, true), ne(laundryCategories.id, id), sql`lower(trim(${laundryCategories.name})) = lower(trim(${targetName}))`) });
        if (duplicate) throw new HTTPException(409, { message: "A service with this name already exists" });
      }
      const [updated] = await tx.update(laundryCategories).set(input.data).where(and(eq(laundryCategories.id, id), isNull(laundryCategories.branchId))).returning();
      if (!updated) return null;
      await tx.insert(adminAudit).values(audit(actor(c).id, "service.updated", `service:${id}`, { before: { name: before.name, unit: before.unit, unitPrice: before.unitPrice, active: before.active }, after: input.data }));
      return updated;
    });
    return result ? c.json(result) : c.json({ message: "Service not found" }, 404);
  } catch (error) {
    if (isPricingConflict(error)) return c.json({ message: "A service with this name already exists" }, 409);
    throw error;
  }
});

app.get("/admin/dashboard", async c => {
  const [totals] = await db.select({ count: sql<number>`count(*)`, orderValue: sql<number>`coalesce(sum(${order.totalAmount}), 0)`, payable: sql<number>`coalesce(sum(${order.paymentAmount}), 0)` }).from(order).where(isNull(order.branchId));
  const [paid] = await db.select({ amount: sql<number>`coalesce(sum(${payment.amount}), 0)` }).from(payment).innerJoin(order, eq(payment.orderId, order.id)).where(isNull(order.branchId));
  const statuses = await db.select({ status: order.status, count: sql<number>`count(*)` }).from(order).where(isNull(order.branchId)).groupBy(order.status);
  const [messages] = await db.select({ count: sql<number>`count(*)` }).from(message).innerJoin(order, eq(message.orderId, order.id)).where(and(isNull(order.branchId), or(eq(message.status, "failed"), eq(message.status, "unknown"))));
  return c.json({ ...totals, paid: paid.amount, balance: totals.payable - paid.amount, statuses, messagesNeedingReview: messages.count });
});

const validDate = (s: string) => /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(new Date(`${s}T00:00:00Z`).getTime()) && new Date(`${s}T00:00:00Z`).toISOString().slice(0, 10) === s;
app.get("/admin/report", async c => {
  const from = c.req.query("from");
  const to = c.req.query("to");
  if ((from && !validDate(from)) || (to && !validDate(to)) || (from && to && from > to)) return c.json({ message: "Invalid date range" }, 400);
  const start = from ? new Date(`${from}T00:00:00+03:00`) : undefined;
  const end = to ? new Date(new Date(`${to}T00:00:00+03:00`).getTime() + 86400000) : undefined;
  const condition = and(isNull(order.branchId), start ? gte(order.createdAt, start) : undefined, end ? lt(order.createdAt, end) : undefined);
  const [totals] = await db.select({ count: sql<number>`count(*)`, orderValue: sql<number>`coalesce(sum(${order.totalAmount}), 0)`, payable: sql<number>`coalesce(sum(${order.paymentAmount}), 0)` }).from(order).where(condition);
  const [paid] = await db.select({ amount: sql<number>`coalesce(sum(${payment.amount}), 0)` }).from(payment).innerJoin(order, eq(payment.orderId, order.id)).where(condition);
  // Cash received is filtered by the payment timestamp, independently of when
  // its order was created. Keep branch-assigned orders out of this global view.
  const paymentCondition = and(isNull(order.branchId), start ? gte(payment.createdAt, start) : undefined, end ? lt(payment.createdAt, end) : undefined);
  const [received] = await db.select({ amount: sql<number>`coalesce(sum(${payment.amount}), 0)` }).from(payment).innerJoin(order, eq(payment.orderId, order.id)).where(paymentCondition);
  return c.json({ from: from || null, to: to || null, ...totals, paid: paid.amount, balance: totals.payable - paid.amount, receivedInPeriod: received.amount });
});

app.get("/admin/orders", async c => {
  const page = Math.max(1, Math.min(100000, Number.parseInt(c.req.query("page") || "1", 10) || 1));
  const q = (c.req.query("q") || "").trim().slice(0, 100);
  const status = c.req.query("status");
  const rawOwner = c.req.query("ownerId");
  const ownerId = rawOwner ? idOf(rawOwner) : undefined;
  if (rawOwner && !ownerId) return c.json({ message: "Invalid account" }, 422);
  const from = c.req.query("from");
  const to = c.req.query("to");
  if ((from && !validDate(from)) || (to && !validDate(to)) || (from && to && from > to)) return c.json({ message: "Invalid date range" }, 400);
  const start = from ? new Date(`${from}T00:00:00+03:00`) : undefined;
  const end = to ? new Date(new Date(`${to}T00:00:00+03:00`).getTime() + 86400000) : undefined;
  const search = q ? or(like(order.orderNumber, `%${q}%`), like(order.customerName, `%${q}%`), like(order.customerPhone, `%${q}%`)) : undefined;
  const where = and(isNull(order.branchId), search, ownerId ? eq(order.ownerId, ownerId) : undefined, status ? eq(order.status, status) : undefined, start ? gte(order.createdAt, start) : undefined, end ? lt(order.createdAt, end) : undefined);
  const [count] = await db.select({ count: sql<number>`count(*)` }).from(order).where(where);
  const orders = await db.query.order.findMany({ where, columns: { trackingToken: false }, orderBy: desc(order.createdAt), limit: 25, offset: (page - 1) * 25, with: { payments: true } });
  return c.json({ orders, count: count.count, page, pageSize: 25 });
});

app.get("/admin/orders/:id", async c => {
  const id = idOf(c.req.param("id"));
  const result = await db.transaction(async tx => {
    const found = await tx.query.order.findFirst({ where: and(eq(order.id, id), isNull(order.branchId)), columns: { trackingToken: false }, with: { laundryItems: true, payments: true, logs: true, images: true } });
    if (!found) return null;
    const serviceIds = [...new Set(found.laundryItems.map(item => item.laundryCategoryId))];
    const services = serviceIds.length ? await tx.select().from(laundryCategories).where(and(inArray(laundryCategories.id, serviceIds), isNull(laundryCategories.branchId))) : [];
    const servicesById = new Map(services.map(service => [service.id, service]));
    const laundryItems = found.laundryItems.map(item => ({ ...item, laundryCategory: servicesById.get(item.laundryCategoryId) ?? null }));
    const messages = await tx.select({ id: message.id, status: message.status, templateName: message.templateName, createdAt: message.createdAt, updatedAt: message.updatedAt }).from(message).where(eq(message.orderId, id));
    return { ...found, laundryItems, messages };
  });
  return result ? c.json(result) : c.json({ message: "Order not found" }, 404);
});

app.get("/admin/messages", async c => {
  const page = Math.max(1, Number.parseInt(c.req.query("page") || "1", 10) || 1);
  const rows = await db.select({ id: message.id, status: message.status, templateName: message.templateName, orderId: message.orderId, createdAt: message.createdAt, updatedAt: message.updatedAt }).from(message).innerJoin(order, eq(message.orderId, order.id)).where(isNull(order.branchId)).orderBy(desc(message.createdAt)).limit(25).offset((page - 1) * 25);
  return c.json(rows);
});

app.post("/admin/messages/:id/retry", async c => {
  const id = idOf(c.req.param("id"));
  if (!id) return c.json({ message: "Invalid notification" }, 422);
  const retried = await db.transaction(async tx => {
    await requireLiveAdmin(tx, actor(c));
    const [row] = await tx.select({ message }).from(message).innerJoin(order, eq(message.orderId, order.id)).where(and(eq(message.id, id), eq(message.status, "failed"), isNull(order.branchId)));
    if (!row || !(await messagePermitted(tx, row.message))) return null;
    const [updated] = await tx.update(message).set({ status: "pending" }).where(and(eq(message.id, id), eq(message.status, "failed"))).returning({ id: message.id });
    if (updated) await tx.insert(adminAudit).values(audit(actor(c).id, "message.retry", `message:${id}`));
    return updated;
  });
  return retried ? c.json({ message: "Notification queued for retry" }) : c.json({ message: "Only definitively failed notifications can be retried" }, 409);
});

app.get("/admin/customers", async c => {
  const q = (c.req.query("q") || "").trim().slice(0, 100);
  const page = Math.max(1, Math.min(100000, Number.parseInt(c.req.query("page") || "1", 10) || 1));
  const where = and(isNull(order.branchId), q ? or(like(order.customerName, `%${q}%`), like(order.customerPhone, `%${q}%`)) : undefined);
  const rows = await db.select({ ownerId: order.ownerId, ownerName: users.name, phone: order.customerPhone, names: sql<string>`group_concat(DISTINCT ${order.customerName})`, count: sql<number>`count(*)`, latest: sql<number>`max(${order.createdAt})` }).from(order).leftJoin(users, eq(order.ownerId, users.id)).where(where).groupBy(order.ownerId, order.customerPhone).orderBy(sql`max(${order.createdAt}) DESC`).limit(25).offset((page - 1) * 25);
  return c.json(rows);
});

// Resolve order/service/message audit targets against current legacy ownership.
// Unknown or removed business records fail closed instead of exposing details
// whose branch can no longer be established.
app.get("/admin/audit", async c => c.json(await db.select().from(adminAudit).where(and(
  sql`substr(${adminAudit.action},1,7) <> 'branch_'`,
  sql`CASE
    WHEN ${adminAudit.target} LIKE 'user:%' AND ${adminAudit.action} = 'platform_admin.revoked' THEN 1
    WHEN ${adminAudit.target} LIKE 'service:%' THEN EXISTS (SELECT 1 FROM ${laundryCategories} s WHERE 'service:' || s.id = ${adminAudit.target} AND s.branch_id IS NULL)
    WHEN ${adminAudit.target} LIKE 'order:%' THEN EXISTS (SELECT 1 FROM ${order} o WHERE 'order:' || o.id = ${adminAudit.target} AND o.branch_id IS NULL)
    WHEN ${adminAudit.target} LIKE 'message:%' THEN EXISTS (SELECT 1 FROM ${message} m JOIN ${order} o ON o.id = m.order_id WHERE 'message:' || m.id = ${adminAudit.target} AND o.branch_id IS NULL)
    WHEN ${adminAudit.target} LIKE 'user:%' AND ${adminAudit.action} IN ('user.created','user.updated','user.password_reset','password.changed','password.recovered') THEN NOT EXISTS (SELECT 1 FROM ${branchMemberships} m WHERE 'user:' || m.user_id = ${adminAudit.target})
    ELSE 0 END`,
)).orderBy(desc(adminAudit.id)).limit(200)));

export default app;

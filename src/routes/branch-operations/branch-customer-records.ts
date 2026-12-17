import { and, desc, eq, lt } from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";
import { createHash } from "node:crypto";
import db from "@/db";
import { branchCustomers, branchCustomerOrders } from "@/db/schema/branch-customer-records";
import { order, idempotency } from "@/db/schema/order";
import { branches } from "@/db/schema/tenancy";
import { branchAccessStillAllowed, branchIdFromParam, resolveBranchAccess, type BranchActor } from "@/lib/branch-access";
import { createRouter } from "@/lib/create-app";
import { idempotencyKeyPattern, scopedOperationId } from "@/lib/idempotency";
import { validatePhoneNumber } from "@/lib/utils";
const app = createRouter();
const customerInput = z.object({ name: z.string().trim().min(1).max(200), phone: z.string().trim().min(1).max(20) }).strict();
const positive = (v: string) => /^[1-9]\d*$/.test(v) && Number.isSafeInteger(Number(v)) ? Number(v) : 0;
async function access(c: any) { const actor = c.get("user") as BranchActor | undefined; if (!actor) throw new HTTPException(401); return resolveBranchAccess(actor, branchIdFromParam(c.req.param("branchId")), "customer:manage"); }
app.get("/branches/:branchId/customers", async c => {
 const a = await access(c), raw = c.req.query("before"), before = raw ? positive(raw) : undefined; if (raw && !before) throw new HTTPException(400);
 const rows = await db.select().from(branchCustomers).where(and(eq(branchCustomers.branchId,a.branchId), eq(branchCustomers.active,true), before ? lt(branchCustomers.id,before) : undefined, branchAccessStillAllowed(a))).orderBy(desc(branchCustomers.id)).limit(51);
 return c.json({ items: rows.slice(0,50), nextBefore: rows.length > 50 ? rows[49].id : null });
});
app.post("/branches/:branchId/customers", async c => {
 const a = await access(c), parsed = customerInput.safeParse(await c.req.json().catch(() => null)); if (!parsed.success) throw new HTTPException(422, {message:"Enter a customer name and phone."});
 const phone = validatePhoneNumber(parsed.data.phone); if (phone.status !== "ok") throw new HTTPException(422,{message:"Enter a valid phone number."});
 const key = c.req.header("Idempotency-Key"); if (!key || !idempotencyKeyPattern.test(key)) throw new HTTPException(400,{message:"Request key required."});
 const input = { name: parsed.data.name, phone: phone.phone }; const op = scopedOperationId(a.actorId, `branch:${a.branchId}:customer-record:create`, key), hash = createHash("sha256").update(JSON.stringify(input)).digest("hex");
 const result = await db.transaction(async tx => { const [allowed] = await tx.select({id:branches.id}).from(branches).where(and(eq(branches.id,a.branchId),branchAccessStillAllowed(a))).limit(1); if (!allowed) throw new HTTPException(404);
 const [prior] = await tx.select().from(idempotency).where(eq(idempotency.id,op)); if (prior) { if (prior.requestHash !== hash) throw new HTTPException(409); const [saved] = await tx.select().from(branchCustomers).where(and(eq(branchCustomers.id,prior.resourceId),eq(branchCustomers.branchId,a.branchId))); if (!saved) throw new HTTPException(404); return saved; }
 const [created] = await tx.insert(branchCustomers).values({...input,branchId:a.branchId}).returning(); await tx.insert(idempotency).values({id:op,requestHash:hash,resourceId:created.id}); return created; }); return c.json(result,201);
});
app.patch("/branches/:branchId/customers/:customerId", async c => {
 const a = await access(c), id = positive(c.req.param("customerId")); const input = z.object({name:z.string().trim().min(1).max(200),phone:z.string().trim().min(1).max(20),expectedName:z.string(),expectedPhone:z.string()}).strict().safeParse(await c.req.json().catch(()=>null)); if (!id || !input.success) throw new HTTPException(422); const phone = validatePhoneNumber(input.data.phone); if (phone.status !== "ok") throw new HTTPException(422);
 const [saved] = await db.update(branchCustomers).set({ name: input.data.name, phone: phone.phone }).where(and(eq(branchCustomers.id,id),eq(branchCustomers.branchId,a.branchId),eq(branchCustomers.active,true),eq(branchCustomers.name,input.data.expectedName),eq(branchCustomers.phone,input.data.expectedPhone),branchAccessStillAllowed(a))).returning(); if (!saved) throw new HTTPException(409,{message:"Customer changed or is unavailable. Refresh and try again."}); return c.json(saved);
});
app.get("/branches/:branchId/orders/:orderId/customer-record", async c => {
 const a = await access(c), orderId = positive(c.req.param("orderId")); if (!orderId) throw new HTTPException(404);
 const [target] = await db.select({id:order.id}).from(order).where(and(eq(order.id,orderId),eq(order.branchId,a.branchId),branchAccessStillAllowed(a))).limit(1); if (!target) throw new HTTPException(404);
 const [link] = await db.select({customerId:branchCustomerOrders.customerId}).from(branchCustomerOrders).innerJoin(order,eq(branchCustomerOrders.orderId,order.id)).where(and(eq(branchCustomerOrders.orderId,orderId),eq(branchCustomerOrders.branchId,a.branchId),eq(order.branchId,a.branchId),branchAccessStillAllowed(a))); return c.json({customerId:link?.customerId ?? null});
});
app.put("/branches/:branchId/orders/:orderId/customer-record", async c => {
 const a = await access(c), orderId = positive(c.req.param("orderId")), body = z.object({customerId:z.number().int().positive().safe(),expectedCustomerId:z.number().int().positive().safe().nullable()}).strict().safeParse(await c.req.json().catch(()=>null)); if (!orderId || !body.success) throw new HTTPException(422);
 const rawKey = c.req.header("Idempotency-Key"); if (!rawKey || !idempotencyKeyPattern.test(rawKey)) throw new HTTPException(400); const key = scopedOperationId(a.actorId, `branch:${a.branchId}:customer-record:link:${orderId}`,rawKey); const hash = createHash("sha256").update(JSON.stringify(body.data)).digest("hex");
 await db.transaction(async tx => { const [target] = await tx.select({id:order.id}).from(order).where(and(eq(order.id,orderId),eq(order.branchId,a.branchId),branchAccessStillAllowed(a))).limit(1); const [customer] = await tx.select({id:branchCustomers.id}).from(branchCustomers).where(and(eq(branchCustomers.id,body.data.customerId),eq(branchCustomers.branchId,a.branchId),eq(branchCustomers.active,true),branchAccessStillAllowed(a))).limit(1); if (!target || !customer) throw new HTTPException(404);
 const [prior] = await tx.select().from(idempotency).where(eq(idempotency.id,key)); if (prior) { if (prior.requestHash !== hash) throw new HTTPException(409); return; }
 const [link] = await tx.select().from(branchCustomerOrders).where(eq(branchCustomerOrders.orderId,orderId)); if ((link?.customerId ?? null) !== body.data.expectedCustomerId) throw new HTTPException(409,{message:"Customer link changed. Refresh before trying again."});
 await tx.insert(branchCustomerOrders).values({orderId,customerId:customer.id,branchId:a.branchId}).onConflictDoUpdate({target:branchCustomerOrders.orderId,set:{customerId:customer.id,branchId:a.branchId}}); await tx.insert(idempotency).values({id:key,requestHash:hash,resourceId:orderId}); }); return c.json({linked:true});
});
app.post("/branches/:branchId/customer-record-operations/resolve", async c => {
 const a = await access(c), input = z.object({kind:z.enum(["create","link"]),key:z.string().regex(idempotencyKeyPattern),orderId:z.number().int().positive().safe().optional()}).strict().safeParse(await c.req.json().catch(()=>null)); if (!input.success || (input.data.kind === "link") !== (input.data.orderId !== undefined)) throw new HTTPException(422);
 const operation = input.data.kind === "create" ? `branch:${a.branchId}:customer-record:create` : `branch:${a.branchId}:customer-record:link:${input.data.orderId}`; const key = scopedOperationId(a.actorId,operation,input.data.key); const fence = "abandoned-customer-record-request";
 const result = await db.transaction(async tx => { const [allowed] = await tx.select({id:branches.id}).from(branches).where(and(eq(branches.id,a.branchId),branchAccessStillAllowed(a))).limit(1); if (!allowed) throw new HTTPException(404); const [prior] = await tx.select().from(idempotency).where(eq(idempotency.id,key)); if (!prior) { await tx.insert(idempotency).values({id:key,requestHash:fence,resourceId:0}); return {state:"not_committed"}; } if (prior.requestHash === fence) return {state:"not_committed"}; return {state:"committed"}; }); return c.json(result);
});
export default app;

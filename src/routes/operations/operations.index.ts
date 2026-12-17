import { and, eq, isNull } from "drizzle-orm";
import { z } from "zod";
import db from "@/db";
import { idempotency, order, orderNumberSchema, payment } from "@/db/schema/order";
import { requireCurrentSession } from "@/lib/current-session";
import { createRouter } from "@/lib/create-app";
import { abandonedRequestHash, idempotencyKeyPattern, scopedOperationId } from "@/lib/idempotency";
import { branchMemberships, branches, organisations } from "@/db/schema/tenancy";

const app = createRouter();
export const requestSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("order"), key: z.string().regex(idempotencyKeyPattern) }).strict(),
  z.object({ kind: z.literal("payment"), key: z.string().regex(idempotencyKeyPattern), orderNumber: orderNumberSchema.shape.id }).strict(),
  z.object({ kind: z.literal("organisation"), key: z.string().regex(idempotencyKeyPattern) }).strict(),
  z.object({ kind: z.literal("branch"), key: z.string().regex(idempotencyKeyPattern), organisationId: z.number().int().positive().safe() }).strict(),
]);

// Resolving is a transaction, not a read-only status check. If there is no
// committed write, a permanent tombstone prevents an older in-flight request
// from subsequently committing after the client starts a new attempt.
app.post("/operations/resolve", async c => {
  const input = requestSchema.safeParse(await c.req.json().catch(() => null));
  if (!input.success) return c.json({ message: "Invalid operation details" }, 422);
  const userId = (c.get("user") as unknown as { id: number }).id;
  const op = input.data.kind === "order" ? "create-order" : input.data.kind === "payment" ? `payment:${input.data.orderNumber}` : input.data.kind === "organisation" ? "create-organisation" : `create-branch:${input.data.organisationId}`;
  const id = scopedOperationId(userId, op, input.data.key);
  const result = await db.transaction(async tx => {
    await requireCurrentSession(tx, c);
    const existing = await tx.query.idempotency.findFirst({ where: eq(idempotency.id, id) });
    if (!existing) {
      await tx.insert(idempotency).values({ id, requestHash: abandonedRequestHash, resourceId: 0 });
      return { state: "not_committed" as const };
    }
    if (existing.requestHash === abandonedRequestHash) return { state: "not_committed" as const };
    if (input.data.kind === "organisation" || input.data.kind === "branch") {
      const [found] = await tx.select({ branchId: branches.id, branchName: branches.name, organisationId: organisations.id, organisationName: organisations.name }).from(branchMemberships)
        .innerJoin(branches, eq(branchMemberships.branchId, branches.id)).innerJoin(organisations, eq(branches.organisationId, organisations.id))
        .where(and(eq(branches.id, existing.resourceId), eq(branchMemberships.userId, userId), eq(branchMemberships.role, "owner"), eq(branchMemberships.active, true), eq(branches.active, true), eq(organisations.active, true)));
      if (!found || (input.data.kind === "branch" && found.organisationId !== input.data.organisationId)) return { state: "committed_unavailable" as const };
      return { state: "committed" as const, ...found };
    }
    if (input.data.kind === "order") {
      const found = await tx.query.order.findFirst({ columns: { id: true, orderNumber: true }, where: and(eq(order.id, existing.resourceId), eq(order.ownerId, userId), isNull(order.branchId)) });
      return found ? { state: "committed" as const, orderId: found.id, orderNumber: found.orderNumber } : { state: "committed_unavailable" as const };
    }
    const found = await tx.query.payment.findFirst({ where: eq(payment.id, existing.resourceId), with: { order: true } });
    if (!found || found.order?.ownerId !== userId || found.order.branchId !== null || found.order.orderNumber !== input.data.orderNumber) return { state: "committed_unavailable" as const };
    return { state: "committed" as const, orderId: found.orderId, orderNumber: found.order.orderNumber, paymentId: found.id, amount: found.amount };
  });
  if (!result) return c.json({ message: "Could not verify the earlier operation. Contact an administrator." }, 409);
  return c.json(result);
});

export default app;

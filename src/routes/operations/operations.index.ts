import { and, eq } from "drizzle-orm";
import { z } from "zod";
import db from "@/db";
import { idempotency, order, orderNumberSchema, payment } from "@/db/schema/order";
import { createRouter } from "@/lib/create-app";
import { abandonedRequestHash, idempotencyKeyPattern, scopedOperationId } from "@/lib/idempotency";

const app = createRouter();
const requestSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("order"), key: z.string().regex(idempotencyKeyPattern) }).strict(),
  z.object({ kind: z.literal("payment"), key: z.string().regex(idempotencyKeyPattern), orderNumber: orderNumberSchema.shape.id }).strict(),
]);

// Resolving is a transaction, not a read-only status check. If there is no
// committed write, a permanent tombstone prevents an older in-flight request
// from subsequently committing after the client starts a new attempt.
app.post("/operations/resolve", async c => {
  const input = requestSchema.safeParse(await c.req.json().catch(() => null));
  if (!input.success) return c.json({ message: "Invalid operation details" }, 422);
  const userId = (c.get("user") as unknown as { id: number }).id;
  const op = input.data.kind === "order" ? "create-order" : `payment:${input.data.orderNumber}`;
  const id = scopedOperationId(userId, op, input.data.key);
  const result = await db.transaction(async tx => {
    const existing = await tx.query.idempotency.findFirst({ where: eq(idempotency.id, id) });
    if (!existing) {
      await tx.insert(idempotency).values({ id, requestHash: abandonedRequestHash, resourceId: 0 });
      return { state: "not_committed" as const };
    }
    if (existing.requestHash === abandonedRequestHash) return { state: "not_committed" as const };
    if (input.data.kind === "order") {
      const found = await tx.query.order.findFirst({ columns: { id: true, orderNumber: true }, where: and(eq(order.id, existing.resourceId), eq(order.ownerId, userId)) });
      return found ? { state: "committed" as const, orderId: found.id, orderNumber: found.orderNumber } : null;
    }
    const found = await tx.query.payment.findFirst({ where: eq(payment.id, existing.resourceId), with: { order: true } });
    if (!found || found.order?.ownerId !== userId || found.order.orderNumber !== input.data.orderNumber) return null;
    return { state: "committed" as const, orderId: found.orderId, orderNumber: found.order.orderNumber, paymentId: found.id, amount: found.amount };
  });
  if (!result) return c.json({ message: "Could not verify the earlier operation. Contact an administrator." }, 409);
  return c.json(result);
});

export default app;

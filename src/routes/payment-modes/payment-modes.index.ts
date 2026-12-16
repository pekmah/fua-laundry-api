import { and, eq, isNull } from "drizzle-orm";
import { z } from "zod";
import db from "@/db";
import { paymentModeSetup, paymentModes } from "@/db/schema/payment-modes";
import { createRouter } from "@/lib/create-app";

const app = createRouter();
const actor = (c: any) => (c.get("user") as { id: number }).id;
const nameSchema = z.string().trim().min(2).max(100);
const idSchema = z.coerce.number().int().positive().safe();
const bodySchema = z.object({ name: nameSchema }).strict();
const defaults = ["M-Pesa", "Cash", "Bank", "Card"];

// First use creates a fresh account-specific list. Legacy device data is never
// read or uploaded; setup and inserts commit together and are safe to retry.
app.post("/payment-modes/setup", async c => {
  const userId = actor(c);
  await db.transaction(async tx => {
    const [existing] = await tx.select().from(paymentModeSetup).where(eq(paymentModeSetup.userId, userId));
    // An assigned marker belongs to the branch.  Do not alter it or re-seed
    // defaults, but allow the legacy client to continue to its scoped GET.
    if (existing?.branchId !== null && existing?.branchId !== undefined) return;
    const now = new Date().toISOString();
    const [inserted] = await tx.insert(paymentModeSetup).values({ userId, createdAt: now }).onConflictDoNothing().returning();
    if (inserted) await tx.insert(paymentModes).values(defaults.map(name => ({ userId, name, createdAt: now })));
  });
  return c.json({ message: "Payment modes ready." });
});

app.get("/payment-modes", async c => c.json(await db.select({
  id: paymentModes.id, name: paymentModes.name, createdAt: paymentModes.createdAt,
}).from(paymentModes).where(and(eq(paymentModes.userId, actor(c)), isNull(paymentModes.branchId))).orderBy(paymentModes.id)));

app.post("/payment-modes", async c => {
  const parsed = bodySchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return c.json({ message: "Enter a payment mode between 2 and 100 characters." }, 422);
  const [created] = await db.insert(paymentModes).values({ userId: actor(c), name: parsed.data.name, createdAt: new Date().toISOString() }).returning();
  return c.json({ id: created.id, name: created.name, createdAt: created.createdAt }, 201);
});

app.patch("/payment-modes/:id", async c => {
  const id = idSchema.safeParse(c.req.param("id"));
  const input = bodySchema.safeParse(await c.req.json().catch(() => null));
  if (!id.success || !input.success) return c.json({ message: "Enter a valid payment mode." }, 422);
  const [updated] = await db.update(paymentModes).set({ name: input.data.name }).where(and(eq(paymentModes.id, id.data), eq(paymentModes.userId, actor(c)), isNull(paymentModes.branchId))).returning();
  if (!updated) return c.json({ message: "Payment mode not found." }, 404);
  return c.json({ id: updated.id, name: updated.name, createdAt: updated.createdAt });
});

app.delete("/payment-modes/:id", async c => {
  const id = idSchema.safeParse(c.req.param("id"));
  if (!id.success) return c.json({ message: "Invalid payment mode." }, 422);
  const [deleted] = await db.delete(paymentModes).where(and(eq(paymentModes.id, id.data), eq(paymentModes.userId, actor(c)), isNull(paymentModes.branchId))).returning({ id: paymentModes.id });
  return deleted ? c.json({ message: "Payment mode deleted." }) : c.json({ message: "Payment mode not found." }, 404);
});

export default app;

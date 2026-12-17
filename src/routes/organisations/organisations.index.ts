import { createHash } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";
import db from "@/db";
import { requireCurrentSession } from "@/lib/current-session";
import { idempotency } from "@/db/schema/order";
import { branchMemberships, branches, organisations } from "@/db/schema/tenancy";
import { createRouter } from "@/lib/create-app";
import { idempotencyKeyPattern, scopedOperationId } from "@/lib/idempotency";

declare module "hono" {
  interface ContextVariableMap {
    // Set only by the explicitly isolated local fixture server, never from a
    // request header or the ordinary application entrypoint.
    branchOrderPilotAvailable: boolean | undefined;
    branchCoreAvailable: boolean | undefined;
  }
}

const app = createRouter();
const actor = (c: any) => (c.get("user") as { id: number }).id;
const idSchema = z.coerce.number().int().positive().safe();
const name = z.string().trim().min(1).max(120);
const organisationInput = z.object({ name, branchName: name }).strict();
const branchInput = z.object({ name }).strict();

function keyFor(c: any, operation: string, input: unknown) {
  const value = c.req.header("Idempotency-Key");
  if (!value || !idempotencyKeyPattern.test(value)) throw new HTTPException(400, { message: "A valid Idempotency-Key is required." });
  return { id: scopedOperationId(actor(c), operation, value), requestHash: createHash("sha256").update(JSON.stringify(input)).digest("hex") };
}

app.get("/organisations", async c => {
  const result = await db.transaction(async tx => {
    await requireCurrentSession(tx, c);
    return tx.select({ organisation: organisations, branch: branches, role: branchMemberships.role })
    .from(branchMemberships).innerJoin(branches, eq(branchMemberships.branchId, branches.id))
    .innerJoin(organisations, eq(branches.organisationId, organisations.id))
    .where(and(eq(branchMemberships.userId, actor(c)), eq(branchMemberships.active, true), eq(branches.active, true), eq(organisations.active, true)))
    .orderBy(organisations.id, branches.id);
  });
  const fixture=c.get("branchOrderPilotAvailable")===true;
  const core=fixture||c.get("branchCoreAvailable")===true;
  return c.json({ businesses: result, branchScopedOperationsAvailable: false, branchOrderPilotAvailable: fixture,
    branchCapabilities: {core,customerTracking:fixture,media:fixture,staff:fixture} });
});

app.post("/organisations", async c => {
  const input = organisationInput.safeParse(await c.req.json().catch(() => null));
  if (!input.success) return c.json({ message: "Enter a business name and first branch name." }, 422);
  const key = keyFor(c, "create-organisation", input.data);
  const result = await db.transaction(async tx => {
    await requireCurrentSession(tx, c);
    const [previous] = await tx.select().from(idempotency).where(eq(idempotency.id, key.id));
    if (previous) {
      if (previous.requestHash !== key.requestHash) throw new HTTPException(409, { message: "This request key was used for different business details." });
      const [existing] = await tx.select({ organisation: organisations, branch: branches }).from(branchMemberships)
        .innerJoin(branches, eq(branchMemberships.branchId, branches.id)).innerJoin(organisations, eq(branches.organisationId, organisations.id))
        .where(and(eq(branches.id, previous.resourceId), eq(branchMemberships.userId, actor(c)), eq(branchMemberships.role, "owner"), eq(branchMemberships.active, true), eq(branches.active, true), eq(organisations.active, true)));
      if (!existing) throw new HTTPException(409, { message: "Previous business could not be found." });
      return existing;
    }
    const [organisation] = await tx.insert(organisations).values({ name: input.data.name }).returning();
    const [branch] = await tx.insert(branches).values({ organisationId: organisation.id, name: input.data.branchName }).returning();
    await tx.insert(branchMemberships).values({ branchId: branch.id, userId: actor(c), role: "owner" });
    await tx.insert(idempotency).values({ ...key, resourceId: branch.id });
    return { organisation, branch };
  });
  return c.json({ ...result, branchScopedOperationsAvailable: false }, 201);
});

app.post("/organisations/:id/branches", async c => {
  const orgId = idSchema.safeParse(c.req.param("id"));
  const input = branchInput.safeParse(await c.req.json().catch(() => null));
  if (!orgId.success || !input.success) return c.json({ message: "Enter a valid business and branch name." }, 422);
  const key = keyFor(c, `create-branch:${orgId.data}`, input.data);
  const result = await db.transaction(async tx => {
    await requireCurrentSession(tx, c);
    const [owner] = await tx.select({ org: organisations.id }).from(branchMemberships).innerJoin(branches, eq(branchMemberships.branchId, branches.id))
      .innerJoin(organisations, eq(branches.organisationId, organisations.id)).where(and(eq(organisations.id, orgId.data), eq(organisations.active, true), eq(branches.active, true), eq(branchMemberships.userId, actor(c)), eq(branchMemberships.active, true), eq(branchMemberships.role, "owner")));
    if (!owner) throw new HTTPException(404, { message: "Business not found." });
    const [previous] = await tx.select().from(idempotency).where(eq(idempotency.id, key.id));
    if (previous) {
      if (previous.requestHash !== key.requestHash) throw new HTTPException(409, { message: "This request key was used for different branch details." });
      const [saved] = await tx.select({ branch: branches }).from(branches).innerJoin(branchMemberships, eq(branchMemberships.branchId, branches.id)).where(and(eq(branches.id, previous.resourceId), eq(branches.organisationId, orgId.data), eq(branches.active, true), eq(branchMemberships.userId, actor(c)), eq(branchMemberships.active, true), eq(branchMemberships.role, "owner")));
      if (!saved) throw new HTTPException(409, { message: "Previous branch could not be found." });
      return saved.branch;
    }
    const [duplicate] = await tx.select({ id: branches.id }).from(branches).where(and(eq(branches.organisationId, orgId.data), sql`lower(trim(${branches.name})) = lower(trim(${input.data.name}))`));
    if (duplicate) throw new HTTPException(409, { message: "A branch with this name already exists." });
    const [branch] = await tx.insert(branches).values({ organisationId: orgId.data, name: input.data.name }).returning();
    await tx.insert(branchMemberships).values({ branchId: branch.id, userId: actor(c), role: "owner" });
    await tx.insert(idempotency).values({ ...key, resourceId: branch.id });
    return branch;
  });
  return c.json({ branch: result, branchScopedOperationsAvailable: false }, 201);
});

export default app;

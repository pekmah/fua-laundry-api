import { createHash } from "node:crypto";
import { and, desc, eq, isNull } from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";
import db from "@/db";
import { idempotency, laundryItem, order } from "@/db/schema/order";
import { qualityEvents, reworkTasks, trackedUnits } from "@/db/schema/tracked-units";
import { createRouter } from "@/lib/create-app";
import { idempotencyKeyPattern, scopedOperationId } from "@/lib/idempotency";
import { attachPrivateUpload } from '@/routes/private-media/private-upload';
import { unitHasActiveLoad } from "@/routes/scheduling/active-load";

const app = createRouter();
const actor = (c: any) => (c.get("user") as { id: number }).id;
const idSchema = z.coerce.number().int().positive().safe();
const photoSchema = z.object({ url: z.string().url(), publicId: z.string().min(1).max(300) }).strict().refine(photo => {
  if(photo.url==='private://staged' && /^private-stage:[a-f0-9]{64}$/.test(photo.publicId))return true;
  try { const u = new URL(photo.url); return u.protocol === "https:" && u.hostname === "res.cloudinary.com" && u.pathname.startsWith("/dce9cwtpw/"); }
  catch { return false; }
});
const inspectionSchema = z.object({ kind: z.enum(["condition", "pass", "fail"]), note: z.string().trim().max(500).optional(), photo: photoSchema.nullable().optional(), reworkKind: z.enum(["rewash", "repair"]).optional() }).strict().superRefine((data, ctx) => {
  if (data.kind === "fail" && (!data.reworkKind || !data.note || data.note.length < 3)) ctx.addIssue({ code: "custom", message: "A failed inspection needs a reason and work type." });
  if (data.kind === "condition" && !data.note && !data.photo) ctx.addIssue({ code: "custom", message: "Add a condition note or photo." });
  if (data.kind !== "fail" && data.reworkKind) ctx.addIssue({ code: "custom", message: "Work type applies to failed inspections." });
});
const completionSchema = z.object({ note: z.string().trim().max(500).optional(), photo: photoSchema.nullable().optional() }).strict();

function keyFor(c: any, operation: string, payload: unknown) {
  const key = c.req.header("Idempotency-Key");
  if (!key || !idempotencyKeyPattern.test(key)) throw new HTTPException(400, { message: "A valid Idempotency-Key is required." });
  return { id: scopedOperationId(actor(c), operation, key), requestHash: createHash("sha256").update(JSON.stringify(payload)).digest("hex") };
}

async function owned(tx: any, unitId: number, userId: number) {
  const [row] = await tx.select({ unit: trackedUnits, order }).from(trackedUnits)
    .innerJoin(laundryItem, eq(trackedUnits.laundryItemId, laundryItem.id))
    .innerJoin(order, eq(laundryItem.orderId, order.id))
    .where(and(eq(trackedUnits.id, unitId), eq(order.ownerId, userId), isNull(order.branchId)));
  return row;
}

app.get("/tracked-units/:id/quality", async c => {
  const id = idSchema.safeParse(c.req.param("id"));
  if (!id.success) return c.json({ message: "Invalid unit." }, 422);
  const found = await owned(db, id.data, actor(c));
  if (!found) return c.json({ message: "Tracked unit not found." }, 404);
  const events = await db.select().from(qualityEvents).where(eq(qualityEvents.unitId, id.data)).orderBy(qualityEvents.id);
  const tasks = await db.select().from(reworkTasks).where(eq(reworkTasks.unitId, id.data)).orderBy(reworkTasks.id);
  const latest = [...events].reverse().find(event => event.kind !== "condition");
  return c.json({ status: tasks.some(task => !task.completedAt) ? "on_hold" : latest?.kind === "pass" ? "passed" : "awaiting_inspection", events, tasks });
});

app.post("/tracked-units/:id/quality", async c => {
  const id = idSchema.safeParse(c.req.param("id"));
  const input = inspectionSchema.safeParse(await c.req.json().catch(() => null));
  if (!id.success || !input.success) return c.json({ message: "Check the inspection details, reason and photo." }, 422);
  if(input.data.photo?.url==='private://staged' && c.get('privateMediaPilotAvailable' as never)!==true)return c.json({message:'Check the inspection details, reason and photo.'},422);
  const key = keyFor(c, `quality:${id.data}`, input.data);
  const event = await db.transaction(async tx => {
    const found = await owned(tx, id.data, actor(c));
    if (!found) throw new HTTPException(404, { message: "Tracked unit not found." });
    const previous = await tx.query.idempotency.findFirst({ where: eq(idempotency.id, key.id) });
    if (previous) {
      if (previous.requestHash !== key.requestHash) throw new HTTPException(409, { message: "This request key was used for different inspection details." });
      const [saved] = await tx.select().from(qualityEvents).where(and(eq(qualityEvents.id, previous.resourceId), eq(qualityEvents.unitId, id.data)));
      if (!saved) throw new HTTPException(409, { message: "Previous inspection could not be found." });
      return saved;
    }
    if (c.get('privateMediaPilotAvailable' as never) === true && input.data.photo && input.data.photo.url !== 'private://staged') throw new HTTPException(400, { message: 'Upload the photo again using the current app.' });
    const { kind, note, photo, reworkKind } = input.data;
    if (!["created", "processing", "completed"].includes(found.order.status) || (found.order.status === "completed" && kind !== "pass")) throw new HTTPException(409, { message: "This order cannot be changed at this stage." });
    if (kind !== "condition" && found.unit.state === "registered") throw new HTTPException(409, { message: "Scan the unit at intake before inspection." });
    if (kind !== "condition" && await unitHasActiveLoad(tx, id.data)) throw new HTTPException(409, { message: "Finish or interrupt the machine load before inspection." });
    const [open] = await tx.select().from(reworkTasks).where(and(eq(reworkTasks.unitId, id.data), isNull(reworkTasks.completedAt)));
    if (kind !== "condition" && open) throw new HTTPException(409, { message: "Complete the open rewash or repair before inspecting again." });
    const [created] = await tx.insert(qualityEvents).values({ unitId: id.data, kind, note: note || null, photoUrl: photo?.url, photoPublicId: photo?.publicId, recordedBy: actor(c) }).returning();
    if(photo?.url==='private://staged'){
      const attached=await attachPrivateUpload(tx,{id:photo.publicId.slice('private-stage:'.length),actor:c.get('user') as unknown as {id:number;version?:number},branchId:null,target:{qualityEventId:created.id}});
      const [updated]=await tx.update(qualityEvents).set({photoUrl:`/private-media/${attached.id}`,photoPublicId:`private:${attached.id}`}).where(eq(qualityEvents.id,created.id)).returning();Object.assign(created,updated);
    }
    if (kind === "fail") {
      await tx.insert(reworkTasks).values({ unitId: id.data, failureEventId: created.id, kind: reworkKind!, reason: note!, assignedTo: actor(c), createdBy: actor(c) });
      if (found.unit.state === "packed") await tx.update(trackedUnits).set({ state: "intake_scanned" }).where(eq(trackedUnits.id, id.data));
    }
    await tx.insert(idempotency).values({ ...key, resourceId: created.id });
    return created;
  });
  return c.json(event, 201);
});

app.post("/tracked-units/:id/rework/:taskId/complete", async c => {
  const id = idSchema.safeParse(c.req.param("id"));
  const taskId = idSchema.safeParse(c.req.param("taskId"));
  const input = completionSchema.safeParse(await c.req.json().catch(() => null));
  if (!id.success || !taskId.success || !input.success) return c.json({ message: "Check the work completion details." }, 422);
  if(input.data.photo?.url==='private://staged' && c.get('privateMediaPilotAvailable' as never)!==true)return c.json({message:'Check the work completion details.'},422);
  const key = keyFor(c, `rework:${id.data}:${taskId.data}`, input.data);
  const event = await db.transaction(async tx => {
    const found = await owned(tx, id.data, actor(c));
    if (!found) throw new HTTPException(404, { message: "Tracked unit not found." });
    const previous = await tx.query.idempotency.findFirst({ where: eq(idempotency.id, key.id) });
    if (previous) {
      if (previous.requestHash !== key.requestHash) throw new HTTPException(409, { message: "This request key was used for different work details." });
      const [saved] = await tx.select().from(qualityEvents).where(and(eq(qualityEvents.id, previous.resourceId), eq(qualityEvents.unitId, id.data)));
      if (!saved) throw new HTTPException(409, { message: "Previous completion could not be found." });
      return saved;
    }
    if (c.get('privateMediaPilotAvailable' as never) === true && input.data.photo && input.data.photo.url !== 'private://staged') throw new HTTPException(400, { message: 'Upload the photo again using the current app.' });
    if (!["created", "processing"].includes(found.order.status)) throw new HTTPException(409, { message: "This order cannot be changed at this stage." });
    if (await unitHasActiveLoad(tx, id.data)) throw new HTTPException(409, { message: "Finish or interrupt the machine load before completing the task." });
    const [task] = await tx.select().from(reworkTasks).where(and(eq(reworkTasks.id, taskId.data), eq(reworkTasks.unitId, id.data), isNull(reworkTasks.completedAt)));
    if (!task) throw new HTTPException(409, { message: "Open rewash or repair task not found." });
    const [created] = await tx.insert(qualityEvents).values({ unitId: id.data, kind: "work_completed", note: input.data.note || null, photoUrl: input.data.photo?.url, photoPublicId: input.data.photo?.publicId, recordedBy: actor(c) }).returning();
    if(input.data.photo?.url==='private://staged'){
      const attached=await attachPrivateUpload(tx,{id:input.data.photo.publicId.slice('private-stage:'.length),actor:c.get('user') as unknown as {id:number;version?:number},branchId:null,target:{qualityEventId:created.id}});
      const [updated]=await tx.update(qualityEvents).set({photoUrl:`/private-media/${attached.id}`,photoPublicId:`private:${attached.id}`}).where(eq(qualityEvents.id,created.id)).returning();Object.assign(created,updated);
    }
    await tx.update(reworkTasks).set({ completedAt: new Date(), completedBy: actor(c), completionEventId: created.id }).where(eq(reworkTasks.id, task.id));
    await tx.insert(idempotency).values({ ...key, resourceId: created.id });
    return created;
  });
  return c.json(event, 201);
});

export async function unitPassedQuality(tx: any, unitId: number) {
  const [open] = await tx.select({ id: reworkTasks.id }).from(reworkTasks).where(and(eq(reworkTasks.unitId, unitId), isNull(reworkTasks.completedAt)));
  const events = await tx.select({ kind: qualityEvents.kind }).from(qualityEvents).where(eq(qualityEvents.unitId, unitId)).orderBy(desc(qualityEvents.id));
  return !open && events.find((event: { kind: string }) => event.kind !== "condition")?.kind === "pass";
}

export default app;

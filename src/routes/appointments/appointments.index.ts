import { createHash } from 'node:crypto';
import { and, asc, eq, isNull } from 'drizzle-orm';
import { HTTPException } from 'hono/http-exception';
import { z } from 'zod';
import db from '@/db';
import { appointments } from '@/db/schema/appointments';
import { users } from '@/db/schema/auth';
import { idempotency, order } from '@/db/schema/order';
import { createRouter } from '@/lib/create-app';
import { abandonedRequestHash, idempotencyKeyPattern, scopedOperationId } from '@/lib/idempotency';

const app = createRouter();
const actor = (c: any) => c.get('user') as { id: number; version?: number };
const input = z.object({ orderNumber: z.string().trim().min(1).max(100), kind: z.enum(['pickup', 'delivery']), scheduledAt: z.iso.datetime({ offset: true }), address: z.string().trim().min(1).max(500) }).strict();
async function live(tx: any, a: { id: number; version?: number }) {
  const [user] = await tx.select({ id: users.id }).from(users).where(and(eq(users.id, a.id), eq(users.active, true), eq(users.mustChangePassword, false), eq(users.tokenVersion, a.version ?? 0)));
  if (!user) throw new HTTPException(401, { message: 'Session expired.' });
}
app.get('/appointments', async c => {
  const a = actor(c);
  const rows = await db.select({ id: appointments.id, orderNumber: order.orderNumber, kind: appointments.kind, scheduledAt: appointments.scheduledAt, address: appointments.address, status: appointments.status }).from(appointments).innerJoin(order, eq(order.id, appointments.orderId)).where(and(eq(appointments.ownerId, a.id), eq(order.ownerId, a.id), isNull(order.branchId))).orderBy(asc(appointments.scheduledAt)).limit(500);
  return c.json(rows);
});
app.post('/appointments', async c => {
  const body = input.safeParse(await c.req.json().catch(() => null));
  if (!body.success || !Number.isFinite(Date.parse(body.data.scheduledAt))) throw new HTTPException(422, { message: 'Check the appointment details.' });
  const a = actor(c); const key = c.req.header('Idempotency-Key');
  if (!key || !idempotencyKeyPattern.test(key)) throw new HTTPException(400, { message: 'A valid Idempotency-Key is required.' });
  const hash = createHash('sha256').update(JSON.stringify(body.data)).digest('hex');
  const operation = scopedOperationId(a.id, 'appointment-create', key);
  const result = await db.transaction(async tx => {
    await live(tx, a);
    const [previous] = await tx.select().from(idempotency).where(eq(idempotency.id, operation));
    if (previous) { if (previous.requestHash !== hash) throw new HTTPException(409, { message: 'This request key was already used.' }); return previous.resourceId; }
    const [owned] = await tx.select({ id: order.id }).from(order).where(and(eq(order.orderNumber, body.data.orderNumber), eq(order.ownerId, a.id), isNull(order.branchId)));
    if (!owned) throw new HTTPException(404, { message: 'Order not found.' });
    const [saved] = await tx.insert(appointments).values({ orderId: owned.id, ownerId: a.id, kind: body.data.kind, scheduledAt: new Date(body.data.scheduledAt), address: body.data.address }).returning({ id: appointments.id });
    await tx.insert(idempotency).values({ id: operation, requestHash: hash, resourceId: saved.id }); return saved.id;
  });
  return c.json({ id: result }, 200);
});
app.post('/appointments/resolve', async c => {
  const parsed = z.object({ key: z.string().regex(idempotencyKeyPattern) }).strict().safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) throw new HTTPException(422, { message: 'Invalid operation.' });
  const a = actor(c); const key = scopedOperationId(a.id, 'appointment-create', parsed.data.key);
  const state = await db.transaction(async tx => {
    await live(tx, a);
    const [prior] = await tx.select().from(idempotency).where(eq(idempotency.id, key));
    if (!prior) { await tx.insert(idempotency).values({ id:key, requestHash:abandonedRequestHash, resourceId:0 }); return 'not_committed' as const; }
    if (prior.requestHash === abandonedRequestHash) return 'not_committed' as const;
    const [found] = await tx.select({ id:appointments.id }).from(appointments).innerJoin(order, eq(order.id, appointments.orderId)).where(and(eq(appointments.id, prior.resourceId), eq(appointments.ownerId, a.id), eq(order.ownerId, a.id), isNull(order.branchId)));
    return found ? 'committed' as const : 'committed_unavailable' as const;
  });
  return c.json({ state });
});
app.patch('/appointments/:id', async c => {
  const id = Number(c.req.param('id')); const parsed = z.object({ status: z.enum(['completed', 'cancelled']) }).strict().safeParse(await c.req.json().catch(() => null));
  if (!Number.isSafeInteger(id) || id < 1 || !parsed.success) throw new HTTPException(422, { message: 'Check the appointment status.' });
  const a = actor(c);
  await db.transaction(async tx => {
    await live(tx, a);
    const [found] = await tx.select({ id: appointments.id, status: appointments.status }).from(appointments).innerJoin(order, eq(order.id, appointments.orderId)).where(and(eq(appointments.id, id), eq(appointments.ownerId, a.id), eq(order.ownerId, a.id), isNull(order.branchId)));
    if (!found) throw new HTTPException(404, { message: 'Appointment not found.' });
    if (found.status === parsed.data.status) return;
    if (found.status !== 'scheduled') throw new HTTPException(409, { message: 'This appointment is already closed.' });
    await tx.update(appointments).set({ status: parsed.data.status }).where(and(eq(appointments.id, id), eq(appointments.status, 'scheduled')));
  });
  return c.json({ message: 'Appointment updated.' });
});
export default app;

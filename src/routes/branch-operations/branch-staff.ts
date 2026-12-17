import { createHash, randomBytes } from 'node:crypto';
import { compare, hash } from 'bcrypt-ts';
import { challengeMatches, codeSchema, recordCodeFailure } from './branch-invitation-challenge';
import type { Client } from '@libsql/client';
import { and, eq, gt, isNull, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/libsql';
import { HTTPException } from 'hono/http-exception';
import { z } from 'zod';
import { rateLimiter } from 'hono-rate-limiter';
import { bodyLimit } from 'hono/body-limit';
import db from '@/db';
import { adminAudit, users } from '@/db/schema/auth';
import { idempotency } from '@/db/schema/order';
import { branchInvitations, branchMemberships, branches, organisations } from '@/db/schema/tenancy';
import { branchAccessStillAllowed, branchIdFromParam, resolveBranchAccess, type BranchActor } from '@/lib/branch-access';
import { createRouter } from '@/lib/create-app';
import { normalizeEmail } from '@/lib/email-identity';
import { activeInviteIssuer } from './invite-issuer';
import { abandonedRequestHash, idempotencyKeyPattern, scopedOperationId } from '@/lib/idempotency';

const id = z.number().int().positive().safe();
const role = z.enum(['manager', 'cashier', 'processor']);
const actionsFor = (allowEmail: (email: string) => boolean) => {
const email = z.string().trim().email().max(254).transform(normalizeEmail).refine(allowEmail);
return z.discriminatedUnion('action', [
  z.object({ action: z.literal('invite'), email, role }).strict(),
  z.object({ action: z.literal('revoke_invitation'), invitationId: id }).strict(),
  z.object({ action: z.literal('change_role'), membershipId: id, role }).strict(),
  z.object({ action: z.literal('revoke_member'), membershipId: id }).strict(),
]);
};
const secret = z.string().regex(/^LINV-[A-Za-z0-9_-]{43}$/);
const acceptInput = z.object({ token: secret, code: codeSchema, newPassword: z.string().min(12).refine(v => Buffer.byteLength(v, 'utf8') <= 72) }).strict();
const resolveInput = z.object({ key: z.string().regex(idempotencyKeyPattern) }).strict();
export const staffOperation = (branchId: number) => `branch:${branchId}:staff`;
const acceptOperation = 'branch-invitation:accept';
const digest = (value: string) => createHash('sha256').update(value).digest('hex');
const actor = (c: any): BranchActor => { const user = c.get('user') as BranchActor | undefined; if (!user) throw new HTTPException(401, { message: 'Authentication required.' }); return user; };
async function owner(c: any) { return resolveBranchAccess(actor(c), branchIdFromParam(c.req.param('branchId')), 'staff:manage'); }
function keyFor(c: any, who: BranchActor, operation: string, input: unknown) {
  const value = c.req.header('Idempotency-Key');
  if (!value || !idempotencyKeyPattern.test(value)) throw new HTTPException(400, { message: 'A valid Idempotency-Key is required.' });
  return { id: scopedOperationId(who.id, operation, value), requestHash: digest(JSON.stringify(input)) };
}
async function liveUser(tx: any, who: BranchActor) {
  const [found] = await tx.select({ id: users.id, email: users.email, password: users.password }).from(users).where(and(eq(users.id, who.id), eq(users.active, true), eq(users.mustChangePassword, false), eq(users.tokenVersion, who.version ?? 0))).limit(1);
  if (!found) throw new HTTPException(401, { message: 'Session expired.' });
  return found as { id: number; email: string; password: string };
}
export function createBranchStaffRouter(allowEmail: (email: string) => boolean = email => email.endsWith('.test')) {
const app = createRouter();
const actions = actionsFor(allowEmail);
app.get('/branches/:branchId/staff', async c => {
  const a = await owner(c), raw = await db.$client.transaction('read');
  try {
    const tx = drizzle(raw as unknown as Client);
    const [allowed] = await tx.select({ id: branches.id }).from(branches).where(and(eq(branches.id, a.branchId), branchAccessStillAllowed(a)));
    if (!allowed) throw new HTTPException(404, { message: 'Branch not found.' });
    const staff = await tx.select({ id: branchMemberships.id, userId: users.id, name: users.name, email: users.email, role: branchMemberships.role, active: branchMemberships.active, accountActive: users.active }).from(branchMemberships).innerJoin(users, eq(users.id, branchMemberships.userId)).where(eq(branchMemberships.branchId, a.branchId)).orderBy(branchMemberships.id);
    const invitations = await tx.select({ id: branchInvitations.id, email: branchInvitations.email, role: branchInvitations.role, expiresAt: branchInvitations.expiresAt, acceptedAt: branchInvitations.acceptedAt, revokedAt: branchInvitations.revokedAt }).from(branchInvitations).where(eq(branchInvitations.branchId, a.branchId)).orderBy(branchInvitations.id);
    await raw.commit(); return c.json({ staff, invitations });
  } catch (e) { try { await raw.rollback(); } catch {} throw e; } finally { raw.close(); }
});
app.post('/branches/:branchId/staff/operations', bodyLimit({ maxSize: 4096 }), async c => {
  const a = await owner(c), input = actions.safeParse(await c.req.json().catch(() => null));
  if (!input.success) throw new HTTPException(422, { message: 'Check the staff details.' });
  const data = input.data, key = keyFor(c, { id: a.actorId }, staffOperation(a.branchId), data);
  const output = await db.transaction(async tx => {
    const [allowed] = await tx.select({ id: branches.id }).from(branches).where(and(eq(branches.id, a.branchId), branchAccessStillAllowed(a)));
    if (!allowed) throw new HTTPException(404, { message: 'Branch not found.' });
    const [prior] = await tx.select().from(idempotency).where(eq(idempotency.id, key.id));
    if (prior) {
      if (prior.requestHash !== key.requestHash) throw new HTTPException(409, { message: 'This request cannot be reused.' });
      return { action: data.action, result: data.action === 'invite' ? { invitationId: -prior.resourceId, token: null, secretUnavailable: true } : null };
    }
    let resourceId = a.branchId, token: string | null = null;
    let targetId: number | null = null, beforeRole: string | null = null, afterRole: string | null = null;
    if (data.action === 'invite') {
      // An invitation cannot change an existing active membership or grant
      // owner rights. Reissuing invalidates any earlier unaccepted token.
      const [existing] = await tx.select({ membership: branchMemberships }).from(branchMemberships).innerJoin(users, eq(branchMemberships.userId, users.id)).where(and(eq(branchMemberships.branchId, a.branchId), sql`lower(trim(${users.email})) = ${data.email}`));
      if (existing && (existing.membership.active || existing.membership.role === 'owner')) throw new HTTPException(409, { message: 'This account already has branch membership.' });
      const now = new Date();
      await tx.update(branchInvitations).set({ revokedAt: now }).where(and(eq(branchInvitations.branchId, a.branchId), eq(branchInvitations.email, data.email), isNull(branchInvitations.acceptedAt), isNull(branchInvitations.revokedAt)));
      token = `LINV-${randomBytes(32).toString('base64url')}`;
      const [saved] = await tx.insert(branchInvitations).values({ branchId: a.branchId, email: data.email, role: data.role, tokenHash: digest(token), createdBy: a.actorId, expiresAt: new Date(now.getTime() + 48 * 3600000) }).returning();
      resourceId = -saved.id;
      targetId = saved.id; afterRole = saved.role;
    } else if (data.action === 'revoke_invitation') {
      const [invite] = await tx.select().from(branchInvitations).where(and(eq(branchInvitations.id, data.invitationId), eq(branchInvitations.branchId, a.branchId)));
      if (!invite) throw new HTTPException(404, { message: 'Invitation not found.' });
      targetId = invite.id; beforeRole = invite.role;
      if (invite.acceptedAt) throw new HTTPException(409, { message: 'Invitation has already been accepted. Revoke the member instead.' });
      if (!invite.revokedAt) await tx.update(branchInvitations).set({ revokedAt: new Date() }).where(and(eq(branchInvitations.id, invite.id), isNull(branchInvitations.acceptedAt), isNull(branchInvitations.revokedAt)));
    } else {
      const [found] = await tx.select({ membership: branchMemberships, email: users.email }).from(branchMemberships).innerJoin(users, eq(branchMemberships.userId, users.id)).where(and(eq(branchMemberships.id, data.membershipId), eq(branchMemberships.branchId, a.branchId)));
      if (!found) throw new HTTPException(404, { message: 'Member not found.' });
      if (found.membership.role === 'owner') throw new HTTPException(409, { message: 'Owner membership cannot be changed here.' });
      if (!found.membership.active) throw new HTTPException(409, { message: 'This member is already inactive.' });
      targetId = found.membership.id; beforeRole = found.membership.role; afterRole = data.action === 'change_role' ? data.role : null;
      await tx.update(branchMemberships).set(data.action === 'change_role' ? { role: data.role } : { active: false }).where(and(eq(branchMemberships.id, found.membership.id), eq(branchMemberships.branchId, a.branchId), eq(branchMemberships.active, true)));
      await tx.update(branchInvitations).set({ revokedAt: new Date() }).where(and(eq(branchInvitations.branchId, a.branchId), eq(branchInvitations.email, normalizeEmail(found.email)), isNull(branchInvitations.acceptedAt), isNull(branchInvitations.revokedAt)));
    }
    await tx.insert(adminAudit).values({ actorId: a.actorId, action: `branch_staff.${data.action}`, target: `branch:${a.branchId}`, details: JSON.stringify({ branchId: a.branchId, targetId, beforeRole, afterRole }) });
    await tx.insert(idempotency).values({ ...key, resourceId });
    return { action: data.action, result: token ? { invitationId: -resourceId, token, secretUnavailable: false } : null };
  });
  return c.json(output);
});
app.use('/branch-invitations/*', async (c, next) => { c.header('Cache-Control', 'no-store'); await next(); });
app.use('/branch-invitations/*', bodyLimit({ maxSize: 4096 }));
app.use('/branch-invitations/accept', rateLimiter({ windowMs: 15 * 60 * 1000, limit: 10, keyGenerator: c => String(actor(c).id), standardHeaders: 'draft-7' }));
app.post('/branch-invitations/accept', async c => {
  const who = actor(c), input = acceptInput.safeParse(await c.req.json().catch(() => null));
  if (!input.success) throw new HTTPException(422, { message: 'Enter the invitation, email code and a new password.' });
  const data = input.data;
  const tokenHash = digest(data.token), key = keyFor(c, who, acceptOperation, { tokenHash });
  async function inspect(tx: any) {
    const current = await liveUser(tx, who);
    const [prior] = await tx.select().from(idempotency).where(eq(idempotency.id, key.id));
    if (prior) {
      if (prior.requestHash !== key.requestHash) return null;
      const [membership] = await tx.select({ branchId: branchMemberships.branchId, role: branchMemberships.role }).from(branchMemberships).innerJoin(branches, eq(branches.id, branchMemberships.branchId)).innerJoin(organisations, eq(branches.organisationId, organisations.id)).where(and(eq(branchMemberships.id, prior.resourceId), eq(branchMemberships.userId, current.id), eq(branchMemberships.active, true), eq(branches.active, true), eq(organisations.active, true)));
      return membership ? { replay: membership } : null;
    }
    const now = new Date();
    const matching = await tx.select({ id: users.id }).from(users).where(sql`lower(trim(${users.email})) = ${normalizeEmail(current.email)}`).limit(2);
    if (matching.length !== 1 || matching[0].id !== current.id) return null;
    const [row] = await tx.select({ invite: branchInvitations }).from(branchInvitations).innerJoin(branches, eq(branchInvitations.branchId, branches.id)).innerJoin(organisations, eq(branches.organisationId, organisations.id)).where(and(eq(branchInvitations.tokenHash, tokenHash), eq(branchInvitations.email, normalizeEmail(current.email)), isNull(branchInvitations.acceptedAt), isNull(branchInvitations.revokedAt), gt(branchInvitations.expiresAt, now), eq(branches.active, true), eq(organisations.active, true)));
    if (!row || !await activeInviteIssuer(tx, row.invite.branchId, row.invite.createdBy)) return null;
    const invite = row.invite as typeof branchInvitations.$inferSelect;
    if (!challengeMatches(invite, data.code, current.id, who.version ?? 0, now)) { await recordCodeFailure(tx, invite); return null; }
    return { current, invite };
  }
  const preflight = await db.transaction(inspect);
  if (!preflight) throw new HTTPException(404, { message: 'Invitation unavailable.' });
  if ('replay' in preflight) return c.json({ ...preflight.replay, signInRequired: true });
  if (await compare(data.newPassword, preflight.current.password)) throw new HTTPException(422, { message: 'Choose a new password different from the current one.' });
  // Passwords are never persisted in request hashes or audit records.
  const passwordHash = await hash(data.newPassword, 10);
  const result = await db.transaction(async tx => {
    const checked = await inspect(tx);
    if (!checked) return null;
    if ('replay' in checked) return checked.replay;
    const { current, invite } = checked;
    if (current.password !== preflight.current.password) throw new HTTPException(409, { message: 'Account changed. Sign in and try again.' });
    const [existing] = await tx.select().from(branchMemberships).where(and(eq(branchMemberships.branchId, invite.branchId), eq(branchMemberships.userId, current.id)));
    if (existing && (existing.active || existing.role === 'owner')) return null;
    let membership: typeof branchMemberships.$inferSelect;
    if (existing) [membership] = await tx.update(branchMemberships).set({ active: true, role: invite.role }).where(and(eq(branchMemberships.id, existing.id), eq(branchMemberships.active, false))).returning();
    else [membership] = await tx.insert(branchMemberships).values({ branchId: invite.branchId, userId: current.id, role: invite.role }).returning();
    if (!membership) throw new HTTPException(409, { message: 'Membership changed. Try again.' });
    const [consumed] = await tx.update(branchInvitations).set({ acceptedAt: new Date(), acceptedBy: current.id, challengeNonce: null, challengeDigest: null, challengeExpiresAt: null }).where(and(eq(branchInvitations.id, invite.id), eq(branchInvitations.challengeNonce, invite.challengeNonce!), isNull(branchInvitations.acceptedAt), isNull(branchInvitations.revokedAt), gt(branchInvitations.expiresAt, new Date()), gt(branchInvitations.challengeExpiresAt, new Date()))).returning({ id: branchInvitations.id });
    if (!consumed) throw new HTTPException(409, { message: 'Invitation unavailable.' });
    const [updated] = await tx.update(users).set({ password: passwordHash, tokenVersion: (who.version ?? 0) + 1, mustChangePassword: false, passwordExpiresAt: null }).where(and(eq(users.id, current.id), eq(users.active, true), eq(users.password, preflight.current.password), eq(users.tokenVersion, who.version ?? 0))).returning({ id: users.id });
    if (!updated) throw new HTTPException(409, { message: 'Account changed. Sign in and try again.' });
    await tx.insert(adminAudit).values({ actorId: current.id, action: 'branch_staff.accept', target: `branch:${invite.branchId}`, details: JSON.stringify({ branchId: invite.branchId, membershipId: membership.id }) });
    await tx.insert(idempotency).values({ ...key, resourceId: membership.id });
    return { branchId: membership.branchId, role: membership.role };
  });
  if (!result) throw new HTTPException(404, { message: 'Invitation unavailable.' });
  return c.json({ ...result, signInRequired: true });
});
app.post('/branch-invitations/resolve', async c => {
  const who = actor(c), input = resolveInput.safeParse(await c.req.json().catch(() => null));
  if (!input.success) throw new HTTPException(422, { message: 'Invalid operation details.' });
  const requestId = scopedOperationId(who.id, acceptOperation, input.data.key);
  const result = await db.transaction(async tx => {
    const current = await liveUser(tx, who);
    const [prior] = await tx.select().from(idempotency).where(eq(idempotency.id, requestId));
    if (!prior) { await tx.insert(idempotency).values({ id: requestId, requestHash: abandonedRequestHash, resourceId: 0 }); return { state: 'not_committed' as const }; }
    if (prior.requestHash === abandonedRequestHash) return { state: 'not_committed' as const };
    const [found] = await tx.select({ branchId: branchMemberships.branchId, role: branchMemberships.role }).from(branchMemberships).innerJoin(branches, eq(branchMemberships.branchId, branches.id)).innerJoin(organisations, eq(branches.organisationId, organisations.id)).where(and(eq(branchMemberships.id, prior.resourceId), eq(branchMemberships.userId, current.id), eq(branchMemberships.active, true), eq(branches.active, true), eq(organisations.active, true)));
    return found ? { state: 'committed' as const, ...found } : { state: 'committed_unavailable' as const };
  });
  return c.json(result);
});
return app;
}
export default createBranchStaffRouter();

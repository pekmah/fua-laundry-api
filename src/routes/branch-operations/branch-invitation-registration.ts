// This router is mounted only by branch-workspace-qa.ts before its protected
// routes. It is not imported by the normal application server.
import { createHash } from 'node:crypto';
import { hash } from 'bcrypt-ts';
import { and, eq, gt, isNull, sql } from 'drizzle-orm';
import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { rateLimiter } from 'hono-rate-limiter';
import { z } from 'zod';
import db from '@/db';
import { users, adminAudit } from '@/db/schema/auth';
import { branchInvitations, branchMemberships, branches, organisations } from '@/db/schema/tenancy';
import { normalizeEmail, isEmailConflict } from '@/lib/email-identity';
import { activeInviteIssuer } from './invite-issuer';
import { challengeMatches, codeSchema, recordCodeFailure } from './branch-invitation-challenge';


const accountLimit = rateLimiter({ windowMs: 15 * 60 * 1000, limit: 8, keyGenerator: async c => {
  const body = await c.req.json().catch(() => null) as { email?: unknown } | null;
  const email = typeof body?.email === 'string' ? normalizeEmail(body.email).slice(0, 254) : 'invalid';
  return createHash('sha256').update(email).digest('hex');
}, standardHeaders: 'draft-7' });
const schemaFor = (allowEmail: (email: string) => boolean) => z.object({ token: z.string().regex(/^LINV-[A-Za-z0-9_-]{43}$/), code: codeSchema, email: z.string().trim().email().max(254).transform(normalizeEmail).refine(allowEmail), name: z.string().trim().min(1).max(120), password: z.string().min(12).refine(v => Buffer.byteLength(v, 'utf8') <= 72) }).strict();
const tokenDigest = (token: string) => createHash('sha256').update(token).digest('hex');
async function eligible(tx: any, tokenHash: string, email: string, code: string, now: Date) {
  const [row] = await tx.select({ invite: branchInvitations }).from(branchInvitations).innerJoin(branches, eq(branchInvitations.branchId, branches.id)).innerJoin(organisations, eq(branches.organisationId, organisations.id)).where(and(eq(branchInvitations.tokenHash, tokenHash), eq(branchInvitations.email, email), isNull(branchInvitations.acceptedAt), isNull(branchInvitations.revokedAt), gt(branchInvitations.expiresAt, now), eq(branches.active, true), eq(organisations.active, true)));
  if (!row || !await activeInviteIssuer(tx, row.invite.branchId, row.invite.createdBy)) return null;
  const existing = await tx.select({ id: users.id }).from(users).where(sql`lower(trim(${users.email})) = ${email}`).limit(2);
  if (existing.length) return null;
  const invite = row.invite as typeof branchInvitations.$inferSelect;
  if (!challengeMatches(invite, code, null, null, now)) { await recordCodeFailure(tx, invite); return null; }
  return invite;
}
export function createInvitationRegistrationRouter(options: { allowEmail: (email: string) => boolean; rateKey: (c: any) => string }) {
const app = new Hono();
const schema = schemaFor(options.allowEmail);
const globalLimit = rateLimiter({ windowMs: 15 * 60 * 1000, limit: 30, keyGenerator: c => options.rateKey(c) || 'shared-untrusted-client', standardHeaders: 'draft-7' });
app.post('/branch-invitations/register', bodyLimit({ maxSize: 4096 }), globalLimit, accountLimit, async c => {
  c.header('Cache-Control', 'no-store');
  const input = schema.safeParse(await c.req.json().catch(() => null));
  if (!input.success) return c.json({ message: 'Enter valid invitation and account details.' }, 422);
  const { token, email, name, password, code } = input.data;
  const tokenHash = tokenDigest(token);
  if (!await db.transaction(tx => eligible(tx, tokenHash, email, code, new Date()))) return c.json({ message: 'Invitation unavailable. If you already have an account, sign in.' }, 404);
  // Work happens only after bounded, rate-limited validation, then every
  // condition is checked again in the write transaction.
  const passwordHash = await hash(password, 10);
  try {
    const created = await db.transaction(async tx => {
      const now = new Date(), invitation = await eligible(tx, tokenHash, email, code, now);
      if (!invitation) return false;
      const [account] = await tx.insert(users).values({ email, name, password: passwordHash, role: 'staff' }).returning({ id: users.id });
      await tx.insert(branchMemberships).values({ branchId: invitation.branchId, userId: account.id, role: invitation.role });
      const [consumed] = await tx.update(branchInvitations).set({ acceptedAt: now, acceptedBy: account.id, challengeNonce: null, challengeDigest: null, challengeExpiresAt: null }).where(and(eq(branchInvitations.id, invitation.id), eq(branchInvitations.challengeNonce, invitation.challengeNonce!), gt(branchInvitations.challengeExpiresAt, now), isNull(branchInvitations.revokedAt), isNull(branchInvitations.acceptedAt), gt(branchInvitations.expiresAt, now))).returning({ id: branchInvitations.id });
      if (!consumed) throw new Error('Invitation could not be consumed.');
      await tx.insert(adminAudit).values({ actorId: account.id, action: 'branch_staff.register', target: `branch:${invitation.branchId}`, details: JSON.stringify({ branchId: invitation.branchId }) });
      return true;
    });
    return created ? c.json({ message: 'Account created. Sign in using your email and password.' }, 201) : c.json({ message: 'Invitation unavailable. If you already have an account, sign in.' }, 404);
  } catch (error) {
    if (isEmailConflict(error)) return c.json({ message: 'Invitation unavailable. If you already have an account, sign in.' }, 404);
    throw error;
  }
});
return app;
}
export default createInvitationRegistrationRouter({ allowEmail: email => email.endsWith('.test'), rateKey: () => 'isolated-fixture' });

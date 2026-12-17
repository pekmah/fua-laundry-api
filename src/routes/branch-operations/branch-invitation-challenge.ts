import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { and, desc, eq, gt, isNull, sql } from 'drizzle-orm';
import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { rateLimiter } from 'hono-rate-limiter';
import { z } from 'zod';
import db from '@/db';
import { users } from '@/db/schema/auth';
import { branchInvitations, branches, invitationCodeIssuances, organisations } from '@/db/schema/tenancy';
import env from '@/env';
import { normalizeEmail } from '@/lib/email-identity';
import { configuredMailer } from '@/lib/mailer';
import { processDrain } from '@/lib/process-drain';
import { activeInviteIssuer } from './invite-issuer';

export type Invite = typeof branchInvitations.$inferSelect;
export type Mailbox = { send: (message: { to: string; code: string }) => Promise<void> };
const request = z.object({ token: z.string().regex(/^LINV-[A-Za-z0-9_-]{43}$/), email: z.string().trim().email().max(254).transform(normalizeEmail) }).strict();
export const codeSchema = z.string().trim().regex(/^[A-Fa-f0-9]{12}$/).transform(v => v.toUpperCase());
export const invitationTokenHash = (token: string) => createHash('sha256').update(token).digest('hex');
function codeDigest(invite: Invite, nonce: string, code: string, userId: number | null, version: number | null) {
  return createHmac('sha256', env.AUTH_SECRET).update(JSON.stringify(['laundrio/invite-email/v1', invite.id, invite.tokenHash, invite.email, nonce, userId, version, code])).digest('hex');
}
export function challengeMatches(invite: Invite, code: string, userId: number | null, version: number | null, now: Date) {
  if (!invite.challengeNonce || !invite.challengeDigest || !invite.challengeExpiresAt || +invite.challengeExpiresAt <= +now || invite.challengeFailures >= 5 || invite.challengeUserId !== userId || invite.challengeVersion !== version) return false;
  const expected = Buffer.from(invite.challengeDigest, 'hex'); const actual = Buffer.from(codeDigest(invite, invite.challengeNonce, code, userId, version), 'hex');
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}
export async function recordCodeFailure(tx: any, invite: Invite) {
  if (!invite.challengeNonce || !invite.challengeExpiresAt || invite.challengeFailures >= 5) return;
  await tx.update(branchInvitations).set({ challengeFailures: sql`${branchInvitations.challengeFailures} + 1` }).where(and(eq(branchInvitations.id, invite.id), eq(branchInvitations.challengeNonce, invite.challengeNonce), isNull(branchInvitations.acceptedAt), isNull(branchInvitations.revokedAt)));
}
// Unmounted adapter for a future reviewed deployment. No production route
// imports or calls it, and callers must supply a trusted-edge IP key.
export function configuredInvitationMailbox(): Mailbox | null {
  const probe = configuredMailer(); if (!probe) return null; probe.close();
  return { send: async ({ to, code }) => { const mailer = configuredMailer(); if (!mailer) throw new Error('Email delivery unavailable'); try { await mailer.send({ to, subject: 'Laundrio invitation verification', text: `Your verification code is ${code}. It expires in 10 minutes.` }); } finally { mailer.close(); } } };
}
export function createInvitationChallengeRouter(mailbox: Mailbox | null, options: { allowEmail: (email: string) => boolean; rateKey?: (c: any) => string }) {
  const app = new Hono();
  const limit = rateLimiter({ windowMs: 15 * 60 * 1000, limit: 60, keyGenerator: c => options.rateKey?.(c) || 'shared-untrusted-client', standardHeaders: 'draft-7' });
  app.post('/branch-invitations/request-code', bodyLimit({ maxSize: 4096 }), limit, async c => {
    c.header('Cache-Control', 'no-store');
    if (!mailbox) return c.json({ message: 'Email delivery is unavailable.' }, 503);
    const input = request.safeParse(await c.req.json().catch(() => null));
    if (!input.success || !options.allowEmail(input.data.email)) return c.json({ message: 'If the invitation is valid, a code will be sent.' }, 202);
    const { token, email } = input.data, tokenHash = invitationTokenHash(token);
    const issued = await db.transaction(async tx => {
      const now = new Date();
      const [row] = await tx.select({ invite: branchInvitations }).from(branchInvitations).innerJoin(branches, eq(branchInvitations.branchId, branches.id)).innerJoin(organisations, eq(branches.organisationId, organisations.id)).where(and(eq(branchInvitations.tokenHash, tokenHash), eq(branchInvitations.email, email), isNull(branchInvitations.acceptedAt), isNull(branchInvitations.revokedAt), gt(branchInvitations.expiresAt, now), eq(branches.active, true), eq(organisations.active, true)));
      if (!row || !await activeInviteIssuer(tx, row.invite.branchId, row.invite.createdBy)) return null;
      const invite = row.invite;
      if (invite.challengeIssuedAt && +now - +invite.challengeIssuedAt < 60000) return null;
      const recent = await tx.select({ id: invitationCodeIssuances.id, issuedAt: invitationCodeIssuances.issuedAt }).from(invitationCodeIssuances).where(and(eq(invitationCodeIssuances.email, email), gt(invitationCodeIssuances.issuedAt, new Date(+now - 15 * 60000)))).orderBy(desc(invitationCodeIssuances.issuedAt)).limit(3);
      if (recent.length >= 3 || (recent[0] && +now - +recent[0].issuedAt < 60000)) return null;
      const matches = await tx.select({ id: users.id, version: users.tokenVersion, active: users.active }).from(users).where(sql`lower(trim(${users.email})) = ${email}`).limit(2);
      if (matches.length > 1 || (matches.length === 1 && !matches[0].active)) return null;
      const userId = matches[0]?.id ?? null, version = matches[0]?.version ?? null;
      const nonce = randomBytes(16).toString('hex'), code = randomBytes(6).toString('hex').toUpperCase();
      await tx.update(branchInvitations).set({ challengeNonce: nonce, challengeDigest: codeDigest(invite, nonce, code, userId, version), challengeExpiresAt: new Date(Math.min(+invite.expiresAt, +now + 10 * 60000)), challengeIssuedAt: now, challengeFailures: 0, challengeUserId: userId, challengeVersion: version }).where(and(eq(branchInvitations.id, invite.id), isNull(branchInvitations.acceptedAt), isNull(branchInvitations.revokedAt)));
      await tx.insert(invitationCodeIssuances).values({ email, issuedAt: now });
      return { invitationId: invite.id, nonce, email, code };
    });
    if (issued) {
      const leave=processDrain.enter();
      if(!leave){await db.update(branchInvitations).set({ challengeNonce: null, challengeDigest: null, challengeExpiresAt: null }).where(and(eq(branchInvitations.id, issued.invitationId), eq(branchInvitations.challengeNonce, issued.nonce)));return c.json({message:'Service temporarily unavailable.'},503)}
      void Promise.resolve().then(() => mailbox.send({ to: issued.email, code: issued.code })).catch(async () => {
      await db.update(branchInvitations).set({ challengeNonce: null, challengeDigest: null, challengeExpiresAt: null }).where(and(eq(branchInvitations.id, issued.invitationId), eq(branchInvitations.challengeNonce, issued.nonce)));
      }).catch(() => { /* Never expose challenge material or an async failure. */ }).finally(leave);
    }
    return c.json({ message: 'If the invitation is valid, a code will be sent.' }, 202);
  });
  return app;
}

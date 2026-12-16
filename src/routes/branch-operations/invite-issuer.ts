import { and, eq } from 'drizzle-orm';
import { users } from '@/db/schema/auth';
import { branchMemberships } from '@/db/schema/tenancy';

export async function activeInviteIssuer(tx: any, branchId: number, issuerId: number) {
  const [issuer] = await tx.select({ id: users.id }).from(branchMemberships).innerJoin(users, eq(branchMemberships.userId, users.id)).where(and(eq(branchMemberships.branchId, branchId), eq(branchMemberships.userId, issuerId), eq(branchMemberships.active, true), eq(branchMemberships.role, 'owner'), eq(users.active, true))).limit(1);
  return !!issuer;
}

import { and, eq, exists, inArray } from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import db from "@/db";
import { users } from "@/db/schema/auth";
import { branchMemberships, branches, organisations } from "@/db/schema/tenancy";

type BranchRole = typeof branchMemberships.$inferSelect.role;
export type BranchPermission = "services:read" | "services:write" | "orders:read" | "orders:operational" | "orders:create" | "payments:write" | "orders:status" | "reports:read" | "scheduling:read" | "scheduling:write" | "units:read" | "units:write" | "staff:manage" | "customer:manage";
export type BranchActor = { id: number; version?: number };
export type BranchAccess = { actorId: number; tokenVersion: number; branchId: number; organisationId: number; role: BranchRole; permission: BranchPermission };

// These permissions are deliberately conservative while the full staff
// permission matrix is being designed. A platform admin is not a branch role.
const rolesForPermission: Record<BranchPermission, BranchRole[]> = {
  "services:read": ["owner", "manager", "cashier"],
  "services:write": ["owner", "manager"],
  "orders:read": ["owner", "manager", "cashier"],
  "orders:operational": ["owner", "manager", "cashier", "processor"],
  "orders:create": ["owner", "manager", "cashier"],
  "payments:write": ["owner", "manager", "cashier"],
  "orders:status": ["owner", "manager"],
  "reports:read": ["owner", "manager"],
  "scheduling:read": ["owner", "manager", "processor"],
  "scheduling:write": ["owner", "manager", "processor"],
  "units:read": ["owner", "manager", "processor"],
  "units:write": ["owner", "manager", "processor"],
  "staff:manage": ["owner"],
  "customer:manage": ["owner", "manager"],
};

export function branchIdFromParam(raw: string | undefined): number {
  if (raw === undefined || !/^[1-9]\d*$/.test(raw)) throw new HTTPException(404, { message: "Branch not found." });
  const id = Number(raw);
  if (!Number.isSafeInteger(id)) throw new HTTPException(404, { message: "Branch not found." });
  return id;
}

function membershipQuery(actor: BranchActor, branchId: number, permission: BranchPermission) {
  return db.select({ branchId: branches.id, organisationId: organisations.id, role: branchMemberships.role })
    .from(branchMemberships)
    .innerJoin(branches, eq(branches.id, branchMemberships.branchId))
    .innerJoin(organisations, eq(organisations.id, branches.organisationId))
    .innerJoin(users, eq(users.id, branchMemberships.userId))
    .where(and(
      eq(branches.id, branchId), eq(branchMemberships.userId, actor.id),
      eq(users.active, true), eq(users.mustChangePassword, false), eq(users.tokenVersion, actor.version ?? 0),
      eq(branchMemberships.active, true), eq(branches.active, true), eq(organisations.active, true),
      inArray(branchMemberships.role, rolesForPermission[permission]),
    ));
}

// Caller must run authMiddleware first; do not construct the actor from a
// request header. Missing, inactive, unauthorized and unknown branches look
// identical, including to platform administrators.
export async function resolveBranchAccess(actor: BranchActor, branchId: number, permission: BranchPermission): Promise<BranchAccess> {
  if (!Number.isSafeInteger(actor.id) || actor.id < 1 || !Number.isSafeInteger(branchId) || branchId < 1 || !Number.isSafeInteger(actor.version ?? 0) || (actor.version ?? 0) < 0) {
    throw new HTTPException(404, { message: "Branch not found." });
  }
  const [access] = await membershipQuery(actor, branchId, permission).limit(1);
  if (!access) throw new HTTPException(404, { message: "Branch not found." });
  return { actorId: actor.id, tokenVersion: actor.version ?? 0, permission, ...access };
}

// Repeat the membership predicate within every data query. Membership or
// session revocation after the initial resolver cannot expose a later read.
export function branchAccessStillAllowed(access: BranchAccess) {
  return exists(membershipQuery({ id: access.actorId, version: access.tokenVersion }, access.branchId, access.permission));
}

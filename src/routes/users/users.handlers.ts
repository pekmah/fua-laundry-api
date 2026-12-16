import { and, eq, ne, sql } from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import * as HttpStatusCodes from "stoker/http-status-codes";

import type { AppRouteHandler } from "@/lib/types";

import db from "@/db";
import { users } from "@/db/schema/auth";
import { ZOD_ERROR_CODES, ZOD_ERROR_MESSAGES } from "@/lib/constants";
import { isEmailConflict, normalizeEmail } from "@/lib/email-identity";
import { branchMemberships } from "@/db/schema/tenancy";

import type { GetOneRoute, ListRoute, PatchRoute, RemoveRoute } from "./users.routes";

export const list: AppRouteHandler<ListRoute> = async (c) => {
  const tasks = await db.query.users.findMany({ columns: { password: false, updatedAt: false, tokenVersion: false, passwordExpiresAt: false } });
  return c.json(tasks, HttpStatusCodes.OK);
};

export const getOne: AppRouteHandler<GetOneRoute> = async (c) => {
  const { id } = (c.req.valid("param"));
  if ((c.get("user") as unknown as { id: number }).id !== id) throw new HTTPException(403, { message: "Forbidden" });

  const user = await db.query.users.findFirst({
    columns: { password: false, updatedAt: false, tokenVersion: false, passwordExpiresAt: false },
    where(fields, operators) {
      return operators.eq(fields.id, id);
    },
  });

  if (!user) {
    return c.json(
      {
        message: ZOD_ERROR_MESSAGES.USER_NOT_FOUND,
      },
      HttpStatusCodes.NOT_FOUND,
    );
  }

  return c.json(user, HttpStatusCodes.OK);
};

export const patch: AppRouteHandler<PatchRoute> = async (c) => {
  const { id } = c.req.valid("param");
  if ((c.get("user") as unknown as { id: number }).id !== id) throw new HTTPException(403, { message: "Forbidden" });
  const updates = c.req.valid("json");
  if (updates.email) updates.email = normalizeEmail(updates.email);

  if (Object.keys(updates).length === 0) {
    return c.json(
      {
        success: false,
        error: {
          issues: [
            {
              code: ZOD_ERROR_CODES.INVALID_UPDATES,
              path: [],
              message: ZOD_ERROR_MESSAGES.NO_UPDATES,
            },
          ],
          name: "ZodError",
        },
      },
      HttpStatusCodes.UNPROCESSABLE_ENTITY,
    );
  }

  let task: { id: number; name: string; email: string; role: "admin" | "staff"; active: boolean; mustChangePassword: boolean; createdAt: Date | null } | undefined;
  try {
    [task] = await db.transaction(async (tx) => {
      if (updates.email) {
        const [current] = await tx.select({ email: users.email }).from(users).where(eq(users.id, id));
        if (current && normalizeEmail(current.email) !== updates.email) {
          const [membership] = await tx.select({ id: branchMemberships.id }).from(branchMemberships).where(eq(branchMemberships.userId, id)).limit(1);
          if (membership) throw new HTTPException(409, { message: "Branch account email changes require a verified transfer." });
        }
        const collision = await tx.query.users.findFirst({ where: and(ne(users.id, id), sql`lower(trim(${users.email})) = ${updates.email}`) });
        if (collision) throw new HTTPException(409, { message: "An account with this email already exists" });
      }
      return tx.update(users).set(updates).where(eq(users.id, id))
        .returning({ id: users.id, name: users.name, email: users.email, role: users.role, active: users.active, mustChangePassword: users.mustChangePassword, createdAt: users.createdAt });
    });
  } catch (error) {
    if (isEmailConflict(error)) throw new HTTPException(409, { message: "An account with this email already exists" });
    throw error;
  }

  if (!task) {
    return c.json(
      {
        message: ZOD_ERROR_MESSAGES.USER_NOT_FOUND,
      },
      HttpStatusCodes.NOT_FOUND,
    );
  }

  return c.json(task, HttpStatusCodes.OK);
};

export const remove: AppRouteHandler<RemoveRoute> = async (c) => {
  const { id } = c.req.valid("param");
  if ((c.get("user") as unknown as { id: number }).id !== id) throw new HTTPException(403, { message: "Forbidden" });
  // Account lifecycle is administered centrally; deleting oneself would bypass
  // last-administrator protection and destroy attribution.
  throw new HTTPException(403, { message: "Ask an administrator to deactivate your account" });

};
// Compare this snippet from src/routes/tasks/tasks.handlers.ts:

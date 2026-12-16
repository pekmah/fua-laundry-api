import type { Context, Next } from "hono";

import { HTTPException } from "hono/http-exception";
import { verify } from "hono/jwt";

import type { tokenPayloadSchema } from "@/db/schema/auth";
import type { AppBindings } from "@/lib/types";

import env from "@/env";
import db from "@/db";
import { eq } from "drizzle-orm";
import { users } from "@/db/schema/auth";

// Extend ContextVariableMap to include "user"
declare module "hono" {
  interface ContextVariableMap {
    // user: typeof tokenPayloadSchema;
    user: typeof tokenPayloadSchema;
  }
}

export async function authMiddleware(c: Context<AppBindings>, next: Next) {
  const authHeader = c.req.header("Authorization");

  if (!authHeader || !authHeader.startsWith("Bearer ")) {
    throw new HTTPException(401, { message: "No token provided" });
  }

  const token = authHeader.split(" ")[1];

  let payload: typeof tokenPayloadSchema;
  try {
    payload = await verify(token, env.AUTH_SECRET, "HS256") as unknown as typeof tokenPayloadSchema;
  }
  // eslint-disable-next-line unused-imports/no-unused-vars
  catch (_) {
    throw new HTTPException(401, { message: "Invalid token" });
  }
  const claims = payload as unknown as { id: number; version?: number };
  if (!Number.isInteger(claims.id)) throw new HTTPException(401, { message: "Invalid token" });
  const user = await db.query.users.findFirst({ where: eq(users.id, claims.id) });
  if (!user || !user.active || (claims.version ?? 0) !== user.tokenVersion) {
    throw new HTTPException(401, { message: "Session expired" });
  }
  if (user.mustChangePassword && c.req.path !== "/account/change-password") {
    throw new HTTPException(403, { message: "Password change required" });
  }
  if (c.req.path.startsWith("/admin/") && user.role !== "admin") {
    throw new HTTPException(403, { message: "Administrator access required" });
  }
  c.set("user", { ...claims, role: user.role } as unknown as typeof tokenPayloadSchema);
  await next();
}

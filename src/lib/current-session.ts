import { and, eq } from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import { users } from "@/db/schema/auth";

export async function requireCurrentSession(tx: any, c: any) {
  const session = c.get("user") as { id: number; version?: number };
  const [current] = await tx.select({ id: users.id }).from(users).where(and(eq(users.id, session.id), eq(users.active, true), eq(users.mustChangePassword, false), eq(users.tokenVersion, session.version ?? 0))).limit(1);
  if (!current) throw new HTTPException(401, { message: "Session expired." });
}

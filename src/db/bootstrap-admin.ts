import { eq, sql } from "drizzle-orm";
import db from "./index";
import { adminAudit, users } from "./schema/auth";

// Run explicitly after taking and verifying a database backup. This command
// never creates a user and refuses to overwrite an existing administrator.
const email = process.env.FUA_BOOTSTRAP_ADMIN_EMAIL?.trim().toLowerCase();
if (!email) throw new Error("Set FUA_BOOTSTRAP_ADMIN_EMAIL to the verified existing account email");
await db.transaction(async (tx) => {
  const [count] = await tx.select({ value: sql<number>`count(*)` }).from(users).where(eq(users.role, "admin"));
  if (count.value !== 0) throw new Error("Administrator already exists; refusing bootstrap");
  const matches = await tx.select({ id: users.id, active: users.active }).from(users).where(sql`lower(${users.email}) = ${email}`);
  if (matches.length !== 1 || !matches[0].active) throw new Error("Expected exactly one active account matching the specified email");
  await tx.update(users).set({ role: "admin", tokenVersion: sql`${users.tokenVersion} + 1` }).where(eq(users.id, matches[0].id));
  await tx.insert(adminAudit).values({ actorId: matches[0].id, action: "admin.bootstrap", target: `user:${matches[0].id}` });
});
console.log("Administrator bootstrapped; existing sessions must sign in again");

import { hash } from "bcrypt-ts";
import { and, eq, sql } from "drizzle-orm";
import { rateLimiter } from "hono-rate-limiter";
import { createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import db from "@/db";
import { adminAudit, users } from "@/db/schema/auth";
import env from "@/env";
import { createRouter } from "@/lib/create-app";
import { processDrain } from "@/lib/process-drain";
import { configuredMailer } from "@/lib/mailer";
import type { AppBindings } from "@/lib/types";

const requestBody = z.object({ email: z.string().trim().email().max(254).transform(s => s.toLowerCase()) });
const resetBody = requestBody.extend({
  code: z.string().trim().regex(/^[a-f0-9]{12}$/i).transform(s => s.toUpperCase()),
  newPassword: z.string().min(12).refine(s => Buffer.byteLength(s) <= 72),
});
const windowMs = 10 * 60_000;
const invalidCode = { message: "Invalid or expired reset code." };

async function account(email: string) {
  const matches = await db.select().from(users).where(sql`lower(trim(${users.email})) = ${email}`).limit(2);
  return matches.length === 1 && matches[0].active ? matches[0] : undefined;
}

// A password change or session revocation invalidates every outstanding code.
function codeFor(user: typeof users.$inferSelect, window: number) {
  const state = JSON.stringify(["fua/password-reset/v1", user.id, user.email, user.password, user.tokenVersion, window]);
  return createHmac("sha256", env.AUTH_SECRET).update(state).digest("hex").slice(0, 12).toUpperCase();
}

const router = createRouter();
router.use("/auth/password-reset/*", rateLimiter<AppBindings>({
  windowMs, limit: 60, keyGenerator: c => c.req.header("X-Real-IP") ?? "unknown",
}));
for (const [path, limit] of [["request", 3], ["confirm", 8]] as const) {
  router.use(`/auth/password-reset/${path}`, rateLimiter<AppBindings>({
    windowMs, limit, keyGenerator: async c => {
      const input = requestBody.safeParse(await c.req.json().catch(() => null));
      return input.success ? input.data.email : "invalid";
    },
  }));
}

router.post("/auth/password-reset/request", async c => {
  const input = requestBody.safeParse(await c.req.json().catch(() => null));
  if (!input.success) return c.json({ message: "Enter a valid email address." }, 422);
  const mailer = configuredMailer();
  if (!mailer) return c.json({ message: "Email recovery is temporarily unavailable." }, 503);
  const user = await account(input.data.email);
  if (user) {
    const leave=processDrain.enter();
    if(!leave){mailer.close();return c.json({ message: "Email recovery is temporarily unavailable." }, 503)}
    const window = Math.floor(Date.now() / windowMs);
    const expiry = new Date((window + 2) * windowMs).toUTCString();
    // Keep SMTP latency independent of the public response on this long-running API.
    void Promise.resolve().then(()=>mailer.send({ to: input.data.email, subject: "Fua password reset code",
      text: `Your Fua password reset code is ${codeFor(user, window)}. It expires at ${expiry}. If you did not request this, you can ignore this email.` }))
      .catch(() => console.error("Fua password reset email delivery failed"))
      .finally(() => {mailer.close();leave()});
  } else {
    mailer.close();
  }
  return c.json({ message: "If your account is eligible, a reset code will arrive by email." }, 202);
});

router.post("/auth/password-reset/confirm", async c => {
  const input = resetBody.safeParse(await c.req.json().catch(() => null));
  if (!input.success) return c.json({ message: "Enter the 12-character code and a password of at least 12 characters and at most 72 bytes." }, 422);
  const user = await account(input.data.email);
  if (!user) return c.json(invalidCode, 400);
  const window = Math.floor(Date.now() / windowMs);
  const valid = [window, window - 1].some(w => timingSafeEqual(Buffer.from(input.data.code), Buffer.from(codeFor(user, w))));
  if (!valid) return c.json(invalidCode, 400);
  const password = await hash(input.data.newPassword, 10);
  const changed = await db.transaction(async tx => {
    const [row] = await tx.update(users).set({ password, tokenVersion: user.tokenVersion + 1,
      mustChangePassword: false, passwordExpiresAt: null }).where(and(eq(users.id, user.id),
      eq(users.active, true), eq(users.email, user.email), eq(users.password, user.password),
      eq(users.tokenVersion, user.tokenVersion))).returning({ id: users.id });
    if (row) await tx.insert(adminAudit).values({ actorId: row.id, action: "password.recovered", target: `user:${row.id}` });
    return !!row;
  });
  return changed ? c.json({ message: "Password updated. Sign in with your new password." }, 200) : c.json(invalidCode, 400);
});
export default router;

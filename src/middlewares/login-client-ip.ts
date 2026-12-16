import type { Context, Next } from "hono";
import { createHmac, timingSafeEqual } from "node:crypto";
import { isIP } from "node:net";
import { HTTPException } from "hono/http-exception";
import type { AppBindings } from "@/lib/types";
import env from "@/env";
import { normalizeEmail } from "@/lib/email-identity";

// A panel proxy may pass the original client address only with a valid MAC.
// The public edge must still overwrite X-Real-IP on ordinary requests.
export async function loginClientIP(c: Context<AppBindings>, next: Next) {
  const ip = c.req.header("X-Fua-Client-IP");
  const timestamp = c.req.header("X-Fua-Client-Time");
  const signature = c.req.header("X-Fua-Client-Signature");
  if (ip || timestamp || signature) {
    if (!env.FUA_PANEL_RATE_LIMIT_SECRET || !ip || !isIP(ip) || !timestamp || !/^\d{10}$/.test(timestamp) || !signature || !/^[0-9a-f]{64}$/.test(signature) || Math.abs(Date.now() / 1000 - Number(timestamp)) > 60) {
      throw new HTTPException(403, { message: "Invalid panel proxy configuration" });
    }
    const body = await c.req.json().catch(() => null) as { email?: unknown } | null;
    if (typeof body?.email !== "string" || body.email.length > 254) throw new HTTPException(403, { message: "Invalid panel proxy configuration" });
    const expected = createHmac("sha256", env.FUA_PANEL_RATE_LIMIT_SECRET).update(`${ip}\n${timestamp}\n${normalizeEmail(body.email)}\nPOST\n/auth/login`).digest();
    const provided = Buffer.from(signature, "hex");
    if (provided.length !== expected.length || !timingSafeEqual(provided, expected)) throw new HTTPException(403, { message: "Invalid panel proxy configuration" });
    c.set("loginClientIP", ip);
  } else {
    c.set("loginClientIP", c.req.header("X-Real-IP") ?? "unknown");
  }
  await next();
}

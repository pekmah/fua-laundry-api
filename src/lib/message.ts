import { and, eq, ne } from "drizzle-orm";
import db from "@/db";
import { message } from "@/db/schema/order";
import env from "@/env";
import { messagePermitted } from "@/lib/message-preferences";
import { cutoverMaintenanceEnabled } from "@/lib/cutover-maintenance";
import { processDrain } from "@/lib/process-drain";

export type NotificationPayload = { kind: "text"; text: string } | { kind: "image"; url: string; caption: string };

/** Dispatch one durable outbox entry. A successful response means OpenWA accepted
 * the send, not that the recipient received it. Ambiguous failures are never
 * retried automatically because they may already have reached WhatsApp. */
export async function dispatchPendingMessage() {
  if (cutoverMaintenanceEnabled) return false;
  const leave=processDrain.enter();
  if(!leave)return false;
  try{return await dispatchPendingMessageInner()}finally{leave()}
}

async function dispatchPendingMessageInner() {
  if (!env.OPENWA_BASE_URL || !env.OPENWA_SESSION_ID || !env.OPENWA_API_KEY) return false;
  const privateEnabled = env.PRIVATE_IMAGE_DELIVERY_ENABLED === "true" && env.PRIVATE_MEDIA_ENABLED === "true";
  const candidate = await db.query.message.findFirst({ where: privateEnabled ? eq(message.status, "pending") : and(eq(message.status, "pending"), ne(message.templateName, "private_image")), orderBy: (fields, { asc }) => asc(fields.id) });
  if (!candidate) return false;
  if (candidate.templateName === "private_image") {
    // Off by default; only explicitly opted-in new private-image jobs use it.
    const { createR2Store } = await import("@/routes/private-media/r2-store");
    const { dispatchPrivateImage } = await import("@/routes/private-media/private-image-delivery");
    const store = createR2Store({ accountId: env.R2_ACCOUNT_ID!, bucket: env.R2_BUCKET!, accessKeyId: env.R2_ACCESS_KEY_ID!, secretAccessKey: env.R2_SECRET_ACCESS_KEY! });
    const { createOpenWAImageSender } = await import("@/routes/private-media/openwa-image-sender");
    await dispatchPrivateImage(candidate.id, store, createOpenWAImageSender({baseURL:env.OPENWA_BASE_URL!,sessionId:env.OPENWA_SESSION_ID!,apiKey:env.OPENWA_API_KEY!}));
    return true;
  }
  const claimed = await db.transaction(async tx => {
    const [current] = await tx.select().from(message).where(and(eq(message.id, candidate.id), eq(message.status, "pending")));
    if (!current) return null;
    if (!(await messagePermitted(tx, current))) {
      await tx.update(message).set({ status: "canceled" }).where(and(eq(message.id, current.id), eq(message.status, "pending")));
      return null;
    }
    const [saved] = await tx.update(message).set({ status: "sending" }).where(and(eq(message.id, current.id), eq(message.status, "pending"))).returning();
    return saved;
  });
  if (!claimed) return true;

  try {
    const payload = JSON.parse(claimed.payload) as NotificationPayload;
    const path = payload.kind === "image" ? "send-image" : "send-text";
    const body = payload.kind === "image"
      ? { chatId: `${claimed.recipient}@c.us`, url: payload.url, caption: payload.caption }
      : { chatId: `${claimed.recipient}@c.us`, text: payload.text };
    const response = await fetch(`${env.OPENWA_BASE_URL.replace(/\/$/, "")}/api/sessions/${encodeURIComponent(env.OPENWA_SESSION_ID)}/messages/${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-API-Key": env.OPENWA_API_KEY, "Idempotency-Key": `fua-message-${claimed.id}` },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(20000),
    });
    if (!response.ok) {
      // Only a definite client refusal is marked failed. All other outcomes
      // require investigation; replay after OpenWA's 24-hour window can duplicate.
      const status = [400, 401, 403, 404, 413, 422].includes(response.status) ? "failed" : "unknown";
      await db.update(message).set({ status }).where(eq(message.id, claimed.id));
      return true;
    }
    const result = await response.json() as { messageId?: string };
    await db.update(message).set({ status: "accepted", whatsappId: result.messageId ?? null }).where(eq(message.id, claimed.id));
  }
  catch {
    await db.update(message).set({ status: "unknown" }).where(eq(message.id, claimed.id));
  }
  return true;
}

export function startNotificationWorker(dispatch=dispatchPendingMessage) {
  if (cutoverMaintenanceEnabled || !env.OPENWA_BASE_URL) return () => {};
  let stopped=false;
  let timer:ReturnType<typeof setTimeout>|undefined;
  const tick = async () => {
    if(stopped)return;
    try { await dispatch(); }
    catch (error) { console.error("OpenWA outbox processing failed"); }
    if(!stopped)timer=setTimeout(tick, 5000);
  };
  void tick();
  return ()=>{stopped=true;if(timer)clearTimeout(timer)};
}

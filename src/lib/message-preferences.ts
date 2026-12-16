import { and, eq, isNull } from "drizzle-orm";
import { customerTracking } from "@/db/schema/customer-tracking";
import { image, order } from "@/db/schema/order";

// Recheck preferences and link identity at claim/retry time. Never change an
// uncertain send into a new one; the caller controls the allowed state change.
export async function messagePermitted(tx: any, entry: { orderId: number; recipient: string; templateName: string; payload: string }) {
  // Mapped orders leave the legacy outbox permanently. Recipient must still
  // match the current order; old pending payloads must not follow changed data.
  const [legacyOrder] = await tx.select({ token: order.trackingToken, phone: order.customerPhone }).from(order).where(and(eq(order.id, entry.orderId), isNull(order.branchId)));
  if (!legacyOrder || legacyOrder.phone !== entry.recipient || !/^254\d{9}$/.test(entry.recipient)) return false;
  const [settings] = await tx.select().from(customerTracking).where(eq(customerTracking.orderId, entry.orderId));
  if (entry.templateName !== 'private_image') {
    try { const payload = JSON.parse(entry.payload); if (entry.templateName === 'order_image' ? payload.kind !== 'image' : payload.kind !== 'text' || typeof payload.text !== 'string') return false; } catch { return false; }
  }
  if (entry.templateName === 'order_image') {
    try {
      const payload = JSON.parse(entry.payload);
      if (payload.kind !== 'image' || typeof payload.url !== 'string') return false;
      const url = new URL(payload.url);
      if (url.protocol !== 'https:' || url.hostname !== 'res.cloudinary.com' || !url.pathname.startsWith('/dce9cwtpw/') || url.username || url.password) return false;
      const [bound] = await tx.select({id:image.id}).from(image).where(and(eq(image.orderId,entry.orderId),eq(image.url,payload.url)));
      if (!bound) return false;
    } catch { return false; }
  }
  if (!settings) {
    if (!['order_created', 'order_image', 'order_completed', 'order_collected', 'customer_milestone_completed', 'customer_milestone_collected'].includes(entry.templateName)) return false;
    if (entry.templateName === 'order_created') {
      try { const parsed = JSON.parse(entry.payload); const embedded = typeof parsed.text === 'string' && parsed.text.match(/#([A-Za-z0-9_-]{43})(?![A-Za-z0-9_-])/); if (embedded && embedded[1] !== legacyOrder.token) return false; } catch { return false; }
    }
    return true;
  }
  if (!settings.notificationsEnabled) return false;
  if ((entry.templateName.startsWith("customer_milestone_") || ["order_created", "order_completed", "order_collected"].includes(entry.templateName)) && !settings.showMilestones) return false;
  if (entry.templateName === "customer_estimate" && !settings.showEstimate) return false;
  if (["order_created", "customer_milestone_created"].includes(entry.templateName)) {
    let text = "";
    try { const parsed = JSON.parse(entry.payload); text = typeof parsed.text === "string" ? parsed.text : ""; } catch { return false; }
    const embedded = text.match(/#([A-Za-z0-9_-]{43})(?![A-Za-z0-9_-])/);
    if (embedded && (!settings.linkActive || embedded[1] !== legacyOrder.token)) return false;
  }
  return true;
}

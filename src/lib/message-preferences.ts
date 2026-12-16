import { and, eq, isNull } from "drizzle-orm";
import { customerTracking } from "@/db/schema/customer-tracking";
import { order } from "@/db/schema/order";

// Recheck preferences and link identity at claim/retry time. Never change an
// uncertain send into a new one; the caller controls the allowed state change.
export async function messagePermitted(tx: any, entry: { orderId: number; recipient: string; templateName: string; payload: string }) {
  // Mapped orders leave the legacy outbox permanently. Recipient must still
  // match the current order; old pending payloads must not follow changed data.
  const [legacyOrder] = await tx.select({ token: order.trackingToken, phone: order.customerPhone }).from(order).where(and(eq(order.id, entry.orderId), isNull(order.branchId)));
  if (!legacyOrder || legacyOrder.phone !== entry.recipient || !/^254\d{9}$/.test(entry.recipient)) return false;
  const [settings] = await tx.select().from(customerTracking).where(eq(customerTracking.orderId, entry.orderId));
  if (!settings?.notificationsEnabled) return false;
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

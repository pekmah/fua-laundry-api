import { eq } from "drizzle-orm";
import { customerTracking } from "@/db/schema/customer-tracking";
import { order } from "@/db/schema/order";

// Recheck preferences and link identity at claim/retry time. Never change an
// uncertain send into a new one; the caller controls the allowed state change.
export async function messagePermitted(tx: any, entry: { orderId: number; templateName: string; payload: string }) {
  const [settings] = await tx.select().from(customerTracking).where(eq(customerTracking.orderId, entry.orderId));
  if (!settings?.notificationsEnabled) return false;
  if ((entry.templateName.startsWith("customer_milestone_") || ["order_created", "order_completed", "order_collected"].includes(entry.templateName)) && !settings.showMilestones) return false;
  if (entry.templateName === "customer_estimate" && !settings.showEstimate) return false;
  if (["order_created", "customer_milestone_created"].includes(entry.templateName)) {
    const [current] = await tx.select({ token: order.trackingToken }).from(order).where(eq(order.id, entry.orderId));
    let text = "";
    try { const parsed = JSON.parse(entry.payload); text = typeof parsed.text === "string" ? parsed.text : ""; } catch { return false; }
    const embedded = text.match(/#([A-Za-z0-9_-]{43})(?![A-Za-z0-9_-])/);
    if (embedded && (!settings.linkActive || embedded[1] !== current?.token)) return false;
  }
  return true;
}

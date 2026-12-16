import { eq } from "drizzle-orm";
import { customerTracking, customerUpdates } from "@/db/schema/customer-tracking";
import { message } from "@/db/schema/order";

export const customerMilestones: Record<string, string> = {
  created: "Order received",
  processing: "Order is being processed",
  completed: "Ready for pickup",
  collected: "Order collected",
};

export async function recordMilestone(tx: any, data: { orderId: number; orderNumber: string; phone: string; stage: string; logId: number; actorId: number; trackingLink?: string }) {
  const label = customerMilestones[data.stage];
  if (!label) return;
  const [settings] = await tx.select().from(customerTracking).where(eq(customerTracking.orderId, data.orderId));
  let messageId: number | null = null;
  if ((settings?.notificationsEnabled && settings.showMilestones) || (!settings && ['completed', 'collected'].includes(data.stage))) {
    const [queued] = await tx.insert(message).values({ orderId: data.orderId, status: "pending", recipient: data.phone, templateName: `customer_milestone_${data.stage}`, payload: JSON.stringify({ kind: "text", text: `Laundrio order ${data.orderNumber}: ${label}.${data.trackingLink ? ` Track your order: ${data.trackingLink}` : ""}` }) }).returning();
    messageId = queued.id;
  }
  await tx.insert(customerUpdates).values({ orderId: data.orderId, kind: "milestone", sourceLogId: data.logId, actorId: data.actorId, messageId });
}

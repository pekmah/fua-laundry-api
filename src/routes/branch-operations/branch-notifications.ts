import { and, desc, eq, isNull, lt, or } from 'drizzle-orm';
import db from '@/db';
import { branchCustomerNotifications, branchCustomerSettings, branchForecastFingerprints } from '@/db/schema/branch-customer';
import { customerUpdates } from '@/db/schema/customer-tracking';
import { log, order } from '@/db/schema/order';
import { branches, organisations } from '@/db/schema/tenancy';
import { scheduleForecastOrders, scheduleForecasts } from '@/db/schema/scheduling';
import { customerMilestones } from '@/routes/customer-tracking/customer-events';
import { validatePhoneNumber } from '@/lib/utils';
import { branchForecastFingerprint } from './branch-forecast';
import { snapshot } from '@/routes/scheduling/scheduling.index';
import { cutoverMaintenanceEnabled } from '@/lib/cutover-maintenance';
import { processDrain } from '@/lib/process-drain';

export type BranchSender = { send:(message:{id:number;recipient:string;text:string})=>Promise<'accepted'|'failed'|'unknown'> };
export async function markStaleBranchNotifications(tx:any,branchId:number,orderId:number,now=new Date()) {
 await tx.update(branchCustomerNotifications).set({status:'unknown'}).where(and(eq(branchCustomerNotifications.branchId,branchId),eq(branchCustomerNotifications.orderId,orderId),eq(branchCustomerNotifications.status,'sending'),or(isNull(branchCustomerNotifications.claimedAt),lt(branchCustomerNotifications.claimedAt,new Date(+now-5*60000)))));
}
// Explicitly unmounted provider adapter for a future reviewed rollout. The
// synthetic fixture never constructs it; accepted means provider acceptance,
// not customer delivery, and ambiguous outcomes are never replayed.
export function createBranchOpenWASender(config:{baseURL:string;sessionId:string;apiKey:string}):BranchSender {
 return {send:async m=>{if(cutoverMaintenanceEnabled)return 'unknown';try{const response=await fetch(`${config.baseURL.replace(/\/$/,'')}/api/sessions/${encodeURIComponent(config.sessionId)}/messages/send-text`,{method:'POST',headers:{'Content-Type':'application/json','X-API-Key':config.apiKey,'Idempotency-Key':`laundrio-branch-message-${m.id}`},body:JSON.stringify({chatId:`${m.recipient}@c.us`,text:m.text}),signal:AbortSignal.timeout(20000)});if(response.ok)return 'accepted';return [400,401,403,404,413,422].includes(response.status)?'failed':'unknown';}catch{return 'unknown'}}};
}
// Claim only a pending entry with live consent, branch/order, destination and
// visibility. Opt-out cannot recall an already claimed provider request.
export async function dispatchBranchNotification(id:number,sender:BranchSender) {
 if(cutoverMaintenanceEnabled)return {state:'not_sent' as const};
 const leave=processDrain.enter();if(!leave)return {state:'not_sent' as const};
 try{return await dispatchBranchNotificationInner(id,sender)}finally{leave()}
}
async function dispatchBranchNotificationInner(id:number,sender:BranchSender) {
 const claimed=await db.transaction(async tx=>{
  const [row]=await tx.select({notice:branchCustomerNotifications,settings:branchCustomerSettings,phone:order.customerPhone,orderNumber:order.orderNumber,orderStatus:order.status,kind:customerUpdates.kind,estimateAt:customerUpdates.estimateAt,stage:log.stage}).from(branchCustomerNotifications).innerJoin(branchCustomerSettings,and(eq(branchCustomerSettings.orderId,branchCustomerNotifications.orderId),eq(branchCustomerSettings.branchId,branchCustomerNotifications.branchId))).innerJoin(order,and(eq(order.id,branchCustomerNotifications.orderId),eq(order.branchId,branchCustomerNotifications.branchId))).innerJoin(branches,eq(branches.id,order.branchId)).innerJoin(organisations,eq(organisations.id,branches.organisationId)).innerJoin(customerUpdates,and(eq(customerUpdates.id,branchCustomerNotifications.updateId),eq(customerUpdates.orderId,order.id))).leftJoin(log,and(eq(customerUpdates.sourceLogId,log.id),eq(log.orderId,order.id))).where(and(eq(branchCustomerNotifications.id,id),eq(branchCustomerNotifications.status,'pending'),eq(branches.active,true),eq(organisations.active,true)));
  if(!row){await tx.update(branchCustomerNotifications).set({status:'canceled'}).where(and(eq(branchCustomerNotifications.id,id),eq(branchCustomerNotifications.status,'pending')));return null;}
  const [latest]=await tx.select({id:customerUpdates.id}).from(customerUpdates).where(and(eq(customerUpdates.orderId,row.notice.orderId),eq(customerUpdates.kind,row.notice.kind))).orderBy(desc(customerUpdates.id)).limit(1);
  const phone=validatePhoneNumber(row.notice.recipient);
  let valid=phone.status==='ok'&&phone.phone===row.notice.recipient&&latest?.id===row.notice.updateId&&row.settings.notificationsEnabled&&!!row.settings.consentAt&&!!row.settings.consentRecipient&&row.settings.consentRecipient===row.phone&&row.notice.recipient===row.phone&&((row.notice.kind==='milestone'&&row.settings.showMilestones&&row.kind==='milestone'&&!!row.stage&&row.stage===row.orderStatus&&!!customerMilestones[row.stage])||(row.notice.kind==='estimate'&&row.settings.showEstimate&&row.kind==='estimate'&&['created','processing'].includes(row.orderStatus)&&!!row.estimateAt&&+row.estimateAt>Date.now()));
  if(valid&&row.notice.kind==='estimate') {
    const [forecast]=await tx.select({recordedAt:scheduleForecasts.recordedAt,fingerprint:branchForecastFingerprints.fingerprint}).from(customerUpdates).innerJoin(scheduleForecastOrders,and(eq(scheduleForecastOrders.id,customerUpdates.forecastOrderId),eq(scheduleForecastOrders.orderId,row.notice.orderId))).innerJoin(scheduleForecasts,and(eq(scheduleForecasts.id,scheduleForecastOrders.forecastId),eq(scheduleForecasts.branchId,row.notice.branchId))).innerJoin(branchForecastFingerprints,and(eq(branchForecastFingerprints.forecastId,scheduleForecasts.id),eq(branchForecastFingerprints.branchId,row.notice.branchId))).where(eq(customerUpdates.id,row.notice.updateId));
    const now=Date.now();
    if(!forecast||+forecast.recordedAt>now||now-+forecast.recordedAt>15*60000||forecast.fingerprint!==await branchForecastFingerprint(tx,row.notice.branchId))valid=false;
    else {const current=(await snapshot(tx,0,now,row.notice.branchId)).orders.find(x=>x.orderId===row.notice.orderId);if(!current?.estimate||!row.estimateAt||Math.abs(current.estimate-+row.estimateAt)>5*60000)valid=false;}
  }
  if(!valid){await tx.update(branchCustomerNotifications).set({status:'canceled'}).where(and(eq(branchCustomerNotifications.id,id),eq(branchCustomerNotifications.status,'pending')));return null;}
  const [saved]=await tx.update(branchCustomerNotifications).set({status:'sending',claimedAt:new Date()}).where(and(eq(branchCustomerNotifications.id,id),eq(branchCustomerNotifications.status,'pending'))).returning();if(!saved)return null;
  const message=row.notice.kind==='milestone'?customerMilestones[row.stage!]: 'Your pickup estimate has changed. Contact the laundry for details.';
  return {id:saved.id,recipient:saved.recipient,text:`Laundrio order ${row.orderNumber}: ${message}`};
 });
 if(!claimed)return {state:'not_sent' as const};
 let status:'accepted'|'failed'|'unknown';try{status=await sender.send(claimed);if(!['accepted','failed','unknown'].includes(status))status='unknown';}catch{status='unknown'}
 await db.update(branchCustomerNotifications).set({status}).where(and(eq(branchCustomerNotifications.id,claimed.id),eq(branchCustomerNotifications.status,'sending')));
 return {state:status};
}

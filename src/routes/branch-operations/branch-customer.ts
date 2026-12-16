import { createHash, randomBytes } from 'node:crypto';
import type { Client } from '@libsql/client';
import { and, desc, eq, isNull } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/libsql';
import { HTTPException } from 'hono/http-exception';
import { z } from 'zod';
import db from '@/db';
import { adminAudit } from '@/db/schema/auth';
import { branchCustomerNotifications, branchCustomerSettings, branchConsentEvents, branchForecastFingerprints } from '@/db/schema/branch-customer';
import { customerUpdates } from '@/db/schema/customer-tracking';
import { idempotency, log, order, payment } from '@/db/schema/order';
import { scheduleForecastOrders, scheduleForecasts } from '@/db/schema/scheduling';
import { branches, organisations } from '@/db/schema/tenancy';
import { branchAccessStillAllowed, branchIdFromParam, resolveBranchAccess, type BranchActor } from '@/lib/branch-access';
import { createRouter } from '@/lib/create-app';
import { idempotencyKeyPattern, scopedOperationId } from '@/lib/idempotency';
import { customerMilestones } from '@/routes/customer-tracking/customer-events';
import { snapshot } from '@/routes/scheduling/scheduling.index';
import { branchForecastFingerprint } from './branch-forecast';
import { markStaleBranchNotifications } from './branch-notifications';
import { validatePhoneNumber } from '@/lib/utils';

const app=createRouter();
const id=z.number().int().positive().safe();
const input=z.discriminatedUnion('action',[
 z.object({action:z.literal('settings'),showMilestones:z.boolean(),showEstimate:z.boolean(),showPayments:z.boolean(),notificationsEnabled:z.boolean(),consentConfirmed:z.boolean().optional()}).strict(),
 z.object({action:z.literal('issue_link'),expected:z.object({showMilestones:z.boolean(),showEstimate:z.boolean(),showPayments:z.boolean()}).strict()}).strict(), z.object({action:z.literal('revoke_link')}).strict(),
 z.object({action:z.literal('publish_estimate'),forecastOrderId:id,reason:z.string().trim().min(5).max(500)}).strict(),
]);
const hash=(value:string)=>createHash('sha256').update(value).digest('hex');
export const branchCustomerOperation=(branchId:number,orderId:number)=>`branch:${branchId}:order:${orderId}:customer`;
async function access(c:any) {const who=c.get('user') as BranchActor|undefined;if(!who)throw new HTTPException(401,{message:'Authentication required.'});return resolveBranchAccess(who,branchIdFromParam(c.req.param('branchId')),'customer:manage');}
function targetId(c:any){const raw=c.req.param('orderId');if(!/^[1-9]\d*$/.test(raw)||!Number.isSafeInteger(Number(raw)))throw new HTTPException(404,{message:'Order not found.'});return Number(raw);}
async function parent(tx:any,branchId:number,orderId:number,a:any){const [row]=await tx.select().from(order).where(and(eq(order.id,orderId),eq(order.branchId,branchId),branchAccessStillAllowed(a))).limit(1);if(!row)throw new HTTPException(404,{message:'Order not found.'});return row as typeof order.$inferSelect;}
const selectSettings={orderId:branchCustomerSettings.orderId,linkActive:branchCustomerSettings.linkActive,showMilestones:branchCustomerSettings.showMilestones,showEstimate:branchCustomerSettings.showEstimate,showPayments:branchCustomerSettings.showPayments,notificationsEnabled:branchCustomerSettings.notificationsEnabled,consentAt:branchCustomerSettings.consentAt};
const blank={linkActive:false,showMilestones:false,showEstimate:false,showPayments:false,notificationsEnabled:false,consentAt:null};

// Called inside the same transaction as the customer-visible update.
export async function queueBranchUpdate(tx:any,branchId:number,orderId:number,updateId:number,kind:'milestone'|'estimate') {
 const [row]=await tx.select({settings:branchCustomerSettings,phone:order.customerPhone}).from(branchCustomerSettings).innerJoin(order,eq(branchCustomerSettings.orderId,order.id)).where(and(eq(order.id,orderId),eq(order.branchId,branchId),eq(branchCustomerSettings.branchId,branchId)));
 if(!row?.settings.notificationsEnabled || !row.settings.consentAt || !row.settings.consentRecipient || row.settings.consentRecipient!==row.phone || (kind==='milestone'&&!row.settings.showMilestones) || (kind==='estimate'&&!row.settings.showEstimate)) return;
 await tx.update(branchCustomerNotifications).set({status:'canceled'}).where(and(eq(branchCustomerNotifications.branchId,branchId),eq(branchCustomerNotifications.orderId,orderId),eq(branchCustomerNotifications.kind,kind),eq(branchCustomerNotifications.status,'pending')));
 await tx.insert(branchCustomerNotifications).values({branchId,orderId,updateId,kind,recipient:row.phone,status:'pending'}).onConflictDoNothing();
}
app.get('/branches/:branchId/orders/:orderId/customer',async c=>{
 const a=await access(c),target=targetId(c);
 await db.transaction(async tx=>{await parent(tx,a.branchId,target,a);await markStaleBranchNotifications(tx,a.branchId,target)});
 const raw=await db.$client.transaction('read');
 try {const tx=drizzle(raw as unknown as Client);await parent(tx,a.branchId,target,a);
 const [settings]=await tx.select(selectSettings).from(branchCustomerSettings).where(and(eq(branchCustomerSettings.orderId,target),eq(branchCustomerSettings.branchId,a.branchId)));
 const [forecast]=await tx.select({id:scheduleForecastOrders.id,estimate:scheduleForecastOrders.dueEstimate,recordedAt:scheduleForecasts.recordedAt}).from(scheduleForecastOrders).innerJoin(scheduleForecasts,eq(scheduleForecastOrders.forecastId,scheduleForecasts.id)).innerJoin(branchForecastFingerprints,eq(branchForecastFingerprints.forecastId,scheduleForecasts.id)).where(and(eq(scheduleForecastOrders.orderId,target),eq(scheduleForecasts.branchId,a.branchId),eq(branchForecastFingerprints.branchId,a.branchId))).orderBy(desc(scheduleForecasts.id)).limit(1);
 const events=await tx.select({id:customerUpdates.id,kind:customerUpdates.kind,estimateAt:customerUpdates.estimateAt,createdAt:customerUpdates.createdAt}).from(customerUpdates).where(eq(customerUpdates.orderId,target)).orderBy(desc(customerUpdates.id)).limit(50);
 const notifications=await tx.select({id:branchCustomerNotifications.id,kind:branchCustomerNotifications.kind,status:branchCustomerNotifications.status,createdAt:branchCustomerNotifications.createdAt}).from(branchCustomerNotifications).where(and(eq(branchCustomerNotifications.orderId,target),eq(branchCustomerNotifications.branchId,a.branchId))).orderBy(desc(branchCustomerNotifications.id)).limit(50);
 await raw.commit();return c.json({settings:settings??blank,forecast:forecast??null,events,notifications});
 }catch(e){try{await raw.rollback()}catch{}throw e}finally{raw.close()}
});
app.post('/branches/:branchId/orders/:orderId/customer',async c=>{
 const a=await access(c),target=targetId(c),parsed=input.safeParse(await c.req.json().catch(()=>null));if(!parsed.success)throw new HTTPException(422,{message:'Check the customer settings.'});
 const data=parsed.data,rawKey=c.req.header('Idempotency-Key');if(!rawKey||!idempotencyKeyPattern.test(rawKey))throw new HTTPException(400,{message:'A valid Idempotency-Key is required.'});
 const key={id:scopedOperationId(a.actorId,branchCustomerOperation(a.branchId,target),rawKey),requestHash:hash(JSON.stringify(data))};
 const result=await db.transaction(async tx=>{
  const found=await parent(tx,a.branchId,target,a);const [prior]=await tx.select().from(idempotency).where(eq(idempotency.id,key.id));
  if(prior){if(prior.requestHash!==key.requestHash||prior.resourceId!==target)throw new HTTPException(409,{message:'This request cannot be reused.'});return {action:data.action,token:null,secretUnavailable:data.action==='issue_link'};}
  await tx.insert(branchCustomerSettings).values({orderId:target,branchId:a.branchId}).onConflictDoNothing();
  const [settings]=await tx.select().from(branchCustomerSettings).where(and(eq(branchCustomerSettings.orderId,target),eq(branchCustomerSettings.branchId,a.branchId)));
  let token:string|null=null;
  if(data.action==='settings'){
   const requiresConsent=data.notificationsEnabled&&(!settings.notificationsEnabled||!settings.consentAt||settings.consentRecipient!==found.customerPhone);
   const phone=validatePhoneNumber(found.customerPhone);
   if(data.notificationsEnabled&&(phone.status!=='ok'||phone.phone!==found.customerPhone))throw new HTTPException(409,{message:'This order needs a valid normalized notification number.'});
   if(requiresConsent&&!data.consentConfirmed)throw new HTTPException(409,{message:'Record the customer’s agreement before enabling notifications.'});
   await tx.update(branchCustomerSettings).set({showMilestones:data.showMilestones,showEstimate:data.showEstimate,showPayments:data.showPayments,notificationsEnabled:data.notificationsEnabled,...(requiresConsent?{consentAt:new Date(),consentBy:a.actorId,consentRecipient:found.customerPhone}:{}),updatedAt:new Date()}).where(and(eq(branchCustomerSettings.orderId,target),eq(branchCustomerSettings.branchId,a.branchId)));
   if(requiresConsent||(!data.notificationsEnabled&&settings.notificationsEnabled))await tx.insert(branchConsentEvents).values({branchId:a.branchId,orderId:target,actorId:a.actorId,kind:requiresConsent?'opt_in':'opt_out'});
   if(!data.notificationsEnabled||!data.showMilestones)await tx.update(branchCustomerNotifications).set({status:'canceled'}).where(and(eq(branchCustomerNotifications.orderId,target),eq(branchCustomerNotifications.branchId,a.branchId),eq(branchCustomerNotifications.status,'pending'),...(!data.notificationsEnabled?[]:[eq(branchCustomerNotifications.kind,'milestone')])));
   if(!data.notificationsEnabled||!data.showEstimate)await tx.update(branchCustomerNotifications).set({status:'canceled'}).where(and(eq(branchCustomerNotifications.orderId,target),eq(branchCustomerNotifications.branchId,a.branchId),eq(branchCustomerNotifications.status,'pending'),...(!data.notificationsEnabled?[]:[eq(branchCustomerNotifications.kind,'estimate')])));
   await tx.insert(customerUpdates).values({orderId:target,kind:'settings_changed',actorId:a.actorId});
  }else if(data.action==='issue_link'){
   if(data.expected.showMilestones!==settings.showMilestones||data.expected.showEstimate!==settings.showEstimate||data.expected.showPayments!==settings.showPayments)throw new HTTPException(409,{message:'Customer visibility changed. Refresh the settings before creating a link.'});
   token=randomBytes(32).toString('base64url');await tx.update(branchCustomerSettings).set({tokenHash:hash(token),linkActive:true,updatedAt:new Date()}).where(and(eq(branchCustomerSettings.orderId,target),eq(branchCustomerSettings.branchId,a.branchId)));
   await tx.update(branchCustomerNotifications).set({status:'canceled'}).where(and(eq(branchCustomerNotifications.orderId,target),eq(branchCustomerNotifications.branchId,a.branchId),eq(branchCustomerNotifications.status,'pending')));
   await tx.insert(customerUpdates).values({orderId:target,kind:'link_rotated',actorId:a.actorId});
  }else if(data.action==='revoke_link'){
   await tx.update(branchCustomerSettings).set({tokenHash:null,linkActive:false,updatedAt:new Date()}).where(and(eq(branchCustomerSettings.orderId,target),eq(branchCustomerSettings.branchId,a.branchId)));
   await tx.update(branchCustomerNotifications).set({status:'canceled'}).where(and(eq(branchCustomerNotifications.orderId,target),eq(branchCustomerNotifications.branchId,a.branchId),eq(branchCustomerNotifications.status,'pending')));
   await tx.insert(customerUpdates).values({orderId:target,kind:'link_revoked',actorId:a.actorId});
  }else{
   if(!settings.showEstimate||!['created','processing'].includes(found.status))throw new HTTPException(409,{message:'Enable estimates for an active order first.'});
   const [forecast]=await tx.select({id:scheduleForecastOrders.id,estimate:scheduleForecastOrders.dueEstimate,recordedAt:scheduleForecasts.recordedAt,fingerprint:branchForecastFingerprints.fingerprint}).from(scheduleForecastOrders).innerJoin(scheduleForecasts,eq(scheduleForecastOrders.forecastId,scheduleForecasts.id)).innerJoin(branchForecastFingerprints,eq(branchForecastFingerprints.forecastId,scheduleForecasts.id)).where(and(eq(scheduleForecastOrders.orderId,target),eq(scheduleForecasts.branchId,a.branchId),eq(branchForecastFingerprints.branchId,a.branchId))).orderBy(desc(scheduleForecasts.id)).limit(1);
   const now=Date.now();if(!forecast||forecast.id!==data.forecastOrderId||!forecast.estimate||+forecast.recordedAt>now||now-+forecast.recordedAt>15*60000||+forecast.estimate<=now||forecast.fingerprint!==await branchForecastFingerprint(tx,a.branchId))throw new HTTPException(409,{message:'The forecast changed or expired. Save a new forecast.'});
   const [published]=await tx.select({id:customerUpdates.id}).from(customerUpdates).where(and(eq(customerUpdates.orderId,target),eq(customerUpdates.kind,'estimate'),eq(customerUpdates.forecastOrderId,forecast.id))).limit(1);
   if(published)throw new HTTPException(409,{message:'This forecast has already been published.'});
   const current=(await snapshot(tx,a.actorId,now,a.branchId)).orders.find(x=>x.orderId===target);
   if(!current?.estimate||Math.abs(current.estimate-+forecast.estimate)>5*60000)throw new HTTPException(409,{message:'The estimate changed. Save a new forecast.'});
   const [event]=await tx.insert(customerUpdates).values({orderId:target,kind:'estimate',forecastOrderId:forecast.id,estimateAt:forecast.estimate,reason:data.reason,actorId:a.actorId}).returning();await queueBranchUpdate(tx,a.branchId,target,event.id,'estimate');
  }
  await tx.insert(adminAudit).values({actorId:a.actorId,action:`branch_customer.${data.action}`,target:`order:${target}`,details:JSON.stringify({branchId:a.branchId})});
  await tx.insert(idempotency).values({...key,resourceId:target});return {action:data.action,token,secretUnavailable:false};
 });return c.json(result);
});
export default app;

// Explicitly mounted only in the synthetic fixture; normal app never imports it.
import { createHash } from 'node:crypto';
import type { Client } from '@libsql/client';
import { and, desc, eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/libsql';
import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { rateLimiter } from 'hono-rate-limiter';
import db from '@/db';
import { branchCustomerSettings, branchForecastFingerprints } from '@/db/schema/branch-customer';
import { customerUpdates } from '@/db/schema/customer-tracking';
import { log, order, payment } from '@/db/schema/order';
import { branches, organisations } from '@/db/schema/tenancy';
import { scheduleForecastOrders, scheduleForecasts } from '@/db/schema/scheduling';
import { customerMilestones } from '@/routes/customer-tracking/customer-events';
import { branchForecastFingerprint } from './branch-forecast';
import { snapshot } from '@/routes/scheduling/scheduling.index';
const app=new Hono();
app.use('/public/branch-order',cors({origin:value=>{try{const url=new URL(value);return url.protocol==='http:'&&url.origin===value&&['127.0.0.1','localhost','10.0.2.2','[::1]'].includes(url.hostname)?value:null}catch{return null}},allowHeaders:['X-Tracking-Token'],allowMethods:['GET','OPTIONS']}));
app.use('/public/branch-order',async(c,next)=>{c.header('Cache-Control','no-store');c.header('Referrer-Policy','no-referrer');await next()});
app.use('/public/branch-order',rateLimiter({windowMs:15*60*1000,limit:120,keyGenerator:()=> 'isolated-fixture',standardHeaders:'draft-7'}));
app.get('/public/branch-order',async c=>{
 const token=c.req.header('x-tracking-token');if(!token||!/^[A-Za-z0-9_-]{43}$/.test(token))return c.json({message:'Order not found.'},404);
 const digest=createHash('sha256').update(token).digest('hex'),raw=await db.$client.transaction('read');
 try {const tx=drizzle(raw as unknown as Client);
  const [row]=await tx.select({orderId:order.id,branchId:branches.id,status:order.status,orderNumber:order.orderNumber,createdAt:order.createdAt,paymentAmount:order.paymentAmount,settings:branchCustomerSettings}).from(branchCustomerSettings).innerJoin(order,and(eq(branchCustomerSettings.orderId,order.id),eq(branchCustomerSettings.branchId,order.branchId))).innerJoin(branches,eq(order.branchId,branches.id)).innerJoin(organisations,eq(branches.organisationId,organisations.id)).where(and(eq(branchCustomerSettings.tokenHash,digest),eq(branchCustomerSettings.linkActive,true),eq(branches.active,true),eq(organisations.active,true))).limit(1);
  if(!row){await raw.commit();return c.json({message:'Order not found.'},404)}
  const milestones=row.settings.showMilestones?(await tx.select({stage:log.stage,createdAt:log.createdAt}).from(log).where(eq(log.orderId,row.orderId)).orderBy(log.id)).filter(e=>customerMilestones[e.stage]).map(e=>({stage:e.stage,description:customerMilestones[e.stage],createdAt:e.createdAt})):[];
  const [update]=row.settings.showEstimate&&['created','processing'].includes(row.status)?await tx.select({estimateAt:customerUpdates.estimateAt,recordedAt:scheduleForecasts.recordedAt,fingerprint:branchForecastFingerprints.fingerprint}).from(customerUpdates).innerJoin(scheduleForecastOrders,and(eq(customerUpdates.forecastOrderId,scheduleForecastOrders.id),eq(scheduleForecastOrders.orderId,row.orderId))).innerJoin(scheduleForecasts,and(eq(scheduleForecastOrders.forecastId,scheduleForecasts.id),eq(scheduleForecasts.branchId,row.branchId))).innerJoin(branchForecastFingerprints,and(eq(branchForecastFingerprints.forecastId,scheduleForecasts.id),eq(branchForecastFingerprints.branchId,row.branchId))).where(and(eq(customerUpdates.orderId,row.orderId),eq(customerUpdates.kind,'estimate'))).orderBy(desc(customerUpdates.id)).limit(1):[];
  let estimate:Date|null=null;const now=Date.now();
  if(update?.estimateAt&&+update.recordedAt<=now&&now-+update.recordedAt<=15*60000&&+update.estimateAt>now&&update.fingerprint===await branchForecastFingerprint(tx,row.branchId)) {
    const current=(await snapshot(tx,0,now,row.branchId)).orders.find(x=>x.orderId===row.orderId);
    if(current?.estimate&&Math.abs(current.estimate-+update.estimateAt)<=5*60000)estimate=update.estimateAt;
  }
  let summary:null|{amountDue:number;paid:number;balance:number}=null;
  if(row.settings.showPayments){const payments=await tx.select({amount:payment.amount}).from(payment).where(eq(payment.orderId,row.orderId));const paid=payments.reduce((sum,p)=>sum+p.amount,0);if(!Number.isSafeInteger(row.paymentAmount)||row.paymentAmount<0||payments.some(p=>!Number.isSafeInteger(p.amount)||p.amount<=0)||!Number.isSafeInteger(paid)||!Number.isSafeInteger(row.paymentAmount-paid)){await raw.commit();return c.json({message:'Order not found.'},404)}summary={amountDue:row.paymentAmount,paid,balance:Math.max(0,row.paymentAmount-paid)};}
  await raw.commit();return c.json({orderNumber:row.orderNumber,createdAt:row.settings.showMilestones?row.createdAt:null,milestones,pickupEstimate:estimate,paymentSummary:summary});
 }catch(e){try{await raw.rollback()}catch{}throw e}finally{raw.close()}
});
export default app;

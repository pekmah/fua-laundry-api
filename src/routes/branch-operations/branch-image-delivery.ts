import { createHash } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import { HTTPException } from 'hono/http-exception';
import { z } from 'zod';
import db from '@/db';
import { branchImageOutbox } from '@/db/schema/branch-image-outbox';
import { branchCustomerSettings } from '@/db/schema/branch-customer';
import { image, order, idempotency } from '@/db/schema/order';
import { privateMedia } from '@/db/schema/private-media';
import { branches, organisations } from '@/db/schema/tenancy';
import { branchAccessStillAllowed, branchIdFromParam, resolveBranchAccess, type BranchActor } from '@/lib/branch-access';
import { idempotencyKeyPattern, scopedOperationId } from '@/lib/idempotency';
import { validatePhoneNumber } from '@/lib/utils';
import { createRouter } from '@/lib/create-app';
import { MAX_WHATSAPP_IMAGE_BYTES } from '@/routes/private-media/delivery-limits';
import type { PrivateObjectStore } from '@/routes/private-media/private-media';
import type { ImageSender } from '@/routes/private-media/private-image-delivery';
import { cutoverMaintenanceEnabled } from '@/lib/cutover-maintenance';
import { processDrain } from '@/lib/process-drain';

const app=createRouter();
app.post('/branches/:branchId/orders/:orderId/image-messages',async c=>{
 const actor=c.get('user') as unknown as BranchActor|undefined;if(!actor)throw new HTTPException(401);
 const access=await resolveBranchAccess(actor,branchIdFromParam(c.req.param('branchId')),'customer:manage');
 const rawId=c.req.param('orderId');const orderId=Number(rawId);if(!/^[1-9]\d*$/.test(rawId)||!Number.isSafeInteger(orderId))throw new HTTPException(404);
 const data=z.object({mediaId:z.string().regex(/^[a-f0-9]{32}$/),caption:z.string().max(1000)}).strict().safeParse(await c.req.json().catch(()=>null));const key=c.req.header('Idempotency-Key');if(!data.success||!key||!idempotencyKeyPattern.test(key))throw new HTTPException(422);
 const op=scopedOperationId(actor.id,`branch:${access.branchId}:order:${orderId}:image-message`,key);const hash=createHash('sha256').update(JSON.stringify(data.data)).digest('hex');
 const saved=await db.transaction(async tx=>{
  const [row]=await tx.select({phone:order.customerPhone,settings:branchCustomerSettings,size:privateMedia.sizeBytes}).from(order).innerJoin(branchCustomerSettings,and(eq(branchCustomerSettings.orderId,order.id),eq(branchCustomerSettings.branchId,access.branchId))).innerJoin(image,eq(image.orderId,order.id)).innerJoin(privateMedia,eq(privateMedia.imageId,image.id)).where(and(eq(order.id,orderId),eq(order.branchId,access.branchId),eq(privateMedia.id,data.data.mediaId),branchAccessStillAllowed(access))).limit(1);
  if(!row)throw new HTTPException(404);if(row.size>MAX_WHATSAPP_IMAGE_BYTES)throw new HTTPException(422,{message:'Image exceeds delivery limit.'});const phone=validatePhoneNumber(row.phone);if(phone.status!=='ok'||phone.phone!==row.phone||!row.settings.notificationsEnabled||!row.settings.consentAt||row.settings.consentRecipient!==row.phone)throw new HTTPException(409,{message:'Current customer notification consent is required.'});
  const [marker]=await tx.select().from(idempotency).where(eq(idempotency.id,op));if(marker){if(marker.requestHash!==hash)throw new HTTPException(409);const [prior]=await tx.select().from(branchImageOutbox).where(eq(branchImageOutbox.id,marker.resourceId));if(!prior)throw new HTTPException(409);return prior;}
  const [created]=await tx.insert(branchImageOutbox).values({branchId:access.branchId,actorId:actor.id,actorVersion:actor.version??0,orderId,mediaId:data.data.mediaId,recipient:row.phone,caption:data.data.caption,operationKey:op,requestHash:hash,createdAt:new Date()}).returning();await tx.insert(idempotency).values({id:op,requestHash:hash,resourceId:created.id});return created;
 });return c.json({id:saved.id,status:saved.status},201);
});
app.post('/branches/:branchId/orders/:orderId/image-messages/resolve',async c=>{
 const actor=c.get('user') as unknown as BranchActor|undefined;if(!actor)throw new HTTPException(401);const access=await resolveBranchAccess(actor,branchIdFromParam(c.req.param('branchId')),'customer:manage');const raw=c.req.param('orderId'),orderId=Number(raw);if(!/^[1-9]\d*$/.test(raw)||!Number.isSafeInteger(orderId))throw new HTTPException(404);const input=z.object({key:z.string().regex(idempotencyKeyPattern)}).strict().safeParse(await c.req.json().catch(()=>null));if(!input.success)throw new HTTPException(422);const op=scopedOperationId(actor.id,`branch:${access.branchId}:order:${orderId}:image-message`,input.data.key);
 const result=await db.transaction(async tx=>{const [parent]=await tx.select({id:order.id}).from(order).where(and(eq(order.id,orderId),eq(order.branchId,access.branchId),branchAccessStillAllowed(access)));if(!parent)throw new HTTPException(404);const [marker]=await tx.select().from(idempotency).where(eq(idempotency.id,op));if(!marker){await tx.insert(idempotency).values({id:op,requestHash:'abandoned-image-message',resourceId:0});return {state:'not_committed'};}if(marker.requestHash==='abandoned-image-message')return {state:'not_committed'};const [notice]=await tx.select({id:branchImageOutbox.id,status:branchImageOutbox.status}).from(branchImageOutbox).where(and(eq(branchImageOutbox.id,marker.resourceId),eq(branchImageOutbox.orderId,orderId),eq(branchImageOutbox.branchId,access.branchId)));if(!notice)throw new HTTPException(409);return {state:'committed',...notice};});return c.json(result);
});
export default app;

// Isolated pilot only: accepted means provider acceptance, never delivery.
export async function dispatchBranchImage(id:number,store:PrivateObjectStore,send:ImageSender){
 if(cutoverMaintenanceEnabled)return 'not_sent' as const;
 const leave=processDrain.enter();if(!leave)return 'not_sent' as const;
 try{return await dispatchBranchImageInner(id,store,send)}finally{leave()}
}
async function dispatchBranchImageInner(id:number,store:PrivateObjectStore,send:ImageSender){
 const lookup=async(tx:any,status:'pending'|'sending')=>{const [row]=await tx.select({notice:branchImageOutbox,media:privateMedia,settings:branchCustomerSettings,phone:order.customerPhone}).from(branchImageOutbox).innerJoin(order,and(eq(order.id,branchImageOutbox.orderId),eq(order.branchId,branchImageOutbox.branchId))).innerJoin(branches,eq(branches.id,order.branchId)).innerJoin(organisations,eq(organisations.id,branches.organisationId)).innerJoin(branchCustomerSettings,and(eq(branchCustomerSettings.orderId,order.id),eq(branchCustomerSettings.branchId,branches.id))).innerJoin(image,eq(image.orderId,order.id)).innerJoin(privateMedia,and(eq(privateMedia.imageId,image.id),eq(privateMedia.id,branchImageOutbox.mediaId))).where(and(eq(branchImageOutbox.id,id),eq(branchImageOutbox.status,status),eq(branches.active,true),eq(organisations.active,true))).limit(1);if(!row)return null;let liveAccess;try{liveAccess=await resolveBranchAccess({id:row.notice.actorId,version:row.notice.actorVersion},row.notice.branchId,'customer:manage')}catch{return null;}const [live]=await tx.select({id:order.id}).from(order).where(and(eq(order.id,row.notice.orderId),eq(order.branchId,row.notice.branchId),branchAccessStillAllowed(liveAccess))).limit(1);if(!live)return null;const phone=validatePhoneNumber(row.phone);return phone.status==='ok'&&phone.phone===row.phone&&row.notice.recipient===row.phone&&row.settings.notificationsEnabled&&!!row.settings.consentAt&&row.settings.consentRecipient===row.phone?row:null;};
 const claim=await db.transaction(async tx=>{const row=await lookup(tx,'pending');if(!row){await tx.update(branchImageOutbox).set({status:'canceled'}).where(and(eq(branchImageOutbox.id,id),eq(branchImageOutbox.status,'pending')));return null;}const [saved]=await tx.update(branchImageOutbox).set({status:'sending',claimedAt:new Date()}).where(and(eq(branchImageOutbox.id,id),eq(branchImageOutbox.status,'pending'))).returning();return saved?row:null;});if(!claim)return 'not_sent' as const;
 try{const m=claim.media;if(m.sizeBytes>MAX_WHATSAPP_IMAGE_BYTES||!['image/jpeg','image/png','image/gif','image/webp'].includes(m.contentType))throw Error('invalid image');const bytes=await store.get(m.objectKey,m.sizeBytes);if(!bytes||bytes.byteLength!==m.sizeBytes||createHash('sha256').update(bytes).digest('hex')!==m.sha256)throw Error('image unavailable');const latest=await db.transaction(tx=>lookup(tx,'sending'));if(!latest||latest.media.objectKey!==m.objectKey||latest.media.sha256!==m.sha256||latest.media.sizeBytes!==m.sizeBytes||latest.media.contentType!==m.contentType||latest.notice.recipient!==claim.notice.recipient||latest.notice.caption!==claim.notice.caption){await db.update(branchImageOutbox).set({status:'canceled'}).where(and(eq(branchImageOutbox.id,id),eq(branchImageOutbox.status,'sending')));return 'not_sent' as const;}
 let status:'accepted'|'failed'|'unknown'='unknown',whatsappId:string|null=null;try{const result=await send({chatId:`${claim.notice.recipient}@c.us`,base64:Buffer.from(bytes).toString('base64'),mimetype:m.contentType,caption:claim.notice.caption},`laundrio-branch-image-${id}`);if(typeof result==='object'&&result.status==='accepted'&&result.messageId&&result.messageId.length<=256){status='accepted';whatsappId=result.messageId}else if(result==='failed'||result==='unknown')status=result;}catch{}const [updated]=await db.update(branchImageOutbox).set({status,whatsappId}).where(and(eq(branchImageOutbox.id,id),eq(branchImageOutbox.status,'sending'))).returning();if(updated)return updated.status;const [actual]=await db.select({status:branchImageOutbox.status}).from(branchImageOutbox).where(eq(branchImageOutbox.id,id));return actual?.status??'unknown';
 }catch{await db.update(branchImageOutbox).set({status:'unknown'}).where(and(eq(branchImageOutbox.id,id),eq(branchImageOutbox.status,'sending')));return 'unknown' as const;}
}

// Unknown provider outcomes must not be replayed after worker interruption.
export async function quarantineStaleBranchImages(now=new Date()) {
 if(cutoverMaintenanceEnabled)return;
 const leave=processDrain.enter();if(!leave)return;
 try{
 const {lt,or,isNull}=await import('drizzle-orm');
 await db.update(branchImageOutbox).set({status:'unknown'}).where(and(eq(branchImageOutbox.status,'sending'),or(isNull(branchImageOutbox.claimedAt),lt(branchImageOutbox.claimedAt,new Date(+now-5*60000)))));
 }finally{leave()}
}

// Explicit pilot runner: no background timer is installed and no production
// adapter is selected here. Dependency injection permits a reviewed caller to
// supply the existing OpenWA image adapter or a synthetic sender.
export async function runBranchImageBatch(store:PrivateObjectStore,send:ImageSender,limit=10){
 if(cutoverMaintenanceEnabled)return [];
 const leave=processDrain.enter();if(!leave)return [];
 try{return await runBranchImageBatchInner(store,send,limit)}finally{leave()}
}
async function runBranchImageBatchInner(store:PrivateObjectStore,send:ImageSender,limit:number){
 if(!Number.isSafeInteger(limit)||limit<1||limit>10)throw new Error('Invalid branch image batch size.');
 await quarantineStaleBranchImages();
 const {asc}=await import('drizzle-orm');
 const entries=await db.select({id:branchImageOutbox.id}).from(branchImageOutbox).where(eq(branchImageOutbox.status,'pending')).orderBy(asc(branchImageOutbox.id)).limit(limit);
 const results:Array<{id:number;state:string}>=[];
 for(const entry of entries)results.push({id:entry.id,state:await dispatchBranchImage(entry.id,store,send)});
 return results;
}

// Construct explicitly; this does not start a worker or open a network connection.
export async function createBranchOpenWAImageWorker(store:PrivateObjectStore,config:{baseURL:string;sessionId:string;apiKey:string},request:typeof fetch=fetch){
 const {createOpenWAImageSender}=await import('@/routes/private-media/openwa-image-sender');
 const send=createOpenWAImageSender(config,request);
 return (limit=10)=>runBranchImageBatch(store,send,limit);
}

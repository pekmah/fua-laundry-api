import { createHash } from 'node:crypto';
import { and, eq, isNull } from 'drizzle-orm';
import db from '@/db';
import { image, message, order } from '@/db/schema/order';
import { privateMedia } from '@/db/schema/private-media';
import { messagePermitted } from '@/lib/message-preferences';
import type { PrivateObjectStore } from './private-media';
import { MAX_WHATSAPP_IMAGE_BYTES } from './delivery-limits';
import { cutoverMaintenanceEnabled } from '@/lib/cutover-maintenance';
import { processDrain } from '@/lib/process-drain';

// Deliberately unmounted. OpenWA receives bytes directly; the existing
// provider stores media bytes in message metadata. Accepted/unknown messages
// must never be reset or replayed by this dispatcher.
export type ImageSender = (payload:{chatId:string;base64:string;mimetype:string;caption:string}, key:string)=>Promise<'failed'|'unknown'|{status:'accepted';messageId:string}>;
export async function dispatchPrivateImage(id:number,store:PrivateObjectStore,send:ImageSender) {
 if(cutoverMaintenanceEnabled)return 'not_sent' as const;
 const leave=processDrain.enter();if(!leave)return 'not_sent' as const;
 try{return await dispatchPrivateImageInner(id,store,send)}finally{leave()}
}
async function dispatchPrivateImageInner(id:number,store:PrivateObjectStore,send:ImageSender) {
 const claim=await db.transaction(async tx=>{
  const [m]=await tx.select().from(message).where(and(eq(message.id,id),eq(message.status,'pending')));
  if(!m)return null;
  const reject=async()=>{await tx.update(message).set({status:'canceled'}).where(and(eq(message.id,id),eq(message.status,'pending')));return null};
  let payload:any;try{payload=JSON.parse(m.payload)}catch{return reject()}
  if(m.templateName!=='private_image'||payload?.kind!=='private_image'||typeof payload.mediaId!=='string'||!/^[a-f0-9]{32}$/.test(payload.mediaId)||typeof payload.caption!=='string'||payload.caption.length>1000)return reject();
  const [row]=await tx.select({media:privateMedia,ownerId:order.ownerId}).from(privateMedia).innerJoin(image,eq(privateMedia.imageId,image.id)).innerJoin(order,eq(image.orderId,order.id)).where(and(eq(privateMedia.id,payload.mediaId),eq(order.id,m.orderId),isNull(order.branchId)));
  if(!row||!row.ownerId||!['image/jpeg','image/png','image/gif','image/webp'].includes(row.media.contentType)||!await messagePermitted(tx,m))return reject();
  const [saved]=await tx.update(message).set({status:'sending'}).where(and(eq(message.id,id),eq(message.status,'pending'))).returning();
  return saved?{m:saved,media:row.media,ownerId:row.ownerId,caption:payload.caption}:null;
 });
 if(!claim)return 'not_sent' as const;
 try{
  // Leave headroom for base64 expansion within OpenWA's default 25 MB body limit.
  if(claim.media.sizeBytes>MAX_WHATSAPP_IMAGE_BYTES){await db.update(message).set({status:'failed'}).where(and(eq(message.id,id),eq(message.status,'sending')));return 'failed' as const;}
  const data=await store.get(claim.media.objectKey,claim.media.sizeBytes);
  if(!data||data.byteLength!==claim.media.sizeBytes||createHash('sha256').update(data).digest('hex')!==claim.media.sha256)throw new Error('private image unavailable');
  // Recheck the exact image binding and preferences after R2 IO.
  const allowed=await db.transaction(async tx=>{
   const [m]=await tx.select().from(message).where(and(eq(message.id,id),eq(message.status,'sending'),eq(message.orderId,claim.m.orderId),eq(message.templateName,'private_image'),eq(message.payload,claim.m.payload),eq(message.recipient,claim.m.recipient)));
   if(!m||!await messagePermitted(tx,m))return false;
   const [row]=await tx.select({id:privateMedia.id}).from(privateMedia).innerJoin(image,eq(privateMedia.imageId,image.id)).innerJoin(order,eq(image.orderId,order.id)).where(and(eq(privateMedia.id,claim.media.id),eq(privateMedia.objectKey,claim.media.objectKey),eq(privateMedia.sha256,claim.media.sha256),eq(privateMedia.sizeBytes,claim.media.sizeBytes),eq(privateMedia.contentType,claim.media.contentType),eq(privateMedia.imageId,claim.media.imageId!),eq(order.ownerId,claim.ownerId!),eq(order.id,m.orderId),isNull(order.branchId)));
   return !!row;
  });
  if(!allowed){await db.update(message).set({status:'canceled'}).where(and(eq(message.id,id),eq(message.status,'sending')));return 'not_sent' as const;}
  let result:'accepted'|'failed'|'unknown'='unknown',whatsappId:string|null=null;
  try{const response=await send({chatId:`${claim.m.recipient}@c.us`,base64:Buffer.from(data).toString('base64'),mimetype:claim.media.contentType,caption:claim.caption},`fua-message-${id}`);if(typeof response==='object'&&response.status==='accepted'&&typeof response.messageId==='string'&&response.messageId.length>0&&response.messageId.length<=256){result='accepted';whatsappId=response.messageId}else if(response==='failed'||response==='unknown')result=response}catch{result='unknown'}
  await db.update(message).set({status:result,whatsappId}).where(and(eq(message.id,id),eq(message.status,'sending')));return result;
 }catch{await db.update(message).set({status:'unknown'}).where(and(eq(message.id,id),eq(message.status,'sending')));return 'unknown' as const;}
}

import { createHash } from 'node:crypto';
import { and, eq, isNull } from 'drizzle-orm';
import { Hono } from 'hono';
import db from '@/db';
import { adminAudit, users } from '@/db/schema/auth';
import { image, order } from '@/db/schema/order';
import { privateMedia } from '@/db/schema/private-media';
import type { PrivateObjectStore } from './private-media';

// Intentionally unmounted. The caller must install authentication before this
// router. Scope matches the existing admin order detail: legacy orders only.
export function createAdminPrivateMediaRouter(store:PrivateObjectStore) {
 const app=new Hono();
 app.get('/admin/orders/:orderId/private-media/:mediaId',async c=>{
  c.header('Cache-Control','private, no-store');c.header('X-Content-Type-Options','nosniff');
  const orderId=Number(c.req.param('orderId')); const id=c.req.param('mediaId');
  const principal=c.get('user' as never) as {id:number;version?:number}|undefined;
  if(!principal?.id||!Number.isSafeInteger(orderId)||orderId<1||!/^\d+$/.test(c.req.param('orderId'))||!/^[a-f0-9]{32}$/.test(id))return c.notFound();
  const lookup=async()=>{
   const [result]=await db.select({media:privateMedia}).from(privateMedia).innerJoin(image,eq(privateMedia.imageId,image.id)).innerJoin(order,eq(image.orderId,order.id)).innerJoin(users,and(eq(users.id,principal.id),eq(users.role,'admin'),eq(users.active,true),eq(users.mustChangePassword,false),eq(users.tokenVersion,principal.version??0))).where(and(eq(privateMedia.id,id),eq(order.id,orderId),isNull(order.branchId),isNull(privateMedia.qualityEventId)));
   return result?.media;
  };
  const entry=await lookup();
  if(!entry)return c.notFound();
  if(!/^(?:migration-staging|private-uploads)\/[a-f0-9]{32}\/[a-f0-9]{64}$/.test(entry.objectKey)||!['image/jpeg','image/png','image/gif','image/webp'].includes(entry.contentType)||!Number.isSafeInteger(entry.sizeBytes)||entry.sizeBytes<1||entry.sizeBytes>20*1024*1024||!/^[a-f0-9]{64}$/.test(entry.sha256))return c.notFound();
  let bytes:Uint8Array|null;try{bytes=await store.get(entry.objectKey,entry.sizeBytes)}catch{return c.json({message:'Media unavailable.'},503)}
  if(!bytes||bytes.byteLength!==entry.sizeBytes||createHash('sha256').update(bytes).digest('hex')!==entry.sha256)return c.json({message:'Media unavailable.'},503);
  let authorized:boolean;
  try { authorized=await db.transaction(async tx=>{
   const [matched]=await tx.select({id:privateMedia.id}).from(privateMedia).innerJoin(image,eq(privateMedia.imageId,image.id)).innerJoin(order,eq(image.orderId,order.id)).innerJoin(users,and(eq(users.id,principal.id),eq(users.role,'admin'),eq(users.active,true),eq(users.mustChangePassword,false),eq(users.tokenVersion,principal.version??0))).where(and(eq(privateMedia.id,id),eq(privateMedia.imageId,entry.imageId!),isNull(privateMedia.qualityEventId),eq(privateMedia.objectKey,entry.objectKey),eq(privateMedia.sha256,entry.sha256),eq(privateMedia.sizeBytes,entry.sizeBytes),eq(privateMedia.contentType,entry.contentType),eq(order.id,orderId),isNull(order.branchId)));
   if(!matched)return false;
   await tx.insert(adminAudit).values({actorId:principal.id,action:'order.private_media.viewed',target:`order:${orderId}`,details:JSON.stringify({mediaId:id})});return true;
  }); } catch { return c.json({message:'Media unavailable.'},503) }
  if(!authorized)return c.notFound();
  return new Response(bytes as unknown as BodyInit,{headers:{'Content-Type':entry.contentType,'Content-Length':String(bytes.byteLength),'Cache-Control':'private, no-store','X-Content-Type-Options':'nosniff','Content-Security-Policy':"default-src 'none'"}});
 });
 return app;
}

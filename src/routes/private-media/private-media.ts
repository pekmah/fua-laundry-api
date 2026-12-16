import { createHash } from 'node:crypto';
import { and, eq, exists, isNull } from 'drizzle-orm';
import { Hono } from 'hono';
import db from '@/db';
import { users } from '@/db/schema/auth';
import { image, laundryItem, order } from '@/db/schema/order';
import { privateMedia } from '@/db/schema/private-media';
import { qualityEvents, trackedUnits } from '@/db/schema/tracked-units';
import { resolveBranchAccess, branchAccessStillAllowed, type BranchActor, type BranchPermission } from '@/lib/branch-access';

// Implementations must cap downloads at expectedBytes, rejecting any larger
// response before allocating its body; unknown-length streams must be bounded.
export type PrivateObjectStore = { get: (key: string, expectedBytes: number) => Promise<Uint8Array | null> };
const mimeTypes = new Set(['image/jpeg','image/png','image/gif','image/webp']);
const maxSize = 20 * 1024 * 1024;
// Caller must mount after auth middleware. This router is intentionally not
// mounted by the normal API until a private R2 adapter and migration are ready.
export function createPrivateMediaRouter(store: PrivateObjectStore) {
 const app = new Hono();
 app.get('/private-media/:id', async c => {
  c.header('Cache-Control','private, no-store'); c.header('X-Content-Type-Options','nosniff'); c.header('Content-Security-Policy',"default-src 'none'");
  const id=c.req.param('id'); if(!/^[a-f0-9]{32}$/.test(id)) return c.notFound();
  const actor=c.get('user' as never) as BranchActor | undefined; if(!actor?.id) return c.notFound();
  const lookup=async () => {
   const [entry]=await db.select().from(privateMedia).where(eq(privateMedia.id,id));
   if(!entry) return null;
   const live=exists(db.select({id:users.id}).from(users).where(and(eq(users.id,actor.id),eq(users.active,true),eq(users.mustChangePassword,false),eq(users.tokenVersion,actor.version??0))));
   let ownerId:number|null=null, branchId:number|null=null, orderId:number;
   const isImage=entry.imageId!==null;
   let permission:BranchPermission=isImage?'orders:read':'units:read';
   if(isImage) {
    const [parent]=await db.select({id:order.id,ownerId:order.ownerId,branchId:order.branchId}).from(image).innerJoin(order,eq(image.orderId,order.id)).where(eq(image.id,entry.imageId!));
    if(!parent)return null; ({id:orderId,ownerId,branchId}=parent);
   } else if(entry.qualityEventId) {
    const [parent]=await db.select({id:order.id,ownerId:order.ownerId,branchId:order.branchId}).from(qualityEvents).innerJoin(trackedUnits,eq(qualityEvents.unitId,trackedUnits.id)).innerJoin(laundryItem,eq(trackedUnits.laundryItemId,laundryItem.id)).innerJoin(order,eq(laundryItem.orderId,order.id)).where(eq(qualityEvents.id,entry.qualityEventId));
    if(!parent)return null; ({id:orderId,ownerId,branchId}=parent);
   } else return null;
   let scope;
   if(branchId!==null) {
    try { const access=await resolveBranchAccess(actor,branchId,permission); scope=and(eq(order.branchId,branchId),branchAccessStillAllowed(access)); }
    catch{return null;}
   } else {if(ownerId!==actor.id)return null; scope=and(eq(order.ownerId,actor.id),isNull(order.branchId));}
   // Rejoin the exact registry row and owning order while checking current
   // user and membership; never authorize from an unrelated branch order.
   const criteria=and(eq(privateMedia.id,id),eq(privateMedia.objectKey,entry.objectKey),eq(privateMedia.sha256,entry.sha256),eq(privateMedia.sizeBytes,entry.sizeBytes),eq(privateMedia.contentType,entry.contentType),isImage?and(eq(privateMedia.imageId,entry.imageId!),isNull(privateMedia.qualityEventId)):and(eq(privateMedia.qualityEventId,entry.qualityEventId!),isNull(privateMedia.imageId)),eq(order.id,orderId),scope,live);
   const rows=isImage
    ? await db.select({id:privateMedia.id}).from(privateMedia).innerJoin(image,eq(privateMedia.imageId,image.id)).innerJoin(order,eq(image.orderId,order.id)).where(criteria)
    : await db.select({id:privateMedia.id}).from(privateMedia).innerJoin(qualityEvents,eq(privateMedia.qualityEventId,qualityEvents.id)).innerJoin(trackedUnits,eq(qualityEvents.unitId,trackedUnits.id)).innerJoin(laundryItem,eq(trackedUnits.laundryItemId,laundryItem.id)).innerJoin(order,eq(laundryItem.orderId,order.id)).where(criteria);
   if(!rows.length)return null;
   if(!/^(?:migration-staging|private-uploads)\/[a-f0-9]{32}\/[a-f0-9]{64}$/.test(entry.objectKey)||!mimeTypes.has(entry.contentType)||!Number.isSafeInteger(entry.sizeBytes)||entry.sizeBytes<1||entry.sizeBytes>maxSize||!/^[a-f0-9]{64}$/.test(entry.sha256))return null;
   return {...entry,ownerId,branchId,orderId};
  };
  const entry=await lookup();if(!entry)return c.notFound();
  let data:Uint8Array|null;try{data=await store.get(entry.objectKey,entry.sizeBytes)}catch{return c.json({message:'Media unavailable.'},503)}
  if(!data||data.byteLength!==entry.sizeBytes||createHash('sha256').update(data).digest('hex')!==entry.sha256)return c.json({message:'Media unavailable.'},503);
  const latest=await lookup();if(!latest || latest.objectKey!==entry.objectKey || latest.sha256!==entry.sha256 || latest.sizeBytes!==entry.sizeBytes || latest.contentType!==entry.contentType || latest.orderId!==entry.orderId || latest.branchId!==entry.branchId || latest.ownerId!==entry.ownerId || latest.imageId!==entry.imageId || latest.qualityEventId!==entry.qualityEventId)return c.notFound();
  return new Response(data as unknown as BodyInit,{headers:{'Content-Type':entry.contentType,'Content-Length':String(data.byteLength),'Cache-Control':'private, no-store','X-Content-Type-Options':'nosniff','Content-Security-Policy':"default-src 'none'"}});
 });return app;
}

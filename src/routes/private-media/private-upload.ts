import { createHash,randomBytes } from 'node:crypto';
import { and,eq,inArray,isNull,lt,notExists,sql } from 'drizzle-orm';
import { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { rateLimiter } from 'hono-rate-limiter';
import sharp from 'sharp';
import { bodyLimit } from 'hono/body-limit';
import db from '@/db';
import { users } from '@/db/schema/auth';
import { laundryItem,order } from '@/db/schema/order';
import { privateUploads } from '@/db/schema/private-upload';
import { privateMedia } from '@/db/schema/private-media';
import { image } from '@/db/schema/order';
import { qualityEvents } from '@/db/schema/tracked-units';
import { trackedUnits } from '@/db/schema/tracked-units';
import { branchAccessStillAllowed,resolveBranchAccess,type BranchActor } from '@/lib/branch-access';
import { idempotencyKeyPattern,scopedOperationId } from '@/lib/idempotency';

const MAX=20*1024*1024;
export type PrivateUploadStore={
 // MUST create only if absent. Never replace any existing object.
 putNew:(key:string,data:Uint8Array,mime:string)=>Promise<void>;
 get:(key:string,expectedBytes:number)=>Promise<Uint8Array|null>;
 delete:(key:string)=>Promise<void>;
};
function imageType(data:Uint8Array) {
 const b=Buffer.from(data.buffer,data.byteOffset,data.byteLength);
 if(b.subarray(0,3).equals(Buffer.from([0xff,0xd8,0xff])))return 'image/jpeg';
 if(b.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10])))return 'image/png';
 if(b.subarray(0,6).toString()==='GIF87a'||b.subarray(0,6).toString()==='GIF89a')return 'image/gif';
 if(b.subarray(0,4).toString()==='RIFF'&&b.subarray(8,12).toString()==='WEBP')return 'image/webp';
 return null;
}
const fresh=(createdAt:Date)=>Number.isFinite(Number(createdAt)) && Number(createdAt)<=Date.now() && Date.now()-Number(createdAt)<=24*60*60*1000;
const number=(v:string|null)=>v&&/^[1-9]\d*$/.test(v)&&Number.isSafeInteger(Number(v))?Number(v):null;
// Mount ONLY behind authMiddleware and only after R2 upload integration has
// undergone its own review. No existing production route imports this router.
export function createPrivateUploadRouter(store:PrivateUploadStore){
 const app=new Hono();
 app.get('/private-media/capability',c=>{c.header('Cache-Control','no-store');return c.json({privateMediaPilotAvailable:true})});
 app.post('/private-media/stage',rateLimiter({windowMs:60000,limit:10,keyGenerator:c=>String((c.get('user' as never) as BranchActor|undefined)?.id??'unknown')}),bodyLimit({maxSize:MAX}),async c=>{
  c.header('Cache-Control','no-store');
  const actor=c.get('user' as never) as BranchActor|undefined;
  if(!actor?.id)return c.notFound();
  const purposes=c.req.queries('purpose');if(!purposes||purposes.length!==1)return c.json({message:'Invalid media purpose.'},422);
  const purpose=c.req.query('purpose');if(purpose!=='order'&&purpose!=='quality')return c.json({message:'Invalid media purpose.'},422);
  const branches=c.req.queries('branchId'),units=c.req.queries('unitId');
  if((branches&&branches.length!==1)||(units&&units.length!==1)||(branches&&branches[0]==='')||(units&&units[0]===''))return c.json({message:'Invalid media scope.'},422);
  const rawBranch=c.req.query('branchId')??null, branchId=number(rawBranch),rawUnit=c.req.query('unitId')??null,unitId=number(rawUnit);
  if((rawBranch&&!branchId)||(rawUnit&&!unitId)||(purpose==='quality'&&!unitId)||(purpose==='order'&&unitId))return c.json({message:'Invalid media scope.'},422);
  const rawKey=c.req.header('Idempotency-Key');if(!rawKey||!idempotencyKeyPattern.test(rawKey))return c.json({message:'A valid request key is required.'},400);
  const bytes=new Uint8Array(await c.req.arrayBuffer());const mime=imageType(bytes);if(!bytes.length||bytes.length>MAX||!mime||c.req.header('Content-Type')?.split(';')[0].trim().toLowerCase()!==mime)return c.json({message:'Unsupported image.'},422);
  if(mime==='image/png'){let offset=8;const png=Buffer.from(bytes);while(offset+12<=png.length){const len=png.readUInt32BE(offset);if(len>png.length-offset-12)break;if(png.subarray(offset+4,offset+8).toString()==='acTL')return c.json({message:'Animated images are not supported.'},422);offset+=12+len;}}
  try {const decoded=sharp(bytes,{limitInputPixels:20000000,failOn:'error',animated:false});const meta=await decoded.metadata();const expected={'image/jpeg':'jpeg','image/png':'png','image/gif':'gif','image/webp':'webp'} as Record<string,string>;if(!meta.width||!meta.height||meta.format!==expected[mime]||(meta.pages??1)!==1)throw Error();await decoded.stats();} catch{return c.json({message:'Invalid or oversized image.'},422)}
  const digest=createHash('sha256').update(bytes).digest('hex');
  const id=createHash('sha256').update(scopedOperationId(actor.id,`private-upload:${purpose}:${branchId??'legacy'}:${unitId??'new'}`,rawKey)).digest('hex');
  const requestHash=createHash('sha256').update(JSON.stringify([actor.id,purpose,branchId,unitId,mime,bytes.length,digest])).digest('hex');
  const allowed=async(tx:any)=>{
   const [user]=await tx.select({id:users.id}).from(users).where(and(eq(users.id,actor.id),eq(users.active,true),eq(users.mustChangePassword,false),eq(users.tokenVersion,actor.version??0)));
   if(!user)return false;
   if(branchId!==null){try{const access=await resolveBranchAccess(actor,branchId,purpose==='quality'?'units:write':'orders:create');const [valid]=await tx.select({id:users.id}).from(users).where(and(eq(users.id,actor.id),branchAccessStillAllowed(access)));if(!valid)return false}catch{return false}}
   if(unitId){const [target]=await tx.select({ownerId:order.ownerId,branchId:order.branchId,status:order.status}).from(trackedUnits).innerJoin(laundryItem,eq(trackedUnits.laundryItemId,laundryItem.id)).innerJoin(order,eq(laundryItem.orderId,order.id)).where(eq(trackedUnits.id,unitId));if(!target||!(branchId===null?['created','processing','completed']:['created','processing']).includes(target.status)||(branchId===null?(target.ownerId!==actor.id||target.branchId!==null):target.branchId!==branchId))return false}
   return true;
  };
  let prepared;
  try { prepared=await db.transaction(async tx=>{
   if(!await allowed(tx))return {state:'denied' as const};
   const [previous]=await tx.select().from(privateUploads).where(eq(privateUploads.id,id));
   if(previous){if(previous.requestHash!==requestHash)return {state:'conflict' as const};if(!fresh(previous.createdAt))return {state:'expired' as const};return {state:previous.state};}
   const [actorQuota]=await tx.select({count:sql<number>`count(*)`}).from(privateUploads).where(and(eq(privateUploads.actorId,actor.id),inArray(privateUploads.state,['pending','ready'])));
   if(Number(actorQuota.count)>=100)return {state:'quota' as const};
   if(branchId!==null){const [branchQuota]=await tx.select({count:sql<number>`count(*)`}).from(privateUploads).where(and(eq(privateUploads.branchId,branchId),inArray(privateUploads.state,['pending','ready'])));if(Number(branchQuota.count)>=1000)return {state:'quota' as const};}
   const key=`private-uploads/${randomBytes(16).toString('hex')}/${randomBytes(32).toString('hex')}`;
   await tx.insert(privateUploads).values({id,actorId:actor.id,branchId,targetUnitId:unitId,purpose,requestHash,objectKey:key,contentType:mime,sizeBytes:bytes.length,sha256:digest});return {state:'created' as const,key};
  }); } catch {return c.json({message:'Upload could not be confirmed.'},503)}
  if(prepared.state==='denied')return c.notFound();
  if(prepared.state==='quota')return c.json({message:'Upload staging is full. Contact an administrator.'},429);
  if(prepared.state==='conflict'||prepared.state==='claimed'||prepared.state==='deleting'||prepared.state==='deleted'||prepared.state==='expired')return c.json({message:'Request cannot be reused.'},409);
  if(prepared.state==='ready')return c.json({id});
  // Ambiguous writes are never replayed. A pending attempt needs a new key;
  // the old orphan remains quarantined for a separately reviewed cleanup.
  if(prepared.state==='pending')return c.json({message:'Previous upload is unconfirmed. Start a new upload.'},409);
  if(!('key' in prepared)||!prepared.key)return c.json({message:'Upload unavailable.'},503);
  try {await store.putNew(prepared.key,bytes,mime);const copy=await store.get(prepared.key,bytes.length);if(!copy||copy.byteLength!==bytes.length||createHash('sha256').update(copy).digest('hex')!==digest)throw Error();}
  catch{return c.json({message:'Upload could not be confirmed.'},503)}
  let ready;
  try { ready=await db.transaction(async tx=>{
   if(!await allowed(tx))return false;
   const updated=await tx.update(privateUploads).set({state:'ready'}).where(and(eq(privateUploads.id,id),eq(privateUploads.actorId,actor.id),eq(privateUploads.state,'pending'),eq(privateUploads.objectKey,prepared.key!),eq(privateUploads.requestHash,requestHash))).returning({id:privateUploads.id});return updated.length===1;
  }); } catch {return c.json({message:'Upload could not be confirmed.'},503)}
  return ready?c.json({id},201):c.notFound();
 });return app;
}

// Call only within the order/quality write transaction after authorizing the
// exact target. The caller must insert the private_media attachment in the same
// transaction, and must not emit objectKey to clients.
async function claimPrivateUpload(tx:any,input:{id:string;actorId:number;branchId:number|null;purpose:'order'|'quality';targetUnitId:number|null}){
 const [row]=await tx.select().from(privateUploads).where(and(eq(privateUploads.id,input.id),eq(privateUploads.actorId,input.actorId),input.branchId===null?isNull(privateUploads.branchId):eq(privateUploads.branchId,input.branchId),eq(privateUploads.purpose,input.purpose),input.targetUnitId===null?isNull(privateUploads.targetUnitId):eq(privateUploads.targetUnitId,input.targetUnitId),eq(privateUploads.state,'ready')));
 if(!row||!fresh(row.createdAt))return null;
 const [claimed]=await tx.update(privateUploads).set({state:'claimed'}).where(and(eq(privateUploads.id,row.id),eq(privateUploads.state,'ready'))).returning();return claimed??null;
}

// Call inside the same transaction that creates the order item or quality
// event. The exact target and live session/branch permission are rechecked;
// failure rolls back both the claim and the caller's business write.
export async function attachPrivateUpload(tx:any,input:{id:string;actor:BranchActor;branchId:number|null;target:{imageId:number}|{qualityEventId:number};access?:import('@/lib/branch-access').BranchAccess}) {
 const [live]=await tx.select({id:users.id}).from(users).where(and(eq(users.id,input.actor.id),eq(users.active,true),eq(users.mustChangePassword,false),eq(users.tokenVersion,input.actor.version??0)));
 if(!live)throw new HTTPException(409,{message:'Private upload unavailable.'});
 const quality='qualityEventId' in input.target;
 const [target]=quality
  ? await tx.select({ownerId:order.ownerId,branchId:order.branchId,status:order.status,unitId:trackedUnits.id,recordedBy:qualityEvents.recordedBy,kind:qualityEvents.kind}).from(qualityEvents).innerJoin(trackedUnits,eq(qualityEvents.unitId,trackedUnits.id)).innerJoin(laundryItem,eq(trackedUnits.laundryItemId,laundryItem.id)).innerJoin(order,eq(laundryItem.orderId,order.id)).where(eq(qualityEvents.id,(input.target as {qualityEventId:number}).qualityEventId))
  : await tx.select({ownerId:order.ownerId,branchId:order.branchId,status:order.status}).from(image).innerJoin(order,eq(image.orderId,order.id)).where(eq(image.id,(input.target as {imageId:number}).imageId));
 if(!target||target.branchId!==input.branchId)throw new HTTPException(409,{message:'Private upload unavailable.'});
 if(quality){const event=target as {status:string;recordedBy:number;kind:string};if(event.recordedBy!==input.actor.id || (!['created','processing'].includes(event.status) && !(input.branchId===null && event.status==='completed' && event.kind==='pass')))throw new HTTPException(409,{message:'Private upload unavailable.'});}
 else if(!['created','processing'].includes(target.status))throw new HTTPException(409,{message:'Private upload unavailable.'});
 if(input.branchId===null){if(target.ownerId!==input.actor.id)throw new HTTPException(409,{message:'Private upload unavailable.'});}
 else {
  const required=quality?'units:write':'orders:create';
  if(!input.access||input.access.actorId!==input.actor.id||input.access.tokenVersion!==(input.actor.version??0)||input.access.branchId!==input.branchId||input.access.permission!==required)throw new HTTPException(409,{message:'Private upload unavailable.'});
  const [allowed]=await tx.select({id:users.id}).from(users).where(and(eq(users.id,input.actor.id),branchAccessStillAllowed(input.access)));
  if(!allowed)throw new HTTPException(409,{message:'Private upload unavailable.'});
 }
 const unit=quality?(target as {unitId:number}).unitId:null;
 const claimed=await claimPrivateUpload(tx,{id:input.id,actorId:input.actor.id,branchId:input.branchId,purpose:quality?'quality':'order',targetUnitId:unit});
 if(!claimed)throw new HTTPException(409,{message:'Private upload unavailable.'});
 const id=randomBytes(16).toString('hex');
 await tx.insert(privateMedia).values({id,objectKey:claimed.objectKey,...(quality?{qualityEventId:(input.target as {qualityEventId:number}).qualityEventId}:{imageId:(input.target as {imageId:number}).imageId}),contentType:claimed.contentType,sizeBytes:claimed.sizeBytes,sha256:claimed.sha256});
 return {id,sizeBytes:claimed.sizeBytes};
}

// Internal worker primitive, intentionally unmounted. Only successfully
// verified ready objects are eligible; ambiguous pending writes remain for
// manual review. The CAS fences attachment before an object can be deleted.
// A failed or lost delete response stays deleting and is never auto-replayed.
export async function retireExpiredReadyUpload(store:PrivateUploadStore,id:string,now=new Date()){
 const cutoff=new Date(now.getTime()-24*60*60*1000);
 const claimed=await db.transaction(async tx=>{
  const [row]=await tx.update(privateUploads).set({state:'deleting'}).where(and(eq(privateUploads.id,id),eq(privateUploads.state,'ready'),lt(privateUploads.createdAt,cutoff),notExists(tx.select({id:privateMedia.id}).from(privateMedia).where(eq(privateMedia.objectKey,privateUploads.objectKey))))).returning();
  return row??null;
 });
 if(!claimed)return 'not_eligible' as const;
 try {await store.delete(claimed.objectKey)} catch{return 'unconfirmed' as const}
 try {const updated=await db.update(privateUploads).set({state:'deleted'}).where(and(eq(privateUploads.id,id),eq(privateUploads.state,'deleting'),eq(privateUploads.objectKey,claimed.objectKey))).returning({id:privateUploads.id});return updated.length?'deleted' as const:'unconfirmed' as const;} catch {return 'unconfirmed' as const}
}

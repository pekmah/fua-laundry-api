/** Executed only in the running API container via the host journal bridge. */
import {createHash,randomBytes} from 'node:crypto';
import {createInterface} from 'node:readline';
import {and,eq,isNull,notExists,sql} from 'drizzle-orm';
import {sign} from 'hono/jwt';
import sharp from 'sharp';
import {S3Client,DeleteObjectCommand,HeadObjectCommand} from '@aws-sdk/client-s3';
import {NodeHttpHandler} from '@smithy/node-http-handler';
import {Agent,request as httpsRequest} from 'node:https';
import {request as httpRequest} from 'node:http';
import {realpathSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {fileURLToPath} from 'node:url';
import db from '@/db';
import env from '@/env';
import {users} from '@/db/schema/auth';
import {order} from '@/db/schema/order';
import {privateUploads} from '@/db/schema/private-upload';
import {privateMedia} from '@/db/schema/private-media';
import {runProbe,type ProbeRow} from './run';
import {createR2Store} from '@/routes/private-media/r2-store';
const input=createInterface({input:process.stdin,crlfDelay:Infinity})[Symbol.asyncIterator]();
const receive=async()=>{const r=await input.next();if(r.done)throw Error('journal-disconnected');return JSON.parse(r.value)};
let seq=0;
const journal=async(record:Record<string,unknown>)=>{const n=++seq;process.stdout.write(JSON.stringify({type:'journal',seq:n,record})+'\n');const ack=await receive();if(ack?.type!=='ack'||ack.seq!==n)throw Error('journal-ack-invalid')};
try {
 const start=await receive();const email=typeof start?.email==='string'?start.email.trim().toLowerCase():'';
 const testing=process.env.LAUNDRIO_PROBE_TEST_MODE==='1';
 let stageUrl='https://api.fua.cruizp.com/private-media/stage?purpose=order';
 let r2Endpoint=`https://${env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`;
 if(testing){
  const tmp=realpathSync(tmpdir())+'/';const path=realpathSync(fileURLToPath(env.DATABASE_URL));
  if(env.NODE_ENV!=='test'||!path.startsWith(tmp+'laundrio-probe-test-')||!path.endsWith('/fixture.db')||env.AUTH_SECRET!=='probe-fixture-secret-0000000000000000000'||env.R2_ACCOUNT_ID!=='a'.repeat(32)||env.R2_ACCESS_KEY_ID!=='b'.repeat(32)||env.R2_SECRET_ACCESS_KEY!=='c'.repeat(64))throw Error('unsafe-test-runtime');
  const loopback=(value:string|undefined)=>{if(!value||!/^http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}$/.test(value))throw Error('unsafe-test-target');const u=new URL(value);if(Number(u.port)>65535)throw Error('unsafe-test-target');return value};
  stageUrl=loopback(process.env.LAUNDRIO_PROBE_TEST_API)+'/private-media/stage?purpose=order';r2Endpoint=loopback(process.env.LAUNDRIO_PROBE_TEST_R2);
 } else if(env.NODE_ENV!=='production'||!env.DATABASE_URL.startsWith('file:/data/'))throw Error('unsafe-runtime');
 if(!email||email.length>254||!email.includes('@')||env.PRIVATE_MEDIA_ENABLED!=='true'||env.R2_BUCKET!=='laundrio-private-media')throw Error('unsafe-runtime');
 const matches=await db.select({id:users.id,email:users.email,version:users.tokenVersion}).from(users).innerJoin(order,eq(order.ownerId,users.id)).where(and(eq(order.orderNumber,'FUA285369'),isNull(order.branchId),eq(users.active,true),eq(users.mustChangePassword,false),sql`lower(trim(${users.email})) = ${email}`));
 if(matches.length!==1)throw Error('owner-unconfirmed');const user=matches[0];
 const bytes=await sharp({create:{width:32,height:32,channels:3,background:'#337acc'}}).png().toBuffer();
 const sha256=createHash('sha256').update(bytes).digest('hex'),sizeBytes=bytes.length,rawKey='probe_'+randomBytes(24).toString('hex');
 const id=createHash('sha256').update(`${user.id}:private-upload:order:legacy:new:${rawKey}`).digest('hex');
 const requestHash=createHash('sha256').update(JSON.stringify([user.id,'order',null,null,'image/png',sizeBytes,sha256])).digest('hex');
 const s3=new S3Client({region:'auto',endpoint:r2Endpoint,forcePathStyle:true,maxAttempts:1,credentials:{accessKeyId:env.R2_ACCESS_KEY_ID!,secretAccessKey:env.R2_SECRET_ACCESS_KEY!},requestHandler:new NodeHttpHandler({httpsAgent:new Agent({family:4}),connectionTimeout:10000,requestTimeout:30000,throwOnRequestTimeout:true})});
 const reader=createR2Store({accountId:env.R2_ACCOUNT_ID!,bucket:env.R2_BUCKET!,accessKeyId:env.R2_ACCESS_KEY_ID!,secretAccessKey:env.R2_SECRET_ACCESS_KEY!},s3 as never);
 const read=async()=>{const [r]=await db.select().from(privateUploads).where(eq(privateUploads.id,id));if(r?.state==='ready' && r.sha256===sha256 && r.sizeBytes===sizeBytes){const got=await reader.get(r.objectKey,sizeBytes);if(!got||createHash('sha256').update(got).digest('hex')!==sha256)throw Error('object-unconfirmed')}return r??null};
 const conditions=(r:ProbeRow)=>and(eq(privateUploads.id,id),eq(privateUploads.actorId,user.id),eq(privateUploads.objectKey,r.objectKey),eq(privateUploads.requestHash,requestHash),eq(privateUploads.sha256,sha256),eq(privateUploads.sizeBytes,sizeBytes),eq(privateUploads.purpose,'order'),isNull(privateUploads.branchId),isNull(privateUploads.targetUnitId),notExists(db.select({id:privateMedia.id}).from(privateMedia).where(eq(privateMedia.objectKey,privateUploads.objectKey))));
 await runProbe({actorId:user.id,id,requestHash,sha256,sizeBytes},{journal,
  stage:async()=>{const token=await sign({id:user.id,email:user.email,version:user.version,exp:Math.floor(Date.now()/1000)+120},env.AUTH_SECRET);await new Promise<void>((resolve,reject)=>{const req=(testing?httpRequest:httpsRequest)(stageUrl,{method:'POST',agent:false,headers:{Authorization:`Bearer ${token}`,'Content-Type':'image/png','Content-Length':bytes.length,'Idempotency-Key':rawKey},signal:AbortSignal.timeout(30000)},res=>{if(res.statusCode!==201){res.resume();reject(Error('stage-unconfirmed'));return}let body='';res.setEncoding('utf8');res.on('data',chunk=>{body+=chunk;if(body.length>4096)req.destroy(Error('response-too-large'))});res.on('end',()=>{try{if(JSON.parse(body).id!==id)throw Error();resolve()}catch{reject(Error('stage-unconfirmed'))}});res.on('error',reject)});req.on('error',reject);req.end(bytes)})},
  read,
  reserve:async row=>(await db.update(privateUploads).set({state:'deleting'}).where(and(conditions(row),eq(privateUploads.state,'ready'))).returning({id:privateUploads.id})).length===1,
  remove:async row=>{await s3.send(new DeleteObjectCommand({Bucket:env.R2_BUCKET,Key:row.objectKey}),{abortSignal:AbortSignal.timeout(30000)})},
  absent:async row=>{try{await s3.send(new HeadObjectCommand({Bucket:env.R2_BUCKET,Key:row.objectKey}),{abortSignal:AbortSignal.timeout(30000)});return false}catch(e:any){if(e?.$metadata?.httpStatusCode===404)return true;throw Error('head-unconfirmed')}},
  tombstone:async row=>(await db.update(privateUploads).set({state:'deleted'}).where(and(conditions(row),eq(privateUploads.state,'deleting'))).returning({id:privateUploads.id})).length===1,
 });s3.destroy();process.stdout.write(JSON.stringify({type:'finished'})+'\n');db.$client.close();process.exit(0);
} catch {process.stderr.write('Probe stopped; consult its durable journal. Do not retry or delete automatically.\n');db.$client.close();process.exit(1)}

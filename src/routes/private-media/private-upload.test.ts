import { execSync } from 'node:child_process';
import { rmSync } from 'node:fs';
import { Hono } from 'hono';
import sharp from 'sharp';
import { afterAll,beforeAll,expect,it,vi } from 'vitest';
import db from '@/db';
import { users } from '@/db/schema/auth';
import { branchMemberships,branches,organisations } from '@/db/schema/tenancy';
import { image,order } from '@/db/schema/order';
import { privateMedia } from '@/db/schema/private-media';
import { privateUploads } from '@/db/schema/private-upload';
import { attachPrivateUpload,createPrivateUploadRouter,retireExpiredReadyUpload } from './private-upload';
import { eq } from 'drizzle-orm';
const f=await vi.hoisted(async()=>{const {mkdtempSync}=await import('node:fs');const {tmpdir}=await import('node:os');const {join}=await import('node:path');const {pathToFileURL}=await import('node:url');const dir=mkdtempSync(join(tmpdir(),'laundrio-private-upload-'));const previous=process.env.DATABASE_URL;const url=pathToFileURL(join(dir,'fixture.db')).href;process.env.DATABASE_URL=url;return {dir,previous,url}});
let user=1, fail=false, revoke=false, writes=0;const objects=new Map<string,Uint8Array>();
const app=new Hono();app.use('*',async(c,next)=>{c.set('user' as never,{id:user,version:0} as never);await next()});app.route('/',createPrivateUploadRouter({putNew:async(key,data)=>{writes++;if(objects.has(key))throw Error();objects.set(key,data);if(revoke)await db.update(branchMemberships).set({active:false}).where(eq(branchMemberships.userId,1));if(fail)throw Error()},get:async key=>objects.get(key)??null,delete:async key=>{objects.delete(key)}}));
let body:Uint8Array;
const stage=(key:string,bytes=body)=>app.request('/private-media/stage?purpose=order',{method:'POST',headers:{'content-type':'image/png','idempotency-key':key},body:bytes as unknown as BodyInit});
beforeAll(async()=>{body=await sharp({create:{width:2,height:2,channels:3,background:'red'}}).png().toBuffer();if(process.env.DATABASE_URL!==f.url)throw Error('Unsafe test database');execSync('bun run src/db/migrate.ts',{stdio:'ignore'});await db.insert(users).values([{id:1,name:'Owner',email:'upload1@example.test',password:'unused'},{id:2,name:'Other',email:'upload2@example.test',password:'unused'}]);await db.insert(organisations).values({id:1,name:'Test'});await db.insert(branches).values({id:1,organisationId:1,name:'One'});await db.insert(branchMemberships).values({userId:1,branchId:1,role:'owner'})});
afterAll(()=>{db.$client.close();rmSync(f.dir,{recursive:true,force:true});if(f.previous===undefined)delete process.env.DATABASE_URL;else process.env.DATABASE_URL=f.previous});
it('stages and claims only once in the matching owner transaction',async()=>{user=1;const first=await stage('upload-key-123456789');expect(first.status).toBe(201);const result=await first.json();expect((await stage('upload-key-123456789')).status).toBe(200);expect(writes).toBe(1);const [parent]=await db.insert(order).values({ownerId:1,customerName:'Test',customerPhone:'254700000000',totalAmount:0,paymentAmount:0,orderNumber:'UPLOAD-1',status:'created'}).returning();const [img]=await db.insert(image).values({orderId:parent.id,url:'https://example.test/a',publicId:'a'}).returning();await expect(db.transaction(tx=>attachPrivateUpload(tx,{id:result.id,actor:{id:2,version:0},branchId:null,target:{imageId:img.id}}))).rejects.toThrow();const attached=await db.transaction(tx=>attachPrivateUpload(tx,{id:result.id,actor:{id:1,version:0},branchId:null,target:{imageId:img.id}}));expect(attached.id).toMatch(/^[a-f0-9]{32}$/);expect((await db.select().from(privateMedia)).length).toBe(1);await expect(db.transaction(tx=>attachPrivateUpload(tx,{id:result.id,actor:{id:1,version:0},branchId:null,target:{imageId:img.id}}))).rejects.toThrow()});
it('does not retry uncertain upload or accept invalid bytes',async()=>{user=1;fail=true;expect((await stage('upload-key-uncertain-123')).status).toBe(503);const before=writes;expect((await stage('upload-key-uncertain-123')).status).toBe(409);expect(writes).toBe(before);fail=false;expect((await stage('upload-key-invalid-12345',Uint8Array.of(1,2))).status).toBe(422);user=2;expect((await stage('upload-key-truncated-1234',Uint8Array.from([137,80,78,71,13,10,26,10,5]))).status).toBe(422);user=1;expect((await db.select().from(privateUploads).where(eq(privateUploads.state,'pending'))).length).toBe(1)});

it('rejects expired replay and malformed scope, and rechecks revoked branch after PUT',async()=>{
 user=1;const key='upload-key-expiration-123';const res=await stage(key);expect(res.status).toBe(201);const {id}=await res.json();await db.update(privateUploads).set({createdAt:new Date(Date.now()-25*3600000)}).where(eq(privateUploads.id,id));expect((await stage(key)).status).toBe(409);
 const req=(query:string)=>app.request(`/private-media/stage?purpose=order&${query}`,{method:'POST',headers:{'content-type':'image/png','idempotency-key':'upload-key-branch-123456'},body:body as unknown as BodyInit});
 expect((await req('branchId=' )).status).toBe(422);expect((await req('branchId=1&branchId=1')).status).toBe(422);
 revoke=true;expect((await req('branchId=1')).status).toBe(404);revoke=false;
});

it('cleanup fences attachment and quarantines ambiguous deletes; pending uploads are untouched',async()=>{
 const old=new Date(Date.now()-25*3600000);const records=[{id:'cleanup-ready',state:'ready' as const},{id:'cleanup-pending',state:'pending' as const},{id:'cleanup-claimed',state:'claimed' as const},{id:'cleanup-unknown',state:'ready' as const}];
 await db.insert(privateUploads).values(records.map((r,i)=>({...r,actorId:1,branchId:null,targetUnitId:null,purpose:'order' as const,requestHash:'a'.repeat(64),objectKey:`private-uploads/${'a'.repeat(32)}/${String(i+1).repeat(64)}`,contentType:'image/png',sizeBytes:body.length,sha256:'a'.repeat(64),createdAt:old})));
 const base={putNew:async()=>{},get:async()=>null};let entered!:()=>void,release!:()=>void;const started=new Promise<void>(r=>{entered=r}),gate=new Promise<void>(r=>{release=r});
 const cleanup=retireExpiredReadyUpload({...base,delete:async()=>{entered();await gate}},'cleanup-ready');await started;
 const [parent]=await db.insert(order).values({ownerId:1,customerName:'T',customerPhone:'254700000000',totalAmount:0,paymentAmount:0,orderNumber:'UPLOAD-RACE',status:'created'}).returning();const [img]=await db.insert(image).values({orderId:parent.id,url:'https://example.test/b',publicId:'b'}).returning();
 await expect(db.transaction(tx=>attachPrivateUpload(tx,{id:'cleanup-ready',actor:{id:1,version:0},branchId:null,target:{imageId:img.id}}))).rejects.toThrow();release();expect(await cleanup).toBe('deleted');
 expect(await retireExpiredReadyUpload({...base,delete:async()=>{throw Error()}},'cleanup-pending')).toBe('not_eligible');expect(await retireExpiredReadyUpload({...base,delete:async()=>{throw Error()}},'cleanup-claimed')).toBe('not_eligible');
 expect(await retireExpiredReadyUpload({...base,delete:async()=>{throw Error()}},'cleanup-unknown')).toBe('unconfirmed');expect(await retireExpiredReadyUpload({...base,delete:async()=>{throw Error()}},'cleanup-unknown')).toBe('not_eligible');
});

it('never deletes an expired staging key referenced by private media',async()=>{
 const old=new Date(Date.now()-25*3600000),objectKey=`private-uploads/${'b'.repeat(32)}/${'c'.repeat(64)}`;
 await db.insert(privateUploads).values({id:'cleanup-referenced',state:'ready',actorId:1,branchId:null,targetUnitId:null,purpose:'order',requestHash:'a'.repeat(64),objectKey,contentType:'image/png',sizeBytes:body.length,sha256:'a'.repeat(64),createdAt:old});
 const [parent]=await db.insert(order).values({ownerId:1,customerName:'T',customerPhone:'254700000000',totalAmount:0,paymentAmount:0,orderNumber:'UPLOAD-REF',status:'created'}).returning();const [img]=await db.insert(image).values({orderId:parent.id,url:'https://example.test/c',publicId:'c'}).returning();
 await db.insert(privateMedia).values({id:'f'.repeat(32),imageId:img.id,objectKey,contentType:'image/png',sizeBytes:body.length,sha256:'a'.repeat(64)});
 let deleted=false;expect(await retireExpiredReadyUpload({putNew:async()=>{},get:async()=>null,delete:async()=>{deleted=true}},'cleanup-referenced')).toBe('not_eligible');expect(deleted).toBe(false);
});

import { execSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { rmSync } from 'node:fs';
import { Hono } from 'hono';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import db from '@/db';
import { users } from '@/db/schema/auth';
import { image, laundryItem, order } from '@/db/schema/order';
import { laundryCategories } from '@/db/schema/laundry-categories';
import { qualityEvents, trackedUnits } from '@/db/schema/tracked-units';
import { privateMedia } from '@/db/schema/private-media';
import { branchMemberships, branches, organisations } from '@/db/schema/tenancy';
import { createPrivateMediaRouter } from './private-media';
const f=await vi.hoisted(async()=>{const {mkdtempSync}=await import('node:fs');const {tmpdir}=await import('node:os');const {join}=await import('node:path');const {pathToFileURL}=await import('node:url');const dir=mkdtempSync(join(tmpdir(),'laundrio-private-media-'));const previous=process.env.DATABASE_URL;const url=pathToFileURL(join(dir,'fixture.db')).href;process.env.DATABASE_URL=url;return {dir,previous,url}});
const bytes=Buffer.from('fake-private-test-image');const sha=createHash('sha256').update(bytes).digest('hex');
const key=`migration-staging/${'a'.repeat(32)}/${'b'.repeat(64)}`;const mediaId='c'.repeat(32);const branchMediaId='d'.repeat(32);
let user=1,mode:'ok'|'bad'|'revoke'|'token'='ok';
const app=new Hono();app.use('*',async(c,next)=>{c.set('user' as never,{id:user,version:0} as never);await next()});app.route('/',createPrivateMediaRouter({get:async()=>{if(mode==='revoke')await db.update(branchMemberships).set({active:false}).where(eq(branchMemberships.userId,1));if(mode==='token')await db.update(users).set({tokenVersion:1}).where(eq(users.id,1));return mode==='bad'?Buffer.alloc(bytes.length,1):bytes}}));
import {eq} from 'drizzle-orm';
beforeAll(async()=>{if(process.env.DATABASE_URL!==f.url)throw Error('Unsafe test database');execSync('bun run src/db/migrate.ts',{stdio:'ignore'});await db.insert(users).values([{id:1,name:'Owner',email:'p1@example.test',password:'unused'},{id:2,name:'Other',email:'p2@example.test',password:'unused'}]);await db.insert(organisations).values({id:1,name:'Test'});await db.insert(branches).values({id:1,organisationId:1,name:'One'});await db.insert(branchMemberships).values([{userId:1,branchId:1,role:'owner'},{userId:2,branchId:1,role:'cashier'}]);const a=await db.insert(order).values([{ownerId:1,customerName:'Test',customerPhone:'254700000000',totalAmount:0,paymentAmount:0,orderNumber:'PRIVATE-1',status:'created'},{branchId:1,customerName:'Test',customerPhone:'254700000000',totalAmount:0,paymentAmount:0,orderNumber:'PRIVATE-2',status:'created'}]).returning();await db.insert(laundryCategories).values({id:1,branchId:1,name:'Test',unit:'piece',unitPrice:100});const [item]=await db.insert(laundryItem).values({orderId:a[1].id,laundryCategoryId:1,quantity:1}).returning();const [unit]=await db.insert(trackedUnits).values({laundryItemId:item.id,kind:'garment',coveredQuantity:1}).returning();const [event]=await db.insert(qualityEvents).values({unitId:unit.id,kind:'condition',recordedBy:1}).returning();const imgs=await db.insert(image).values([{orderId:a[0].id,url:'https://example.test/a',publicId:'a'},{orderId:a[1].id,url:'https://example.test/b',publicId:'b'}]).returning();await db.insert(privateMedia).values([{id:mediaId,objectKey:key,imageId:imgs[0].id,contentType:'image/png',sizeBytes:bytes.length,sha256:sha},{id:branchMediaId,objectKey:`migration-staging/${'a'.repeat(32)}/${'e'.repeat(64)}`,imageId:imgs[1].id,contentType:'image/png',sizeBytes:bytes.length,sha256:sha},{id:'e'.repeat(32),objectKey:`migration-staging/${'a'.repeat(32)}/${'f'.repeat(64)}`,qualityEventId:event.id,contentType:'image/png',sizeBytes:bytes.length,sha256:sha}])});
afterAll(()=>{db.$client.close();rmSync(f.dir,{recursive:true,force:true});if(f.previous===undefined)delete process.env.DATABASE_URL;else process.env.DATABASE_URL=f.previous});
it('serves only authorized owner; no key or bearer URL exposed',async()=>{user=1;const ok=await app.request(`/private-media/${mediaId}`);expect(ok.status).toBe(200);expect(ok.headers.get('cache-control')).toContain('no-store');expect(Buffer.from(await ok.arrayBuffer())).toEqual(bytes);user=2;expect((await app.request(`/private-media/${mediaId}`)).status).toBe(404)});
it('rechecks branch membership after object fetch and validates bytes',async()=>{user=1;mode='bad';expect((await app.request(`/private-media/${branchMediaId}`)).status).toBe(503);mode='revoke';expect((await app.request(`/private-media/${branchMediaId}`)).status).toBe(404)});

it('denies quality photo to cashier and rechecks token revocation during fetch',async()=>{await db.update(branchMemberships).set({active:true}).where(eq(branchMemberships.userId,1));mode='ok';user=2;expect((await app.request(`/private-media/${'e'.repeat(32)}`)).status).toBe(404);user=1;expect((await app.request(`/private-media/${'e'.repeat(32)}`)).status).toBe(200);mode='token';expect((await app.request(`/private-media/${mediaId}`)).status).toBe(404)});

it('denies media from a sibling branch or another business',async()=>{
 await db.insert(users).values([{id:3,name:'Sibling owner',email:'sibling@example.test',password:'unused'},{id:4,name:'Other owner',email:'other-business@example.test',password:'unused'}]);
 await db.insert(organisations).values({id:2,name:'Other business'});
 await db.insert(branches).values([{id:2,organisationId:1,name:'Sibling'},{id:3,organisationId:2,name:'Other'}]);
 await db.insert(branchMemberships).values([{userId:3,branchId:2,role:'owner'},{userId:4,branchId:3,role:'owner'}]);
 mode='ok';
 for(const actor of [3,4]){user=actor;expect((await app.request(`/private-media/${branchMediaId}`)).status).toBe(404);expect((await app.request(`/private-media/${'e'.repeat(32)}`)).status).toBe(404)}
});

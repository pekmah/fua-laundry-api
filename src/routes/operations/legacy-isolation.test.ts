import {execSync} from 'node:child_process';
import {rmSync} from 'node:fs';
import {eq} from 'drizzle-orm';
import {sign} from 'hono/jwt';
import {afterAll,beforeAll,expect,it,vi} from 'vitest';
import app from '@/app';
import db from '@/db';
import {users} from '@/db/schema/auth';
import {customerTracking} from '@/db/schema/customer-tracking';
import {laundryCategories} from '@/db/schema/laundry-categories';
import {idempotency,laundryItem,message,order,payment} from '@/db/schema/order';
import {paymentModes,paymentModeSetup} from '@/db/schema/payment-modes';
import {branchMemberships,branches,organisations} from '@/db/schema/tenancy';
import env from '@/env';
import {scopedOperationId} from '@/lib/idempotency';
import {messagePermitted} from '@/lib/message-preferences';
import {dispatchPendingMessage} from '@/lib/message';
import {requireLiveAdmin} from '@/routes/admin/admin.index';
const fixture=await vi.hoisted(async()=>{const{mkdtempSync}=await import('node:fs');const{tmpdir}=await import('node:os');const{join}=await import('node:path');const{pathToFileURL}=await import('node:url');const dir=mkdtempSync(join(tmpdir(),'laundrio-legacy-scope-'));const previous=process.env.DATABASE_URL,url=pathToFileURL(join(dir,'test.db')).href;process.env.DATABASE_URL=url;return{dir,previous,url}});
let token:string,admin:string;
const call=(path:string,method='GET',body?:unknown,bearer=token,key?:string)=>app.request(path,{method,headers:{Authorization:`Bearer ${bearer}`,'Content-Type':'application/json',...(key?{'Idempotency-Key':key}:{})},...(body===undefined?{}:{body:JSON.stringify(body)})});
beforeAll(async()=>{if(env.DATABASE_URL!==fixture.url)throw new Error('Disposable DB required');execSync('bun run src/db/migrate.ts',{stdio:'ignore'});await db.insert(users).values([{id:1,name:'Mapped',email:'mapped@example.test',password:'unused'},{id:2,name:'Admin',email:'admin@example.test',password:'unused',role:'admin'}]);await db.insert(organisations).values({id:1,name:'Example'});await db.insert(branches).values({id:1,organisationId:1,name:'Branch'});await db.insert(branchMemberships).values({userId:1,branchId:1,role:'owner',active:false});await db.insert(laundryCategories).values([{id:1,ownerId:1,branchId:1,name:'Wash',unit:'piece',unitPrice:100},{id:2,ownerId:1,name:'Wash',unit:'piece',unitPrice:100}]);await db.insert(order).values([{id:1,ownerId:1,branchId:1,customerName:'Private',customerPhone:'254700000000',totalAmount:100,paymentAmount:100,orderNumber:'LND123456',status:'created'},{id:2,ownerId:1,customerName:'Legacy',customerPhone:'254700000001',totalAmount:100,paymentAmount:100,orderNumber:'LND123457',status:'created'}]);await db.insert(laundryItem).values([{orderId:1,laundryCategoryId:1,quantity:1,serviceName:'Wash',unitPrice:100},{orderId:2,laundryCategoryId:2,quantity:1,serviceName:'Wash',unitPrice:100}]);await db.insert(payment).values({id:1,orderId:1,amount:10,paymentMethod:'Cash'});await db.insert(idempotency).values([{id:scopedOperationId(1,'create-order','legacy-order-recovery-key'),requestHash:'hash',resourceId:1},{id:scopedOperationId(1,'payment:LND123456','legacy-payment-recovery-key'),requestHash:'hash',resourceId:1}]);await db.insert(paymentModeSetup).values({userId:1,branchId:1,createdAt:new Date().toISOString()});await db.insert(paymentModes).values([{userId:1,branchId:1,name:'Private',createdAt:new Date().toISOString()},{userId:1,name:'Legacy',createdAt:new Date().toISOString()}]);await db.insert(customerTracking).values([{orderId:1,notificationsEnabled:true},{orderId:2,notificationsEnabled:true}]);token=await sign({id:1,version:0,exp:Math.floor(Date.now()/1000)+3600},env.AUTH_SECRET);admin=await sign({id:2,version:0,exp:Math.floor(Date.now()/1000)+3600},env.AUTH_SECRET)});
afterAll(()=>{db.$client.close();rmSync(fixture.dir,{recursive:true,force:true});if(fixture.previous===undefined)delete process.env.DATABASE_URL;else process.env.DATABASE_URL=fixture.previous});
it('fences mapped orders and services while retaining legacy records',async()=>{
 const list=await (await call('/orders')).json();expect(list.map((o:any)=>o.id)).toEqual([2]);
 const fixtures=await db.select().from(order);const mapped=fixtures.find(o=>o.id===1)!;const legacy=fixtures.find(o=>o.id===2)!;expect((await app.request('/public/order',{headers:{'X-Tracking-Token':mapped.trackingToken}})).status).toBe(404);expect((await app.request('/public/order',{headers:{'X-Tracking-Token':legacy.trackingToken}})).status).toBe(200);
 expect((await call('/orders/LND123456')).status).toBe(404);expect((await call('/orders/1/laundry-items')).status).toBe(404);expect((await call('/orders/1/payments')).status).toBe(404);
 expect((await call('/orders/LND123456/payment','POST',{amount:10,paymentMethod:'Cash'})).status).toBe(404);expect((await call('/orders/LND123456/status','PUT',{status:'completed'})).status).toBe(404);
 const report=await (await call('/orders/report')).json();expect(report.orders.map((o:any)=>o.id)).toEqual([2]);
 expect((await call('/orders/LND123457')).status).toBe(200);const items=await call('/orders/2/laundry-items');expect(items.status).toBe(200);expect((await items.json()).length).toBe(1);const payments=await call('/orders/2/payments');expect(payments.status).toBe(200);expect(await payments.json()).toEqual([]);expect((await (await call('/laundry/categories')).json()).map((s:any)=>s.id)).toEqual([2]);expect((await call('/laundry/categories/1')).status).toBe(404);expect((await call('/laundry/categories/1','PATCH',{name:'Changed'})).status).toBe(404);expect((await call('/laundry/categories/1','DELETE')).status).toBe(404);
 const payload={customerName:'New',customerPhone:'0700000000',customerNotifications:false,totalAmount:100,paymentAmount:100,laundryItems:[{laundryCategoryId:1,quantity:1,expectedUnitPrice:100}],images:[]};expect((await call('/orders','POST',payload)).status).toBe(400);expect((await call('/orders','POST',{...payload,laundryItems:[{laundryCategoryId:2,quantity:1,expectedUnitPrice:100}]})).status).toBe(201);
 expect(await (await call('/operations/resolve','POST',{kind:'order',key:'legacy-order-recovery-key'})).json()).toEqual({state:'committed_unavailable'});expect(await (await call('/operations/resolve','POST',{kind:'payment',orderNumber:'LND123456',key:'legacy-payment-recovery-key'})).json()).toEqual({state:'committed_unavailable'});
});
it('fences mapped payment setup and global task/account administration',async()=>{
 expect((await call('/payment-modes/setup','POST',{})).status).toBe(200);expect((await (await call('/payment-modes')).json()).map((m:any)=>m.name)).toEqual(['Legacy']);expect((await db.select().from(paymentModes)).length).toBe(2);expect((await db.select().from(paymentModeSetup))[0].branchId).toBe(1);expect((await call('/payment-modes/1','PATCH',{name:'Changed'})).status).toBe(404);expect((await call('/payment-modes/1','DELETE')).status).toBe(404);
 expect((await call('/tasks')).status).toBe(404);expect((await call('/tasks','POST',{name:'Test',done:false})).status).toBe(404);expect((await call('/users')).status).toBe(404);
 const adminUsers=await (await call('/admin/users','GET',undefined,admin)).json();expect(adminUsers.some((u:any)=>u.id===1)).toBe(false);expect((await call('/admin/users/1','PATCH',{name:'Changed'},admin)).status).toBe(404);expect((await call('/admin/users/1/reset-password','POST',{password:'temporary-pass-123'},admin)).status).toBe(404);
});
it('denies mapped or mismatched legacy outbox destinations',async()=>{
 expect(await db.transaction(tx=>messagePermitted(tx,{orderId:1,recipient:'254700000000',templateName:'order_created',payload:JSON.stringify({kind:'text',text:'Order created'})}))).toBe(false);
 expect(await db.transaction(tx=>messagePermitted(tx,{orderId:2,recipient:'254700000000',templateName:'order_created',payload:JSON.stringify({kind:'text',text:'Order created'})}))).toBe(false);
 expect(await db.transaction(tx=>messagePermitted(tx,{orderId:2,recipient:'254700000001',templateName:'order_created',payload:JSON.stringify({kind:'text',text:'Order created'})}))).toBe(true);
});

it('revokes platform privileges without changing branch access or credentials',async()=>{
 await db.insert(users).values({id:3,name:'Branch admin',email:'branch-admin@example.test',password:'unchanged-password',role:'admin'});
 await db.insert(branchMemberships).values({userId:3,branchId:1,role:'owner',active:true});
 const oldToken=await sign({id:3,version:0,exp:Math.floor(Date.now()/1000)+3600},env.AUTH_SECRET);
 expect(await (await call('/admin/platform-admins','GET',undefined,admin)).json()).toEqual([{id:2},{id:3}]);
 expect((await call('/admin/platform-admins/2/revoke','POST',{},admin)).status).toBe(409);
 expect((await call('/admin/platform-admins/3/revoke','POST',{},admin)).status).toBe(200);
 const [member]=await db.select().from(branchMemberships).where(eq(branchMemberships.userId,3));
 const [account]=await db.select().from(users).where(eq(users.id,3));
 expect(member.active).toBe(true);expect(member.role).toBe('owner');expect(account.password).toBe('unchanged-password');expect(account.role).toBe('staff');expect(account.tokenVersion).toBe(1);
 expect((await call('/admin/me','GET',undefined,oldToken)).status).toBe(401);
 await expect(db.transaction(tx=>requireLiveAdmin(tx,{id:3,version:0}))).rejects.toThrow('administrator session has changed');
 expect((await (await call('/admin/audit','GET',undefined,admin)).json()).some((a:any)=>a.action==='platform_admin.revoked' && a.target==='user:3')).toBe(true);
 expect((await call('/admin/platform-admins/3/revoke','POST',{},admin)).status).toBe(404);
});

it('cancels a mapped pending legacy message without contacting a provider',async()=>{
 const previous={url:env.OPENWA_BASE_URL,session:env.OPENWA_SESSION_ID,key:env.OPENWA_API_KEY};
 env.OPENWA_BASE_URL='https://example.invalid';env.OPENWA_SESSION_ID='fixture';env.OPENWA_API_KEY='fixture';
 const fetchMock=vi.spyOn(globalThis,'fetch');
 try {
  const [queued]=await db.insert(message).values({orderId:1,status:'pending',recipient:'254700000000',templateName:'order_created',payload:JSON.stringify({kind:'text',text:'Order created'})}).returning();
  expect(await dispatchPendingMessage()).toBe(true);expect(fetchMock).not.toHaveBeenCalled();
  expect((await db.select().from(message).where(eq(message.id,queued.id)))[0].status).toBe('canceled');
 } finally { fetchMock.mockRestore();env.OPENWA_BASE_URL=previous.url;env.OPENWA_SESSION_ID=previous.session;env.OPENWA_API_KEY=previous.key; }
});

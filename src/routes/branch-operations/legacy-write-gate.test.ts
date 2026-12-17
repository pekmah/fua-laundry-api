import { expect,it } from 'vitest';
import { Hono } from 'hono';
import { legacyWriteGate } from './legacy-write-gate';

it('blocks legacy operational writes while leaving reads, auth, branch writes and validated setup recovery available',async()=>{
 const app=new Hono();app.use('*',legacyWriteGate);app.all('*',c=>c.text('allowed'));
 for(const path of ['/orders','/orders/1/payment','/order','/laundry/categories','/payment-modes/setup','/appointments','/scheduling/forecasts','/machines','/machine-loads','/tracked-units/1/quality','/admin/services','/admin/messages/1/retry','/operations/other']){
  expect((await app.request(path,{method:'POST'})).status,path).toBe(409);
 }
 for(const path of ['/orders','/account/change-password','/organisations/1/branches','/branches/1/orders'])expect((await app.request(path,{method:path==='/orders'?'GET':'POST'})).status,path).toBe(200);
 const request=(body:unknown)=>app.request('/operations/resolve',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)});
 expect((await request({kind:'organisation',key:'operation-fixture-key-0001'})).status).toBe(200);
 expect((await request({kind:'branch',key:'operation-fixture-key-0002',organisationId:1})).status).toBe(200);
 expect((await request({kind:'order',key:'operation-fixture-key-0003'})).status).toBe(409);
});

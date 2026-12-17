import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createClient } from '@libsql/client';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { verifyBranchReadiness } from './branch-readiness';

const root=mkdtempSync(join(tmpdir(),'laundrio-branch-runtime-'));
const url=pathToFileURL(join(root,'fixture.db')).href;
const client=createClient({url});
beforeAll(async()=>{
 execFileSync('bun',['run','src/db/migrate.ts'],{cwd:process.cwd(),env:{...process.env,NODE_ENV:'test',DATABASE_URL:url},stdio:'ignore'});
 await client.executeMultiple("INSERT INTO users(id,name,email,password) VALUES(1,'Fixture','a@example.test','x'),(2,'Fixture','b@example.test','x'); INSERT INTO organisations(id,name,created_at) VALUES(1,'Fixture',1); INSERT INTO branches(id,organisation_id,name,created_at) VALUES(1,1,'First',1),(2,1,'Second',1); INSERT INTO branch_memberships(branch_id,user_id,role,active,created_at) VALUES(1,1,'owner',1,1),(1,2,'cashier',0,1),(2,1,'owner',1,1)");
 await client.execute("UPDATE users SET role='admin' WHERE id=1");
});
afterAll(()=>{client.close();rmSync(root,{recursive:true,force:true})});
describe('branch startup readiness',()=>{
 it('accepts a complete fixture and rejects unassigned data and missing guard',async()=>{
  await expect(verifyBranchReadiness(client,false)).resolves.toBeUndefined();
  await client.execute("INSERT INTO orders(id,owner_id,customer_name,customer_phone,total_amount,payment_amount,order_number,tracking_token) VALUES(1,1,'Fixture','254700000000',0,0,'TEST','token')");
  await expect(verifyBranchReadiness(client,false)).rejects.toThrow('Unassigned');await client.execute('DELETE FROM orders');
  await client.execute('DROP TRIGGER orders_assignment_quarantine_before');
  await expect(verifyBranchReadiness(client,false)).rejects.toThrow('guard');
  const startup=spawnSync('bun',['run','src/index.ts'],{cwd:process.cwd(),encoding:'utf8',timeout:10000,env:{...process.env,NODE_ENV:'test',DATABASE_URL:url,BRANCH_OPERATIONS_ENABLED:'true',PORT:'0'}});
  expect(startup.status).toBe(1);
 });
 it('rejects a database without the complete baseline',async()=>{
  const empty=createClient({url:'file:'+join(root,'empty.db')});try{await expect(verifyBranchReadiness(empty,false)).rejects.toThrow()}finally{empty.close()}
 });
});
describe('normal application branch mount',()=>{
 it('is default-off and requires authenticated active membership when enabled',()=>{
  const code=`import app from './src/app';import env from './src/env';import {sign} from 'hono/jwt';const token=await sign({id:1,version:0,exp:Math.floor(Date.now()/1000)+3600},env.AUTH_SECRET);const revoked=await sign({id:2,version:0,exp:Math.floor(Date.now()/1000)+3600},env.AUTH_SECRET);const req=(path,t,method='GET')=>app.request(path,{method,headers:t?{Authorization:'Bearer '+t}:{}}).then(r=>r.status);console.log(JSON.stringify([await req('/branches/1/services'),await req('/branches/1/services',token),await req('/branches/1/services',revoked),await req('/branches/1/staff',token),await req('/orders',token,'POST'),await req('/admin/services',token,'POST'),await req('/organisations/1/branches',token,'POST'),await req('/branches/1/orders/1/customer',token),await req('/branches/1/orders/1/customer',token,'POST')]));`;
  const run=(enabled?:string)=>{const childEnv:NodeJS.ProcessEnv={...process.env,NODE_ENV:'test',DATABASE_URL:url};delete childEnv.BRANCH_OPERATIONS_ENABLED;if(enabled!==undefined)childEnv.BRANCH_OPERATIONS_ENABLED=enabled;return spawnSync('bun',['-e',code],{cwd:process.cwd(),encoding:'utf8',env:childEnv,timeout:20000})};
  for(const flag of [undefined,'false']){const off=run(flag);expect(off.status,off.stderr).toBe(0);expect(JSON.parse(off.stdout.trim().split('\n').at(-1)!).slice(0,4)).toEqual([404,404,404,404]);}
  const on=run('true');expect(on.status,on.stderr).toBe(0);const statuses=JSON.parse(on.stdout.trim().split('\n').at(-1)!);expect(statuses[0]).toBe(401);expect(statuses[1]).toBe(200);expect([403,404]).toContain(statuses[2]);expect(statuses[3]).toBe(404);expect(statuses[4]).toBe(409);expect(statuses[5]).toBe(409);expect(statuses[6]).not.toBe(409);expect(statuses[7]).toBe(404);expect(statuses[8]).toBe(404);
  expect(run('invalid').status).not.toBe(0);
 });
 it('advertises granular capability and permits only safe organisation recovery',()=>{
  const code=`import app from './src/app';import env from './src/env';import {sign} from 'hono/jwt';const token=await sign({id:1,version:0,exp:Math.floor(Date.now()/1000)+3600},env.AUTH_SECRET);const headers={Authorization:'Bearer '+token,'Content-Type':'application/json'};const o=await app.request('/organisations',{headers});const value=await o.json();const resolve=async body=>(await app.request('/operations/resolve',{method:'POST',headers,body:JSON.stringify(body)})).status;console.log(JSON.stringify({legacy:value.branchOrderPilotAvailable,cap:value.branchCapabilities,org:await resolve({kind:'organisation',key:'operation-fixture-key-0001'}),order:await resolve({kind:'order',key:'operation-fixture-key-0002'}),invalid:await resolve({kind:'bogus'})}));`;
  const child=spawnSync('bun',['-e',code],{cwd:process.cwd(),encoding:'utf8',env:{...process.env,NODE_ENV:'test',DATABASE_URL:url,BRANCH_OPERATIONS_ENABLED:'true'},timeout:20000});
  expect(child.status,child.stderr).toBe(0);const result=JSON.parse(child.stdout.trim().split('\n').at(-1)!);
  expect(result.legacy).toBe(false);expect(result.cap).toEqual({core:true,customerTracking:false,media:false,staff:false});expect(result.org).toBe(200);expect(result.order).toBe(409);expect(result.invalid).toBe(422);
 });
});

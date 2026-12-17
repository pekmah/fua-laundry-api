import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DeleteObjectCommand, GetObjectCommand, HeadObjectCommand, PutObjectCommand, type S3Client } from '@aws-sdk/client-s3';
import { createQaR2Store } from './qa-r2-store';

const config={accountId:'a'.repeat(32),bucket:'laundrio-private-media',accessKeyId:'x',secretAccessKey:'y'};
const original=`private-uploads/${'b'.repeat(32)}/${'c'.repeat(64)}`;
const dirs:string[]=[];
afterEach(()=>{for(const dir of dirs.splice(0))rmSync(dir,{recursive:true,force:true})});
function setup(send:(command:any)=>Promise<any>) {
 const dir=mkdtempSync(join(tmpdir(),'qa-store-test-'));dirs.push(dir);
 const journal=join(dir,'journal');
 const calls:any[]=[];
 const client={send:async(command:any)=>{calls.push(command);return send(command)},destroy:()=>{}} as unknown as S3Client;
 return {...createQaR2Store(config,journal,client),calls,records:()=>readFileSync(journal,'utf8').trim().split('\n').map(line=>JSON.parse(line))};
}
describe('isolated QA R2 adapter',()=>{
 it('maps a single synthetic key and verifies confirmed cleanup',async()=>{
  const qa=setup(async command=>{
   if(command instanceof GetObjectCommand)return {Body:(async function*(){yield new Uint8Array([1,2])})(),ContentLength:2};
   if(command instanceof HeadObjectCommand)throw {$metadata:{httpStatusCode:404}};
   return {};
  });
  await qa.store.putNew(original,new Uint8Array([1,2]),'image/png');
  expect(await qa.store.get(original,2)).toEqual(new Uint8Array([1,2]));
  await expect(qa.store.putNew(original,new Uint8Array([1]),'image/png')).rejects.toThrow();
  await expect(qa.store.get(`migration-staging/${'b'.repeat(32)}/${'c'.repeat(64)}`,2)).rejects.toThrow();
  expect(await qa.cleanup()).toBe(true);
  expect(qa.calls.map(c=>c.constructor)).toEqual([PutObjectCommand,GetObjectCommand,DeleteObjectCommand,HeadObjectCommand]);
  const key=qa.calls[0].input.Key;
  expect(key).toMatch(/^private-uploads\/[a-f0-9]{32}\/[a-f0-9]{64}$/);
  expect(key).not.toBe(original);
  expect(qa.records().map(x=>x.state)).toEqual(['intent','confirmed','deleting','deleted']);
 });
 it('retains ambiguous PUT evidence without reading or deleting',async()=>{
  const qa=setup(async()=>{throw Error('lost response')});
  await expect(qa.store.putNew(original,new Uint8Array([1]),'image/png')).rejects.toThrow();
  await expect(qa.store.get(original,1)).rejects.toThrow();
  expect(await qa.cleanup()).toBe(false);
  expect(qa.calls).toHaveLength(1);
  expect(qa.records()[0]).toMatchObject({state:'intent',size:1,sha256:expect.stringMatching(/^[a-f0-9]{64}$/)});
 });
 it('retains ambiguous deletion when HEAD fails and does not retry',async()=>{
  const qa=setup(async command=>{if(command instanceof HeadObjectCommand)throw Error('network');return {}});
  await qa.store.putNew(original,new Uint8Array([1]),'image/png');
  expect(await qa.cleanup()).toBe(false);
  expect(qa.records().map(x=>x.state)).toEqual(['intent','confirmed','deleting']);
  expect(qa.calls.filter(c=>c instanceof DeleteObjectCommand)).toHaveLength(1);
 });
 it('waits for a disconnected in-flight PUT before closing the journal',async()=>{
  let release!:()=>void;
  const pending=new Promise<void>(resolve=>{release=resolve});
  const qa=setup(async command=>{if(command instanceof PutObjectCommand)await pending;if(command instanceof HeadObjectCommand)throw {$metadata:{httpStatusCode:404}};return {}});
  const put=qa.store.putNew(original,new Uint8Array([1]),'image/png');
  const cleanup=qa.cleanup();
  await expect(qa.store.get(original,1)).rejects.toThrow();
  release();await put;
  expect(await cleanup).toBe(true);
  expect(qa.records().map(x=>x.state)).toEqual(['intent','confirmed','deleting','deleted']);
 });
});

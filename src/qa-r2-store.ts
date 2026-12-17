// QA-only adapter. Never imported by the application server.
import { createHash, randomBytes } from 'node:crypto';
import { closeSync, fsyncSync, openSync, writeSync } from 'node:fs';
import { Agent } from 'node:https';
import { DeleteObjectCommand, HeadObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { NodeHttpHandler } from '@smithy/node-http-handler';
import { createR2UploadStore, type R2Config } from '@/routes/private-media/r2-store';

export function createQaR2Store(config:R2Config, journalPath:string, transport?:S3Client) {
 const run=randomBytes(16).toString('hex');
 const client=transport ?? new S3Client({region:'auto',endpoint:`https://${config.accountId}.r2.cloudflarestorage.com`,forcePathStyle:true,followRegionRedirects:false,maxAttempts:1,credentials:{accessKeyId:config.accessKeyId,secretAccessKey:config.secretAccessKey},requestHandler:new NodeHttpHandler({httpsAgent:new Agent({family:4}),connectionTimeout:10000,requestTimeout:30000,throwOnRequestTimeout:true})});
 const underlying=createR2UploadStore(config,client as any,client as any);
 const journal=openSync(journalPath,'wx',0o600);
 const log=(entry:object)=>{writeSync(journal,JSON.stringify(entry)+'\n');fsyncSync(journal)};
 const entries=new Map<string,{mapped:string,state:'intent'|'confirmed'|'deleting'|'deleted'}>();
 const mapped=(key:string)=>{const entry=entries.get(key);if(!entry)throw Error('Unknown fixture key');return entry};
 let stopping=false;
 const active=new Set<Promise<unknown>>();
 const track=<T>(fn:()=>Promise<T>):Promise<T>=>{
  if(stopping) return Promise.reject(Error('Fixture stopping'));
  const promise=fn();active.add(promise);void promise.finally(()=>active.delete(promise)).catch(()=>{});return promise;
 };
 const store={
  putNew:(key:string,data:Uint8Array,mime:string)=>track(async()=>{
   if(stopping || entries.size || !/^private-uploads\/[a-f0-9]{32}\/[a-f0-9]{64}$/.test(key)||entries.has(key))throw Error('Invalid fixture key');
   const entry={mapped:`private-uploads/${run}/${createHash('sha256').update(key).digest('hex')}`,state:'intent' as const};
   entries.set(key,entry);log({state:'intent',original:key,key:entry.mapped,sha256:createHash('sha256').update(data).digest('hex'),size:data.byteLength});
   await underlying.putNew(entry.mapped,data,mime);
   log({state:'confirmed',key:entry.mapped}); entries.set(key,{...entry,state:'confirmed'});
  }),
  get:(key:string,size:number)=>track(async()=>{const entry=mapped(key);if(entry.state!=='confirmed')throw Error('Fixture key unavailable');return underlying.get(entry.mapped,size)}),
  delete:async()=>{throw Error('Fixture cleanup is only available on shutdown')},
 };
 const cleanup=async()=>{
  stopping=true;
  await Promise.allSettled([...active]);
  for(const entry of entries.values()) {
   if(entry.state!=='confirmed')continue;
   log({state:'deleting',key:entry.mapped});entry.state='deleting';
   try {
    await client.send(new DeleteObjectCommand({Bucket:config.bucket,Key:entry.mapped}),{abortSignal:AbortSignal.timeout(30000)});
    try {await client.send(new HeadObjectCommand({Bucket:config.bucket,Key:entry.mapped}),{abortSignal:AbortSignal.timeout(30000)});}
    catch(e:any) {if(e?.$metadata?.httpStatusCode===404){log({state:'deleted',key:entry.mapped});entry.state='deleted';}}
   } catch { /* Retain ambiguous cleanup evidence; never retry automatically. */ }
  }
  closeSync(journal);client.destroy();
  return [...entries.values()].every(e=>e.state==='deleted');
 };
 return {store,cleanup};
}

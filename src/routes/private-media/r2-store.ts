import { GetObjectCommand, S3Client, type GetObjectCommandOutput } from '@aws-sdk/client-s3';
import type { PrivateObjectStore } from './private-media';

const MAX_SIZE=20*1024*1024;
type Reader = { send:(command:GetObjectCommand, options?:{abortSignal?:AbortSignal})=>Promise<GetObjectCommandOutput> };
export type R2Config = { accountId:string; bucket:string; accessKeyId:string; secretAccessKey:string };

// Only a credential-scoped private bucket. Neither signed requests nor provider
// errors are exposed to clients or logs. Normal routes remain unmounted.
export function createR2Store(config:R2Config, reader?:Reader):PrivateObjectStore {
 if(!/^[a-f0-9]{32}$/.test(config.accountId)||!/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(config.bucket)||!config.accessKeyId||!config.secretAccessKey) throw new Error('Invalid R2 configuration.');
 const bucket=config.bucket;
 const client=reader??new S3Client({region:'auto',endpoint:`https://${config.accountId}.r2.cloudflarestorage.com`,forcePathStyle:true,followRegionRedirects:false,credentials:{accessKeyId:config.accessKeyId,secretAccessKey:config.secretAccessKey},maxAttempts:1});
 return {get:async(key,expectedBytes)=>{
  if(!/^migration-staging\/[a-f0-9]{32}\/[a-f0-9]{64}$/.test(key)||!Number.isSafeInteger(expectedBytes)||expectedBytes<1||expectedBytes>MAX_SIZE)throw new Error('Invalid private object request.');
  const controller=new AbortController();let destroy=()=>{};
  const timer=setTimeout(()=>{controller.abort();destroy()},30000);
  try {
   const result=await client.send(new GetObjectCommand({Bucket:bucket,Key:key}),{abortSignal:controller.signal});
   const stream=result.Body;
   if(!stream||typeof (stream as any)[Symbol.asyncIterator]!=='function')throw new Error();
   destroy=()=>{const value=stream as unknown as {destroy?:()=>void};value.destroy?.()};
   if(controller.signal.aborted)throw new Error();
   if(result.ContentLength!==undefined&&result.ContentLength!==expectedBytes)throw new Error();
   const data=new Uint8Array(expectedBytes);let size=0;
   for await (const part of stream as unknown as AsyncIterable<Uint8Array>) {
    if(controller.signal.aborted||!(part instanceof Uint8Array)||part.byteLength===0||part.byteLength>expectedBytes-size)throw new Error();
    data.set(part,size);size+=part.byteLength;
   }
   if(controller.signal.aborted||size!==expectedBytes)throw new Error();
   return data;
  } catch {destroy();throw new Error('Private object unavailable.')}
  finally {clearTimeout(timer)}
 }};
}

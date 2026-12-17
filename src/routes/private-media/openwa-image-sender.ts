import type { ImageSender } from './private-image-delivery';
import { cutoverMaintenanceEnabled } from '@/lib/cutover-maintenance';

// No redirects, body logging, automatic retry or bearer URLs. Provider stores
// submitted image bytes under its existing metadata retention policy.
export function createOpenWAImageSender(config:{baseURL:string;sessionId:string;apiKey:string}, request:typeof fetch=fetch):ImageSender {
 const u=new URL(config.baseURL);
 if(u.username||u.password||u.search||u.hash||!(u.protocol==='https:'||(process.env.NODE_ENV!=='production'&&u.protocol==='http:'&&['localhost','127.0.0.1','[::1]'].includes(u.hostname)))||!config.sessionId||!config.apiKey)throw new Error('Invalid OpenWA configuration.');
 return async(body,key)=>{
  if(cutoverMaintenanceEnabled)return 'unknown';
  try{
   const result=await request(`${config.baseURL.replace(/\/$/,'')}/api/sessions/${encodeURIComponent(config.sessionId)}/messages/send-image`,{method:'POST',headers:{'Content-Type':'application/json','X-API-Key':config.apiKey,'Idempotency-Key':key},body:JSON.stringify(body),signal:AbortSignal.timeout(20000),redirect:'error'});
   if(!result.ok)return [400,401,403,404,413,422].includes(result.status)?'failed':'unknown';
   const value:unknown=await result.json();
   if(!value||typeof value!=='object'||typeof (value as {messageId?:unknown}).messageId!=='string'||!(value as {messageId:string}).messageId.trim()||(value as {messageId:string}).messageId.length>256)return 'unknown';
   return {status:'accepted',messageId:(value as {messageId:string}).messageId};
  }catch{return 'unknown'}
 };
}

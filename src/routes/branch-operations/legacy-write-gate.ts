import type { MiddlewareHandler } from 'hono';
import { requestSchema } from '@/routes/operations/operations.index';

// Once branch operations are enabled, account-scoped writes can create new
// unassigned resources. Old clients receive an explicit conflict instead of
// silently writing data the branch workspace cannot see.
const roots=['/orders','/order','/laundry/categories','/payment-modes','/appointments','/scheduling','/machines','/machine-loads','/tracked-units','/admin/services','/admin/messages'];
export const legacyWriteGate:MiddlewareHandler=async(c,next)=>{
 const path=c.req.path;
 if(c.req.method==='POST'&&path==='/operations/resolve'){
  const body=await c.req.raw.clone().json().catch(()=>null),parsed=requestSchema.safeParse(body);
  if(parsed.success&&(parsed.data.kind==='order'||parsed.data.kind==='payment'))return c.json({message:'This operation requires the branch workspace.'},409);
  return next();
 }
 if(!['GET','HEAD','OPTIONS'].includes(c.req.method)&&(path==='/operations'||path.startsWith('/operations/')))return c.json({message:'This operation requires the branch workspace.'},409);
 if(!['GET','HEAD','OPTIONS'].includes(c.req.method)&&roots.some(root=>path===root||path.startsWith(root+'/'))){
  return c.json({message:'This operation requires the branch workspace.'},409);
 }
 await next();
};

import type { MiddlewareHandler } from 'hono';

/** Process-local admission and completion tracking. Not a distributed fence. */
export function createProcessDrain() {
 let stopping=false, active=0;
 const listeners=new Set<()=>void>();
 const enter=(): (()=>void)|null => {
  if(stopping)return null;
  active++;let released=false;
  return ()=>{if(released)return;released=true;if(--active===0)for(const listener of listeners)listener();};
 };
 const stop=()=>{stopping=true;};
 const wait=async(timeoutMs:number):Promise<boolean>=>{
  if(!Number.isSafeInteger(timeoutMs)||timeoutMs<1)throw new Error('Invalid drain timeout');
  if(active===0)return true;
  return new Promise(resolve=>{
   let done=false;
   const finish=(result:boolean)=>{if(done)return;done=true;clearTimeout(timer);listeners.delete(onEmpty);resolve(result);};
   const onEmpty=()=>finish(true);
   const timer=setTimeout(()=>finish(false),timeoutMs);
   listeners.add(onEmpty);
  });
 };
 const middleware:MiddlewareHandler=async(c,next)=>{
  const leave=enter();if(!leave)return c.json({error:'Service temporarily unavailable'},503,{'Retry-After':'60','Cache-Control':'no-store'});
  let delegated=false;
  try{
   await next();
   const response=c.res;
   if(response.body && c.req.method!=='HEAD'){
    const reader=response.body.getReader();
    c.res=new Response(new ReadableStream({
     async pull(controller){try{const part=await reader.read();if(part.done){leave();controller.close()}else controller.enqueue(part.value)}catch(error){leave();controller.error(error)}},
     async cancel(reason){try{await reader.cancel(reason)}finally{leave()}},
    }),{status:response.status,statusText:response.statusText,headers:response.headers});
    delegated=true;
   }
  }finally{if(!delegated)leave()}
 };
 return {enter,stop,wait,middleware};
}
export const processDrain=createProcessDrain();

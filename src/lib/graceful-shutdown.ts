import type { createProcessDrain } from './process-drain';

type Drain = ReturnType<typeof createProcessDrain>;
/** One-shot shutdown. false means work or listener closure did not complete. */
export function createGracefulShutdown(options:{drain:Drain;stopWorker:()=>void;close:()=>Promise<boolean>;timeoutMs:number}) {
 let result:Promise<boolean>|undefined;
 return ()=>{
  if(result)return result;
  options.drain.stop();
  let workerStopped=true;
  try{options.stopWorker()}catch{workerStopped=false}
  result=(async()=>{
   let timer:ReturnType<typeof setTimeout>|undefined;
   const timeout=new Promise<boolean>(resolve=>{timer=setTimeout(()=>resolve(false),options.timeoutMs)});
   const closed=Promise.resolve().then(options.close).catch(()=>false);
   const settled=Promise.all([closed,options.drain.wait(options.timeoutMs)]).then(values=>workerStopped&&values.every(Boolean)).catch(()=>false);
   const clean=await Promise.race([settled,timeout]);
   if(timer)clearTimeout(timer);
   return clean;
  })();
  return result;
 };
}

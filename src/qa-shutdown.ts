// Keep the fixture process alive until asynchronous cleanup has completed.
// The deadline remains referenced: unresolved promises alone do not keep Bun alive.
export function installQaShutdown(options:{stop:()=>void; close:()=>Promise<void>; cleanup:()=>Promise<boolean>; retained:()=>void; timeoutMs?:number}) {
 let stopping=false;
 const shutdown=()=>{
  if(stopping)return;
  stopping=true;
  options.stop();
  const deadline=setTimeout(()=>{options.retained();process.exit(1)},options.timeoutMs ?? 90000);
  void (async()=>{
   let clean=false;
   try {await options.close();clean=await options.cleanup()} catch {clean=false}
   if(!clean) options.retained();
   clearTimeout(deadline);
   process.exit(clean?0:1);
  })();
 };
 process.once('SIGINT',shutdown);
 process.once('SIGTERM',shutdown);
}

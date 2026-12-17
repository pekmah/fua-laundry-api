import { describe, expect, it } from 'vitest';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';

async function fixture(timeout:number){
 const child=spawn('bun',['src/lib/graceful-shutdown-fixture.ts',String(timeout)],{stdio:['ignore','pipe','pipe']});
 const lines=createInterface({input:child.stdout});const [line]=await once(lines,'line') as [string];
 const match=/^ready (\d+)$/.exec(line);if(!match)throw Error('Fixture failed');
 const exited=once(child,'exit').then(([code])=>code as number|null);
 return {child,base:`http://127.0.0.1:${match[1]}`,exited};
}
describe('signal shutdown integration',()=>{
 it('waits for stream and job, rejects new connections, and handles repeated signals',async()=>{
  const {child,base,exited}=await fixture(3000);
  try{
   expect(await (await fetch(base+'/startjob')).text()).toBe('started');
   const response=await fetch(base+'/stream');const reader=response.body!.getReader();expect(new TextDecoder().decode((await reader.read()).value)).toBe('started');
   child.kill('SIGTERM');child.kill('SIGTERM');
   await new Promise(r=>setTimeout(r,50));
   const next=await fetch(base+'/startjob',{signal:AbortSignal.timeout(300)}).then(r=>r.status).catch(()=>0);expect([0,503]).toContain(next);
   child.kill('SIGUSR2');await new Promise(r=>setTimeout(r,30));expect(child.exitCode).toBeNull();
   child.kill('SIGUSR1');expect((await reader.read()).done).toBe(true);expect(await exited).toBe(0);
  }finally{if(child.exitCode===null)child.kill('SIGKILL')}
 });
 it('exits nonzero when tracked work never drains',async()=>{
  const {child,base,exited}=await fixture(150);
  try{await (await fetch(base+'/startjob')).text();child.kill('SIGTERM');expect(await exited).toBe(1)}finally{if(child.exitCode===null)child.kill('SIGKILL')}
 });
});

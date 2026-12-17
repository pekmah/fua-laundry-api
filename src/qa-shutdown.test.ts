import { describe, expect, it } from 'vitest';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

// Run the same signal handler in Bun with a real local HTTP server. The
// unreferenced cleanup timer reproduces a promise that cannot keep Bun alive.
describe('fixture signal shutdown',()=>{
 it('waits for asynchronous cleanup after SIGTERM',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'qa-signal-test-'));
  try {
   const result=join(dir,'result');
   const script=`
    import { serve } from '@hono/node-server';
    import { Hono } from 'hono';
    import { writeFileSync } from 'node:fs';
    import { installQaShutdown } from ${JSON.stringify(resolve('src/qa-shutdown.ts'))};
    const server=serve({fetch:new Hono().fetch,hostname:'127.0.0.1',port:0},()=>console.log('ready'));
    installQaShutdown({stop:()=>{},close:()=>new Promise((resolve,reject)=>server.close(error=>error?reject(error):resolve())),cleanup:()=>new Promise(resolve=>{const timer=setTimeout(()=>{writeFileSync(${JSON.stringify(result)},'done');resolve(true)},100);timer.unref()}),retained:()=>{},timeoutMs:3000});
   `;
   const child=spawn('bun',['--no-env-file','-e',script],{cwd:process.cwd(),stdio:['ignore','pipe','pipe']});
   let stderr='';child.stderr.setEncoding('utf8');child.stderr.on('data',chunk=>stderr+=chunk);
   await new Promise<void>((resolve,reject)=>{child.stdout.once('data',()=>resolve());child.once('error',reject);child.once('exit',code=>reject(Error(`Premature exit ${code}: ${stderr}`)))});
   const exited=new Promise<{code:number|null;signal:string|null}>(resolve=>child.once('exit',(code,signal)=>resolve({code,signal})));
   child.kill('SIGTERM');
   expect(await exited).toEqual({code:0,signal:null});
   expect(readFileSync(result,'utf8')).toBe('done');
  } finally {rmSync(dir,{recursive:true,force:true})}
 },10000);
 it('handles SIGTERM as soon as the actual fixture advertises readiness',async()=>{
  const port=String(20000+Math.floor(Math.random()*30000));
  const child=spawn('bun',['--no-env-file','run','src/branch-workspace-qa.ts','--local-fixture'],{cwd:process.cwd(),env:{...process.env,BRANCH_QA_PORT:port},stdio:['ignore','pipe','pipe']});
  let output='',stderr='',directory='';
  child.stderr.setEncoding('utf8');child.stderr.on('data',chunk=>stderr+=chunk);
  const exited=new Promise<{code:number|null;signal:string|null}>(resolve=>child.once('exit',(code,signal)=>resolve({code,signal})));
  try {
   await new Promise<void>((resolve,reject)=>{
    child.on('error',reject);
    child.stdout.setEncoding('utf8');child.stdout.on('data',chunk=>{
     output+=chunk;
     directory=output.match(/QA fixture directory: ([^\r\n]+)/)?.[1] ?? directory;
     if(output.includes(`Isolated branch fixture listening on 127.0.0.1:${port}`)){child.kill('SIGTERM');resolve()}
    });
    void exited.then(({code})=>reject(Error(`Fixture exited before readiness (${code}): ${stderr}`)));
   });
   expect(await exited).toEqual({code:0,signal:null});
   expect(directory).toBeTruthy();
   expect(existsSync(directory)).toBe(false);
  } finally {if(child.exitCode===null && child.signalCode===null)child.kill('SIGKILL')}
 },20000);
});

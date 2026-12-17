import { describe, expect, it } from 'vitest';
import { Hono } from 'hono';
import { createProcessDrain } from './process-drain';

describe('process drain',()=>{
 it('stops admission and waits for admitted work and response stream completion',async()=>{
  const drain=createProcessDrain(),app=new Hono();app.use('*',drain.middleware);
  let finish!:()=>void;const wait=new Promise<void>(r=>{finish=r});
  app.get('/slow',async c=>{await wait;return c.text('done')});app.get('/health',c=>c.text('ok'));
  const response=app.request('/slow');await Promise.resolve();
  const leaveJob=drain.enter()!;drain.stop();expect(drain.enter()).toBeNull();
  expect((await app.request('/health')).status).toBe(503);
  expect(await drain.wait(5)).toBe(false);
  finish();const resolved=await response;
  expect(await drain.wait(5)).toBe(false);
  expect(await resolved.text()).toBe('done');expect(await drain.wait(5)).toBe(false);
  leaveJob();expect(await drain.wait(100)).toBe(true);
 });
 it('releases tracking on errors and response cancellation',async()=>{
  const drain=createProcessDrain(),app=new Hono();app.use('*',drain.middleware);
  app.get('/stream',c=>c.body(new ReadableStream({pull(){}})));
  const response=await app.request('/stream');drain.stop();expect(await drain.wait(5)).toBe(false);
  await response.body!.cancel();expect(await drain.wait(100)).toBe(true);
 });
 it('does not claim a timeout drained work',async()=>{
  const drain=createProcessDrain(),release=drain.enter()!;drain.stop();expect(await drain.wait(5)).toBe(false);release();release();expect(await drain.wait(50)).toBe(true);
 });
});

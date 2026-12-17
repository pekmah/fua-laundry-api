import { describe, expect, it, vi } from 'vitest';
import env from '@/env';
import { startNotificationWorker } from './message';

describe('notification worker shutdown',()=>{
 it('stops scheduling after an in-flight tick settles',async()=>{
  vi.useFakeTimers();const previous=env.OPENWA_BASE_URL;env.OPENWA_BASE_URL='https://example.invalid';
  try{
   let finish!:(v:boolean)=>void;const pending=new Promise<boolean>(resolve=>{finish=resolve});
   const dispatch=vi.fn(()=>pending);const stop=startNotificationWorker(dispatch);
   expect(dispatch).toHaveBeenCalledTimes(1);stop();finish(true);await Promise.resolve();await Promise.resolve();
   await vi.advanceTimersByTimeAsync(15000);expect(dispatch).toHaveBeenCalledTimes(1);
  }finally{env.OPENWA_BASE_URL=previous;vi.useRealTimers()}
 });
});

import { describe, expect, it } from 'vitest';
import { Hono } from 'hono';
import { spawnSync } from 'node:child_process';
import { cutoverMaintenance } from './cutover-maintenance';

describe('cutover maintenance', () => {
  it('allows only exact health reads when enabled and leaves normal mode alone', async () => {
    for (const enabled of [true, false]) {
      const app = new Hono();
      app.use('*', cutoverMaintenance(enabled));
      app.all('*', c => c.text('handled'));
      for (const [method, path, allow] of [['GET','/health',true],['HEAD','/health',true],['POST','/health',false],['GET','/health/other',false],['GET','/orders',false],['POST','/orders',false],['OPTIONS','/orders',false]] as const) {
        const response = await app.request(path, { method });
        expect(response.status).toBe(!enabled || allow ? 200 : 503);
        if (enabled && !allow) expect(response.headers.get('cache-control')).toBe('no-store');
      }
    }
  });
  it('blocks real app entry points and direct senders in a maintenance process', () => {
    const code = `
      import app from './src/app';
      import {dispatchPendingMessage,startNotificationWorker} from './src/lib/message';
      import {dispatchPrivateImage} from './src/routes/private-media/private-image-delivery';
      import {dispatchBranchImage,runBranchImageBatch} from './src/routes/branch-operations/branch-image-delivery';
      import {dispatchBranchNotification,createBranchOpenWASender} from './src/routes/branch-operations/branch-notifications';
      import {createOpenWAImageSender} from './src/routes/private-media/openwa-image-sender';
      const fail=()=>{throw Error('side effect')}; const store={get:fail}; const sender=fail;
      const health=await app.request('/health'); if(health.headers.get('X-Laundrio-Maintenance')!=='active')throw Error('health indicator');
      const statuses=await Promise.all([Promise.resolve(health.status),app.request('/health',{method:'POST'}).then(r=>r.status),app.request('/auth/login',{method:'POST'}).then(r=>r.status),app.request('/favicon.ico').then(r=>r.status)]);
      if(JSON.stringify(statuses)!==JSON.stringify([200,503,503,503]))throw Error('HTTP gate');
      if(await dispatchPendingMessage()!==false)throw Error('worker claim'); startNotificationWorker();
      if(await dispatchPrivateImage(1,store,sender)!=='not_sent'||await dispatchBranchImage(1,store,sender)!=='not_sent')throw Error('image claim');
      if((await dispatchBranchNotification(1,{send:sender})).state!=='not_sent'||(await runBranchImageBatch(store,sender)).length)throw Error('branch claim');
      if(await createOpenWAImageSender({baseURL:'https://example.invalid',sessionId:'x',apiKey:'x'},fail)({chatId:'x',base64:'x',mimetype:'image/png',caption:''},'x')!=='unknown')throw Error('image send');
      if(await createBranchOpenWASender({baseURL:'https://example.invalid',sessionId:'x',apiKey:'x'}).send({id:1,recipient:'x',text:'x'})!=='unknown')throw Error('text send');
    `;
    const result = spawnSync('bun', ['-e', code], { cwd: process.cwd(), env: { ...process.env, NODE_ENV: 'test', CUTOVER_MAINTENANCE_MODE: 'true' }, encoding: 'utf8', timeout: 20000 });
    expect(result.status, result.stderr).toBe(0);
  });
  it('rejects invalid configuration during startup', () => {
    const result = spawnSync('bun', ['-e', "import './src/env'"], { cwd: process.cwd(), env: { ...process.env, NODE_ENV: 'test', CUTOVER_MAINTENANCE_MODE: 'on' }, encoding: 'utf8', timeout: 20000 });
    expect(result.status).not.toBe(0);
  });
});

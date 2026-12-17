import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { sign } from 'hono/jwt';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
const fixture = vi.hoisted(async () => { const fs = await import('node:fs'); const os = await import('node:os'); const path = await import('node:path'); const url = await import('node:url'); const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fua-appt-')); process.env.DATABASE_URL = url.pathToFileURL(path.join(dir, 'test.db')).href; return { dir }; });
import app from '@/app';
import db from '@/db';
import env from '@/env';
let token: string, other: string;
beforeAll(async () => {
  execFileSync('node', ['./node_modules/tsx/dist/cli.mjs', 'src/db/migrate.ts'], { env: process.env });
  await db.$client.execute("INSERT INTO users(id,name,email,password) VALUES (301,'Owner','appt-owner@example.test','unused'),(302,'Other','appt-other@example.test','unused')");
  await db.$client.execute("INSERT INTO orders(id,owner_id,customer_name,customer_phone,total_amount,payment_amount,order_number,tracking_token,status) VALUES (301,301,'Customer','0700000000',100,100,'APPT-1','appt-test-token','created')");
  token = await sign({ id: 301, exp: Math.floor(Date.now()/1000)+3600 }, env.AUTH_SECRET); other = await sign({ id: 302, exp: Math.floor(Date.now()/1000)+3600 }, env.AUTH_SECRET);
});
afterAll(async () => { db.$client.close(); rmSync((await fixture).dir, { recursive: true, force: true }); });
it('scopes appointments, deduplicates retries and leaves order status unchanged', async () => {
  const body = { orderNumber:'APPT-1', kind:'delivery', scheduledAt:'2026-12-20T10:00:00+03:00', address:'Nairobi' };
  const req = (bearer: string, path: string, method = 'GET', data?: unknown) => app.request(path, { method, headers: { Authorization:`Bearer ${bearer}`, 'Content-Type':'application/json', 'Idempotency-Key':'appointment-test-key-123' }, ...(data ? { body:JSON.stringify(data) } : {}) });
  expect((await req(other, '/appointments', 'POST', body)).status).toBe(404);
  const first = await req(token, '/appointments', 'POST', body); expect(first.status).toBe(200); const { id } = await first.json();
  expect((await (await req(token, '/appointments', 'POST', body)).json()).id).toBe(id);
  expect((await req(token, '/appointments', 'POST', { ...body, address:'Elsewhere' })).status).toBe(409);
  expect(await (await req(other, '/appointments')).json()).toEqual([]);
  expect((await req(other, `/appointments/${id}`, 'PATCH', { status:'completed' })).status).toBe(404);
  expect((await (await req(token, '/appointments/resolve', 'POST', { key:'appointment-test-key-123' })).json()).state).toBe('committed');
  const fenced = await req(token, '/appointments/resolve', 'POST', { key:'appointment-fenced-key-123' }); expect((await fenced.json()).state).toBe('not_committed');
  const delayed = await app.request('/appointments', { method:'POST', headers:{ Authorization:`Bearer ${token}`, 'Content-Type':'application/json', 'Idempotency-Key':'appointment-fenced-key-123' }, body:JSON.stringify(body) }); expect(delayed.status).toBe(409);
  const stored = await db.$client.execute('SELECT scheduled_at FROM appointments WHERE id=1'); expect(Number(stored.rows[0].scheduled_at)).toBe(Date.parse(body.scheduledAt)/1000);
  expect((await req(token, `/appointments/${id}`, 'PATCH', { status:'completed' })).status).toBe(200);
  expect((await req(token, `/appointments/${id}`, 'PATCH', { status:'cancelled' })).status).toBe(409);
  const row = await db.$client.execute('SELECT status FROM orders WHERE id=301'); expect(row.rows[0].status).toBe('created');
});

it('refuses tenancy mapping when legacy appointments would be hidden', async () => {
  await db.$client.execute("INSERT INTO organisations(id,name,created_at) VALUES (301,'Fixture',1)");
  await db.$client.execute("INSERT INTO branches(id,organisation_id,name,created_at) VALUES (301,301,'Main',1)");
  await db.$client.execute("INSERT INTO branch_memberships(branch_id,user_id,role,created_at) VALUES (301,301,'owner',1)");
  const mapping = join((await fixture).dir, 'mapping.json');
  writeFileSync(mapping, JSON.stringify({ actorLabel:'Fixture', assignments:[{userId:301,branchId:301}] }));
  const result = spawnSync('node', ['./node_modules/tsx/dist/cli.mjs', 'src/db/tenancy-backfill.ts', mapping], { env:process.env, encoding:'utf8' });
  expect(result.status).not.toBe(0); expect(result.stderr).toContain('Legacy appointments require explicit branch reconciliation');
  const original = await db.$client.execute('SELECT branch_id FROM orders WHERE id=301'); expect(original.rows[0].branch_id).toBeNull();
});

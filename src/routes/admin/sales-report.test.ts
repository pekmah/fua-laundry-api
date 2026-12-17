import { execSync } from 'node:child_process';
import { rmSync } from 'node:fs';
import { sign } from 'hono/jwt';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';

const fixture = await vi.hoisted(async () => {
  const { mkdtempSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { pathToFileURL } = await import('node:url');
  const dir = mkdtempSync(join(tmpdir(), 'laundrio-sales-report-'));
  const previous = process.env.DATABASE_URL;
  const url = pathToFileURL(join(dir, 'fixture.db')).href;
  process.env.DATABASE_URL = url;
  return { dir, previous, url };
});
import app from '@/app';
import db from '@/db';
import env from '@/env';
import { users } from '@/db/schema/auth';
import { order, payment } from '@/db/schema/order';
import { organisations, branches } from '@/db/schema/tenancy';

let admin: string;
beforeAll(async () => {
  if (process.env.DATABASE_URL !== fixture.url) throw Error('Unsafe fixture');
  execSync('bun run src/db/migrate.ts', { stdio: 'ignore' });
  await db.insert(users).values({ id: 1, name: 'Admin', email: 'sales@example.test', password: 'unused', role: 'admin' });
  await db.insert(organisations).values({ id: 1, name: 'Fixture' });
  await db.insert(branches).values({ id: 1, organisationId: 1, name: 'Branch' });
  const rows = await db.insert(order).values([
    { ownerId: 1, customerName: 'Older', customerPhone: '0700000000', totalAmount: 100, paymentAmount: 100, orderNumber: 'SALES-OLD', createdAt: new Date('2026-10-01T12:00:00Z') },
    { ownerId: 1, customerName: 'Current', customerPhone: '0700000000', totalAmount: 200, paymentAmount: 180, orderNumber: 'SALES-CURRENT', createdAt: new Date('2026-11-10T12:00:00Z') },
    { branchId: 1, customerName: 'Branch', customerPhone: '0700000000', totalAmount: 300, paymentAmount: 300, orderNumber: 'SALES-BRANCH', createdAt: new Date('2026-11-10T12:00:00Z') },
  ]).returning();
  await db.insert(payment).values([
    { orderId: rows[0].id, paymentMethod: 'cash', amount: 30, createdAt: new Date('2026-11-10T12:00:00Z') },
    { orderId: rows[1].id, paymentMethod: 'cash', amount: 40, createdAt: new Date('2026-11-11T12:00:00Z') },
    { orderId: rows[2].id, paymentMethod: 'cash', amount: 80, createdAt: new Date('2026-11-10T12:00:00Z') },
  ]);
  admin = await sign({ id: 1, version: 0, exp: Math.floor(Date.now() / 1000) + 600 }, env.AUTH_SECRET);
});
afterAll(() => { db.$client.close(); rmSync(fixture.dir, { recursive: true, force: true }); if (fixture.previous === undefined) delete process.env.DATABASE_URL; else process.env.DATABASE_URL = fixture.previous; });

it('separates order-date totals from payment-date receipts and excludes branches', async () => {
  const result = await app.request('/admin/report?from=2026-11-10&to=2026-11-10', { headers: { Authorization: `Bearer ${admin}` } });
  expect(result.status).toBe(200);
  expect(await result.json()).toMatchObject({ count: 1, orderValue: 200, payable: 180, paid: 40, balance: 140, receivedInPeriod: 30 });
});

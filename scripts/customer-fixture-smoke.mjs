// Run only against the disposable loopback fixture: node scripts/customer-fixture-smoke.mjs
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
const base = 'http://127.0.0.1:18993';
async function request(path, token, method = 'GET', body, key) {
 const response = await fetch(base + path, { method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', ...(key ? { 'idempotency-key': key } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
 const text = await response.text(); let result; try { result = JSON.parse(text); } catch { result = text; } return { status: response.status, body: result };
}
async function login(email) { const r = await request('/auth/login', '', 'POST', { email, password: 'DemoPass123!' }); assert.equal(r.status, 200); return r.body.token; }
const owner = await login('owner@laundrio.test'), processor = await login('processor@laundrio.test');
const key = randomUUID(), a = await request('/branches/1/customers', owner, 'POST', { name: 'Synthetic customer', phone: '0700000000' }, key);
assert.equal(a.status, 201); const repeat = await request('/branches/1/customers', owner, 'POST', { name: 'Synthetic customer', phone: '0700000000' }, key); assert.equal(repeat.body.id, a.body.id);
const duplicate = await request('/branches/1/customers', owner, 'POST', { name: 'Synthetic duplicate', phone: '0700000000' }, randomUUID()); assert.equal(duplicate.status, 201);
const previous = await request('/branches/1/orders/1/customer-record', owner); const link = await request('/branches/1/orders/1/customer-record', owner, 'PUT', { customerId: a.body.id, expectedCustomerId: previous.body.customerId }, randomUUID()); assert.equal(link.status, 200);
const stale = await request('/branches/1/orders/1/customer-record', owner, 'PUT', { customerId: duplicate.body.id, expectedCustomerId: previous.body.customerId }, randomUUID()); assert.equal(stale.status, 409);
const edit = await request(`/branches/1/customers/${a.body.id}`, owner, 'PATCH', { name: 'Edited synthetic', phone: '0700000000', expectedName: a.body.name, expectedPhone: a.body.phone }); assert.equal(edit.status, 200);
const conflict = await request(`/branches/1/customers/${a.body.id}`, owner, 'PATCH', { name: 'Stale edit', phone: '0700000000', expectedName: a.body.name, expectedPhone: a.body.phone }); assert.equal(conflict.status, 409);
assert.equal((await request('/branches/1/customers', processor)).status, 404); assert.equal((await request('/branches/2/orders/1/customer-record', owner)).status, 404);
const abandoned = randomUUID(), resolved = await request('/branches/1/customer-record-operations/resolve', owner, 'POST', { kind: 'create', key: abandoned }); assert.equal(resolved.body.state, 'not_committed'); assert.equal((await request('/branches/1/customers', owner, 'POST', { name: 'Late synthetic', phone: '0700000000' }, abandoned)).status, 409);
console.log('Customer fixture smoke passed: replay, duplicate, linking, concurrency, isolation and fencing.');

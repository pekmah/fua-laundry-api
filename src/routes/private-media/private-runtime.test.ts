import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';
import { mountPrivateMedia } from './private-runtime';

const store = { get: async () => null, putNew: async () => {}, delete: async () => {} };
function app(enabled: boolean) {
 const a = new Hono();
 a.use('*', async (c, next) => { if (c.req.header('Authorization') !== 'test') return c.text('Unauthorized', 401); await next(); });
 mountPrivateMedia(a, enabled, store);
 return a;
}
describe('private media runtime gate', () => {
 it('does not expose capability when disabled', async () => {
  expect((await app(false).request('/private-media/capability', { headers: { Authorization: 'test' } })).status).toBe(404);
 });
 it('requires authentication when enabled and exposes capability to signed-in clients', async () => {
  expect((await app(true).request('/private-media/capability')).status).toBe(401);
  const response = await app(true).request('/private-media/capability', { headers: { Authorization: 'test' } });
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ privateMediaPilotAvailable: true });
 });
 it('fails closed if enabled without storage', () => {
  expect(() => mountPrivateMedia(new Hono(), true)).toThrow();
 });
});

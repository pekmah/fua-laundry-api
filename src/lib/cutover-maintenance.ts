import type { MiddlewareHandler } from 'hono';
import env from '@/env';

// Captured at process startup. This is not a distributed fence or a drain.
export const cutoverMaintenanceEnabled = env.CUTOVER_MAINTENANCE_MODE === 'true';

export function cutoverMaintenance(enabled: boolean): MiddlewareHandler {
  return async (c, next) => {
    if (enabled && !(c.req.path === '/health' && (c.req.method === 'GET' || c.req.method === 'HEAD'))) {
      return c.json({ error: 'Service temporarily unavailable' }, 503, { 'Retry-After': '60', 'Cache-Control': 'no-store' });
    }
    if (enabled) {
      // Liveness only. Upstream routing must explicitly respect this header.
      c.header('X-Laundrio-Maintenance', 'active');
      c.header('Cache-Control', 'no-store');
    }
    await next();
  };
}

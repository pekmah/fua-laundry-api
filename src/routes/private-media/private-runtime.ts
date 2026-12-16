import type { Hono } from 'hono';
import { createPrivateUploadRouter, type PrivateUploadStore } from './private-upload';
import { createPrivateMediaRouter } from './private-media';
import { createAdminPrivateMediaRouter } from './admin-private-media';

// Caller installs authentication first; feature is default-off.
export function mountPrivateMedia(app: Hono<any>, enabled: boolean, store?: PrivateUploadStore) {
 if (!enabled) return;
 if (!store) throw new Error('Private media storage is unavailable.');
 app.use('*', async (c, next) => { c.set('privateMediaPilotAvailable' as never, true as never); await next(); });
 app.route('/', createPrivateUploadRouter(store));
 app.route('/', createPrivateMediaRouter(store));
 app.route('/', createAdminPrivateMediaRouter(store));
}

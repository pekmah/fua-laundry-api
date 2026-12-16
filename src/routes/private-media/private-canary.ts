import { createHash } from 'node:crypto';
import type { PrivateObjectStore } from './private-media';

export async function verifyPrivateCanary(store: PrivateObjectStore, key: string, bytes: number, sha256: string) {
 try {
  const value = await store.get(key, bytes);
  if (!value || value.byteLength !== bytes || createHash('sha256').update(value).digest('hex') !== sha256) throw new Error();
 } catch { throw new Error('Private media startup verification failed.'); }
}

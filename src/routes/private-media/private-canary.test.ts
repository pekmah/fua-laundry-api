import { createHash } from 'node:crypto';
import { expect, it } from 'vitest';
import { verifyPrivateCanary } from './private-canary';
const bytes = Buffer.from('canary');
const digest = createHash('sha256').update(bytes).digest('hex');
it('accepts only exact bytes and hides provider errors', async () => {
 await expect(verifyPrivateCanary({get:async()=>bytes}, 'key', bytes.length, digest)).resolves.toBeUndefined();
 await expect(verifyPrivateCanary({get:async()=>Buffer.from('CANARY')}, 'key', bytes.length, digest)).rejects.toThrow('Private media startup verification failed.');
 await expect(verifyPrivateCanary({get:async()=>{throw new Error('secret provider error')}}, 'key', bytes.length, digest)).rejects.toThrow('Private media startup verification failed.');
});

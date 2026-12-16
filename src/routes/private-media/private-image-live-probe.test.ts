import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { claimAttempt, oneAttempt, verifyPayload } from '../../../scripts/private_image_live_probe';

it('allows a single sender invocation even after an uncertain outcome',async()=>{
 const sender=vi.fn(async()=>{throw Error('synthetic timeout')});const guard=oneAttempt(sender);
 await expect(guard('synthetic')).rejects.toThrow('synthetic timeout');
 await expect(guard('synthetic')).rejects.toThrow('Attempt already used');expect(sender).toHaveBeenCalledTimes(1);
});
it('checks destination, media type and image bytes before any send',()=>{
 const bytes=Buffer.from('synthetic');const payload={chatId:'254700000000@c.us',mimetype:'image/png',base64:bytes.toString('base64')};
 expect(()=>verifyPayload(payload,'254700000000',bytes)).not.toThrow();
 expect(()=>verifyPayload({...payload,chatId:'254711111111@c.us'},'254700000000',bytes)).toThrow();
 expect(()=>verifyPayload({...payload,mimetype:'image/jpeg'},'254700000000',bytes)).toThrow();
 expect(()=>verifyPayload({...payload,base64:Buffer.from('different').toString('base64')},'254700000000',bytes)).toThrow();
});
it('keeps an exclusive durable run marker and rejects reuse',async()=>{
 const dir=await mkdtemp(join(tmpdir(),'laundrio-probe-test-'));try{await claimAttempt(dir);await expect(claimAttempt(dir)).rejects.toThrow()}finally{await rm(dir,{recursive:true,force:true})}
});

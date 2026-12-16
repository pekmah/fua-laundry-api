import {it,expect,vi} from 'vitest';
import {createOpenWAImageSender} from './openwa-image-sender';
const body={chatId:'254700000000@c.us',base64:'YQ==',mimetype:'image/png',caption:'Synthetic'};const cfg={baseURL:'https://provider.invalid',sessionId:'test',apiKey:'test'};
it('sends bounded credentials only without redirect and records provider ID',async()=>{const fetcher=vi.fn(async(_url:any,opts:any)=>{expect(opts.redirect).toBe('error');return new Response(JSON.stringify({messageId:'abc'}),{status:201})});expect(await createOpenWAImageSender(cfg,fetcher as any)(body,'key')).toEqual({status:'accepted',messageId:'abc'})});
it('treats missing, malformed, or redirected acknowledgement as unknown',async()=>{for(const response of [new Response('{}',{status:200}),new Response('<html>',{status:200}),new Response('',{status:302})])expect(await createOpenWAImageSender(cfg,vi.fn(async()=>response) as any)(body,'key')).toBe('unknown')});
it('rejects unsafe provider configuration',()=>{expect(()=>createOpenWAImageSender({...cfg,baseURL:'http://external.invalid'})).toThrow();expect(()=>createOpenWAImageSender({...cfg,baseURL:'https://name:password@provider.invalid'})).toThrow()});

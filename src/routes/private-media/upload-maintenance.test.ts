import { execSync } from 'node:child_process';
import { rmSync } from 'node:fs';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import db from '@/db';
import { users } from '@/db/schema/auth';
import { privateUploads } from '@/db/schema/private-upload';
import { previewUploadMaintenance,retireOneUpload,withVerifiedDeletion } from './upload-maintenance';

const fixture=await vi.hoisted(async()=>{const {mkdtempSync}=await import('node:fs');const {tmpdir}=await import('node:os');const {join}=await import('node:path');const {pathToFileURL}=await import('node:url');const dir=mkdtempSync(join(tmpdir(),'upload-maintenance-'));const previous=process.env.DATABASE_URL;const url=pathToFileURL(join(dir,'db.sqlite')).href;process.env.DATABASE_URL=url;return {dir,previous,url}});
const old=new Date(Date.now()-25*3600000), fresh=new Date();
const ids=['a','b','c','d'].map(x=>x.repeat(64));
beforeAll(async()=>{
 if(process.env.DATABASE_URL!==fixture.url)throw Error('Unsafe fixture');
 execSync('bun run src/db/migrate.ts',{stdio:'ignore'});
 await db.insert(users).values({id:1,name:'Test',email:'maintenance@example.test',password:'unused'});
 await db.insert(privateUploads).values(ids.map((id,i)=>({id,actorId:1,branchId:null,targetUnitId:null,purpose:'order' as const,requestHash:'f'.repeat(64),objectKey:`private-uploads/${'a'.repeat(32)}/${id}`,contentType:'image/png',sizeBytes:10,sha256:'f'.repeat(64),state:(['ready','pending','deleting','ready'] as const)[i],createdAt:i===3?fresh:old})));
});
afterAll(()=>{db.$client.close();rmSync(fixture.dir,{recursive:true,force:true});if(fixture.previous===undefined)delete process.env.DATABASE_URL;else process.env.DATABASE_URL=fixture.previous});
it('previews only expired ready records without exposing keys or changing state',async()=>{
 const preview=await previewUploadMaintenance();
 expect(preview.candidates.map(x=>x.id)).toEqual([ids[0]]);
 expect(JSON.stringify(preview)).not.toContain('private-uploads/');
 expect((await db.select().from(privateUploads).where(eq(privateUploads.id,ids[0])))[0].state).toBe('ready');
});
it('retires only an explicitly selected eligible record and verifies absence',async()=>{
 let deletes=0;const base={putNew:async()=>{},get:async()=>null,delete:async()=>{deletes++}};
 const confirmed=withVerifiedDeletion(base,async()=>{throw {$metadata:{httpStatusCode:404}}});
 expect(await retireOneUpload(confirmed,ids[1])).toBe('not_eligible');
 expect(await retireOneUpload(confirmed,ids[2])).toBe('not_eligible');
 expect(await retireOneUpload(confirmed,ids[3])).toBe('not_eligible');
 expect(await retireOneUpload(confirmed,ids[0])).toBe('deleted');
 expect(await retireOneUpload(confirmed,ids[0])).toBe('not_eligible');
 expect(deletes).toBe(1);
 await expect(retireOneUpload(confirmed,'bad')).rejects.toThrow();
});
it('quarantines an unconfirmed deletion without automatically retrying',async()=>{
 const id='e'.repeat(64);await db.insert(privateUploads).values({id,actorId:1,purpose:'order',requestHash:'f'.repeat(64),objectKey:`private-uploads/${'b'.repeat(32)}/${id}`,contentType:'image/png',sizeBytes:10,sha256:'f'.repeat(64),state:'ready',createdAt:old});
 let deletes=0;const store=withVerifiedDeletion({putNew:async()=>{},get:async()=>null,delete:async()=>{deletes++}},async()=>{throw {$metadata:{httpStatusCode:503}}});
 expect(await retireOneUpload(store,id)).toBe('unconfirmed');
 expect((await db.select().from(privateUploads).where(eq(privateUploads.id,id)))[0].state).toBe('deleting');
 expect(await retireOneUpload(store,id)).toBe('not_eligible');expect(deletes).toBe(1);
});

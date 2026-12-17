import { and, asc, eq, lt, notExists, sql } from 'drizzle-orm';
import db from '@/db';
import { privateMedia } from '@/db/schema/private-media';
import { privateUploads } from '@/db/schema/private-upload';
import { retireExpiredReadyUpload, type PrivateUploadStore } from './private-upload';

// Read-only, bounded operator preview. Object keys are intentionally omitted.
export async function previewUploadMaintenance(now = new Date()) {
 const cutoff = new Date(now.getTime() - 24 * 60 * 60 * 1000);
 const counts = await db.select({state:privateUploads.state,count:sql<number>`count(*)`}).from(privateUploads).groupBy(privateUploads.state);
 const candidates = await db.select({id:privateUploads.id,createdAt:privateUploads.createdAt,sizeBytes:privateUploads.sizeBytes}).from(privateUploads).where(and(eq(privateUploads.state,'ready'),lt(privateUploads.createdAt,cutoff),notExists(db.select({id:privateMedia.id}).from(privateMedia).where(eq(privateMedia.objectKey,privateUploads.objectKey))))).orderBy(asc(privateUploads.createdAt)).limit(100);
 return {counts,candidates,limit:100};
}

// Exactly one explicit, opaque upload ID. The primitive rechecks expiration,
// state and references atomically; uncertain writes/deletes never retry here.
export async function retireOneUpload(store:PrivateUploadStore,id:string) {
 if(!/^[a-f0-9]{64}$/.test(id)) throw new Error('Expected a 64-character upload ID from the preview.');
 return retireExpiredReadyUpload(store,id);
}

// Deletion is confirmed only after a separate provider HEAD reports absence.
// Any other result remains unconfirmed and the row stays quarantined.
export function withVerifiedDeletion(store:PrivateUploadStore,head:(key:string)=>Promise<unknown>):PrivateUploadStore {
 return {...store,delete:async(key)=>{
  await store.delete(key);
  try { await head(key); } catch(error:any) {
   if(error?.$metadata?.httpStatusCode===404)return;
   throw Error('Deletion could not be confirmed.');
  }
  throw Error('Deletion could not be confirmed.');
 }};
}

// Explicit operator command; not mounted by the server and never scheduled.
import db from '@/db';
import env from '@/env';
import { createR2Store, createR2UploadStore } from '@/routes/private-media/r2-store';
import { verifyPrivateCanary } from '@/routes/private-media/private-canary';
import { previewUploadMaintenance, retireOneUpload, withVerifiedDeletion } from '@/routes/private-media/upload-maintenance';
import { HeadObjectCommand, S3Client } from '@aws-sdk/client-s3';

async function main() {
 const args=process.argv.slice(2);
 if(args.length===1 && args[0]==='--preview') {
  console.log(JSON.stringify(await previewUploadMaintenance(),null,2));
  return;
 }
 if(args.length!==2 || args[0]!=='--retire' || !/^[a-f0-9]{64}$/.test(args[1])) throw Error('Use --preview or --retire <upload-id>.');
 if(env.PRIVATE_MEDIA_ENABLED!=='true' || !env.R2_ACCOUNT_ID || !env.R2_BUCKET || !env.R2_ACCESS_KEY_ID || !env.R2_SECRET_ACCESS_KEY || !env.R2_CANARY_KEY || !env.R2_CANARY_BYTES || !env.R2_CANARY_SHA256) throw Error('Private media and its canary must be configured.');
 const config={accountId:env.R2_ACCOUNT_ID,bucket:env.R2_BUCKET,accessKeyId:env.R2_ACCESS_KEY_ID,secretAccessKey:env.R2_SECRET_ACCESS_KEY};
 await verifyPrivateCanary(createR2Store(config),env.R2_CANARY_KEY,env.R2_CANARY_BYTES,env.R2_CANARY_SHA256);
 const client=new S3Client({region:'auto',endpoint:`https://${config.accountId}.r2.cloudflarestorage.com`,forcePathStyle:true,followRegionRedirects:false,credentials:{accessKeyId:config.accessKeyId,secretAccessKey:config.secretAccessKey},maxAttempts:1});
 let result;
 try {result=await retireOneUpload(withVerifiedDeletion(createR2UploadStore(config),key=>client.send(new HeadObjectCommand({Bucket:config.bucket,Key:key}),{abortSignal:AbortSignal.timeout(30000)})),args[1]);}
 finally {client.destroy()}
 console.log(`Retirement: ${result}`);
 if(result!=='deleted') process.exitCode=1;
}
try { await main(); } catch { console.error('Upload maintenance failed; check configuration and review the record before any retry.'); process.exitCode=1; } finally { db.$client.close(); }

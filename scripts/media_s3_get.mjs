// Internal helper: one bounded private R2 GET, no output or provider diagnostics.
import { S3Client, GetObjectCommand } from '@aws-sdk/client-s3';
import { NodeHttpHandler } from '@smithy/node-http-handler';
import { Agent } from 'node:https';
import { open } from 'node:fs/promises';
import { validPrivateMediaKey } from './media_s3_key.mjs';

try {
  const [key, target, rawSize] = process.argv.slice(2);
  const size = Number(rawSize);
  const { R2_ACCOUNT_ID, R2_BUCKET, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY } = process.env;
  if (!/^[a-f0-9]{32}$/.test(R2_ACCOUNT_ID ?? '') || R2_BUCKET !== 'laundrio-private-media' ||
      !/^[a-fA-F0-9]{32}$/.test(R2_ACCESS_KEY_ID ?? '') || !/^[a-fA-F0-9]{64}$/.test(R2_SECRET_ACCESS_KEY ?? '') ||
      !validPrivateMediaKey(key) || !Number.isSafeInteger(size) || size < 1 || size > 20 * 1024 * 1024) throw Error();
  const client = new S3Client({region:'auto',endpoint:`https://${R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,forcePathStyle:true,followRegionRedirects:false,maxAttempts:1,
    credentials:{accessKeyId:R2_ACCESS_KEY_ID,secretAccessKey:R2_SECRET_ACCESS_KEY},
    requestHandler:new NodeHttpHandler({httpsAgent:new Agent({family:4}),connectionTimeout:10000,requestTimeout:30000,throwOnRequestTimeout:true})});
  const result = await client.send(new GetObjectCommand({Bucket:R2_BUCKET,Key:key}), {abortSignal:AbortSignal.timeout(30000)});
  if (!result.Body || (result.ContentLength !== undefined && result.ContentLength !== size)) throw Error();
  const file = await open(target,'wx',0o600);
  try {
    let received = 0;
    for await (const chunk of result.Body) {
      received += chunk.byteLength;
      if (received > size || chunk.byteLength === 0) throw Error();
      await file.writeFile(chunk);
    }
    if (received !== size) throw Error();
    await file.sync();
  } finally { await file.close(); }
  client.destroy();
} catch { process.exitCode = 1; }

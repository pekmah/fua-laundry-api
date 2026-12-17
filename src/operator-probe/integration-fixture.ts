// Disposable test server only. It can listen on loopback and use a temp DB only.
import {realpathSync} from 'node:fs';import {tmpdir} from 'node:os';import {fileURLToPath} from 'node:url';
import {Hono} from 'hono';import {S3Client} from '@aws-sdk/client-s3';
import db from '@/db';import env from '@/env';import {users} from '@/db/schema/auth';import {order} from '@/db/schema/order';import {authMiddleware} from '@/middlewares/auth';import {createPrivateUploadRouter} from '@/routes/private-media/private-upload';import {createR2UploadStore} from '@/routes/private-media/r2-store';
if(env.NODE_ENV!=='test'||!realpathSync(fileURLToPath(env.DATABASE_URL)).startsWith(realpathSync(tmpdir())+'/laundrio-probe-test-')||env.AUTH_SECRET!=='probe-fixture-secret-0000000000000000000')throw Error('Unsafe integration fixture');
await db.insert(users).values({id:1,name:'Fixture',email:'owner@example.test',password:'unused'});
await db.insert(order).values({ownerId:1,customerName:'Fixture',customerPhone:'254700000000',totalAmount:0,paymentAmount:0,orderNumber:'FUA285369',status:'created'});
declare const Bun:{serve:(options:{hostname:string;port:number;fetch:(request:Request)=>Response|Promise<Response>})=>{port:number}};
const items=new Map<string,Uint8Array>();
const s3=Bun.serve({hostname:'127.0.0.1',port:0,async fetch(req){const u=new URL(req.url);const key=u.pathname;if(req.method==='GET'&&key==='/_test/count')return Response.json({count:items.size});if(req.method==='PUT'){if(items.has(key))return new Response('',{status:412});items.set(key,new Uint8Array(await req.arrayBuffer()));return new Response('',{headers:{ETag:'"test"'}})}if(req.method==='DELETE'){items.delete(key);return new Response(null,{status:204})}const b=items.get(key);if(!b)return new Response('<Error><Code>NoSuchKey</Code></Error>',{status:404,headers:{'Content-Type':'application/xml'}});return new Response(req.method==='HEAD'?null:b as unknown as BodyInit,{headers:{'Content-Length':String(b.length),'Content-Type':'image/png',ETag:'"test"'}})}});
const s3url=`http://127.0.0.1:${s3.port}`;const client=new S3Client({region:'auto',endpoint:s3url,forcePathStyle:true,maxAttempts:1,credentials:{accessKeyId:'b'.repeat(32),secretAccessKey:'c'.repeat(64)}});
const store=createR2UploadStore({accountId:'a'.repeat(32),bucket:'laundrio-private-media',accessKeyId:'b'.repeat(32),secretAccessKey:'c'.repeat(64)},client as never,client as never);
const app=new Hono();app.use('*',authMiddleware);app.route('/',createPrivateUploadRouter(store));
const api=Bun.serve({hostname:'127.0.0.1',port:0,fetch:app.fetch});
console.log(JSON.stringify({api:`http://127.0.0.1:${api.port}`,r2:s3url}));

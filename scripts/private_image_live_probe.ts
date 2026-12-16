/** One-shot synthetic probe. Never run without explicit recipient authorization. */
import { createHash, randomBytes } from 'node:crypto';
import { mkdir, open, lstat, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { constants } from 'node:fs';
import { setDefaultResultOrder } from 'node:dns';
import { dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
async function privateFile(path:string) {
 const actual=await realpath(path);if(actual===root||actual.startsWith(root+sep))throw Error();
 const fd=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW);try{const st=await fd.stat();if(!st.isFile()||st.nlink!==1||st.uid!==process.getuid?.()||(st.mode&0o077)||st.size>16384)throw Error();return await fd.readFile('utf8')}finally{await fd.close()}
}
function parse(raw:string) {
 const result:Record<string,string>={};
 for (const line of raw.split(/\r?\n/)) {const s=line.trim();if(!s||s.startsWith('#'))continue;const i=s.indexOf('=');if(i<1)throw Error();const k=s.slice(0,i),v0=s.slice(i+1).trim();if(!['R2_ACCESS_KEY_ID','R2_SECRET_ACCESS_KEY','OPENWA_SESSION_ID','OPENWA_API_KEY'].includes(k))continue;if(k in result)throw Error();const v=(v0.length>=2&&['"',"'"].includes(v0[0])&&v0.at(-1)===v0[0])?v0.slice(1,-1):v0;if(!v||/[\r\n]/.test(v))throw Error();result[k]=v;}
 if(!/^[a-fA-F0-9]{32}$/.test(result.R2_ACCESS_KEY_ID??'')||!/^[a-fA-F0-9]{64}$/.test(result.R2_SECRET_ACCESS_KEY??'')||!result.OPENWA_SESSION_ID||!result.OPENWA_API_KEY)throw Error();return result;
}

export function oneAttempt<T>(send:(body:T)=>Promise<any>) {let called=false;return async(body:T)=>{if(called)throw Error('Attempt already used');called=true;return send(body)}};
export function verifyPayload(body:{chatId:string;mimetype:string;base64:string},recipient:string,expected:Uint8Array) {
 if(body.chatId!==`${recipient}@c.us`||body.mimetype!=='image/png'||createHash('sha256').update(Buffer.from(body.base64,'base64')).digest('hex')!==createHash('sha256').update(expected).digest('hex'))throw Error();
}
const RUN_NAME='synthetic-whatsapp-20261217';
const MARKER_PARENT='/run/laundrio-probe';
async function syncDir(path:string) {const fd=await open(path,constants.O_RDONLY);try{await fd.sync()}finally{await fd.close()}}
async function durableFile(path:string,contents:string) {const fd=await open(path,constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL|constants.O_NOFOLLOW,0o600);try{await fd.writeFile(contents);await fd.sync()}finally{await fd.close()}await syncDir(dirname(path))}
export async function claimAttempt(parent:string) {
 const marker=join(parent,RUN_NAME);await mkdir(marker,{mode:0o700});await syncDir(parent);return marker;
}

async function main() {
 const [credentialFile,recipientFile]=process.argv.slice(2);
 if(!isAbsolute(credentialFile??'')||!isAbsolute(recipientFile??''))throw Error();
 const parent=await realpath(MARKER_PARENT), parentInfo=await lstat(parent);
 if(parent!==MARKER_PARENT)throw Error();
 if(!parentInfo.isDirectory()||parentInfo.uid!==process.getuid?.()||(parentInfo.mode&0o077)||parent===root||parent.startsWith(root+sep))throw Error();
 const creds=parse(await privateFile(credentialFile));const recipient=(await privateFile(recipientFile)).trim();if(!/^254\d{9}$/.test(recipient))throw Error();
 const marker=await claimAttempt(parent); // Durable, exclusive: never rerun this run name.
 let db:any,store:any,key:string|undefined,uploaded=false, outcome='not_sent';
 try {
  const work=join(marker,'work');await mkdir(work,{mode:0o700});await mkdir(join(work,'src','db'),{recursive:true,mode:0o700});await symlink(join(root,'src','db','baseline'),join(work,'src','db','baseline'));
  const file=join(work,'isolated.sqlite');await writeFile(file,'',{mode:0o600,flag:'wx'});
  process.chdir(work);setDefaultResultOrder('ipv4first');
  for(const name of Object.keys(process.env))delete process.env[name];
  Object.assign(process.env,{NODE_ENV:'production',LOG_LEVEL:'silent',AUTH_SECRET:randomBytes(32).toString('hex'),DATABASE_URL:pathToFileURL(file).href,PRIVATE_MEDIA_ENABLED:'false',PRIVATE_IMAGE_DELIVERY_ENABLED:'false'});
  const oldLog=console.log;try{console.log=()=>{};await import('../src/db/migrate')}finally{console.log=oldLog}
  db=(await import('../src/db')).default;
  const {users}=await import('../src/db/schema/auth');const {order,image,message}=await import('../src/db/schema/order');const {customerTracking}=await import('../src/db/schema/customer-tracking');const {privateMedia}=await import('../src/db/schema/private-media');
  const {createR2UploadStore}=await import('../src/routes/private-media/r2-store');const {createOpenWAImageSender}=await import('../src/routes/private-media/openwa-image-sender');const {dispatchPrivateImage}=await import('../src/routes/private-media/private-image-delivery');
  const png=await (await import('sharp')).default({create:{width:240,height:120,channels:3,background:'#eef4ff'}}).png().toBuffer();
  key=`private-uploads/${randomBytes(16).toString('hex')}/${randomBytes(32).toString('hex')}`;
  await durableFile(join(marker,'object-key'),key+'\n');
  await durableFile(join(marker,'cleanup-required'),'R2 PUT attempted or pending; reconcile before cleanup.\n');
  store=createR2UploadStore({accountId:'0adb4bbf9f52b182fc4fb446bf3ae3c5',bucket:'laundrio-private-media',accessKeyId:creds.R2_ACCESS_KEY_ID,secretAccessKey:creds.R2_SECRET_ACCESS_KEY});
  await store.putNew(key,png,'image/png');uploaded=true;
  await db.insert(users).values({id:1,name:'Synthetic',email:'synthetic@example.invalid',password:'unused'});
  const [o]=await db.insert(order).values({ownerId:1,customerName:'Synthetic',customerPhone:recipient,totalAmount:0,paymentAmount:0,orderNumber:`TEST-${randomBytes(6).toString('hex')}`,status:'created'}).returning();
  await db.insert(customerTracking).values({orderId:o.id,notificationsEnabled:true});const [img]=await db.insert(image).values({orderId:o.id,url:'private://test',publicId:'test'}).returning();
  const mediaId=randomBytes(16).toString('hex');await db.insert(privateMedia).values({id:mediaId,imageId:img.id,objectKey:key,contentType:'image/png',sizeBytes:png.length,sha256:createHash('sha256').update(png).digest('hex')});
  const [msg]=await db.insert(message).values({orderId:o.id,recipient,templateName:'private_image',status:'pending',payload:JSON.stringify({kind:'private_image',mediaId,caption:'Laundrio synthetic image delivery test'})}).returning();
  const sender=createOpenWAImageSender({baseURL:'https://wa.cruizp.com',sessionId:creds.OPENWA_SESSION_ID,apiKey:creds.OPENWA_API_KEY});let calls=0;const uniqueKey=`laundrio-test-${randomBytes(16).toString('hex')}`;
  const guarded=oneAttempt(async(body:Parameters<typeof sender>[0])=>{verifyPayload(body,recipient,png);await durableFile(join(marker,'send-started'),'One provider attempt started. Do not retry.\n');calls++;return sender(body,uniqueKey)});
  outcome=await dispatchPrivateImage(msg.id,store,guarded);
  const {eq}=await import('drizzle-orm');const [saved]=await db.select().from(message).where(eq(message.id,msg.id));
  await durableFile(join(marker,'result.json'),JSON.stringify({outcome,attempts:calls,receiptSha256:saved.whatsappId?createHash('sha256').update(saved.whatsappId).digest('hex'):null}));
 } finally {
  try{if(db)db.$client.close()}catch{}
  if(uploaded&&store&&key){try{await store.delete(key);await rm(join(marker,'cleanup-required'));await syncDir(marker)}catch{}}
  await rm(join(marker,'work'),{recursive:true,force:true});
 }
 return outcome;
}
if(import.meta.main) main().then(result=>{process.stdout.write(JSON.stringify({outcome:result})+'\n')}).catch(()=>{process.stderr.write('Synthetic test stopped; inspect the private attempt marker before any further action.\n');process.exitCode=1});

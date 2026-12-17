import hashlib,json,subprocess,sys,time,uuid
IMAGE='laundrio:drain-verification-b20ebc8'
EXPECTED_IMAGE='sha256:2e25613e989c6ee5c6aa544a8bd221109be47bab4cca389e2dccb67ad5132648'
EXPECTED_ARTIFACT='bac512f01d014e703ab678a3c1b9fceea788aa849cf2abfe0742aba420eceb0f'
def run(*args,timeout=30,check=True):
 return subprocess.run(['docker',*args],text=True,stdout=subprocess.PIPE,stderr=subprocess.PIPE,timeout=timeout,check=check)
image=run('image','inspect',IMAGE,'--format','{{.Id}}').stdout.strip();assert image==EXPECTED_IMAGE
client='''import net from "node:net";const s=net.connect(9999,"127.0.0.1",()=>{s.write("POST /auth/login HTTP/1.1\\r\\nHost: localhost\\r\\nContent-Type: application/json\\r\\nContent-Length: 7\\r\\nConnection: close\\r\\n\\r\\n{\\\"a\\\":");console.log("partial-sent");setTimeout(()=>s.write("1}"),Number(process.argv[1]));});s.on("data",()=>{});s.on("end",()=>process.exit(0));s.on("error",()=>process.exit(2));setTimeout(()=>process.exit(3),12000);'''
results=[]
for label,timeout_ms,delay,expected in [('completion',4000,2000,0),('timeout',1000,5000,1)]:
 name='laundrio-drain-fixture-'+uuid.uuid4().hex[:12];client_process=None;container_id=None
 try:
  container_id=run('run','--detach','--pull=never','--name',name,'--network','none','--read-only','--tmpfs','/tmp:rw,nosuid,nodev,size=16m','--env','NODE_ENV=production','--env','PORT=9999','--env','LOG_LEVEL=silent','--env','DATABASE_URL=file:/tmp/fixture.db','--env','AUTH_SECRET=synthetic-fixture-not-real-1234567890','--env',f'SHUTDOWN_DRAIN_TIMEOUT_MS={timeout_ms}',image).stdout.strip()
  assert len(container_id)==64 and all(c in '0123456789abcdef' for c in container_id)
  name=container_id
  details=json.loads(run('inspect',name).stdout)[0];assert details['Image']==image and not any(m['Type'] in ('bind','volume') for m in details['Mounts']) and details['HostConfig']['NetworkMode']=='none'
  code='import {createHash} from "node:crypto";console.log(createHash("sha256").update(Buffer.from(await Bun.file("/app/dist/index.js").arrayBuffer())).digest("hex"))'
  artifact=run('exec',name,'bun','-e',code).stdout.strip();assert artifact==EXPECTED_ARTIFACT
  ready=False
  for _ in range(40):
   p=run('exec',name,'bun','-e','const r=await fetch("http://127.0.0.1:9999/health");process.exit(r.ok?0:1)',check=False)
   if p.returncode==0:ready=True;break
   time.sleep(.1)
  assert ready,'container health failed'
  client_process=subprocess.Popen(['docker','exec',name,'bun','-e',client,str(delay)],text=True,stdout=subprocess.PIPE,stderr=subprocess.PIPE)
  assert client_process.stdout.readline().strip()=='partial-sent';time.sleep(.3)
  run('kill','--signal','TERM',name);time.sleep(.3)
  still=run('inspect',name,'--format','{{.State.Running}}').stdout.strip()=='true'
  assert still,'exited before held socket completed'
  final=run('wait',name,timeout=15).stdout.strip();assert int(final)==expected,(label,final)
  client_process.communicate(timeout=8)
  results.append({'scenario':label,'held_socket_still_running':still,'exit_code':int(final),'artifact_sha256':artifact})
 finally:
  if client_process and client_process.poll() is None:client_process.kill();client_process.wait()
  if container_id:run('rm','-f',container_id,check=False)
assert run('image','inspect',IMAGE,'--format','{{.Id}}').stdout.strip()==image
print(json.dumps({'image_id':image,'scenarios':results,'network':'none','external_services':False,'production_data':False,'request_admission_independently_observed':False}))

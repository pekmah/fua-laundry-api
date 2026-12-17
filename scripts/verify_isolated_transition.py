"""Synthetic offline image transition/recovery rehearsal; never use production data."""
import hashlib,json,os,sqlite3,subprocess,tempfile,time,uuid
from pathlib import Path
OLD='sha256:a7832651fa1801f2dd2e1840ca046029d30dbec667ac974a15a0ee3b86e93213'
NEW='sha256:2e25613e989c6ee5c6aa544a8bd221109be47bab4cca389e2dccb67ad5132648'
def docker(*args,check=True,timeout=45):
 return subprocess.run(['docker',*args],stdout=subprocess.PIPE,stderr=subprocess.PIPE,text=True,check=check,timeout=timeout)
def start_fixture(image,root,maintenance=False):
 name='laundrio-transition-fixture-'+uuid.uuid4().hex[:12]
 args=['run','-d','--pull=never','--name',name,'--network','none','--read-only','--tmpfs','/tmp:rw,nosuid,nodev,size=16m','--mount',f'type=bind,src={root},dst=/data,readonly','-e','NODE_ENV=production','-e','PORT=9999','-e','LOG_LEVEL=silent','-e','DATABASE_URL=file:/data/fixture.db','-e','AUTH_SECRET=synthetic-fixture-not-real-1234567890']
 if maintenance:args+=['-e','CUTOVER_MAINTENANCE_MODE=true','-e','SHUTDOWN_DRAIN_TIMEOUT_MS=4000']
 ident=docker(*args,image).stdout.strip()
 assert len(ident)==64 and all(c in '0123456789abcdef' for c in ident)
 return ident

def probe(ident,maintenance):
 js='''const h=await fetch("http://127.0.0.1:9999/health"); const r=await fetch("http://127.0.0.1:9999/auth/login",{method:"POST",headers:{"content-type":"application/json"},body:"{}"});console.log(JSON.stringify({health:h.status,header:h.headers.get("x-laundrio-maintenance"),post:r.status}));'''
 for _ in range(40):
  p=docker('exec',ident,'bun','-e',js,check=False)
  if p.returncode==0:
   result=json.loads(p.stdout.strip())
   if result['health']==200 and (not maintenance or result['header']=='active' and result['post']==503):return result
  time.sleep(.1)
 raise RuntimeError('Fixture readiness failed')

for image in (OLD,NEW):assert docker('image','inspect',image,'--format','{{.Id}}').stdout.strip()==image
ids=[]
with tempfile.TemporaryDirectory(prefix='laundrio-transition-fixture-') as raw:
 root=Path(raw).resolve();root.chmod(0o755);db=root/'fixture.db'
 conn=sqlite3.connect(db);conn.execute('CREATE TABLE synthetic(id INTEGER PRIMARY KEY)');conn.commit();conn.close();db.chmod(0o444)
 original=hashlib.sha256(db.read_bytes()).hexdigest()
 try:
  old=start_fixture(OLD,root);ids.append(old);old_health=probe(old,False)
  old_info=json.loads(docker('inspect',old).stdout)[0];assert old_info['Image']==OLD and old_info['HostConfig']['NetworkMode']=='none' and len(old_info['Mounts'])==1 and old_info['Mounts'][0]['Type']=='bind' and Path(old_info['Mounts'][0]['Source']).resolve()==root and old_info['Mounts'][0]['Destination']=='/data' and old_info['Mounts'][0]['RW'] is False
  docker('stop','--time','10',old);old_exit=int(docker('wait',old).stdout.strip())
  assert hashlib.sha256(db.read_bytes()).hexdigest()==original
  new=start_fixture(NEW,root,True);ids.append(new);new_health=probe(new,True)
  new_info=json.loads(docker('inspect',new).stdout)[0];assert new_info['Image']==NEW and new_info['HostConfig']['NetworkMode']=='none' and len(new_info['Mounts'])==1 and new_info['Mounts'][0]['Type']=='bind' and Path(new_info['Mounts'][0]['Source']).resolve()==root and new_info['Mounts'][0]['Destination']=='/data' and new_info['Mounts'][0]['RW'] is False
  assert hashlib.sha256(db.read_bytes()).hexdigest()==original
  docker('stop','--time','10',new);new_exit=int(docker('wait',new).stdout.strip());assert new_exit==0
  assert hashlib.sha256(db.read_bytes()).hexdigest()==original
  docker('start',old);recovered=probe(old,False);assert hashlib.sha256(db.read_bytes()).hexdigest()==original
  print(json.dumps({'old_image':OLD,'new_image':NEW,'old_stop_exit':old_exit,'new_stop_exit':new_exit,'maintenance_health':new_health,'old_restarted_same_container':True,'synthetic_db_unchanged':True,'network':'none','production_data':False,'external_sends_drained':False,'production_authorized':False}))
 finally:
  for ident in ids:docker('rm','-f',ident,check=False)

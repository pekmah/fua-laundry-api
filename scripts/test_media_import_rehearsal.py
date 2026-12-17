import hashlib, sqlite3, tempfile, unittest
from contextlib import closing
from pathlib import Path
from unittest.mock import patch
import media_import_rehearsal as m

class ImportTest(unittest.TestCase):
 def setUp(self):
  self.tmp=tempfile.TemporaryDirectory(); self.orig=Path(self.tmp.name)/'old';self.new=Path(self.tmp.name)/'new';self.data=b'\x89PNG\r\n\x1a\nprivate image';self.sha=hashlib.sha256(self.data).hexdigest()
  for path in (self.orig,self.new):
   with closing(sqlite3.connect(path)) as db, db:
    db.executescript('CREATE TABLE orders(id INTEGER PRIMARY KEY,owner_id INTEGER,branch_id INTEGER); CREATE TABLE images(id INTEGER PRIMARY KEY,order_id INTEGER,url TEXT,public_id TEXT); CREATE TABLE messages(id INTEGER PRIMARY KEY,status TEXT,payload TEXT); CREATE TABLE private_media(id TEXT PRIMARY KEY,object_key TEXT UNIQUE,image_id INTEGER UNIQUE REFERENCES images(id),content_type TEXT,size_bytes INTEGER,sha256 TEXT); INSERT INTO orders VALUES(1,1,NULL); INSERT INTO images VALUES(2,1,"source","source-id"); INSERT INTO messages VALUES(3,"accepted","audit");')
  self.report={'blockers':[{'reason':'legacy_message_delivery_policy_required'}], 'staged_source_sha256':m.stage.file_digest(self.orig),'staged_skipped_tables':[], 'entries':[{'key':'synthetic','reference_sha256':hashlib.sha256(b'source').hexdigest(),'sha256':self.sha,'bytes':len(self.data),'mime':'image/png','rows':[{'table':'images','id':2,'scope':{'state':'assigned','order_id':1,'owner_id':1,'branch_id':None}}]}]}
  self.p1=patch.object(m.inventory,'preview',return_value=self.report);self.p2=patch.object(m.baseline,'history',return_value=(27,27));self.p3=patch.object(m.stage,'references',return_value=({}, {'skipped_tables':[]}));self.p1.start();self.p2.start();self.p3.start()
 def tearDown(self):self.p1.stop();self.p2.stop();self.p3.stop();self.tmp.cleanup()
 def run_rehearsal(self, data=None):return m.rehearsal(self.orig,self.new,'unused',lambda key,n:self.data if data is None else data)
 def test_success_is_memory_only(self):
  result=self.run_rehearsal();self.assertEqual(result['mapped_images'],1);self.assertFalse(result['r2_rechecked']);self.assertTrue(result['mapping_rollback_rehearsed'])
  with closing(sqlite3.connect(self.new)) as db, db:self.assertEqual(db.execute('SELECT count(*) FROM private_media').fetchone()[0],0)
 def test_corruption_and_uncertain_status_rejected(self):
  with self.assertRaises(ValueError):self.run_rehearsal(b'X'*len(self.data))
  for p in (self.orig,self.new):
   with closing(sqlite3.connect(p)) as db, db:db.execute("UPDATE messages SET status='sending'")
  with self.assertRaises(ValueError):self.run_rehearsal()
 def test_changed_ownership_or_message_rejected(self):
  for query in ("UPDATE orders SET owner_id=2", "UPDATE messages SET payload='changed'"):
   with closing(sqlite3.connect(self.new)) as db, db:db.execute(query)
   with self.assertRaises(ValueError):self.run_rehearsal()
   with closing(sqlite3.connect(self.new)) as db, db:
    db.execute('UPDATE orders SET owner_id=1');db.execute("UPDATE messages SET payload='audit'")
 def test_registry_mutation_trigger_rejected(self):
  for path in (self.orig,self.new):
   with closing(sqlite3.connect(path)) as db, db:
    db.execute("CREATE TRIGGER alter_media AFTER UPDATE OF url ON images BEGIN UPDATE private_media SET sha256='tampered' WHERE image_id=NEW.id; END")
  self.report['staged_source_sha256']=m.stage.file_digest(self.orig)
  with self.assertRaises(ValueError):self.run_rehearsal()
  with closing(sqlite3.connect(self.new)) as db:self.assertEqual(db.execute('SELECT count(*) FROM private_media').fetchone()[0],0)
 def test_duplicate_parent_refused(self):
  self.report['entries'][0]['rows'].append({'table':'images','id':2,'scope':{'state':'assigned','order_id':1,'owner_id':1,'branch_id':None}})
  with self.assertRaises(ValueError):self.run_rehearsal()
 def test_public_copy_rehearsal_fails_closed(self):
  def verify(probe, data=None):return m.verify_with_fake_readers(self.orig,self.new,'unused',lambda key,n:self.data if data is None else data,probe)
  result=verify(lambda ref:'verified_absent')
  self.assertEqual(result['synthetic_public_checks'],1);self.assertFalse(result['public_retirement_verified']);self.assertFalse(result['cutover_authorized']);self.assertFalse(result['r2_rechecked'])
  for state in ('unknown','present',None,True):
   with self.assertRaises(ValueError):verify(lambda ref:state)
  for body in (b'',self.data+b'x',b'x'*len(self.data)):
   with self.assertRaises(ValueError):verify(lambda ref:'verified_absent',body)
  self.report['entries']=[]
  with self.assertRaises(ValueError):verify(lambda ref:'verified_absent')
if __name__=='__main__':unittest.main()

class RealBaselineTest(unittest.TestCase):
 def test_legacy_upgrade_and_real_manifest(self):
  import json, os, shutil
  bun=shutil.which('bun')
  if not bun:self.skipTest('bun unavailable')
  with tempfile.TemporaryDirectory() as temp:
   root=Path(temp); original=root/'old.sqlite'; entries=json.loads((m.baseline.ROOT/'src/db/baseline/meta/_journal.json').read_text())['entries'][:11]
   with closing(sqlite3.connect(original)) as db, db:
    db.execute('CREATE TABLE __drizzle_migrations (id INTEGER PRIMARY KEY,hash text NOT NULL,created_at numeric)')
    for e in entries:
     sql=(m.baseline.ROOT/'src/db/baseline'/f"{e['tag']}.sql").read_bytes();db.executescript(sql.decode());db.execute('INSERT INTO __drizzle_migrations(hash,created_at) VALUES (?,?)',(hashlib.sha256(sql).hexdigest(),e['when']))
    db.execute("INSERT INTO users(id,name,email,password) VALUES(1,'Fixture','fixture@example.test','test')")
    db.execute("INSERT INTO orders(id,owner_id,customer_name,customer_phone,total_amount,payment_amount,order_number,tracking_token) VALUES(1,1,'Fixture','000',1,1,'fixture','fixture')")
    url='https://res.cloudinary.com/dce9cwtpw/image/upload/fixture.png'
    db.execute('INSERT INTO images(id,order_id,url,public_id) VALUES (2,1,?,?)',(url,'fixture'))
    db.execute('INSERT INTO messages(id,status,recipient,template_name,payload,order_id) VALUES(3,?,?,?,?,1)',('accepted','fixture','fixture',json.dumps(url)))
   refs,info=m.stage.references(original);data=b'\x89PNG\r\n\x1a\nsynthetic';prefix='migration-staging/'+'a'*32+'/'
   objects=[{'reference_sha256':k,'key':prefix+k,'rows':v['rows'],'verified':True,'bytes':len(data),'mime':'image/png','sha256':hashlib.sha256(data).hexdigest()} for k,v in refs.items()]
   manifest=root/'manifest.json';manifest.write_text(json.dumps({'version':1,'account_id':m.stage.ACCOUNT,'bucket':m.stage.BUCKET,'prefix':prefix,'source_sha256':m.stage.file_digest(original),'skipped_tables':info['skipped_tables'],'complete':True,'objects':objects}));manifest.chmod(0o600);Path(str(manifest)+'.lock').touch(mode=0o600)
   upgraded=m.baseline.rehearse(original,bun)['disposable_copy']
   try:
    result=m.rehearsal(original,upgraded,manifest,lambda key,size:data)
    self.assertEqual(result['mapped_images'],1);self.assertTrue(result['legacy_message_delivery_policy_still_required'])
   finally:shutil.rmtree(Path(upgraded).parent)

import hashlib
import json
import os
import sqlite3
import shutil
import subprocess
import tempfile
import unittest
from contextlib import closing
from pathlib import Path
from unittest.mock import patch
import r2_assignment_rehearsal as module
from disposable_restore_guard import fingerprint, require_unchanged
from r2_assignment_rehearsal import rehearse_assignment as actual_rehearse

def rehearse_assignment(*args, **kwargs):
 kwargs.setdefault("actor_label", "fixture reviewer")
 return actual_rehearse(*args, **kwargs)

ROOT=Path(__file__).resolve().parents[1]
class CombinedTest(unittest.TestCase):
 def setUp(self):
  self.temp=tempfile.TemporaryDirectory();self.path=Path(self.temp.name).resolve()/'fixture.db';self.data=b'synthetic';self.mid='a'*32
  env={**os.environ,'NODE_ENV':'test','DATABASE_URL':self.path.as_uri()}
  subprocess.run(['bun','run','src/db/migrate.ts'],cwd=ROOT,env=env,check=True,capture_output=True)
  db=sqlite3.connect(self.path)
  db.execute("INSERT INTO users(id,name,email,password) VALUES(1,'Fixture','rehearsal@example.test','unused')")
  db.execute("INSERT INTO organisations(id,name,created_at) VALUES(1,'Fixture',1)")
  db.execute("INSERT INTO branches(id,organisation_id,name,created_at) VALUES(1,1,'Main',1)")
  db.execute("INSERT INTO branch_memberships(branch_id,user_id,role,created_at) VALUES(1,1,'owner',1)")
  db.execute("INSERT INTO orders(id,owner_id,customer_name,customer_phone,total_amount,payment_amount,order_number,tracking_token) VALUES(1,1,'Fixture','254700000000',1,1,'SYNTHETIC','synthetic')")
  db.execute("INSERT INTO laundry_categories(id,owner_id,name,unit,unit_price) VALUES(1,1,'Service','piece',1)")
  db.execute('INSERT INTO laundry_items(id,laundry_category_id,order_id,quantity) VALUES(1,1,1,1)')
  db.execute("INSERT INTO payment_modes(id,user_id,name,created_at) VALUES(1,1,'Cash',1)")
  db.execute("INSERT INTO payment_mode_setup(user_id,created_at) VALUES(1,1)")
  db.execute("INSERT INTO machines(id,owner_id,name,programme,capacity_grams) VALUES(1,1,'Machine','wash',1000)")
  db.execute("INSERT INTO machine_loads(id,owner_id,machine_id,programme,duration_minutes,started_at) VALUES(1,1,1,'wash',30,1)")
  db.execute("INSERT INTO schedule_forecasts(id,owner_id,recorded_at) VALUES(1,1,1)")
  db.execute("INSERT INTO appointments(id,owner_id,order_id,kind,scheduled_at,address,created_at) VALUES(1,1,1,'pickup',1,'Fixture',1)")
  db.execute('INSERT INTO images(id,order_id,url,public_id) VALUES(1,1,?,?)',('/private-media/'+self.mid,'private:'+self.mid))
  db.execute('INSERT INTO private_media(id,image_id,object_key,size_bytes,sha256,content_type) VALUES(?,?,?,?,?,?)',(self.mid,1,'migration-staging/'+'b'*32+'/'+'c'*64,len(self.data),hashlib.sha256(self.data).hexdigest(),'image/png'))
  db.execute("INSERT INTO customer_tracking_settings(order_id,link_active,notifications_enabled,updated_at) VALUES(1,1,1,1)")
  db.execute("INSERT INTO messages(id,order_id,recipient,status,template_name,payload) VALUES(1,1,'254700000000','accepted','order_image','{\"kind\":\"image\",\"url\":\"historical\"}'),(2,1,'254700000000','unknown','order_created','{\"kind\":\"text\"}'),(3,1,'254700000000','pending','order_created','{\"kind\":\"text\"}')")
  db.commit();db.close()
 def tearDown(self):self.temp.cleanup()
 def resolve_fixture_unknown(self):
  with closing(sqlite3.connect(self.path)) as db: db.execute("UPDATE messages SET status='accepted' WHERE status='unknown'");db.commit()
 def test_differential_against_actual_backfill_for_media_free_fixture(self):
  clone=Path(self.temp.name).resolve()/'media-free.db'; plan=Path(self.temp.name).resolve()/'plan.json'
  with closing(sqlite3.connect(self.path)) as source, closing(sqlite3.connect(clone)) as target: source.backup(target)
  with closing(sqlite3.connect(clone)) as db:
   db.execute('DELETE FROM private_media');db.execute('DELETE FROM images');db.execute("DELETE FROM messages WHERE json_extract(payload,'$.kind')='image'")
   db.execute("UPDATE messages SET status='accepted' WHERE status='unknown'")
   db.execute("INSERT INTO orders(id,branch_id,customer_name,customer_phone,total_amount,payment_amount,order_number,tracking_token) VALUES(2,1,'Native','254700000001',0,0,'NATIVE','native')")
   db.commit()
  assignments=[{'userId':1,'branchId':1}]; appointments=[{'appointmentId':1,'branchId':1}]
  clone.chmod(0o600); self.path.chmod(0o600)
  plan.write_text(json.dumps({'actorLabel':'fixture reviewer','assignments':assignments,'appointments':appointments}))
  env={**os.environ,'NODE_ENV':'test','DATABASE_URL':clone.as_uri()}
  source_hash=hashlib.sha256(clone.read_bytes()).hexdigest(); plan_hash=hashlib.sha256(json.dumps({'actorLabel':'fixture reviewer','assignments':assignments,'appointments':appointments},separators=(',',':')).encode()).hexdigest()
  pins=['--source-sha256='+source_hash,'--plan-sha256='+plan_hash]
  run=subprocess.run(['bun','run','src/db/tenancy-backfill.ts',str(plan),'--apply',*pins],cwd=ROOT,env=env,capture_output=True,text=True)
  self.assertEqual(run.returncode,0,run.stderr)
  mapped=Path(json.loads(run.stdout[run.stdout.index('{'):])['mappedDatabase']).resolve()
  candidate=None
  try:
   base=rehearse_assignment(clone,assignments,lambda k,n:self.data,appointments)
   candidate=Path(rehearse_assignment(clone,assignments,lambda k,n:self.data,appointments,expected_plan_sha256=base['plan_sha256'],expected_snapshot_sha256=base['snapshot_sha256'],create_candidate=True)['candidate_path']).resolve()
   with closing(sqlite3.connect(mapped)) as actual, closing(sqlite3.connect(candidate)) as rehearsal:
    schema="SELECT type,name,tbl_name,sql FROM sqlite_master ORDER BY type,name"
    self.assertEqual(actual.execute(schema).fetchall(),rehearsal.execute(schema).fetchall())
    for (table,) in actual.execute("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name"):
     if table in ('tenancy_migration_runs','sqlite_sequence'): continue
     q='"'+table.replace('"','""')+'"'
     self.assertEqual(actual.execute('SELECT * FROM '+q+' ORDER BY rowid').fetchall(),rehearsal.execute('SELECT * FROM '+q+' ORDER BY rowid').fetchall(),table)
    self.assertEqual(actual.execute("SELECT name,seq FROM sqlite_sequence WHERE name<>'tenancy_migration_runs' ORDER BY name").fetchall(),rehearsal.execute("SELECT name,seq FROM sqlite_sequence WHERE name<>'tenancy_migration_runs' ORDER BY name").fetchall())
    audit='SELECT id,mapping_digest,actor_label,summary FROM tenancy_migration_runs ORDER BY id'
    self.assertEqual(actual.execute(audit).fetchall(),rehearsal.execute(audit).fetchall())
    self.assertEqual(actual.execute('SELECT name,seq FROM sqlite_sequence ORDER BY name').fetchall(),rehearsal.execute('SELECT name,seq FROM sqlite_sequence ORDER BY name').fetchall())
  finally:
   shutil.rmtree(mapped.parent)
   if candidate is not None: shutil.rmtree(candidate.parent)
  env['DATABASE_URL']=self.path.as_uri()
  pins[0]='--source-sha256='+hashlib.sha256(self.path.read_bytes()).hexdigest()
  refused=subprocess.run(['bun','run','src/db/tenancy-backfill.ts',str(plan),'--apply',*pins],cwd=ROOT,env=env,capture_output=True,text=True)
  self.assertNotEqual(refused.returncode,0);self.assertIn('Public historical media',refused.stderr)
 def test_candidate_refuses_unresolved_outcomes(self):
  assignments=[{'userId':1,'branchId':1}]; appointments=[{'appointmentId':1,'branchId':1}]
  before=self.path.read_bytes(); base=rehearse_assignment(self.path,assignments,lambda k,n:self.data,appointments)
  with self.assertRaisesRegex(ValueError,'unresolved message statuses'):
   rehearse_assignment(self.path,assignments,lambda k,n:self.data,appointments,expected_plan_sha256=base['plan_sha256'],expected_snapshot_sha256=base['snapshot_sha256'],create_candidate=True)
  self.assertEqual(self.path.read_bytes(),before)
 def test_rehearsal_preserves_snapshot_and_restores_in_memory_trigger(self):
  original=self.path.read_bytes();result=rehearse_assignment(self.path,[{'userId':1,'branchId':1}],lambda k,n:self.data,[{'appointmentId':1,'branchId':1}])
  self.assertEqual(result['orders_rehearsed'],1);self.assertTrue(all(v==1 for v in result['resource_counts'].values()));self.assertEqual(result['appointments_rehearsed'],1);self.assertFalse(result['backfill_policy_parity_verified']);self.assertTrue(result['memory_rollback_verified']);self.assertFalse(result['deployment_authorized']);self.assertFalse(result['reader_independently_verified']);self.assertEqual(self.path.read_bytes(),original)
 def test_actor_is_explicit_and_bound_to_plan(self):
  assignments=[{'userId':1,'branchId':1}]; appointments=[{'appointmentId':1,'branchId':1}]
  with self.assertRaisesRegex(ValueError,'actor label'):
   actual_rehearse(self.path,assignments,lambda k,n:self.data,appointments)
  base=rehearse_assignment(self.path,assignments,lambda k,n:self.data,appointments)
  with self.assertRaisesRegex(ValueError,'Assignment plan changed'):
   rehearse_assignment(self.path,assignments,lambda k,n:self.data,appointments,actor_label='other reviewer',expected_plan_sha256=base['plan_sha256'])
 def test_rejects_changed_pinned_plan(self):
  before=self.path.read_bytes()
  with self.assertRaisesRegex(ValueError,'Assignment plan changed'):
   rehearse_assignment(self.path,[{'userId':1,'branchId':1}],lambda k,n:self.data,[{'appointmentId':1,'branchId':1}],expected_plan_sha256='0'*64)
  self.assertEqual(self.path.read_bytes(),before)
 def test_disposable_candidate_requires_pins_and_retains_guard(self):
  self.resolve_fixture_unknown()
  assignments=[{'userId':1,'branchId':1}]; appointments=[{'appointmentId':1,'branchId':1}]
  base=rehearse_assignment(self.path,assignments,lambda k,n:self.data,appointments)
  with self.assertRaisesRegex(ValueError,'Pinned snapshot'):
   rehearse_assignment(self.path,assignments,lambda k,n:self.data,appointments,create_candidate=True)
  result=rehearse_assignment(self.path,assignments,lambda k,n:self.data,appointments,expected_plan_sha256=base['plan_sha256'],expected_snapshot_sha256=base['snapshot_sha256'],create_candidate=True)
  candidate=Path(result['candidate_path'])
  try:
   self.assertFalse(result['deployment_authorized']);self.assertFalse(result['reader_independently_verified'])
   with closing(sqlite3.connect(candidate)) as db:
    self.assertEqual(db.execute('SELECT branch_id FROM orders WHERE id=1').fetchone(),(1,))
    self.assertIsNotNone(db.execute("SELECT 1 FROM sqlite_master WHERE type='trigger' AND name='orders_assignment_quarantine_before'").fetchone())
  finally:
   candidate.unlink();candidate.parent.rmdir()
 def test_candidate_corruption_refuses_and_cleans(self):
  self.resolve_fixture_unknown()
  assignments=[{'userId':1,'branchId':1}]; appointments=[{'appointmentId':1,'branchId':1}]
  base=rehearse_assignment(self.path,assignments,lambda k,n:self.data,appointments); made=[]
  def corrupt(path):
   made.append(path);path.write_bytes(b'broken candidate')
  with self.assertRaises(sqlite3.DatabaseError):
   rehearse_assignment(self.path,assignments,lambda k,n:self.data,appointments,expected_plan_sha256=base['plan_sha256'],expected_snapshot_sha256=base['snapshot_sha256'],create_candidate=True,_test_candidate_hook=corrupt)
  self.assertTrue(made);self.assertFalse(made[0].parent.exists())
 def test_candidate_rejects_source_change_and_cleans(self):
  self.resolve_fixture_unknown()
  assignments=[{'userId':1,'branchId':1}]; appointments=[{'appointmentId':1,'branchId':1}]
  base=rehearse_assignment(self.path,assignments,lambda k,n:self.data,appointments); made=[]
  def mutate(path):
   made.append(path);Path(str(self.path)+'-wal').write_bytes(b'changed')
  with self.assertRaisesRegex(ValueError,'Snapshot changed'):
   rehearse_assignment(self.path,assignments,lambda k,n:self.data,appointments,expected_plan_sha256=base['plan_sha256'],expected_snapshot_sha256=base['snapshot_sha256'],create_candidate=True,_test_candidate_hook=mutate)
  self.assertTrue(made);self.assertFalse(made[0].parent.exists())
 def test_candidate_rejects_valid_database_with_changed_bytes(self):
  self.resolve_fixture_unknown()
  assignments=[{'userId':1,'branchId':1}]; appointments=[{'appointmentId':1,'branchId':1}]
  base=rehearse_assignment(self.path,assignments,lambda k,n:self.data,appointments); made=[]
  def alter(path):
   made.append(path)
   with closing(sqlite3.connect(path)) as db: db.execute('PRAGMA user_version=123');db.commit()
  with self.assertRaisesRegex(ValueError,'Candidate bytes changed'):
   rehearse_assignment(self.path,assignments,lambda k,n:self.data,appointments,expected_plan_sha256=base['plan_sha256'],expected_snapshot_sha256=base['snapshot_sha256'],create_candidate=True,_test_candidate_hook=alter)
  self.assertTrue(made);self.assertFalse(made[0].parent.exists())
 def test_rejects_changed_bytes_and_missing_membership(self):
  with self.assertRaises(ValueError):rehearse_assignment(self.path,[{'userId':1,'branchId':1}],lambda k,n:b'corrupt')
  db=sqlite3.connect(self.path);db.execute('UPDATE branch_memberships SET active=0');db.commit();db.close()
  with self.assertRaises(ValueError):rehearse_assignment(self.path,[{'userId':1,'branchId':1}],lambda k,n:self.data)
 def test_rejects_sidecar_created_after_evidence(self):
  actual=module.verify
  def stale(path,reader):
   result=actual(path,reader);Path(str(path)+'-wal').write_bytes(b'synthetic sidecar');return result
  with patch.object(module,'verify',stale):
   with self.assertRaisesRegex(ValueError,'Snapshot changed'):rehearse_assignment(self.path,[{'userId':1,'branchId':1}],lambda k,n:self.data,[{'appointmentId':1,'branchId':1}])
 def test_rejects_cross_branch_relationship_and_unmapped_appointment(self):
  db=sqlite3.connect(self.path);db.execute("INSERT INTO branches(id,organisation_id,name,created_at) VALUES(2,1,'Other',1)");db.execute('UPDATE laundry_categories SET branch_id=2 WHERE id=1');db.commit();db.close()
  with self.assertRaisesRegex(ValueError,'Appointment mapping invalid'):rehearse_assignment(self.path,[{'userId':1,'branchId':1}],lambda k,n:self.data)
  with self.assertRaisesRegex(ValueError,'crosses branches'):rehearse_assignment(self.path,[{'userId':1,'branchId':1}],lambda k,n:self.data,[{'appointmentId':1,'branchId':1}])
 def test_existing_branch_pending_message_is_quarantined_in_memory(self):
  db=sqlite3.connect(self.path);db.execute("INSERT INTO orders(id,branch_id,customer_name,customer_phone,total_amount,payment_amount,order_number,tracking_token) VALUES(2,1,'Fixture','254700000001',0,0,'NATIVE','native')");db.execute("INSERT INTO messages(id,order_id,recipient,status,template_name,payload) VALUES(4,2,'254700000001','pending','order_created','{\"kind\":\"text\"}')");db.commit();db.close()
  before=self.path.read_bytes();result=rehearse_assignment(self.path,[{'userId':1,'branchId':1}],lambda k,n:self.data,[{'appointmentId':1,'branchId':1}])
  self.assertTrue(result['memory_rollback_verified']);self.assertEqual(self.path.read_bytes(),before)
 def test_malformed_branch_outbox_rejected(self):
  db=sqlite3.connect(self.path);db.execute("INSERT INTO orders(id,branch_id,customer_name,customer_phone,total_amount,payment_amount,order_number,tracking_token) VALUES(2,1,'Fixture','254700000001',0,0,'NATIVE','native')");db.execute("INSERT INTO branch_image_outbox(id,branch_id,actor_id,actor_version,order_id,media_id,recipient,caption,operation_key,request_hash,status,created_at) VALUES(1,1,1,0,2,?,'254700000001','fixture','test-key','test-hash','accepted',1)",(self.mid,));db.commit();db.close()
  with self.assertRaisesRegex(ValueError,'relation is inconsistent'):rehearse_assignment(self.path,[{'userId':1,'branchId':1}],lambda k,n:self.data,[{'appointmentId':1,'branchId':1}])

 def test_sqlite_backup_restores_complete_fixture_before_rehearsal(self):
  backup=Path(self.temp.name).resolve()/'backup.db'; restored=Path(self.temp.name).resolve()/'restored.db'
  with closing(sqlite3.connect(self.path)) as source, closing(sqlite3.connect(backup)) as target: source.backup(target)
  with closing(sqlite3.connect(backup)) as source, closing(sqlite3.connect(restored)) as target: source.backup(target)
  with closing(sqlite3.connect(self.path)) as original, closing(sqlite3.connect(restored)) as copy:
   self.assertEqual(copy.execute('PRAGMA integrity_check').fetchone()[0],'ok')
   self.assertEqual(copy.execute('PRAGMA foreign_key_check').fetchall(),[])
   schema="SELECT type,name,tbl_name,sql FROM sqlite_master ORDER BY type,name"
   self.assertEqual(copy.execute(schema).fetchall(),original.execute(schema).fetchall())
   tables=original.execute("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").fetchall()
   for (table,) in tables:
    quoted='"'+table.replace('"','""')+'"'
    self.assertEqual(copy.execute('SELECT * FROM '+quoted+' ORDER BY rowid').fetchall(),original.execute('SELECT * FROM '+quoted+' ORDER BY rowid').fetchall(),table)
  result=rehearse_assignment(restored,[{'userId':1,'branchId':1}],lambda k,n:self.data,[{'appointmentId':1,'branchId':1}])
  self.assertTrue(result['memory_rollback_verified']);self.assertFalse(result['deployment_authorized'])

 def test_restore_guard_refuses_a_post_checkpoint_write(self):
  self.path.chmod(0o600)
  checkpoint=fingerprint(self.path)
  self.assertFalse(require_unchanged(self.path,checkpoint)['restore_performed'])
  with closing(sqlite3.connect(self.path)) as db:
   db.execute("UPDATE orders SET customer_name='Changed after checkpoint' WHERE id=1");db.commit()
  changed=self.path.read_bytes()
  with self.assertRaisesRegex(ValueError,'changed after checkpoint'):
   require_unchanged(self.path,checkpoint)
  self.assertEqual(self.path.read_bytes(),changed)
  self.path.chmod(0o644)
  with self.assertRaisesRegex(ValueError,'Unsafe snapshot'):fingerprint(self.path)

 def test_candidate_write_is_detected_and_disposable_backup_restores(self):
  self.resolve_fixture_unknown()
  assignments=[{'userId':1,'branchId':1}]; appointments=[{'appointmentId':1,'branchId':1}]
  original=self.path.read_bytes()
  base=rehearse_assignment(self.path,assignments,lambda k,n:self.data,appointments)
  result=rehearse_assignment(self.path,assignments,lambda k,n:self.data,appointments,expected_plan_sha256=base['plan_sha256'],expected_snapshot_sha256=base['snapshot_sha256'],create_candidate=True)
  candidate=Path(result['candidate_path']).resolve(); restored=Path(self.temp.name).resolve()/'candidate-restore.db'
  try:
   checkpoint=fingerprint(candidate)
   with closing(sqlite3.connect(candidate)) as db: db.execute("UPDATE orders SET customer_name='Post-cutover write' WHERE id=1");db.commit()
   with self.assertRaisesRegex(ValueError,'changed after checkpoint'):require_unchanged(candidate,checkpoint)
   with closing(sqlite3.connect(self.path)) as src, closing(sqlite3.connect(restored)) as dst: src.backup(dst)
   with closing(sqlite3.connect(self.path)) as src, closing(sqlite3.connect(restored)) as dst:
    self.assertEqual(dst.execute('PRAGMA integrity_check').fetchone()[0],'ok');self.assertEqual(dst.execute('PRAGMA foreign_key_check').fetchall(),[])
    self.assertEqual(dst.execute('SELECT type,name,tbl_name,sql FROM sqlite_master ORDER BY type,name').fetchall(),src.execute('SELECT type,name,tbl_name,sql FROM sqlite_master ORDER BY type,name').fetchall())
    for (name,) in src.execute("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name"):
     q='"'+name.replace('"','""')+'"';self.assertEqual(dst.execute('SELECT * FROM '+q+' ORDER BY rowid').fetchall(),src.execute('SELECT * FROM '+q+' ORDER BY rowid').fetchall(),name)
   self.assertEqual(self.path.read_bytes(),original)
  finally: shutil.rmtree(candidate.parent)


if __name__=='__main__':unittest.main()

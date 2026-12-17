import hashlib
import json
from pathlib import Path
import sqlite3
import tempfile
import unittest
import os
import subprocess
import shutil
from service_collision_rehearsal import rehearse, build_candidate, BASELINE

class RehearsalTest(unittest.TestCase):
 def test_real_migrated_schema_preserves_referenced_service(self):
  with tempfile.TemporaryDirectory() as temp:
   dbpath=Path(temp).resolve()/'real.db'; root=BASELINE.parent.parent.parent
   env={**os.environ,'NODE_ENV':'test','DATABASE_URL':dbpath.as_uri()}
   run=subprocess.run(['bun','run','src/db/migrate.ts'],cwd=root,env=env,capture_output=True,text=True)
   self.assertEqual(run.returncode,0,run.stderr)
   with sqlite3.connect(dbpath) as db:
    db.executescript("""INSERT INTO users(id,name,email,password) VALUES (1,'A','a@example.test','unused'),(2,'B','b@example.test','unused'); INSERT INTO organisations(id,name,created_at) VALUES(1,'Business',1); INSERT INTO branches(id,organisation_id,name,created_at) VALUES(1,1,'Main',1); INSERT INTO branch_memberships(branch_id,user_id,role,created_at) VALUES(1,1,'owner',1),(1,2,'owner',1); INSERT INTO laundry_categories(id,owner_id,name,unit,unit_price) VALUES(1,1,'Wash','piece',50),(2,2,'wash','piece',50); INSERT INTO orders(id,owner_id,customer_name,customer_phone,total_amount,payment_amount,order_number,tracking_token) VALUES(1,2,'Fixture','254700000000',50,50,'LNDTEST01','fixture-token'); INSERT INTO laundry_items(id,order_id,laundry_category_id,quantity) VALUES(1,1,2,1);""")
   plan={'assignments':[{'userId':1,'branchId':1},{'userId':2,'branchId':1}],'collisions':[{'branchId':1,'keepId':1,'duplicateIds':[2]}]}
   h=hashlib.sha256(dbpath.read_bytes()).hexdigest(); p=hashlib.sha256(json.dumps(plan,sort_keys=True,separators=(',',':')).encode()).hexdigest()
   self.assertTrue(rehearse(dbpath,plan,h,p)['rollbackVerified'])
   with sqlite3.connect(dbpath) as db: self.assertEqual(db.execute('SELECT laundry_category_id FROM laundry_items').fetchone(),(2,))
   candidate=build_candidate(dbpath,plan,h,p); out=Path(candidate['candidatePath'])
   try:
    self.assertEqual(out.stat().st_mode & 0o777,0o600)
    with sqlite3.connect(out) as db:
     self.assertEqual(db.execute('SELECT active FROM laundry_categories WHERE id=2').fetchone(),(0,))
     self.assertEqual(db.execute('SELECT laundry_category_id FROM laundry_items').fetchone(),(2,))
    with sqlite3.connect(dbpath) as db: self.assertEqual(db.execute('SELECT active FROM laundry_categories WHERE id=2').fetchone(),(1,))
    self.assertFalse(candidate['migrationAuthorized'])
   finally: shutil.rmtree(out.parent)
   created=[]
   def fail(directory):
    created.append(directory)
    raise RuntimeError('synthetic failure')
   with self.assertRaisesRegex(RuntimeError,'synthetic failure'): build_candidate(dbpath,plan,h,p,_test_hook=fail)
   self.assertFalse(created[0].exists())
 def test_snapshot_baseline_rollback_and_refusal(self):
  with tempfile.TemporaryDirectory() as temp:
   root=Path(temp).resolve(); dbpath=root/'snapshot.db'
   db=sqlite3.connect(dbpath)
   db.executescript("""CREATE TABLE __drizzle_migrations(hash TEXT,created_at INTEGER); CREATE TABLE users(id INTEGER,active INTEGER); CREATE TABLE organisations(id INTEGER,active INTEGER); CREATE TABLE branches(id INTEGER,organisation_id INTEGER,active INTEGER); CREATE TABLE branch_memberships(user_id INTEGER,branch_id INTEGER,role TEXT,active INTEGER); CREATE TABLE laundry_categories(id INTEGER,owner_id INTEGER,branch_id INTEGER,name TEXT,unit TEXT,unit_price INTEGER,active INTEGER); CREATE TABLE laundry_items(id INTEGER,laundry_category_id INTEGER); INSERT INTO users VALUES(1,1),(2,1); INSERT INTO organisations VALUES(1,1); INSERT INTO branches VALUES(1,1,1); INSERT INTO branch_memberships VALUES(1,1,'owner',1),(2,1,'owner',1); INSERT INTO laundry_categories VALUES(1,1,NULL,'Wash','piece',50,1),(2,2,NULL,'wash','piece',50,1); INSERT INTO laundry_items VALUES(1,2);""")
   for entry in json.loads((BASELINE/'meta/_journal.json').read_text())['entries']:
    db.execute('INSERT INTO __drizzle_migrations VALUES (?,?)',(hashlib.sha256((BASELINE/(entry['tag']+'.sql')).read_bytes()).hexdigest(),entry['when']))
   db.commit(); db.close()
   plan={'assignments':[{'userId':1,'branchId':1},{'userId':2,'branchId':1}],'collisions':[{'branchId':1,'keepId':1,'duplicateIds':[2]}]}
   source_hash=hashlib.sha256(dbpath.read_bytes()).hexdigest(); plan_hash=hashlib.sha256(json.dumps(plan,sort_keys=True,separators=(',',':')).encode()).hexdigest()
   result=rehearse(dbpath,plan,source_hash,plan_hash); self.assertTrue(result['rollbackVerified']); self.assertFalse(result['migrationAuthorized'])
   with self.assertRaisesRegex(ValueError,'plan changed'): rehearse(dbpath,plan,source_hash,'0'*64)
   with self.assertRaisesRegex(ValueError,'plan changed'): rehearse(dbpath,plan,'0'*64,plan_hash)
   with sqlite3.connect(dbpath) as check: self.assertEqual(check.execute('SELECT active FROM laundry_categories WHERE id=2').fetchone(),(1,)); self.assertEqual(check.execute('SELECT laundry_category_id FROM laundry_items').fetchone(),(2,))
   with sqlite3.connect(dbpath) as changed: changed.execute('UPDATE __drizzle_migrations SET hash=? WHERE created_at=(SELECT min(created_at) FROM __drizzle_migrations)',('bad',))
   source_hash=hashlib.sha256(dbpath.read_bytes()).hexdigest()
   with self.assertRaisesRegex(ValueError,'baseline'): rehearse(dbpath,plan,source_hash,plan_hash)

if __name__=='__main__': unittest.main()

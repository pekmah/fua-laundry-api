import hashlib
import os
import sqlite3
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch
import r2_assignment_rehearsal as module
from r2_assignment_rehearsal import rehearse_assignment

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
  db.execute('INSERT INTO images(id,order_id,url,public_id) VALUES(1,1,?,?)',('/private-media/'+self.mid,'private:'+self.mid))
  db.execute('INSERT INTO private_media(id,image_id,object_key,size_bytes,sha256,content_type) VALUES(?,?,?,?,?,?)',(self.mid,1,'migration-staging/'+'b'*32+'/'+'c'*64,len(self.data),hashlib.sha256(self.data).hexdigest(),'image/png'))
  db.execute("INSERT INTO customer_tracking_settings(order_id,link_active,notifications_enabled,updated_at) VALUES(1,1,1,1)")
  db.execute("INSERT INTO messages(id,order_id,recipient,status,template_name,payload) VALUES(1,1,'254700000000','accepted','order_image','{\"kind\":\"image\",\"url\":\"historical\"}'),(2,1,'254700000000','unknown','order_created','{\"kind\":\"text\"}'),(3,1,'254700000000','pending','order_created','{\"kind\":\"text\"}')")
  db.commit();db.close()
 def tearDown(self):self.temp.cleanup()
 def test_rehearsal_preserves_snapshot_and_restores_in_memory_trigger(self):
  original=self.path.read_bytes();result=rehearse_assignment(self.path,[{'userId':1,'branchId':1}],lambda k,n:self.data)
  self.assertEqual(result['orders_rehearsed'],1);self.assertTrue(result['memory_rollback_verified']);self.assertFalse(result['deployment_authorized']);self.assertFalse(result['reader_independently_verified']);self.assertEqual(self.path.read_bytes(),original)
 def test_rejects_changed_bytes_and_missing_membership(self):
  with self.assertRaises(ValueError):rehearse_assignment(self.path,[{'userId':1,'branchId':1}],lambda k,n:b'corrupt')
  db=sqlite3.connect(self.path);db.execute('UPDATE branch_memberships SET active=0');db.commit();db.close()
  with self.assertRaises(ValueError):rehearse_assignment(self.path,[{'userId':1,'branchId':1}],lambda k,n:self.data)
 def test_rejects_sidecar_created_after_evidence(self):
  actual=module.verify
  def stale(path,reader):
   result=actual(path,reader);Path(str(path)+'-wal').write_bytes(b'synthetic sidecar');return result
  with patch.object(module,'verify',stale):
   with self.assertRaisesRegex(ValueError,'Snapshot changed'):rehearse_assignment(self.path,[{'userId':1,'branchId':1}],lambda k,n:self.data)


if __name__=='__main__':unittest.main()

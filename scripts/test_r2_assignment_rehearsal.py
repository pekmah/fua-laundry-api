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
 def test_rehearsal_preserves_snapshot_and_restores_in_memory_trigger(self):
  original=self.path.read_bytes();result=rehearse_assignment(self.path,[{'userId':1,'branchId':1}],lambda k,n:self.data,[{'appointmentId':1,'branchId':1}])
  self.assertEqual(result['orders_rehearsed'],1);self.assertTrue(all(v==1 for v in result['resource_counts'].values()));self.assertEqual(result['appointments_rehearsed'],1);self.assertFalse(result['backfill_policy_parity_verified']);self.assertTrue(result['memory_rollback_verified']);self.assertFalse(result['deployment_authorized']);self.assertFalse(result['reader_independently_verified']);self.assertEqual(self.path.read_bytes(),original)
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


if __name__=='__main__':unittest.main()

import json
from contextlib import closing
from pathlib import Path
import sqlite3
import tempfile
import unittest
import media_stage_copy as stage
import media_import_preview as m

class PreviewTest(unittest.TestCase):
 def fixture(self,root):
  path=root/'source.db';db=sqlite3.connect(path);db.executescript('CREATE TABLE images(id INTEGER,url TEXT,public_id TEXT); CREATE TABLE messages(id INTEGER,payload TEXT);');url='https://res.cloudinary.com/dce9cwtpw/image/upload/customer-secret.jpg';db.execute('INSERT INTO images VALUES (1,?,?)',(url,'x'));db.execute('INSERT INTO messages VALUES (2,?)',(json.dumps(url),));db.commit();db.close()
  refs,report=stage.references(path);prefix='migration-staging/'+'a'*32+'/';objects=[{'reference_sha256':r,'key':prefix+r,'rows':v['rows'],'verified':True,'bytes':8,'mime':'image/png','sha256':'b'*64} for r,v in refs.items()]
  manifest={'version':1,'account_id':stage.ACCOUNT,'bucket':stage.BUCKET,'prefix':prefix,'source_sha256':stage.file_digest(path),'skipped_tables':report['skipped_tables'],'complete':True,'objects':objects}
  target=root/'manifest.json';target.write_text(json.dumps(manifest));target.chmod(0o600);lock=Path(str(target)+'.lock');lock.touch(mode=0o600)
  return path,target,manifest
 def test_preview_redacted_and_readonly(self):
  with tempfile.TemporaryDirectory() as tmp:
   path,target,_=self.fixture(Path(tmp));before=path.read_bytes();result=m.preview(path,target)
   self.assertEqual(before,path.read_bytes());self.assertFalse(result['ready_for_cutover']);self.assertFalse(result['r2_rechecked']);self.assertEqual(result['blockers'][0]['reason'],'legacy_message_delivery_policy_required');self.assertNotIn('customer-secret',json.dumps(result))
 def test_fresh_copy_requires_flag_and_blocks_ownership_drift(self):
  with tempfile.TemporaryDirectory() as tmp:
   path,target,manifest=self.fixture(Path(tmp));db=sqlite3.connect(path);db.execute('PRAGMA user_version=7');db.close()
   with self.assertRaises(ValueError):m.preview(path,target)
   report=m.preview(path,target,allow_fresh_copy=True);self.assertFalse(report['same_snapshot_digest']);self.assertIn('fresh_copy_ownership_baseline_not_compared',[v['reason'] for v in report['blockers']]);self.assertFalse(report['ready_for_cutover'])
 def test_new_empty_quality_table_is_reconciled_but_blocked(self):
  with tempfile.TemporaryDirectory() as tmp:
   path,target,_=self.fixture(Path(tmp))
   with closing(sqlite3.connect(path)) as db, db: db.execute('CREATE TABLE unit_quality_events(id INTEGER,photo_url TEXT,photo_public_id TEXT)')
   with self.assertRaises(ValueError):m.preview(path,target)
   result=m.preview(path,target,allow_fresh_copy=True)
   self.assertIn('quality_table_added_after_staging',[x['reason'] for x in result['blockers']])
   self.assertFalse(result['ready_for_cutover'])
   with closing(sqlite3.connect(path)) as db, db: db.execute("INSERT INTO unit_quality_events VALUES (3,'https://res.cloudinary.com/dce9cwtpw/image/upload/new.jpg','new')")
   with self.assertRaises(ValueError):m.preview(path,target,allow_fresh_copy=True)
 def test_manifest_mismatch_or_unverified_rejected(self):
  with tempfile.TemporaryDirectory() as tmp:
   path,target,manifest=self.fixture(Path(tmp));manifest['objects'][0]['verified']=False;target.write_text(json.dumps(manifest))
   with self.assertRaises(ValueError):m.preview(path,target)
   manifest['objects'][0]['verified']=True;manifest['source_sha256']='0'*64;target.write_text(json.dumps(manifest))
   with self.assertRaises(ValueError):m.preview(path,target)
if __name__=='__main__':unittest.main()

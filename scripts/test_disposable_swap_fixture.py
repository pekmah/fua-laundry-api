import hashlib
import os
import sqlite3
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch
import disposable_swap_fixture as module
from disposable_swap_fixture import AppliedStateUnknown, apply_fixture, restore_fixture

class SwapTest(unittest.TestCase):
 def setUp(self):
  self.tmp=tempfile.TemporaryDirectory();self.dir=Path(self.tmp.name).resolve();self.src=self.dir/'source.db';self.cand=self.dir/'candidate.db';self.bak=self.dir/'backup.db'
  for p,n in ((self.src,1),(self.cand,2)):
   db=sqlite3.connect(p);db.execute('CREATE TABLE items(id INTEGER PRIMARY KEY)');db.execute('INSERT INTO items VALUES(?)',(n,));db.commit();db.close();p.chmod(0o600)
  self.a=hashlib.sha256(self.src.read_bytes()).hexdigest();self.b=hashlib.sha256(self.cand.read_bytes()).hexdigest()
 def tearDown(self):self.tmp.cleanup()
 def apply(self):return apply_fixture(self.src,self.cand,self.bak,source_sha256=self.a,candidate_sha256=self.b)
 def test_apply_backup_and_restore(self):
  self.assertFalse(self.apply()['production_authorized']);self.assertEqual(self.src.read_bytes(),self.cand.read_bytes())
  self.assertEqual(hashlib.sha256(self.bak.read_bytes()).hexdigest(),self.a)
  self.assertFalse(restore_fixture(self.src,self.bak,source_sha256=self.a,candidate_sha256=self.b)['production_authorized']);self.assertEqual(hashlib.sha256(self.src.read_bytes()).hexdigest(),self.a)
 def test_changed_after_apply_blocks_restore(self):
  self.apply();db=sqlite3.connect(self.src);db.execute('INSERT INTO items VALUES(3)');db.commit();db.close();before=self.src.read_bytes()
  with self.assertRaisesRegex(ValueError,'reconcile'):restore_fixture(self.src,self.bak,source_sha256=self.a,candidate_sha256=self.b)
  self.assertEqual(before,self.src.read_bytes())
 def test_post_rename_fsync_failure_reports_unknown_and_preserves_backup(self):
  original=module._sync;calls=[]
  def fail_second(path):
   calls.append(path)
   if len(calls)==2:raise OSError('synthetic fsync failure')
   return original(path)
  with patch.object(module,'_sync',side_effect=fail_second):
   with self.assertRaises(AppliedStateUnknown):self.apply()
  self.assertEqual(hashlib.sha256(self.bak.read_bytes()).hexdigest(),self.a)
  self.assertEqual(hashlib.sha256(self.src.read_bytes()).hexdigest(),self.b)
 def test_symlink_and_sidecar_rejected(self):
  alias=self.dir/'alias';alias.symlink_to(self.cand)
  with self.assertRaises(ValueError):apply_fixture(self.src,alias,self.bak,source_sha256=self.a,candidate_sha256=self.b)
  sidecar=Path(str(self.src)+'-wal');sidecar.write_bytes(b'fixture')
  with self.assertRaisesRegex(ValueError,'sidecar'):self.apply()
  self.assertFalse(self.bak.exists())
 def test_bad_pin_and_existing_backup_do_not_replace(self):
  with self.assertRaises(ValueError):apply_fixture(self.src,self.cand,self.bak,source_sha256='0'*64,candidate_sha256=self.b)
  self.bak.write_bytes(b'preserve');self.bak.chmod(0o600)
  with self.assertRaises(FileExistsError):self.apply()
  self.assertEqual(self.bak.read_bytes(),b'preserve');self.assertEqual(hashlib.sha256(self.src.read_bytes()).hexdigest(),self.a)

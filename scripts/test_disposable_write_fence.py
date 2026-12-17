import os
from pathlib import Path
import sqlite3
import subprocess
import sys
import tempfile
import time
import unittest
from contextlib import closing
from disposable_write_fence import fenced_diagnostic


class FenceTest(unittest.TestCase):
 def setUp(self):
  self.tmp=tempfile.TemporaryDirectory();self.path=Path(self.tmp.name).resolve()/'fixture.db'
  db=sqlite3.connect(self.path)
  for name in ('messages','branch_image_outbox','branch_customer_notifications'):
   db.execute(f'CREATE TABLE {name}(id INTEGER PRIMARY KEY,status TEXT)')
  db.execute('CREATE TABLE data(id INTEGER PRIMARY KEY)');db.commit();db.close();self.path.chmod(0o600)
 def tearDown(self):self.tmp.cleanup()
 def writer(self):
  code="import sqlite3,sys; d=sqlite3.connect(sys.argv[1],timeout=0); d.execute('insert into data values(1)');d.commit();d.close()"
  return subprocess.run([sys.executable,'-c',code,str(self.path)],capture_output=True,text=True,timeout=5)
 def test_blocks_independent_writers_and_rolls_back(self):
  for mode in ('DELETE','WAL'):
   with self.subTest(mode=mode):
    db=sqlite3.connect(self.path);db.execute('PRAGMA journal_mode='+mode);db.close()
    with fenced_diagnostic(self.path) as (fence,report):
     self.assertTrue(report['same_file_writer_lock_held']);self.assertFalse(report['external_sends_drained']);self.assertFalse(report['production_authorized'])
     blocked=self.writer();self.assertNotEqual(blocked.returncode,0);self.assertIn('database is locked',blocked.stderr)
     fence.execute('insert into data values(2)')
     with self.assertRaises(sqlite3.DatabaseError): fence.execute('COMMIT')
    with closing(sqlite3.connect(self.path)) as check:self.assertEqual(check.execute('select count(*) from data').fetchone()[0],0)
    self.assertEqual(self.writer().returncode,0)
    db=sqlite3.connect(self.path);db.execute('delete from data');db.commit();db.close()
 def test_unresolved_messages_fail_and_release(self):
  db=sqlite3.connect(self.path);db.execute("insert into messages values(1,'unknown')");db.commit();db.close()
  with self.assertRaisesRegex(ValueError,'Unresolved'):
   with fenced_diagnostic(self.path): self.fail('must not enter')
  self.assertEqual(self.writer().returncode,0)
 def test_exception_and_expiration_rollback(self):
  with self.assertRaisesRegex(RuntimeError,'fixture'):
   with fenced_diagnostic(self.path) as (db,_):db.execute('insert into data values(2)');raise RuntimeError('fixture')
  with self.assertRaisesRegex(ValueError,'duration'):
   with fenced_diagnostic(self.path,max_seconds=0.001):time.sleep(.01)
  self.assertEqual(self.writer().returncode,0)
 def test_unsafe_file_and_replaced_file_refuse(self):
  self.path.chmod(0o644)
  with self.assertRaisesRegex(ValueError,'Unsafe'):
   with fenced_diagnostic(self.path):pass
  self.path.chmod(0o600)
  with self.assertRaisesRegex(ValueError,'replaced'):
   with fenced_diagnostic(self.path):
    self.path.rename(self.path.with_suffix('.old'));self.path.write_bytes(b'fixture');self.path.chmod(0o600)


if __name__=='__main__':unittest.main()

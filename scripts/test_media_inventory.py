import importlib.util
import json
import os
from pathlib import Path
import sqlite3
import tempfile
import unittest

spec=importlib.util.spec_from_file_location('media_inventory',Path(__file__).with_name('media_inventory.py'))
m=importlib.util.module_from_spec(spec);spec.loader.exec_module(m)

class InventoryTest(unittest.TestCase):
 def test_inventory_is_read_only_redacted_and_reports_problems(self):
  with tempfile.TemporaryDirectory() as tmp:
   path=Path(tmp)/'copy.db';db=sqlite3.connect(path)
   db.executescript('CREATE TABLE images(id INTEGER,url TEXT,public_id TEXT); CREATE TABLE unit_quality_events(id INTEGER,photo_url TEXT,photo_public_id TEXT); CREATE TABLE messages(id INTEGER,payload TEXT);')
   url='https://res.cloudinary.com/dce9cwtpw/image/upload/private-name.jpg?token=SECRET'
   db.execute('INSERT INTO images VALUES (1,?,?)',(url,'one'))
   db.execute('INSERT INTO unit_quality_events VALUES (2,?,?)',(url,'one'))
   db.execute('INSERT INTO unit_quality_events VALUES (3,NULL,?)',('missing',))
   db.execute('INSERT INTO images VALUES (4,?,?)',('https://evil.invalid/a','evil'))
   db.execute('INSERT INTO messages VALUES (5,?)',(json.dumps({'kind':'image','url':url,'recipient':'secret'}),))
   db.execute('INSERT INTO messages VALUES (6,?)',('{bad',))
   db.execute('INSERT INTO messages VALUES (7,?)',(json.dumps(url),))
   db.commit();db.close();before=path.read_bytes();result=m.inventory(path)
   self.assertEqual(before,path.read_bytes());self.assertEqual(result['counts'],{'references':5,'unique_exact_urls':2,'issues':3})
   self.assertNotIn('SECRET',json.dumps(result));self.assertNotIn('private-name',json.dumps(result))
   self.assertEqual({x['reason'] for x in result['issues']},{'missing_url','untrusted_origin','invalid_payload'})
 def test_explicit_legacy_and_malicious_origins(self):
  with tempfile.TemporaryDirectory() as tmp:
   path=Path(tmp)/'old.db'; db=sqlite3.connect(path)
   db.executescript('CREATE TABLE images(id INTEGER,url TEXT,public_id TEXT); CREATE TABLE messages(id INTEGER,payload TEXT);')
   for i,url in enumerate(['https://res.cloudinary.com/dce9cwtpw/../secret','https://res.cloudinary.com/dce9cwtpw/%252e%252e/secret','https://@res.cloudinary.com/dce9cwtpw/a'],1): db.execute('INSERT INTO images VALUES (?,?,?)',(i,url,'x'))
   db.commit();db.close()
   with self.assertRaises(ValueError):m.inventory(path)
   result=m.inventory(path,legacy=True)
   self.assertEqual(result['skipped_tables'],['unit_quality_events'])
   self.assertEqual([x['reason'] for x in result['issues']],['untrusted_origin']*3)
 def test_missing_schema_and_journal_rejected(self):
  with tempfile.TemporaryDirectory() as tmp:
   path=Path(tmp)/'copy.db';sqlite3.connect(path).close()
   with self.assertRaises(ValueError):m.inventory(path)
   Path(str(path)+'-wal').touch()
   with self.assertRaisesRegex(ValueError,'WAL'):m.inventory(path)

if __name__=='__main__':unittest.main()

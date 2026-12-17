import json
import os
from pathlib import Path
import sqlite3
import tempfile
import unittest
from service_collision_preview import preview

class PreviewTests(unittest.TestCase):
 def setUp(self):
  self.tmp=tempfile.TemporaryDirectory();self.path=Path(self.tmp.name).resolve()/'fixture.db';self.db=sqlite3.connect(self.path)
  self.db.execute('PRAGMA journal_mode=WAL');self.db.executescript('''CREATE TABLE users(id INTEGER,active INTEGER);CREATE TABLE organisations(id INTEGER,active INTEGER);CREATE TABLE branches(id INTEGER,organisation_id INTEGER,active INTEGER);CREATE TABLE branch_memberships(user_id INTEGER,branch_id INTEGER,role TEXT,active INTEGER);CREATE TABLE laundry_categories(id INTEGER,owner_id INTEGER,branch_id INTEGER,name TEXT,unit TEXT,unit_price INTEGER,active INTEGER);CREATE TABLE laundry_items(id INTEGER,laundry_category_id INTEGER);INSERT INTO users VALUES(1,1),(2,1);INSERT INTO organisations VALUES(1,1);INSERT INTO branches VALUES(1,1,1),(2,1,1);INSERT INTO branch_memberships VALUES(1,1,'owner',1),(2,1,'owner',1);INSERT INTO laundry_categories VALUES(1,1,NULL,' Wash ','piece',50,1),(2,2,NULL,'wash','piece',50,1),(3,NULL,2,'wash','piece',50,1);INSERT INTO laundry_items VALUES(1,2),(2,2);''');self.db.commit();self.plan={'assignments':[{'userId':1,'branchId':1},{'userId':2,'branchId':1}],'collisions':[{'branchId':1,'keepId':1,'duplicateIds':[2]}]}
 def tearDown(self): self.db.close();self.tmp.cleanup()
 def test_preview_preserves_rows_and_references(self):
  before=self.path.read_bytes();result=preview(self.path,self.plan);self.assertEqual(result['choices'][0]['referencesByServiceId'],{'1':0,'2':2});self.assertFalse(result['migrationAuthorized']);self.assertEqual(before,self.path.read_bytes())
 def test_refuses_implicit_choices_variants_and_branch_move(self):
  for choice in [[],[{'branchId':1,'keepId':1,'duplicateIds':[3]}],[{'branchId':1,'keepId':1,'duplicateIds':[2,2]}]]:
   with self.assertRaises(ValueError):preview(self.path,dict(self.plan,collisions=choice))
  self.db.execute('UPDATE laundry_categories SET unit_price=51 WHERE id=2');self.db.commit()
  with self.assertRaisesRegex(ValueError,'unit or price'):preview(self.path,self.plan)
  self.db.execute('UPDATE laundry_categories SET unit_price=50,branch_id=2 WHERE id=2');self.db.commit()
  with self.assertRaisesRegex(ValueError,'conflicts'):preview(self.path,self.plan)
 def test_fails_if_copy_changes_while_reading(self):
  def concurrent_change():
   other=sqlite3.connect(self.path);other.execute("UPDATE laundry_categories SET unit_price=75 WHERE id=2");other.commit();other.close()
  with self.assertRaisesRegex(ValueError,'changed during preview'):preview(self.path,self.plan,concurrent_change)
 def test_refuses_missing_collision_group(self):
  self.db.execute("INSERT INTO laundry_categories VALUES(4,1,NULL,'shirt','piece',20,1),(5,2,NULL,'SHIRT','piece',20,1)");self.db.commit()
  with self.assertRaisesRegex(ValueError,'Every collision'):preview(self.path,self.plan)
 def test_denies_symlink_and_hardlink(self):
  link=self.path.parent/'link.db';link.symlink_to(self.path)
  with self.assertRaisesRegex(ValueError,'Symlink'):preview(link,self.plan)
  link.unlink();os.link(self.path,link)
  with self.assertRaisesRegex(ValueError,'hard links'):preview(self.path,self.plan)
if __name__=='__main__':unittest.main()

import hashlib
import sqlite3
import tempfile
import unittest
from pathlib import Path
from r2_assignment_evidence import verify


class EvidenceTest(unittest.TestCase):
 def setUp(self):
  self.temp=tempfile.TemporaryDirectory();self.path=Path(self.temp.name).resolve()/'snapshot.db';self.bytes=b'synthetic';self.mid='a'*32
  db=sqlite3.connect(self.path)
  db.executescript('CREATE TABLE users(id INTEGER PRIMARY KEY); CREATE TABLE branches(id INTEGER PRIMARY KEY); INSERT INTO users VALUES(1);CREATE TABLE orders(id INTEGER PRIMARY KEY,owner_id INTEGER,branch_id INTEGER);CREATE TABLE images(id INTEGER PRIMARY KEY,order_id INTEGER,url TEXT,public_id TEXT);CREATE TABLE private_media(id TEXT,image_id INTEGER,object_key TEXT,size_bytes INTEGER,sha256 TEXT,content_type TEXT);CREATE TABLE unit_quality_events(photo_url TEXT,photo_public_id TEXT);CREATE TABLE messages(id INTEGER PRIMARY KEY,order_id INTEGER,status TEXT,template_name TEXT,payload TEXT);INSERT INTO orders VALUES(1,1,NULL);INSERT INTO messages VALUES(1,1,"accepted","order_image",\'{"kind":"image","url":"historical"}\');')
  db.execute('INSERT INTO images VALUES(1,1,?,?)',('/private-media/'+self.mid,'private:'+self.mid));db.execute('INSERT INTO private_media VALUES(?,?,?,?,?,?)',(self.mid,1,'migration-staging/'+'b'*32+'/'+'c'*64,len(self.bytes),hashlib.sha256(self.bytes).hexdigest(),'image/png'));db.commit();db.close()
 def tearDown(self):self.temp.cleanup()
 def test_snapshot_evidence_is_read_only_and_non_authorizing(self):
  before=self.path.read_bytes();r=verify(self.path,lambda k,n:self.bytes)
  self.assertEqual(r['images_matched_supplied_reader'],1);self.assertFalse(r['production_authorized']);self.assertEqual(self.path.read_bytes(),before)
 def test_corruption_and_uncertain_message_are_rejected(self):
  with self.assertRaises(ValueError):verify(self.path,lambda k,n:b'wrong')
  db=sqlite3.connect(self.path);db.execute("UPDATE messages SET status='sending'");db.commit();db.close()
  with self.assertRaises(ValueError):verify(self.path,lambda k,n:self.bytes)
 def test_quality_photo_rejected(self):
  db=sqlite3.connect(self.path);db.execute("INSERT INTO unit_quality_events VALUES('/private-media/quality','private:quality')");db.commit();db.close()
  with self.assertRaises(ValueError):verify(self.path,lambda k,n:self.bytes)
 def test_orphan_duplicate_and_mutation_are_rejected(self):
  db=sqlite3.connect(self.path);db.execute('UPDATE orders SET owner_id=99');db.commit();db.close()
  with self.assertRaises(ValueError):verify(self.path,lambda k,n:self.bytes)
  db=sqlite3.connect(self.path);db.execute('UPDATE orders SET owner_id=1');db.execute('INSERT INTO private_media SELECT * FROM private_media');db.commit();db.close()
  with self.assertRaises(ValueError):verify(self.path,lambda k,n:self.bytes)
  db=sqlite3.connect(self.path);db.execute('DELETE FROM private_media WHERE rowid=(SELECT max(rowid) FROM private_media)');db.commit();db.close()
  def mutate(k,n):
   db=sqlite3.connect(self.path);db.execute("UPDATE messages SET payload='{}'");db.commit();db.close();return self.bytes
  with self.assertRaises(ValueError):verify(self.path,mutate)
 def test_symlink_and_hardlink_rejected(self):
  symlink=self.path.parent/'link.db';symlink.symlink_to(self.path)
  with self.assertRaises(ValueError):verify(symlink,lambda k,n:self.bytes)
  symlink.unlink();hardlink=self.path.parent/'hard.db';hardlink.hardlink_to(self.path)
  with self.assertRaises(ValueError):verify(self.path,lambda k,n:self.bytes)


if __name__=='__main__':unittest.main()

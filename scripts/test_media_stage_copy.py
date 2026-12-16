import hashlib
import json
import os
from pathlib import Path
import sqlite3
import tempfile
import unittest
import media_stage_copy as m

class StageTest(unittest.TestCase):
 def test_copy_verifies_and_does_not_modify_source_or_leak_url(self):
  with tempfile.TemporaryDirectory() as tmp:
   root=Path(tmp); dbpath=root/'copy.db'; db=sqlite3.connect(dbpath)
   db.executescript('CREATE TABLE images(id INTEGER,url TEXT,public_id TEXT); CREATE TABLE messages(id INTEGER,payload TEXT);')
   url='https://res.cloudinary.com/dce9cwtpw/image/upload/secret.jpg?token=SECRET'
   db.execute('INSERT INTO images VALUES (1,?,?)',(url,'p'));db.execute('INSERT INTO messages VALUES (2,?)',(json.dumps(url),));db.commit();db.close()
   original=dbpath.read_bytes();config=root/'conf';config.mkdir(mode=0o700); marker=root/'config-path';marker.write_text(str(config));binary=root/'wrangler';binary.touch()
   previous=(m.CONFIG_PATH,m.WRANGLER);m.CONFIG_PATH=str(marker);m.WRANGLER=str(binary);objects={}
   data=b'\x89PNG\r\n\x1a\nimage'
   def fetch(value):self.assertEqual(value,url);return data,'image/png'
   def run(args,env):
    self.assertEqual(env['CLOUDFLARE_ACCOUNT_ID'],m.ACCOUNT);self.assertEqual(env['XDG_CONFIG_HOME'],str(config));self.assertEqual(env['HOME'],str(config));key=args[3];file=Path(args[args.index('--file')+1])
    if args[2]=='put':objects[key]=file.read_bytes()
    else:file.write_bytes(objects[key])
   try:
    manifest=root/'manifest.json';result=m.stage(dbpath,manifest,fetch,run);saved=json.loads(manifest.read_text())
    self.assertEqual(result['objects'],1);self.assertEqual(dbpath.read_bytes(),original);self.assertTrue(saved['complete']);self.assertTrue(saved['objects'][0]['verified']);self.assertEqual(len(saved['objects'][0]['rows']),2)
    self.assertNotIn('SECRET',manifest.read_text());self.assertNotIn('secret.jpg',manifest.read_text());self.assertEqual(os.stat(manifest).st_mode & 0o777,0o600)
    with self.assertRaises(FileExistsError):m.stage(dbpath,manifest,fetch,run)
   finally:m.CONFIG_PATH,m.WRANGLER=previous
 def test_failed_put_preserves_attempt_and_input(self):
  with tempfile.TemporaryDirectory() as tmp:
   root=Path(tmp); path=root/'copy.db';db=sqlite3.connect(path);db.executescript('CREATE TABLE images(id INTEGER,url TEXT,public_id TEXT); CREATE TABLE messages(id INTEGER,payload TEXT);')
   db.execute('INSERT INTO images VALUES (1,?,?)',('https://res.cloudinary.com/dce9cwtpw/image/upload/a','a'));db.commit();db.close()
   before=path.read_bytes();config=root/'conf';config.mkdir(mode=0o700);marker=root/'marker';marker.write_text(str(config));binary=root/'wrangler';binary.touch();old=(m.CONFIG_PATH,m.WRANGLER);m.CONFIG_PATH=str(marker);m.WRANGLER=str(binary)
   def fail(args,env):raise RuntimeError('ambiguous')
   try:
    out=root/'m.json'
    with self.assertRaises(RuntimeError):m.stage(path,out,lambda u:(b'\xff\xd8\xffx','image/jpeg'),fail)
    saved=json.loads(out.read_text());self.assertEqual(len(saved['objects']),1);self.assertFalse(saved['objects'][0]['verified']);self.assertEqual(before,path.read_bytes())
   finally:m.CONFIG_PATH,m.WRANGLER=old
 def test_resume_uncertain_put_and_changed_source(self):
  with tempfile.TemporaryDirectory() as tmp:
   root=Path(tmp);path=root/'copy.db';db=sqlite3.connect(path);db.executescript('CREATE TABLE images(id INTEGER,url TEXT,public_id TEXT); CREATE TABLE messages(id INTEGER,payload TEXT);')
   db.execute('INSERT INTO images VALUES (1,?,?)',('https://res.cloudinary.com/dce9cwtpw/image/upload/a','a'));db.commit();db.close()
   config=root/'conf';config.mkdir(mode=0o700);marker=root/'marker';marker.write_text(str(config));binary=root/'wrangler';binary.touch();old=(m.CONFIG_PATH,m.WRANGLER);m.CONFIG_PATH=str(marker);m.WRANGLER=str(binary);storage={};calls=[];data=b'\xff\xd8\xffx'
   def uncertain(args,env):
    calls.append(args[2]);key=args[3];file=Path(args[args.index('--file')+1])
    if args[2]=='put':storage[key]=file.read_bytes();raise RuntimeError('lost response')
    file.write_bytes(storage[key])
   try:
    out=root/'m.json'
    with self.assertRaises(RuntimeError):m.stage(path,out,lambda u:(data,'image/jpeg'),uncertain)
    result=m.stage(path,out,lambda u:self.fail('must not refetch'),uncertain,resume=True)
    self.assertEqual(calls,['put','get']);self.assertTrue(result['verified'])
    db=sqlite3.connect(path);db.execute('INSERT INTO images VALUES (2,?,?)',('https://res.cloudinary.com/dce9cwtpw/image/upload/b','b'));db.commit();db.close()
    with self.assertRaisesRegex(ValueError,'does not match'):m.stage(path,out,lambda u:(data,'image/jpeg'),uncertain,resume=True)
   finally:m.CONFIG_PATH,m.WRANGLER=old
 def test_bad_signature_is_rejected(self):
  with self.assertRaises(ValueError):m.image_type(b'<html>')
  self.assertEqual(m.image_type(b'\xff\xd8\xffdata'),'image/jpeg')
if __name__=='__main__':unittest.main()

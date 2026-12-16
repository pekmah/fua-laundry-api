import os, shutil, sqlite3, tempfile, unittest
from pathlib import Path
import media_rehearsal as r

class RehearsalTest(unittest.TestCase):
    def setUp(self):
        self.tmp=tempfile.TemporaryDirectory(); self.source=Path(self.tmp.name)/'source.sqlite'
        self.bun=shutil.which('bun')
        if not self.bun:self.skipTest('bun unavailable')
        env={'PATH':str(Path(self.bun).parent)+':/usr/bin:/bin','HOME':self.tmp.name,'NODE_ENV':'production','DATABASE_URL':self.source.as_uri(),'AUTH_SECRET':'fixture-secret-000000000000000000000000','LOG_LEVEL':'silent'}
        import subprocess
        subprocess.run([self.bun,'run','src/db/migrate.ts'],cwd=r.ROOT,env=env,check=True,stdout=subprocess.DEVNULL)
    def tearDown(self): self.tmp.cleanup()
    def test_completed_baseline_isolated(self):
        before=r.digest(self.source); result=r.rehearse(self.source,self.bun)
        try:
            self.assertEqual(before,r.digest(self.source)); self.assertTrue(result['source_unchanged']);self.assertTrue(result['no_delivery_attempted'])
            self.assertEqual(result['baseline_entries_after'],result['baseline_entries_total'])
        finally: shutil.rmtree(Path(result['disposable_copy']).parent)
    def test_old_known_baseline_upgrades(self):
        import hashlib, json
        self.source.unlink()
        entries=json.loads((r.ROOT/'src/db/baseline/meta/_journal.json').read_text())['entries'][:11]
        with sqlite3.connect(self.source) as db:
            db.execute('CREATE TABLE __drizzle_migrations (id INTEGER PRIMARY KEY, hash text NOT NULL, created_at numeric)')
            for e in entries:
                raw=(r.ROOT/'src/db/baseline'/f"{e['tag']}.sql").read_bytes()
                db.executescript(raw.decode())
                db.execute('INSERT INTO __drizzle_migrations (hash,created_at) VALUES (?,?)',(hashlib.sha256(raw).hexdigest(),e['when']))
        with sqlite3.connect(self.source) as db:
            db.execute("INSERT INTO orders (id,customer_name,customer_phone,total_amount,payment_amount,order_number,tracking_token) VALUES (1,'Fixture','000',1,1,'fixture','fixture')")
            db.execute("INSERT INTO messages (id,status,recipient,template_name,payload,order_id) VALUES (1,'accepted','fixture','fixture','fixture',1)")
        result=r.rehearse(self.source,self.bun)
        try:
            self.assertEqual(result['baseline_entries_before'],11)
            self.assertEqual(result['message_rows_unchanged'],1)
        finally:shutil.rmtree(Path(result['disposable_copy']).parent)
    def test_unknown_journal_refused(self):
        with sqlite3.connect(self.source) as db: db.execute("UPDATE __drizzle_migrations SET hash='wrong' WHERE created_at=(SELECT min(created_at) FROM __drizzle_migrations)")
        before=r.digest(self.source)
        with self.assertRaises(ValueError):r.rehearse(self.source,self.bun)
        self.assertEqual(before,r.digest(self.source))
    def test_sidecar_rejected(self):
        Path(str(self.source)+'-wal').touch()
        with self.assertRaises(ValueError):r.rehearse(self.source,self.bun)
if __name__=='__main__':unittest.main()

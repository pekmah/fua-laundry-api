import hashlib
import json
from pathlib import Path
import shutil
import sqlite3
import subprocess
import sys
import tempfile
import unittest
from contextlib import closing

import media_import_candidate as candidate
import media_stage_copy as stage
from media_rehearsal import ROOT, readonly


@unittest.skipUnless(shutil.which('bun'), 'Bun is required for the baseline migration')
class CandidateTest(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.source = self.root / 'source.sqlite'
        self.source.touch(mode=0o600)
        self.manifest = self.root / 'manifest.json'
        self.manifest.touch(mode=0o600)
        Path(str(self.manifest) + '.lock').touch(mode=0o600)
        self.bundle = self.root / 'bundle'
        self.objects = self.root / 'objects'
        self.objects.mkdir(mode=0o700)
        self.url = 'https://res.cloudinary.com/dce9cwtpw/image/upload/fixture.png'
        self.data = b'\x89PNG\r\n\x1a\nfixture'
        self.key = hashlib.sha256(self.url.encode()).hexdigest()
        self.image_file = self.objects / self.key
        self.image_file.touch(mode=0o600)
        self.image_file.write_bytes(self.data)
        baseline = ROOT / 'src/db/baseline'
        entries = json.loads((baseline / 'meta/_journal.json').read_text())['entries'][:8]
        with closing(sqlite3.connect(self.source)) as db, db:
            db.execute('CREATE TABLE __drizzle_migrations (id INTEGER PRIMARY KEY,hash text NOT NULL,created_at numeric)')
            for entry in entries:
                sql = (baseline / (entry['tag'] + '.sql')).read_bytes()
                db.executescript(sql.decode())
                db.execute('INSERT INTO __drizzle_migrations(hash,created_at) VALUES (?,?)',
                           (hashlib.sha256(sql).hexdigest(), entry['when']))
            db.execute("INSERT INTO users(id,name,email,password) VALUES(1,'Fixture','fixture@example.test','test')")
            db.execute("INSERT INTO orders(id,owner_id,customer_name,customer_phone,total_amount,payment_amount,order_number,tracking_token) VALUES(1,1,'Fixture','000',1,1,'fixture','fixture')")
            db.execute("INSERT INTO images(id,order_id,url,public_id) VALUES (2,1,?,?)", (self.url,'fixture'))
            db.execute("INSERT INTO messages(id,status,recipient,template_name,payload,order_id) VALUES(3,?,?,?,?,1)",
                       ('accepted','fixture','fixture',json.dumps(self.url)))
        self.stage()

    def stage(self):
        refs, info = stage.references(self.source)
        prefix = 'migration-staging/' + 'a' * 32 + '/'
        obj = dict(reference_sha256=self.key, key=prefix+self.key, rows=refs[self.key]['rows'],
                   verified=True, bytes=len(self.data), mime='image/png', sha256=hashlib.sha256(self.data).hexdigest())
        manifest = dict(version=1, account_id=stage.ACCOUNT, bucket=stage.BUCKET, prefix=prefix,
                        source_sha256=stage.file_digest(self.source), skipped_tables=info['skipped_tables'],
                        complete=True, objects=[obj])
        self.manifest.write_text(json.dumps(manifest))

    def prepare(self):
        return candidate.prepare(self.source, self.manifest, candidate.directory_reader(self.objects),
                                 self.bundle, shutil.which('bun'))

    def test_prepare_and_reverse(self):
        before = stage.file_digest(self.source)
        result = self.prepare()
        self.assertEqual(result['mapped'], 1)
        self.assertEqual(stage.file_digest(self.source), before)
        mapped = self.bundle / 'candidate.sqlite'
        ledger = (self.bundle / 'ledger.json').read_text()
        self.assertNotIn(self.url, ledger)
        self.assertNotIn('migration-staging', ledger)
        with closing(readonly(mapped)) as db:
            mid = db.execute('SELECT id FROM private_media WHERE image_id=2').fetchone()[0]
            self.assertEqual(db.execute('SELECT url,public_id FROM images').fetchone(),
                             ('/private-media/' + mid, 'private:' + mid))
            self.assertEqual(db.execute('SELECT status,payload FROM messages').fetchone(),
                             ('accepted', json.dumps(self.url)))
        restored = self.root / 'rollback'
        with self.assertRaises(FileExistsError):
            self.prepare()
        with self.assertRaises(ValueError):
            candidate.rollback(self.bundle, mapped, '0'*64, restored)
        candidate.rollback(self.bundle, mapped, result['ledger_sha256'], restored)
        self.assertEqual(stage.file_digest(restored / 'restored.sqlite'), before)
        with closing(sqlite3.connect(mapped)) as db, db:
            db.execute("UPDATE orders SET customer_name='New write'")
        with self.assertRaises(ValueError):
            candidate.rollback(self.bundle, mapped, result['ledger_sha256'], self.root / 'diverged')

    def test_drift_or_failed_notice(self):
        with closing(sqlite3.connect(self.source)) as db, db:
            db.execute("UPDATE messages SET status='failed'")
        with self.assertRaisesRegex(ValueError, 'digest'):
            self.prepare()
        self.stage()
        with self.assertRaisesRegex(ValueError, 'accepted'):
            self.prepare()
        self.assertFalse(self.bundle.exists())

    def test_changed_input_during_import(self):
        def drift(key, size):
            with closing(sqlite3.connect(self.source)) as db, db:
                db.execute("UPDATE orders SET customer_name='Concurrent edit'")
            return self.data
        with self.assertRaisesRegex(ValueError, 'Input drift'):
            candidate.prepare(self.source, self.manifest, drift, self.bundle, shutil.which('bun'))
        self.assertFalse(self.bundle.exists())

    def test_cli(self):
        cmd = [sys.executable, '-B', str(ROOT / 'scripts/media_import_candidate.py')]
        prepare = cmd + ['prepare', '--source', self.source, '--manifest', self.manifest,
                         '--objects', self.objects, '--output', self.bundle, '--bun', shutil.which('bun')]
        result = subprocess.run(prepare, capture_output=True, text=True, check=True)
        self.assertNotIn(self.url, result.stdout + result.stderr)
        ledger_digest = json.loads(result.stdout)['ledger_sha256']
        rollback = cmd + ['rollback', '--bundle', self.bundle, '--current', self.bundle / 'candidate.sqlite',
                          '--ledger-sha256', ledger_digest, '--output', self.root / 'roll']
        restored = subprocess.run(rollback, capture_output=True, text=True, check=True)
        self.assertEqual(json.loads(restored.stdout)['restored_sha256'], stage.file_digest(self.source))
        refused = subprocess.run(prepare, capture_output=True, text=True)
        self.assertNotEqual(refused.returncode, 0)
        self.assertNotIn(str(self.source), refused.stderr)
        self.assertNotIn(self.url, refused.stderr)

    def test_bad_bytes(self):
        self.image_file.write_bytes(b'X' * len(self.data))
        with self.assertRaisesRegex(ValueError, 'Object bytes'):
            self.prepare()
        self.assertFalse(self.bundle.exists())

    def test_shared_image(self):
        with closing(sqlite3.connect(self.source)) as db, db:
            db.execute("INSERT INTO images(id,order_id,url,public_id) VALUES(4,1,?,'another')", (self.url,))
        self.stage()
        with self.assertRaisesRegex(ValueError, 'blockers'):
            self.prepare()
        self.assertFalse(self.bundle.exists())

    def test_private_files_only(self):
        self.source.chmod(0o644)
        with self.assertRaises(ValueError):
            self.prepare()
        self.source.chmod(0o600)
        Path(str(self.source) + '-wal').touch()
        with self.assertRaises(ValueError):
            self.prepare()
        self.assertFalse(self.bundle.exists())

"""Rehearse explicit duplicate deactivation in memory; never writes source.

This is not a migration writer or approval. The source must be a private,
disposable copy accepted by service_collision_preview and use the exact local
baseline. IDs and historical items are retained unchanged.
"""
import hashlib
import json
from pathlib import Path
import sqlite3
from urllib.parse import quote
from service_collision_preview import preview

BASELINE = Path(__file__).resolve().parent.parent / 'src/db/baseline'

def rehearse(database, plan, expected_source_sha256, expected_plan_sha256):
    source = Path(database).resolve(strict=True)
    before = hashlib.sha256(source.read_bytes()).hexdigest()
    if any(Path(str(source) + suffix).exists() for suffix in ('-wal', '-journal')):
        raise ValueError('Standalone snapshot required')
    report = preview(database, plan)
    if hashlib.sha256(source.read_bytes()).hexdigest() != before:
        raise ValueError('Source changed after preview')
    plan_hash = hashlib.sha256(json.dumps(plan, sort_keys=True, separators=(',', ':')).encode()).hexdigest()
    if before != expected_source_sha256 or plan_hash != expected_plan_sha256:
        raise ValueError('Snapshot or reviewed plan changed')
    journal = json.loads((BASELINE / 'meta/_journal.json').read_text())['entries']
    src = sqlite3.connect('file:' + quote(str(source), safe='/') + '?mode=ro', uri=True)
    work = sqlite3.connect(':memory:')
    try:
        recorded = src.execute('SELECT hash,created_at FROM __drizzle_migrations ORDER BY created_at').fetchall()
        expected = [(hashlib.sha256((BASELINE / (entry['tag'] + '.sql')).read_bytes()).hexdigest(), entry['when']) for entry in journal]
        if recorded != expected: raise ValueError('Migration baseline mismatch')
        src.backup(work)
        work.execute('PRAGMA foreign_keys=ON')
        original_services = work.execute('SELECT * FROM laundry_categories ORDER BY id').fetchall()
        original_items = work.execute('SELECT * FROM laundry_items ORDER BY id').fetchall()
        with work:
            for group in report['choices']:
                for duplicate in group['duplicateIds']:
                    if work.execute('UPDATE laundry_categories SET active=0 WHERE id=? AND active=1', (duplicate,)).rowcount != 1:
                        raise ValueError('Service changed during rehearsal')
            if work.execute('SELECT * FROM laundry_items ORDER BY id').fetchall() != original_items:
                raise ValueError('Historical order items changed')
            assignments = {a['userId']: a['branchId'] for a in plan['assignments']}
            names = set()
            for owner, branch, name in work.execute('SELECT owner_id,branch_id,lower(trim(name)) FROM laundry_categories WHERE active=1'):
                key = (branch if branch is not None else assignments.get(owner), name)
                if key in names: raise ValueError('Active service collision remains')
                names.add(key)
            if work.execute('PRAGMA foreign_key_check').fetchone(): raise ValueError('Foreign key check failed')
        # Restore rows in the in-memory copy and compare every column.
        with work:
            for group in report['choices']:
                for duplicate in group['duplicateIds']:
                    work.execute('UPDATE laundry_categories SET active=1 WHERE id=?', (duplicate,))
        if work.execute('SELECT * FROM laundry_categories ORDER BY id').fetchall() != original_services:
            raise ValueError('Rollback did not restore service rows')
        if hashlib.sha256(source.read_bytes()).hexdigest() != before or any(Path(str(source) + suffix).exists() for suffix in ('-wal', '-journal')):
            raise ValueError('Source changed during rehearsal')
        return {'groups': report['collisionGroups'], 'sourceSha256': before, 'planSha256': plan_hash, 'journalMatchesRepository': True, 'schemaIndependentlyVerified': False, 'historicalItemsUnchanged': True, 'rollbackVerified': True, 'inMemoryOnly': True, 'migrationAuthorized': False}
    finally:
        work.close()
        src.close()

"""Prepare an offline Laundrio SQLite release. Never overwrite a database.

Fetch each R2 object independently into a private directory under its URL
digest (reference_sha256). This script verifies bytes, not their provenance.
Keep the returned ledger digest separately. Compare the source with a fresh
snapshot under a write freeze before activation. To revert, supply a snapshot
of the current candidate and the pinned ledger hash. Any intervening change
requires reconciliation. Never deploy the bundle or ledger with the API.
"""
import argparse
import hashlib
import json
import os
from pathlib import Path
import shutil
import sqlite3
import stat
from contextlib import closing

import media_import_rehearsal as mapping
from media_rehearsal import rehearse, readonly, message_evidence
from media_stage_copy import file_digest


def private(path, directory=False):
    info = path.lstat()
    valid = stat.S_ISDIR(info.st_mode) if directory else (
        stat.S_ISREG(info.st_mode) and info.st_nlink == 1)
    if not valid or info.st_uid != os.getuid() or info.st_mode & 0o077:
        raise ValueError("Expected a private, owned path")
    return path


def standalone(path):
    private(path)
    if any(os.path.lexists(str(path) + suffix) for suffix in ('-journal', '-wal', '-shm')):
        raise ValueError("Database has SQLite sidecars")
    return path


def copy_new(source, target):
    with source.open('rb') as src, target.open('xb') as dst:
        os.fchmod(dst.fileno(), 0o600)
        shutil.copyfileobj(src, dst)
        dst.flush()
        os.fsync(dst.fileno())
    if file_digest(target) != file_digest(source):
        raise ValueError("Database changed during copy")


def directory_reader(directory):
    root = private(Path(directory), directory=True)

    def read(key, size):
        name = key.rsplit('/', 1)[-1]  # Key and length checked by preview.
        path = private(root / name)
        with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW), 'rb') as stream:
            return stream.read(size + 1)

    return read


def check(path):
    with closing(readonly(standalone(path))) as db:
        if db.execute('PRAGMA integrity_check').fetchall() != [('ok',)] or db.execute('PRAGMA foreign_key_check').fetchone():
            raise ValueError("Database integrity failure")
        return message_evidence(db)[1:]


def sync_directory(path):
    fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def prepare(source, manifest, reader, output, bun):
    source = standalone(Path(source))
    manifest = private(Path(manifest))
    source_sha, manifest_sha = file_digest(source), file_digest(manifest)
    if json.loads(manifest.read_bytes(), object_pairs_hook=mapping.inventory.unique_pairs)['source_sha256'] != source_sha:
        raise ValueError("Source digest differs from staged snapshot")
    output = Path(output)
    output.mkdir(mode=0o700)  # Exclusive, immutable destination. Ledger written last.
    try:
        original = output / 'original.sqlite'
        upgraded = output / 'upgraded.sqlite'
        candidate = output / 'candidate.sqlite'
        copy_new(source, original)
        result = rehearse(original, bun)
        disposable = Path(result['disposable_copy'])
        try:
            copy_new(disposable, upgraded)
        finally:
            shutil.rmtree(disposable.parent)
        notices = check(upgraded)
        with closing(readonly(upgraded)) as db:
            triggers = db.execute("SELECT 1 FROM sqlite_schema WHERE type='trigger' AND lower(tbl_name) IN ('images','private_media') LIMIT 1")
            if triggers.fetchone():
                raise ValueError("Unreviewed media trigger")
        candidate_hash = None
        entries = []

        def capture(work, changes):
            nonlocal candidate_hash
            for mid, image_id, old, entry in changes:
                entries.append(dict(media_id=mid, image_id=image_id, order_id=old[2],
                                    owner_id=old[3], branch_id=old[4],
                                    message_id=next(r['id'] for r in entry['rows'] if r['table'] == 'messages'),
                                    reference_sha256=entry['reference_sha256'],
                                    public_id_sha256=hashlib.sha256(old[1].encode()).hexdigest(),
                                    content_sha256=entry['sha256'], size=entry['bytes']))
            candidate.touch(mode=0o600, exist_ok=False)
            with closing(sqlite3.connect(candidate)) as destination:
                work.backup(destination)
            candidate_hash = file_digest(standalone(candidate))
            with closing(readonly(candidate)) as persisted:
                for table in ('images', 'private_media', 'orders', 'messages'):
                    if mapping.rows(work, table) != mapping.rows(persisted, table):
                        raise ValueError("Persisted mapping differs from transaction")

        mapping._map_and_reverse(original, upgraded, manifest, reader, capture)
        if check(candidate) != notices:
            raise ValueError("Message audit changed")
        if (file_digest(standalone(source)) != source_sha or file_digest(original) != source_sha
                or file_digest(manifest) != manifest_sha or file_digest(standalone(candidate)) != candidate_hash):
            raise ValueError("Input drift")
        ledger = output / 'ledger.json'
        evidence = dict(version=1, original_sha256=source_sha, manifest_sha256=manifest_sha,
                        upgraded_sha256=file_digest(upgraded), candidate_sha256=candidate_hash,
                        history_before=result['baseline_entries_before'], history_after=result['baseline_entries_after'],
                        message_rows=notices[0], messages_sha256=notices[1], mappings=entries)
        with ledger.open('x') as stream:
            os.fchmod(stream.fileno(), 0o600)
            json.dump(evidence, stream, sort_keys=True, indent=2)
            stream.flush()
            os.fsync(stream.fileno())
        sync_directory(output)
        sync_directory(output.parent)
        return dict(mapped=len(entries), unchanged_messages=notices[0], candidate_sha256=evidence['candidate_sha256'],
                    ledger_sha256=file_digest(ledger), rollback_rehearsed=True)
    except BaseException:
        shutil.rmtree(output)
        raise


def rollback(bundle, current, ledger_sha256, output):
    """Restore the original schema into a new path only before any new writes."""
    root = private(Path(bundle), directory=True)
    raw = private(root / 'ledger.json').read_bytes()
    if hashlib.sha256(raw).hexdigest() != ledger_sha256:
        raise ValueError("Ledger changed")
    ledger = json.loads(raw)
    original = standalone(root / 'original.sqlite')
    current = standalone(Path(current))
    if ledger['version'] != 1 or file_digest(current) != ledger['candidate_sha256']:
        raise ValueError("Current snapshot diverged, reconcile new writes")
    if file_digest(original) != ledger['original_sha256']:
        raise ValueError("Backup changed")
    check(original)
    output = Path(output)
    output.mkdir(mode=0o700)
    try:
        restored = output / 'restored.sqlite'
        copy_new(original, restored)
        if file_digest(restored) != ledger['original_sha256'] or file_digest(standalone(current)) != ledger['candidate_sha256']:
            raise ValueError("Rollback input changed")
        sync_directory(output)
        sync_directory(output.parent)
        return dict(restored_sha256=ledger['original_sha256'])
    except BaseException:
        shutil.rmtree(output)
        raise


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    modes = parser.add_subparsers(dest='action', required=True)
    for action, names in [('prepare', ('source', 'manifest', 'objects', 'output', 'bun')),
                          ('rollback', ('bundle', 'current', 'ledger-sha256', 'output'))]:
        mode = modes.add_parser(action)
        for name in names:
            mode.add_argument('--' + name, required=True)
    args = vars(parser.parse_args())
    try:
        if args.pop('action') == 'prepare':
            print(json.dumps(prepare(reader=directory_reader(args.pop('objects')), **args)))
        else:
            print(json.dumps(rollback(**args)))
    except Exception:
        parser.exit(1, 'Offline migration refused. Check private inputs, exact hashes, schema and ownership.\n')

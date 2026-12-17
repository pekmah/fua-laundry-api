"""Disposable SQLite replacement fixture. Never a production cutover or fence.

Uses only private owned temp directories. Callers must independently prevent
concurrent writers: hashes are checkpoints and do not lock out replacement. A
write can occur between the last check and rename. An exception after rename
can leave the source changed; recovery must inspect actual state.
"""
import hashlib
from contextlib import closing
import os
from pathlib import Path
import shutil
import sqlite3
import stat
import tempfile
from urllib.parse import quote


class AppliedStateUnknown(RuntimeError):
    """Rename occurred but durability or readback was not confirmed."""

def _file(path):
    p = Path(os.path.abspath(path))
    if p != p.resolve(strict=True) or not p.is_relative_to(Path(tempfile.gettempdir()).resolve(strict=True)):
        raise ValueError('Only canonical temporary files accepted')
    a, parent = p.lstat(), p.parent.stat()
    if not stat.S_ISREG(a.st_mode) or a.st_nlink != 1 or a.st_uid != os.getuid() or a.st_mode & 0o077 or parent.st_uid != os.getuid() or parent.st_mode & 0o077:
        raise ValueError('Unsafe fixture file')
    if any(Path(str(p)+s).exists() or Path(str(p)+s).is_symlink() for s in ('-wal','-shm','-journal')):
        raise ValueError('Fixture has sidecar')
    return p


def _hash(path):
    with open(path,'rb') as file: return hashlib.file_digest(file,'sha256').hexdigest()


def _validate(path):
    with closing(sqlite3.connect('file:'+quote(str(path),safe='/')+'?mode=ro&immutable=1',uri=True)) as db:
        if db.execute('PRAGMA integrity_check').fetchone() != ('ok',) or db.execute('PRAGMA foreign_key_check').fetchone(): raise ValueError('Invalid fixture database')


def _copy(src, dst):
    fd=os.open(dst,os.O_WRONLY|os.O_CREAT|os.O_EXCL|os.O_NOFOLLOW,0o600)
    with os.fdopen(fd,'wb') as out, open(src,'rb') as inp:
        shutil.copyfileobj(inp,out); out.flush(); os.fsync(out.fileno())


def _sync(directory):
    fd=os.open(directory,os.O_RDONLY)
    try: os.fsync(fd)
    finally: os.close(fd)


def apply_fixture(source, candidate, backup, *, source_sha256, candidate_sha256):
    src, cand = _file(source), _file(candidate)
    bak=Path(os.path.abspath(backup))
    if src.parent != cand.parent or bak.parent != src.parent or len({src,cand,bak}) != 3: raise ValueError('Distinct same-directory fixtures required')
    if _hash(src)!=source_sha256 or _hash(cand)!=candidate_sha256: raise ValueError('Fixture pin mismatch')
    _validate(src);_validate(cand)
    _copy(src,bak);_sync(src.parent)
    if _hash(_file(bak))!=source_sha256: raise ValueError('Backup mismatch')
    staging=src.parent/('.swap-'+os.urandom(16).hex())
    try:
        _copy(cand,staging)
        if _hash(_file(staging))!=candidate_sha256 or _hash(_file(src))!=source_sha256 or _hash(_file(cand))!=candidate_sha256: raise ValueError('Fixture changed')
        os.replace(staging,src)
        try:
            _sync(src.parent)
            if _hash(_file(src))!=candidate_sha256: raise ValueError('Replacement readback mismatch')
        except Exception as error: raise AppliedStateUnknown('Fixture replacement state unknown; inspect source and backup') from error
        return {'fixture_replaced':True,'production_authorized':False}
    finally: staging.unlink(missing_ok=True)


def restore_fixture(source, backup, *, source_sha256, candidate_sha256):
    src, bak = _file(source), _file(backup)
    if src.parent!=bak.parent or src==bak: raise ValueError('Distinct same-directory fixtures required')
    if _hash(src)!=candidate_sha256: raise ValueError('Fixture changed; reconcile before restore')
    if _hash(bak)!=source_sha256: raise ValueError('Backup mismatch')
    _validate(bak)
    staging=src.parent/('.restore-'+os.urandom(16).hex())
    try:
        _copy(bak,staging)
        if _hash(_file(staging))!=source_sha256 or _hash(_file(src))!=candidate_sha256 or _hash(_file(bak))!=source_sha256: raise ValueError('Fixture changed')
        os.replace(staging,src)
        try:
            _sync(src.parent)
            if _hash(_file(src))!=source_sha256: raise ValueError('Restore readback mismatch')
        except Exception as error: raise AppliedStateUnknown('Fixture restore state unknown; inspect source and backup') from error
        return {'fixture_restored':True,'production_authorized':False}
    finally: staging.unlink(missing_ok=True)

"""Disposable same-file SQLite writer exclusion for diagnostic rehearsals only.

This is not a production fence or drain: it cannot stop already claimed sends,
other databases, non-SQLite writers or file replacement, and it always rolls
back. The caller must not release the connection transaction or retain it.
"""
from contextlib import contextmanager
import os
from pathlib import Path
import sqlite3
import stat
import tempfile
import time
from urllib.parse import quote
from cutover_message_preflight import inspect_messages


def _check_file(path):
    info = path.lstat()
    if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or info.st_uid != os.getuid() or info.st_mode & 0o077:
        raise ValueError('Unsafe disposable file')
    return info


@contextmanager
def fenced_diagnostic(database, *, max_seconds=30):
    if type(max_seconds) not in (int, float) or not 0 < max_seconds <= 60:
        raise ValueError('Invalid diagnostic duration')
    requested = Path(os.path.abspath(database)); path = requested.resolve(strict=True)
    root = Path(tempfile.gettempdir()).resolve(strict=True)
    if requested != path or not path.is_relative_to(root) or path == root:
        raise ValueError('Private disposable database required')
    parent = path.parent.stat()
    if parent.st_uid != os.getuid() or parent.st_mode & 0o077:
        raise ValueError('Private owned directory required')
    initial = _check_file(path)
    for suffix in ('-wal', '-shm', '-journal'):
        sidecar = Path(str(path) + suffix)
        if sidecar.exists() or sidecar.is_symlink(): _check_file(sidecar)
    db = sqlite3.connect('file:' + quote(str(path), safe='/') + '?mode=rw', uri=True, timeout=0, isolation_level=None)
    try:
        db.execute('PRAGMA busy_timeout=0')
        db.execute('PRAGMA foreign_keys=ON')
        db.execute('BEGIN IMMEDIATE')
        started = time.monotonic()
        current = _check_file(path)
        if (current.st_dev, current.st_ino) != (initial.st_dev, initial.st_ino): raise ValueError('Database replaced')
        if db.execute('PRAGMA integrity_check').fetchone()[0] != 'ok' or db.execute('PRAGMA foreign_key_check').fetchone(): raise ValueError('Invalid database')
        messages = inspect_messages(db)
        if not messages['no_unresolved_database_statuses']: raise ValueError('Unresolved message statuses')
        # Trusted diagnostic callers must not release the lock or attach files.
        # This is not a security boundary against a malicious Python caller.
        db.set_authorizer(lambda action, *_: sqlite3.SQLITE_DENY if action in (sqlite3.SQLITE_TRANSACTION, sqlite3.SQLITE_ATTACH, sqlite3.SQLITE_DETACH) else sqlite3.SQLITE_OK)
        yield db, {'same_file_writer_lock_held': True, 'no_unresolved_database_statuses': True,
                   'external_sends_drained': False, 'production_authorized': False}
        if not db.in_transaction: raise ValueError('Diagnostic transaction was released')
        if time.monotonic() - started > max_seconds: raise ValueError('Diagnostic exceeded duration')
        current = _check_file(path)
        if (current.st_dev, current.st_ino) != (initial.st_dev, initial.st_ino): raise ValueError('Database replaced')
    finally:
        db.set_authorizer(None)
        if db.in_transaction: db.execute('ROLLBACK')
        db.close()

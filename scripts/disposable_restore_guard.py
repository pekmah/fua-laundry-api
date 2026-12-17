"""Read-only disposable SQLite drift check; not a restore lock or authorization."""
import hashlib
import os
from pathlib import Path
import sqlite3
import stat
import tempfile
from urllib.parse import quote

def fingerprint(database):
    requested=Path(os.path.abspath(database)); path=requested.resolve(strict=True)
    root=Path(tempfile.gettempdir()).resolve(strict=True)
    if requested!=path or not path.is_relative_to(root) or path==root: raise ValueError('Disposable snapshot required')
    parent=path.parent.stat(); info=path.stat()
    if parent.st_uid!=os.getuid() or parent.st_mode&0o077 or info.st_uid!=os.getuid() or info.st_mode&0o077 or not stat.S_ISREG(info.st_mode) or info.st_nlink!=1: raise ValueError('Unsafe snapshot')
    if any(Path(str(path)+suffix).exists() for suffix in ('-wal','-journal')): raise ValueError('Snapshot sidecar present')
    before=hashlib.sha256(path.read_bytes()).hexdigest()
    db=sqlite3.connect('file:'+quote(str(path),safe='/')+'?mode=ro&immutable=1',uri=True)
    try:
        if db.execute('PRAGMA integrity_check').fetchone()[0]!='ok' or db.execute('PRAGMA foreign_key_check').fetchone(): raise ValueError('Invalid snapshot')
        schema=db.execute('SELECT type,name,tbl_name,sql FROM sqlite_master ORDER BY type,name').fetchall()
        tables=[r[0] for r in db.execute("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")]
        digest=hashlib.sha256(repr(schema).encode())
        for name in tables:
            q='"'+name.replace('"','""')+'"'
            digest.update(name.encode());digest.update(repr(db.execute('SELECT * FROM '+q+' ORDER BY rowid').fetchall()).encode())
    finally: db.close()
    if hashlib.sha256(path.read_bytes()).hexdigest()!=before or any(Path(str(path)+suffix).exists() for suffix in ('-wal','-journal')): raise ValueError('Snapshot changed')
    return digest.hexdigest()

def require_unchanged(database, checkpoint):
    if not isinstance(checkpoint,str) or len(checkpoint)!=64 or any(c not in '0123456789abcdef' for c in checkpoint): raise ValueError('Invalid checkpoint')
    if fingerprint(database)!=checkpoint: raise ValueError('Database changed after checkpoint; reconcile before restore')
    return {'unchanged':True,'restore_performed':False,'production_authorized':False}

"""Read-only, snapshot-bound R2 inventory verification; never authorizes assignment.

The caller supplies a bounded object reader. Tests use synthetic readers; live
evidence requires a separately reviewed reader using real R2 credentials.
No Cloudinary request, network writer or database writer is provided here.
"""
import hashlib
import json
import re
import os
import stat
import sqlite3
import tempfile
from pathlib import Path
from urllib.parse import quote


def verify(snapshot, read_object):
    requested=Path(os.path.abspath(snapshot));path=requested.resolve(strict=True)
    if requested!=path or not path.is_relative_to(Path(tempfile.gettempdir()).resolve(strict=True)):
        raise ValueError('Only non-symlinked disposable snapshots are accepted')
    info=path.stat();parent=path.parent.stat()
    if not stat.S_ISREG(info.st_mode) or info.st_nlink!=1 or info.st_uid!=os.getuid() or parent.st_uid!=os.getuid() or parent.st_mode & 0o077:
        raise ValueError('Snapshot must be private and owned')
    if any(Path(str(path)+suffix).exists() for suffix in ('-wal','-journal')):
        raise ValueError('Snapshot has active sidecars')
    def digest():
        with path.open('rb') as f: return hashlib.file_digest(f,'sha256').hexdigest()
    before=digest()
    db=sqlite3.connect('file:'+quote(str(path),safe='/')+'?mode=ro&immutable=1',uri=True)
    try:
        if db.execute('PRAGMA integrity_check').fetchone()[0]!='ok' or db.execute('PRAGMA foreign_key_check').fetchone():
            raise ValueError('Database integrity failed')
        rows=db.execute('SELECT i.id,i.order_id,i.url,i.public_id,o.owner_id,o.branch_id,p.id,p.object_key,p.size_bytes,p.sha256,p.content_type FROM images i LEFT JOIN orders o ON o.id=i.order_id LEFT JOIN private_media p ON p.image_id=i.id ORDER BY i.id').fetchall()
        if len({r[0] for r in rows})!=len(rows) or len({r[6] for r in rows})!=len(rows):
            raise ValueError('Duplicate image or registry reference')
        if db.execute('SELECT 1 FROM unit_quality_events WHERE photo_url IS NOT NULL OR photo_public_id IS NOT NULL LIMIT 1').fetchone():
            raise ValueError('Quality photos require separate reconciliation')
        if db.execute("SELECT 1 FROM messages WHERE status='sending' OR json_valid(payload)=0 LIMIT 1").fetchone():
            raise ValueError('In-flight or malformed messages require reconciliation')
        messages=db.execute('SELECT id,order_id,status,template_name,payload FROM messages ORDER BY id').fetchall()
        for image_id,order_id,url,public_id,owner,branch,mid,key,size,sha,mime in rows:
            if order_id is None or (owner is None and branch is None) or not isinstance(mid,str) or len(mid)!=32 or any(c not in '0123456789abcdef' for c in mid) or url!='/private-media/'+mid or public_id!='private:'+mid or not isinstance(key,str) or not re.fullmatch(r'(?:migration-staging|private-uploads)/[a-f0-9]{32}/[a-f0-9]{64}',key) or type(size) is not int or not 0<size<=20971520 or not isinstance(sha,str) or len(sha)!=64 or any(c not in '0123456789abcdef' for c in sha) or mime not in ('image/jpeg','image/png','image/gif','image/webp'):
                raise ValueError('Image registry or ownership invalid')
            if owner is not None and not db.execute('SELECT 1 FROM users WHERE id=?',(owner,)).fetchone(): raise ValueError('Image owner missing')
            if branch is not None and not db.execute('SELECT 1 FROM branches WHERE id=?',(branch,)).fetchone(): raise ValueError('Image branch missing')
            # Reader is supplied by caller and must enforce its own bounded
            # streaming and absence of side effects; this function cannot.
            data=read_object(key,size)
            if type(data) is not bytes or len(data)!=size or hashlib.sha256(data).hexdigest()!=sha:
                raise ValueError('Private object unavailable or changed')
        inventory=hashlib.sha256(json.dumps(rows,separators=(',',':')).encode()).hexdigest()
        history=hashlib.sha256(json.dumps(messages,separators=(',',':')).encode()).hexdigest()
    finally: db.close()
    if before!=digest() or any(Path(str(path)+suffix).exists() for suffix in ('-wal','-journal')):
        raise ValueError('Snapshot changed during verification')
    return {'snapshot_sha256':before,'inventory_sha256':inventory,'message_history_sha256':history,'images_matched_supplied_reader':len(rows),'reader_independently_verified':False,'production_authorized':False,'assignment_performed':False}

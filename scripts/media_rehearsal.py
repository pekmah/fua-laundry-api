#!/usr/bin/env python3
"""Rehearse the known baseline on a disposable SQLite copy; no cloud or message delivery."""
import argparse, hashlib, json, os, shutil, sqlite3, stat, subprocess, tempfile
from contextlib import closing
from pathlib import Path
from urllib.parse import quote

ROOT = Path(__file__).resolve().parents[1]

def digest(path):
    h=hashlib.sha256()
    with open(path,'rb') as f:
        for chunk in iter(lambda:f.read(1048576),b''): h.update(chunk)
    return h.hexdigest()

def readonly(path): return sqlite3.connect('file:'+quote(str(path),safe='/')+'?mode=ro&immutable=1',uri=True)

def message_evidence(db, columns=None):
    cols=[r[1] for r in db.execute('PRAGMA table_info(messages)')]
    if not cols or 'id' not in cols: raise ValueError('Missing message audit table')
    if columns is None: columns=cols
    if not set(columns)<=set(cols): raise ValueError('Message audit schema changed')
    quoted=','.join('"'+c.replace('"','""')+'"' for c in columns)
    h=hashlib.sha256(); count=0
    for row in db.execute('SELECT '+quoted+' FROM messages ORDER BY id'):
        # Encoding types and values into a digest avoids emitting payloads or recipients.
        h.update(repr(row).encode('utf-8','backslashreplace'));h.update(b'\0');count+=1
    return columns,count,h.hexdigest()

def history(db):
    entries=json.loads((ROOT/'src/db/baseline/meta/_journal.json').read_text())['entries']
    expected=[(hashlib.sha256((ROOT/'src/db/baseline'/f"{e['tag']}.sql").read_bytes()).hexdigest(),e['when']) for e in entries]
    rows=db.execute('SELECT hash,created_at FROM __drizzle_migrations ORDER BY created_at').fetchall()
    if not rows or len(rows)>len(expected) or rows!=expected[:len(rows)]: raise ValueError('Unknown migration history')
    return len(rows),len(expected)

def rehearse(source, bun):
    source=Path(source)
    if source.is_symlink(): raise ValueError('Symlink source rejected')
    source=source.resolve(strict=True)
    info=source.stat()
    if not stat.S_ISREG(info.st_mode) or info.st_uid!=os.getuid() or info.st_nlink!=1: raise ValueError('Unsafe source')
    if any(Path(str(source)+x).exists() for x in ('-wal','-journal')): raise ValueError('Source is not a standalone snapshot')
    if (ROOT/'.env').exists(): raise ValueError('Repository dotenv must be absent for isolated rehearsal')
    before=digest(source); work=Path(tempfile.mkdtemp(prefix='laundrio-rehearsal-')); target=work/'rehearsal.sqlite'
    try:
        fd=os.open(target,os.O_CREAT|os.O_EXCL|os.O_WRONLY,0o600);os.close(fd)
        with closing(readonly(source)) as src, closing(sqlite3.connect(target)) as dst:
            n,total=history(src); evidence=message_evidence(src)
            if src.execute('PRAGMA integrity_check').fetchone()!=('ok',) or src.execute('PRAGMA foreign_key_check').fetchone(): raise ValueError('Snapshot integrity failed')
            src.backup(dst)
        if digest(source)!=before or any(Path(str(source)+x).exists() for x in ('-wal','-journal')): raise ValueError('Source changed during backup')
        env={'PATH':str(Path(bun).resolve().parent)+':/usr/bin:/bin','HOME':str(work),'NODE_ENV':'production','DATABASE_URL':target.as_uri(),'AUTH_SECRET':'local-rehearsal-only-000000000000000000','LOG_LEVEL':'silent'}
        result=subprocess.run([str(Path(bun).resolve()),'--no-env-file','--no-install','run','src/db/migrate.ts'],cwd=ROOT,env=env,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL,timeout=120)
        if result.returncode: raise ValueError('Baseline migration refused or failed')
        if any(Path(str(target)+x).exists() for x in ('-wal','-journal')): raise ValueError('Rehearsal has active sidecars')
        with closing(readonly(target)) as db:
            after_n,after_total=history(db)
            if after_n!=after_total or message_evidence(db,evidence[0])!=evidence: raise ValueError('History or message audit changed')
            if db.execute('PRAGMA integrity_check').fetchone()!=('ok',) or db.execute('PRAGMA foreign_key_check').fetchone(): raise ValueError('Rehearsal integrity failed')
        if digest(source)!=before or any(Path(str(source)+x).exists() for x in ('-wal','-journal')): raise ValueError('Source changed during rehearsal')
        return {'disposable_copy':str(target),'source_sha256':before,'baseline_entries_before':n,'baseline_entries_after':after_n,'baseline_entries_total':total,'message_rows_unchanged':evidence[1],'source_unchanged':True,'no_delivery_attempted':True}
    except BaseException:
        shutil.rmtree(work,ignore_errors=True)
        raise

def main():
    p=argparse.ArgumentParser(description=__doc__);p.add_argument('sqlite_copy');p.add_argument('--bun',required=True);args=p.parse_args()
    try: print(json.dumps(rehearse(args.sqlite_copy,args.bun),indent=2))
    except Exception: p.exit(1,'Rehearsal refused or failed. The supplied database was not modified.\n')
if __name__=='__main__':main()

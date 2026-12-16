"""In-memory-only import rehearsal. This module has no production writer or CLI.

The supplied object reader is a test double; successful results do not verify R2.
Both database inputs must be standalone copies, never a live database.
"""
import hashlib
import sqlite3
import uuid
from contextlib import closing
from pathlib import Path
import media_import_preview as inventory
import media_rehearsal as baseline
import media_stage_copy as stage


def rows(db, table, cols=None):
    names=[x[1] for x in db.execute('PRAGMA table_info("'+table+'")')]
    if not names or 'id' not in names: raise ValueError('Required table missing')
    if cols is None: cols=names
    if not set(cols)<=set(names): raise ValueError('Schema incompatible')
    fields=','.join('"'+x.replace('"','""')+'"' for x in cols)
    return cols,db.execute('SELECT '+fields+' FROM "'+table+'" ORDER BY id').fetchall()


def rehearsal(original_copy, upgraded_copy, manifest, fake_store):
    """Return counts only; fake_store(key, max_bytes) supplies synthetic object bytes."""
    original=Path(original_copy).resolve(strict=True); upgraded=Path(upgraded_copy).resolve(strict=True)
    for p in (original,upgraded):
        if any(Path(str(p)+suffix).exists() for suffix in ('-wal','-journal')): raise ValueError('Snapshot sidecar exists')
    orig_hash=stage.file_digest(original); upgraded_hash=stage.file_digest(upgraded)
    original_refs, original_report=stage.references(original)
    upgraded_refs, upgraded_report=stage.references(upgraded)
    if original_refs != upgraded_refs: raise ValueError('Media references changed')
    report=inventory.preview(upgraded,manifest,allow_fresh_copy=True)
    if report['staged_source_sha256'] != orig_hash or report['staged_skipped_tables'] != original_report['skipped_tables']: raise ValueError('Original is not the staged source')
    allowed={'fresh_copy_ownership_baseline_not_compared','quality_table_added_after_staging','legacy_message_delivery_policy_required'}
    if any(b['reason'] not in allowed for b in report['blockers']): raise ValueError('Unresolved mapping blockers')
    with closing(baseline.readonly(original)) as src, closing(baseline.readonly(upgraded)) as dst, closing(sqlite3.connect(':memory:')) as work:
        baseline.history(src)
        n,total=baseline.history(dst)
        if n!=total: raise ValueError('Upgraded baseline incomplete')
        for table in ('orders','images','messages'):
            columns,before=rows(src,table)
            if rows(dst,table,columns)[1]!=before: raise ValueError('Original rows changed')
        for table in ('users','branches','organisations','branch_memberships'):
            original_cols=[x[1] for x in src.execute('PRAGMA table_info("'+table+'")')]
            upgraded_cols=[x[1] for x in dst.execute('PRAGMA table_info("'+table+'")')]
            if original_cols:
                if rows(src,table,original_cols)[1] != rows(dst,table,original_cols)[1]: raise ValueError('Ownership hierarchy changed')
            elif upgraded_cols and dst.execute('SELECT 1 FROM "'+table+'" LIMIT 1').fetchone(): raise ValueError('New ownership hierarchy lacks baseline evidence')
        order_cols=[x[1] for x in src.execute('PRAGMA table_info(orders)')]
        if 'owner_id' not in order_cols: raise ValueError('Original owner evidence unavailable')
        if 'branch_id' not in order_cols and dst.execute('SELECT 1 FROM orders WHERE branch_id IS NOT NULL LIMIT 1').fetchone(): raise ValueError('Branch assignments lack baseline evidence')
        # Only known terminal outcomes are eligible; no dispatcher is invoked.
        if dst.execute("SELECT 1 FROM messages WHERE status NOT IN ('accepted','failed','canceled') OR status IS NULL LIMIT 1").fetchone(): raise ValueError('Uncertain message delivery')
        dst.backup(work)
        work.execute('PRAGMA foreign_keys=ON')
        if work.execute('SELECT 1 FROM private_media LIMIT 1').fetchone(): raise ValueError('Existing media registry requires separate reconciliation')
        count=0
        with work:
            for entry in report['entries']:
                images=[r for r in entry['rows'] if r['table']=='images']
                if len(images)!=1 or any(r['table']=='unit_quality_events' for r in entry['rows']): raise ValueError('Only one image parent is supported')
                row=images[0]
                if row['scope']['state']!='assigned': raise ValueError('Missing owner or branch')
                for linked in entry['rows']:
                    if linked['table']=='messages' and (linked['scope'].get('order_id') != row['scope'].get('order_id') or linked['scope'].get('owner_id') != row['scope'].get('owner_id') or linked['scope'].get('branch_id') != row['scope'].get('branch_id')): raise ValueError('Message scope differs from image')
                data=fake_store(entry['key'],entry['bytes'])
                if type(data) is not bytes or len(data)!=entry['bytes'] or hashlib.sha256(data).hexdigest()!=entry['sha256'] or stage.image_type(data)!=entry['mime']: raise ValueError('Object bytes mismatch')
                work.execute('INSERT INTO private_media (id,object_key,image_id,content_type,size_bytes,sha256) VALUES (?,?,?,?,?,?)',(uuid.uuid4().hex,entry['key'],row['id'],entry['mime'],entry['bytes'],entry['sha256']))
                count+=1
            for table in ('orders','images','messages'):
                cols,before=rows(dst,table)
                if rows(work,table,cols)[1]!=before: raise ValueError('Import modified existing rows')
            if work.execute('PRAGMA foreign_key_check').fetchone(): raise ValueError('Import violated foreign keys')
            if work.execute('SELECT count(*) FROM private_media').fetchone()[0]!=count: raise ValueError('Incomplete mapping')
    for p,h in ((original,orig_hash),(upgraded,upgraded_hash)):
        if stage.file_digest(p)!=h or any(Path(str(p)+suffix).exists() for suffix in ('-wal','-journal')): raise ValueError('Snapshot changed')
    return {'mapped_images':count,'messages_preserved':True,'source_copies_unchanged':True,'fake_store_only':True,'r2_rechecked':False,'live_import_available':False,'legacy_message_delivery_policy_still_required':True}

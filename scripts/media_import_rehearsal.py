"""In-memory-only import rehearsal. This module has no production writer or CLI.

The supplied object reader is a test double; successful results do not verify R2.
Both database inputs must be standalone copies, never a live database.
"""
import hashlib
import re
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
    return _map_and_reverse(original_copy, upgraded_copy, manifest, fake_store)


def verify_with_fake_readers(original_copy, upgraded_copy, manifest, fake_store, fake_public_probe):
    """Exercise object and public-copy checks with test doubles only.

    This invokes the existing snapshot, ownership, byte and rollback checks.
    Probe results are synthetic assertions, not proof of provider deletion or
    permission to alter the backfill gate. This function supplies no network
    or storage writer; its callbacks must be test doubles without side effects.
    """
    original_digest = stage.file_digest(Path(original_copy).resolve(strict=True))
    upgraded_digest = stage.file_digest(Path(upgraded_copy).resolve(strict=True))
    result = rehearsal(original_copy, upgraded_copy, manifest, fake_store)
    report = inventory.preview(Path(upgraded_copy).resolve(strict=True), manifest, allow_fresh_copy=True)
    if report.get('staged_source_sha256') != original_digest:
        raise ValueError('Rehearsal source changed')
    entries = report.get('entries')
    if not isinstance(entries, list) or not entries:
        raise ValueError('No historical media evidence to verify')
    references = set()
    for entry in entries:
        ref = entry.get('reference_sha256')
        if not isinstance(ref, str) or not re.fullmatch(r'[a-f0-9]{64}', ref) or ref in references:
            raise ValueError('Invalid or duplicate reference')
        references.add(ref)
        # Only a fingerprint reaches the probe; do not return URLs, object keys
        # or probe responses to the caller. Any uncertainty blocks rehearsal.
        if fake_public_probe(ref) != 'verified_absent':
            raise ValueError('Public copy present or status unknown')
    if stage.file_digest(Path(original_copy).resolve(strict=True)) != original_digest or stage.file_digest(Path(upgraded_copy).resolve(strict=True)) != upgraded_digest:
        raise ValueError('Rehearsal snapshot changed')
    return {**result, 'original_sha256':original_digest, 'upgraded_sha256':upgraded_digest, 'synthetic_public_checks':len(references), 'public_retirement_verified':False, 'cutover_authorized':False}


def _map_and_reverse(original_copy, upgraded_copy, manifest, read_bytes, capture=None):
    """Map in memory, optionally snapshot the candidate, then verify reversal."""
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
        if capture is not None:
            if not report['entries'] or dst.execute("SELECT 1 FROM messages WHERE status != 'accepted' LIMIT 1").fetchone():
                raise ValueError("Only accepted notices can be preserved in this migration")
            if dst.execute("SELECT 1 FROM private_uploads LIMIT 1").fetchone():
                raise ValueError("Unexpected preexisting private uploads")
            if dst.execute("SELECT count(*) FROM images").fetchone()[0] != len(report['entries']):
                raise ValueError("Unexpected image count")
        dst.backup(work)
        work.execute('PRAGMA foreign_keys=ON')
        if work.execute('SELECT 1 FROM private_media LIMIT 1').fetchone(): raise ValueError('Existing media registry requires separate reconciliation')
        count=0; rollback=[]
        with work:
            for entry in report['entries']:
                images=[r for r in entry['rows'] if r['table']=='images']
                if len(images)!=1 or any(r['table']=='unit_quality_events' for r in entry['rows']): raise ValueError('Only one image parent is supported')
                row=images[0]
                if row['scope']['state']!='assigned': raise ValueError('Missing owner or branch')
                if capture is not None and (len(entry['rows']) != 2 or sum(r['table']=='messages' for r in entry['rows']) != 1):
                    raise ValueError('Expected one accepted notice per staged image')
                for linked in entry['rows']:
                    if linked['table']=='messages' and (linked['scope'].get('order_id') != row['scope'].get('order_id') or linked['scope'].get('owner_id') != row['scope'].get('owner_id') or linked['scope'].get('branch_id') != row['scope'].get('branch_id')): raise ValueError('Message scope differs from image')
                data=read_bytes(entry['key'],entry['bytes'])
                if type(data) is not bytes or len(data)!=entry['bytes'] or hashlib.sha256(data).hexdigest()!=entry['sha256'] or stage.image_type(data)!=entry['mime']: raise ValueError('Object bytes mismatch')
                old=work.execute('SELECT i.url,i.public_id,i.order_id,o.owner_id,o.branch_id FROM images i JOIN orders o ON o.id=i.order_id WHERE i.id=?',(row['id'],)).fetchone()
                if not old or old[2:] != (row['scope'].get('order_id'),row['scope'].get('owner_id'),row['scope'].get('branch_id')) or hashlib.sha256(old[0].encode()).hexdigest()!=entry['reference_sha256']: raise ValueError('Image scope or source changed')
                mid=uuid.uuid4().hex
                work.execute('INSERT INTO private_media (id,object_key,image_id,content_type,size_bytes,sha256) VALUES (?,?,?,?,?,?)',(mid,entry['key'],row['id'],entry['mime'],entry['bytes'],entry['sha256']))
                updated=work.execute('UPDATE images SET url=?,public_id=? WHERE id=? AND url=? AND public_id=? AND order_id=? AND EXISTS (SELECT 1 FROM orders WHERE id=? AND owner_id IS ? AND branch_id IS ?)',(f'/private-media/{mid}',f'private:{mid}',row['id'],*old[:3],*old[2:]))
                if updated.rowcount!=1: raise ValueError('Image changed during mapping')
                rollback.append((mid,row['id'],old,entry))
                count+=1
            for table in ('orders','messages'):
                cols,before=rows(dst,table)
                if rows(work,table,cols)[1]!=before: raise ValueError('Import modified existing rows')
            for mid,image_id,old,entry in rollback:
                actual=work.execute('SELECT i.url,i.public_id,i.order_id,o.owner_id,o.branch_id,p.object_key,p.sha256,p.size_bytes,p.content_type FROM images i JOIN orders o ON o.id=i.order_id JOIN private_media p ON p.image_id=i.id AND p.id=? WHERE i.id=?',(mid,image_id)).fetchone()
                if actual!=(f'/private-media/{mid}',f'private:{mid}',*old[2:],entry['key'],entry['sha256'],entry['bytes'],entry['mime']): raise ValueError('Mapped resource changed')
            if work.execute('PRAGMA foreign_key_check').fetchone(): raise ValueError('Import violated foreign keys')
            if work.execute('SELECT count(*) FROM private_media').fetchone()[0]!=count: raise ValueError('Incomplete mapping')
        if capture is not None:
            capture(work, rollback)
        with work:
            for mid,image_id,old,entry in rollback:
                changed=work.execute('UPDATE images SET url=?,public_id=? WHERE id=? AND url=? AND public_id=? AND order_id=? AND EXISTS (SELECT 1 FROM orders WHERE id=? AND owner_id IS ? AND branch_id IS ?)',(old[0],old[1],image_id,f'/private-media/{mid}',f'private:{mid}',old[2],*old[2:]))
                if changed.rowcount!=1: raise ValueError('Image changed before rollback')
                deleted=work.execute('DELETE FROM private_media WHERE id=? AND image_id=? AND object_key=? AND sha256=? AND size_bytes=? AND content_type=?',(mid,image_id,entry['key'],entry['sha256'],entry['bytes'],entry['mime']))
                if deleted.rowcount!=1: raise ValueError('Mapping changed before rollback')
            for table in ('orders','images','messages'):
                cols,before=rows(dst,table)
                if rows(work,table,cols)[1]!=before: raise ValueError('Rollback did not restore source rows')
            if work.execute('SELECT 1 FROM private_media LIMIT 1').fetchone() or work.execute('PRAGMA foreign_key_check').fetchone(): raise ValueError('Rollback incomplete')
    for p,h in ((original,orig_hash),(upgraded,upgraded_hash)):
        if stage.file_digest(p)!=h or any(Path(str(p)+suffix).exists() for suffix in ('-wal','-journal')): raise ValueError('Snapshot changed')
    return {'mapped_images':count,'messages_preserved':True,'mapping_rollback_rehearsed':True,'source_copies_unchanged':True,'fake_store_only':True,'r2_rechecked':False,'live_import_available':False,'legacy_message_delivery_policy_still_required':True}

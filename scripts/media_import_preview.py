#!/usr/bin/env python3
"""Read-only reconciliation of a private R2 staging manifest with a SQLite copy.

Does not access R2 or change any database, message, public URL or object.
A verified copy is not a production authorization or a cutover plan.
"""
import argparse
import fcntl
import json
import os
from pathlib import Path
import re
import stat
import sqlite3
from urllib.parse import quote
import media_stage_copy as stage


def unique_pairs(pairs):
    out={}
    for key,value in pairs:
        if key in out: raise ValueError('Duplicate manifest key')
        out[key]=value
    return out

def positive(value): return type(value) is int and value>0

def preview(sqlite_copy, manifest_file, allow_fresh_copy=False):
    source=Path(sqlite_copy).resolve(strict=True)
    digest=stage.file_digest(source)
    refs,report=stage.references(source)
    if stage.file_digest(source)!=digest: raise ValueError('Source changed during inventory')
    manifest_path=Path(os.path.abspath(manifest_file)); lock_path=Path(str(manifest_path)+'.lock')
    # The stage process uses this stable lock inode even as it replaces its
    # manifest; do not create a lock in preview or accept concurrent staging.
    lock_fd=os.open(lock_path,os.O_RDONLY|os.O_NOFOLLOW)
    try:
        info=os.fstat(lock_fd)
        if not stat.S_ISREG(info.st_mode) or info.st_uid!=os.getuid() or info.st_mode & 0o077: raise ValueError('Invalid manifest lock')
        fcntl.flock(lock_fd,fcntl.LOCK_SH|fcntl.LOCK_NB)
        fd=os.open(manifest_path,os.O_RDONLY|os.O_NOFOLLOW)
        with os.fdopen(fd,'r') as stream:
            info=os.fstat(stream.fileno())
            if not stat.S_ISREG(info.st_mode) or info.st_uid!=os.getuid() or info.st_mode & 0o077: raise ValueError('Invalid manifest permissions')
            manifest=json.load(stream,object_pairs_hook=unique_pairs)
        prefix=manifest.get('prefix',''); objects=manifest.get('objects')
        if type(manifest.get('source_sha256')) is not str or not re.fullmatch(r'[a-f0-9]{64}',manifest['source_sha256']): raise ValueError('Invalid staged source digest')
        quality_added = allow_fresh_copy and manifest.get('source_sha256') != digest and manifest.get('skipped_tables') == ['unit_quality_events'] and report['skipped_tables'] == []
        if type(manifest.get('version')) is not int or manifest.get('version')!=1 or manifest.get('account_id')!=stage.ACCOUNT or manifest.get('bucket')!=stage.BUCKET or (manifest.get('source_sha256')!=digest and not allow_fresh_copy) or (manifest.get('skipped_tables')!=report['skipped_tables'] and not quality_added) or manifest.get('complete') is not True or not re.fullmatch(r'migration-staging/[a-f0-9]{32}/',prefix) or not isinstance(objects,list): raise ValueError('Manifest does not match the source or destination')
        if [x.get('reference_sha256') for x in objects] != list(refs): raise ValueError('Manifest is incomplete or not in inventory order')
        for obj in objects:
            ref=obj['reference_sha256']; rows=refs[ref]['rows']
            if obj.get('key')!=prefix+ref or obj.get('rows')!=rows or obj.get('verified') is not True or type(obj.get('bytes')) is not int or not 0<obj['bytes']<=stage.MAX_BYTES or obj.get('mime') not in ('image/jpeg','image/png','image/gif','image/webp') or type(obj.get('sha256')) is not str or not re.fullmatch(r'[a-f0-9]{64}',obj['sha256']) or any(r.get('table') not in ('images','unit_quality_events','messages') or not positive(r.get('id')) for r in rows) or not isinstance(obj.get('rows'),list) or any(not isinstance(r,dict) or not positive(r.get('id')) for r in obj['rows']): raise ValueError('Manifest contains invalid object evidence')
        entries=[]; conflicts=[]
        if manifest.get('source_sha256')!=digest: conflicts.append({'reason':'fresh_copy_ownership_baseline_not_compared'})
        if quality_added: conflicts.append({'reason':'quality_table_added_after_staging'})
        db=sqlite3.connect('file:'+quote(str(source),safe='/')+'?mode=ro&immutable=1',uri=True)
        try:
            columns=lambda table:{r[1] for r in db.execute('PRAGMA table_info('+table+')')}
            order_cols=columns('orders'); image_cols=columns('images'); quality_cols=columns('unit_quality_events'); message_cols=columns('messages')
            def ownership(row):
                table=row['table'];rid=row['id']
                if not {'id','owner_id'} <= order_cols: return {'state':'owner_schema_unavailable'}
                branch_missing='branch_id' not in order_cols
                branch_expr='NULL' if branch_missing else 'o.branch_id'
                if table=='images' and 'order_id' in image_cols:
                    query=f'SELECT o.id,o.owner_id,{branch_expr} FROM images i LEFT JOIN orders o ON o.id=i.order_id WHERE i.id=?'
                elif table=='unit_quality_events' and 'unit_id' in quality_cols and {'id','laundry_item_id'} <= columns('tracked_units') and {'id','order_id'} <= columns('laundry_items'):
                    query=f'SELECT o.id,o.owner_id,{branch_expr} FROM unit_quality_events q LEFT JOIN tracked_units u ON u.id=q.unit_id LEFT JOIN laundry_items li ON li.id=u.laundry_item_id LEFT JOIN orders o ON o.id=li.order_id WHERE q.id=?'
                elif table=='messages' and 'order_id' in message_cols:
                    query=f'SELECT o.id,o.owner_id,{branch_expr} FROM messages m LEFT JOIN orders o ON o.id=m.order_id WHERE m.id=?'
                else: return {'state':'parent_schema_unavailable'}
                result=db.execute(query,(rid,)).fetchone()
                if not result or result[0] is None:return {'state':'parent_missing'}
                oid,owner,branch=result
                if not positive(oid) or (owner is not None and not positive(owner)) or (branch is not None and not positive(branch)): return {'state':'invalid_scope_identifier'}
                if branch_missing:return {'state':'branch_schema_unavailable','order_id':oid,'owner_id':owner}
                if owner is None and branch is None:return {'state':'unassigned','order_id':oid}
                if owner is not None and (not {'id'} <= columns('users') or not db.execute('SELECT 1 FROM users WHERE id=?',(owner,)).fetchone()):return {'state':'owner_missing','order_id':oid}
                if branch is not None and (not {'id','organisation_id'} <= columns('branches') or not {'id'} <= columns('organisations') or not db.execute('SELECT 1 FROM branches b JOIN organisations o ON o.id=b.organisation_id WHERE b.id=?',(branch,)).fetchone()):return {'state':'branch_missing','order_id':oid}
                return {'state':'assigned','order_id':oid,'owner_id':owner,'branch_id':branch}
            scopes={(row['table'],row['id']):ownership(row) for obj in objects for row in obj['rows']}
        finally: db.close()
        for obj in objects:
            ref=obj['reference_sha256']; rows=refs[ref]['rows']
            attachable=[r for r in rows if r['table'] in ('images','unit_quality_events')]
            messages=[r for r in rows if r['table']=='messages']
            # Current registry has one parent per key; sharing needs an
            # independently reviewed ownership model, never implicit fanout.
            if len(attachable)>1: conflicts.append({'reference_sha256':ref,'reason':'shared_object_requires_scoped_import'})
            if messages: conflicts.append({'reference_sha256':ref,'reason':'legacy_message_delivery_policy_required'})
            if not attachable: conflicts.append({'reference_sha256':ref,'reason':'no_attachable_parent'})
            for row in rows:
                scope=scopes[(row['table'],row['id'])]
                if scope['state']!='assigned': conflicts.append({'table':row['table'],'id':row['id'],'reason':scope['state']})
            entries.append({'reference_sha256':ref,'key':obj['key'],'sha256':obj['sha256'],'bytes':obj['bytes'],'mime':obj['mime'],'rows':[dict(row,scope=scopes[(row['table'],row['id'])]) for row in rows]})
        if stage.file_digest(source)!=digest or any(Path(str(source)+s).exists() for s in ('-wal','-journal')): raise ValueError('Source changed during reconciliation')
        return {'source_sha256':digest,'staged_source_sha256':manifest['source_sha256'],'staged_skipped_tables':manifest['skipped_tables'],'same_snapshot_digest':manifest.get('source_sha256')==digest,'account_id':stage.ACCOUNT,'bucket':stage.BUCKET,'prefix':prefix,'entries':entries,'blockers':conflicts,'ready_for_cutover':False,'r2_rechecked':False,'database_changed':False,'source_objects_changed':False,'skipped_tables':report['skipped_tables']}
    finally: os.close(lock_fd)


def main():
    p=argparse.ArgumentParser(description=__doc__);p.add_argument('sqlite_copy');p.add_argument('--manifest',required=True);p.add_argument('--allow-fresh-copy',action='store_true',help='Reconcile exact references against a new backup while blocking unverified ownership drift');args=p.parse_args()
    try: print(json.dumps(preview(args.sqlite_copy,args.manifest,allow_fresh_copy=args.allow_fresh_copy),indent=2))
    except Exception: p.exit(1,'Preview failed: source, manifest or schema could not be safely reconciled. No data was changed.\n')
if __name__=='__main__':main()

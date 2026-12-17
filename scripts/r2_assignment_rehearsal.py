"""In-memory assignment rehearsal. It cannot create a deployable database."""
import hashlib
import json
import re
import sqlite3
from contextlib import closing
from pathlib import Path
from urllib.parse import quote
from r2_assignment_evidence import verify


def rehearse_assignment(snapshot, assignments, read_object):
    evidence=verify(snapshot,read_object)
    if not isinstance(assignments,list) or not assignments or any(not isinstance(x,dict) or set(x)!={'userId','branchId'} or type(x['userId']) is not int or x['userId']<1 or type(x['branchId']) is not int or x['branchId']<1 for x in assignments) or len({x['userId'] for x in assignments})!=len(assignments):
        raise ValueError('Explicit unique owner assignments required')
    path=Path(snapshot).resolve(strict=True)
    before=hashlib.sha256(path.read_bytes()).hexdigest()
    if before!=evidence['snapshot_sha256']: raise ValueError('Snapshot changed')
    plan={x['userId']:x['branchId'] for x in assignments}
    source=sqlite3.connect('file:'+quote(str(path),safe='/')+'?mode=ro&immutable=1',uri=True)
    work=sqlite3.connect(':memory:')
    try:
        source.backup(work);work.execute('PRAGMA foreign_keys=ON')
        root=Path(__file__).resolve().parents[1]/'src/db/baseline'
        journal=json.loads((root/'meta/_journal.json').read_text())['entries']
        history=work.execute('SELECT hash,created_at FROM __drizzle_migrations ORDER BY created_at').fetchall()
        if len(history)!=len(journal) or any(hashlib.sha256((root/(entry['tag']+'.sql')).read_bytes()).hexdigest()!=row[0] or entry['when']!=row[1] for entry,row in zip(journal,history)): raise ValueError('Migration baseline mismatch')
        baseline=(root/'0024_assignment_quarantine.sql').read_text()
        triggers={}
        for name in ('orders_assignment_quarantine_before','orders_assignment_quarantine_after'):
            expected=re.search(r'CREATE TRIGGER `'+name+r'`.*?\nEND;',baseline,re.S)
            actual=work.execute("SELECT sql FROM sqlite_master WHERE type='trigger' AND name=?",(name,)).fetchone()
            if not expected or not actual or actual[0].strip().rstrip(';')!=expected.group().strip().rstrip(';'): raise ValueError('Assignment trigger differs from expected baseline')
            triggers[name]=actual
        for owner,branch in plan.items():
            if not work.execute("SELECT 1 FROM branch_memberships m JOIN branches b ON b.id=m.branch_id JOIN organisations o ON o.id=b.organisation_id JOIN users u ON u.id=m.user_id WHERE m.user_id=? AND m.branch_id=? AND m.active=1 AND m.role='owner' AND b.active=1 AND o.active=1 AND u.active=1",(owner,branch)).fetchone(): raise ValueError('Owner membership unavailable')
        orders=work.execute('SELECT * FROM orders ORDER BY id').fetchall()
        order_names=[x[1] for x in work.execute('PRAGMA table_info(orders)')]
        schema=work.execute("SELECT type,name,tbl_name,sql FROM sqlite_master ORDER BY type,name").fetchall()
        target=[(row[order_names.index('id')],plan.get(row[order_names.index('owner_id')])) for row in orders if row[order_names.index('branch_id')] is None]
        if any(not branch for _,branch in target): raise ValueError('Order owner missing from plan')
        before_messages=work.execute('SELECT * FROM messages ORDER BY id').fetchall()
        message_names=[x[1] for x in work.execute('PRAGMA table_info(messages)')]
        before_settings=work.execute('SELECT * FROM customer_tracking_settings ORDER BY order_id').fetchall()
        settings_names=[x[1] for x in work.execute('PRAGMA table_info(customer_tracking_settings)')]
        target_ids={x[0] for x in target}
        work.execute('SAVEPOINT rehearsal')
        try:
            # Only the in-memory copy is modified; the actual 0024 BEFORE
            # trigger is restored by rollback before this function returns.
            work.execute('DROP TRIGGER orders_assignment_quarantine_before')
            for oid,branch in target:
                if work.execute('UPDATE orders SET branch_id=? WHERE id=? AND branch_id IS NULL',(branch,oid)).rowcount!=1: raise ValueError('Assignment changed')
            expected_orders=[]
            target_branches=dict(target)
            for raw in orders:
                row=list(raw);oid=row[order_names.index('id')]
                if oid in target_branches: row[order_names.index('branch_id')]=target_branches[oid]
                expected_orders.append(tuple(row))
            if work.execute('SELECT * FROM orders ORDER BY id').fetchall()!=expected_orders: raise ValueError('Order contents changed unexpectedly')
            after_messages=work.execute('SELECT * FROM messages ORDER BY id').fetchall()
            expected_messages=[]
            for raw in before_messages:
                row=list(raw); data=dict(zip(message_names,row))
                if data['order_id'] in target_ids and data['status']=='pending': row[message_names.index('status')]='canceled'
                expected_messages.append(tuple(row))
            if after_messages!=expected_messages: raise ValueError('Message history changed unexpectedly')
            expected_settings=[]
            for raw in before_settings:
                row=list(raw);data=dict(zip(settings_names,row))
                if data['order_id'] in target_ids:
                    row[settings_names.index('link_active')]=0;row[settings_names.index('notifications_enabled')]=0
                expected_settings.append(tuple(row))
            if work.execute('SELECT * FROM customer_tracking_settings ORDER BY order_id').fetchall()!=expected_settings: raise ValueError('Tracking quarantine changed unexpectedly')
            if work.execute('PRAGMA foreign_key_check').fetchone(): raise ValueError('Foreign keys failed')
        finally:
            work.execute('ROLLBACK TO rehearsal');work.execute('RELEASE rehearsal')
        if work.execute("SELECT type,name,tbl_name,sql FROM sqlite_master ORDER BY type,name").fetchall()!=schema or any(work.execute("SELECT sql FROM sqlite_master WHERE name=?",(name,)).fetchone()!=actual for name,actual in triggers.items()) or work.execute('SELECT * FROM orders ORDER BY id').fetchall()!=orders or work.execute('SELECT * FROM messages ORDER BY id').fetchall()!=before_messages or work.execute('SELECT * FROM customer_tracking_settings ORDER BY order_id').fetchall()!=before_settings:
            raise ValueError('Rehearsal rollback failed')
        if hashlib.sha256(path.read_bytes()).hexdigest()!=before or any(Path(str(path)+s).exists() for s in ('-wal','-journal')): raise ValueError('Snapshot changed during rehearsal')
        return {'scope':'orders_only','snapshot_sha256':before,'plan_sha256':hashlib.sha256(json.dumps(sorted(assignments,key=lambda x:x['userId']),sort_keys=True,separators=(',',':')).encode()).hexdigest(),'digests_advisory_only':True,'orders_rehearsed':len(target),'images_matched_supplied_reader':evidence['images_matched_supplied_reader'],'reader_independently_verified':False,'memory_rollback_verified':True,'deployment_authorized':False,'candidate_created':False}
    finally:
        source.close();work.close()

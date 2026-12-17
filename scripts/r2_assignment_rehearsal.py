"""In-memory assignment rehearsal. It cannot create a deployable database."""
import hashlib
import json
import re
import sqlite3
import os
import tempfile
import shutil
import time
from contextlib import closing
from pathlib import Path
from urllib.parse import quote
from r2_assignment_evidence import verify
from r2_assignment_relationships import check as check_relationships
from cutover_message_preflight import inspect_messages


def rehearse_assignment(snapshot, assignments, read_object, appointments=None, expected_plan_sha256=None, expected_snapshot_sha256=None, create_candidate=False, _test_candidate_hook=None, actor_label=None):
    evidence=verify(snapshot,read_object)
    if not isinstance(assignments,list) or not assignments or any(not isinstance(x,dict) or set(x)!={'userId','branchId'} or type(x['userId']) is not int or x['userId']<1 or type(x['branchId']) is not int or x['branchId']<1 for x in assignments) or len({x['userId'] for x in assignments})!=len(assignments):
        raise ValueError('Explicit unique owner assignments required')
    path=Path(snapshot).resolve(strict=True)
    before=hashlib.sha256(path.read_bytes()).hexdigest()
    if before!=evidence['snapshot_sha256']: raise ValueError('Snapshot changed')
    if create_candidate and (expected_snapshot_sha256 != before or expected_plan_sha256 is None): raise ValueError('Pinned snapshot and plan required')
    plan={x['userId']:x['branchId'] for x in assignments}
    appointments=[] if appointments is None else appointments
    if not isinstance(appointments,list) or any(not isinstance(x,dict) or set(x)!={'appointmentId','branchId'} or type(x['appointmentId']) is not int or x['appointmentId']<1 or type(x['branchId']) is not int or x['branchId']<1 for x in appointments) or len({x['appointmentId'] for x in appointments})!=len(appointments): raise ValueError('Invalid appointment plan')
    if not isinstance(actor_label,str) or not actor_label.strip() or len(actor_label.strip())>120 or not re.fullmatch(r'[ -~]+',actor_label.strip()): raise ValueError('Explicit printable ASCII actor label required')
    actor_label=actor_label.strip()
    canonical={'actorLabel':actor_label,'assignments':[{'userId':x['userId'],'branchId':x['branchId']} for x in sorted(assignments,key=lambda x:x['userId'])],'appointments':[{'appointmentId':x['appointmentId'],'branchId':x['branchId']} for x in sorted(appointments,key=lambda x:x['appointmentId'])]}
    plan_hash=hashlib.sha256(json.dumps(canonical,ensure_ascii=False,separators=(',',':')).encode()).hexdigest()
    if expected_plan_sha256 is not None and (not isinstance(expected_plan_sha256,str) or not re.fullmatch(r'[a-f0-9]{64}',expected_plan_sha256) or expected_plan_sha256!=plan_hash): raise ValueError('Assignment plan changed')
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
        resources={'orders':('id','owner_id'),'laundry_categories':('id','owner_id'),'payment_modes':('id','user_id'),'payment_mode_setup':('user_id','user_id'),'machines':('id','owner_id'),'machine_loads':('id','owner_id'),'schedule_forecasts':('id','owner_id')}
        tables=[r[0] for r in work.execute("SELECT name FROM sqlite_master WHERE type='table' AND (name NOT LIKE 'sqlite_%' OR name='sqlite_sequence') ORDER BY name")]
        def table_state():
            result={}
            for name in tables:
                quoted='"'+name.replace('"','""')+'"'
                names=[r[1] for r in work.execute('PRAGMA table_info('+quoted+')')]
                rows=work.execute('SELECT * FROM '+quoted+' ORDER BY rowid').fetchall()
                result[name]=(names,rows)
            return result
        before_tables=table_state();expected_tables={name:(names,[list(r) for r in rows]) for name,(names,rows) in before_tables.items()}
        prepared={}
        for table,(key,owner_column) in resources.items():
            names,rows=before_tables[table];prepared[table]=[]
            for row in rows:
                data=dict(zip(names,row));branch=data['branch_id'] if data['branch_id'] is not None else plan.get(data[owner_column])
                if type(branch) is not int or branch<1:raise ValueError('Resource owner missing from plan')
                prepared[table].append((data[key],branch))
            for row in expected_tables[table][1]:
                d=dict(zip(names,row))
                if d['branch_id'] is None:row[names.index('branch_id')]=plan.get(d[owner_column])
        app_plan={x['appointmentId']:x['branchId'] for x in appointments};app_expected={}
        for aid,owner,branch,order_owner,order_branch in work.execute('SELECT a.id,a.owner_id,a.branch_id,o.owner_id,o.branch_id FROM appointments a LEFT JOIN orders o ON o.id=a.order_id'):
            if branch is not None:
                if order_branch!=branch or aid in app_plan:raise ValueError('Assigned appointment mismatch')
                app_expected[aid]=branch
            else:
                desired=app_plan.pop(aid,None);actual=order_branch if order_branch is not None else plan.get(order_owner)
                if not desired or desired!=actual or order_owner is None or owner!=order_owner:raise ValueError('Appointment mapping invalid')
                app_expected[aid]=desired
        if app_plan:raise ValueError('Unknown appointment mapping')
        names,rows=expected_tables['appointments']
        for row in rows:
            if row[names.index('branch_id')] is None:row[names.index('branch_id')]=app_expected[row[names.index('id')]]
        if work.execute('SELECT 1 FROM tasks LIMIT 1').fetchone() or work.execute("SELECT 1 FROM branch_image_outbox WHERE status IN ('pending','sending') LIMIT 1").fetchone():raise ValueError('Unresolved tasks or image intents')
        check_relationships(work)
        seen=set()
        for owner,branch,name in work.execute('SELECT owner_id,branch_id,lower(trim(name)) FROM laundry_categories WHERE active=1'):
            effective=branch if branch is not None else plan.get(owner);key=(effective,name)
            if not effective or key in seen:raise ValueError('Active service collision')
            seen.add(key)
        relationship_sql=[
          'SELECT o.owner_id,o.branch_id,c.owner_id,c.branch_id FROM laundry_items li LEFT JOIN orders o ON o.id=li.order_id LEFT JOIN laundry_categories c ON c.id=li.laundry_category_id',
          'SELECT l.owner_id,l.branch_id,m.owner_id,m.branch_id FROM machine_loads l LEFT JOIN machines m ON m.id=l.machine_id',
          'SELECT l.owner_id,l.branch_id,o.owner_id,o.branch_id FROM machine_load_units lu LEFT JOIN machine_loads l ON l.id=lu.load_id LEFT JOIN tracked_units u ON u.id=lu.unit_id LEFT JOIN laundry_items li ON li.id=u.laundry_item_id LEFT JOIN orders o ON o.id=li.order_id',
          'SELECT sf.owner_id,sf.branch_id,o.owner_id,o.branch_id FROM schedule_forecast_orders f LEFT JOIN schedule_forecasts sf ON sf.id=f.forecast_id LEFT JOIN orders o ON o.id=f.order_id',
          'SELECT expected.owner_id,expected.branch_id,actual.owner_id,actual.branch_id FROM unit_scans s LEFT JOIN orders expected ON expected.id=s.expected_order_id LEFT JOIN tracked_units u ON u.id=s.scanned_unit_id LEFT JOIN laundry_items li ON li.id=u.laundry_item_id LEFT JOIN orders actual ON actual.id=li.order_id WHERE s.scanned_unit_id IS NOT NULL']
        for query in relationship_sql:
            for left_owner,left_branch,right_owner,right_branch in work.execute(query):
                left=left_branch if left_branch is not None else plan.get(left_owner);right=right_branch if right_branch is not None else plan.get(right_owner)
                if not left or left!=right:raise ValueError('Resource relationship crosses branches')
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
        quarantine_ids={oid for oid,_ in prepared['orders']}
        candidate_bytes=None
        work.execute('SAVEPOINT rehearsal')
        try:
            # Only the in-memory copy is modified; the actual 0024 BEFORE
            # trigger is restored by rollback before this function returns.
            work.execute('DROP TRIGGER orders_assignment_quarantine_before')
            for table,(key,_) in resources.items():
                for resource_id,branch in prepared[table]:
                    work.execute(f'UPDATE "{table}" SET branch_id=? WHERE "{key}"=? AND branch_id IS NULL',(branch,resource_id))
            for row in appointments:
                if work.execute('UPDATE appointments SET branch_id=? WHERE id=? AND branch_id IS NULL',(row['branchId'],row['appointmentId'])).rowcount!=1:raise ValueError('Appointment assignment changed')
            work.execute("UPDATE messages SET status='canceled' WHERE status='pending' AND order_id IN (SELECT id FROM orders WHERE branch_id IS NOT NULL)")
            work.execute('UPDATE customer_tracking_settings SET link_active=0,notifications_enabled=0 WHERE order_id IN (SELECT id FROM orders WHERE branch_id IS NOT NULL)')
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
                if data['order_id'] in quarantine_ids and data['status']=='pending': row[message_names.index('status')]='canceled'
                expected_messages.append(tuple(row))
            if after_messages!=expected_messages: raise ValueError('Message history changed unexpectedly')
            expected_settings=[]
            for raw in before_settings:
                row=list(raw);data=dict(zip(settings_names,row))
                if data['order_id'] in quarantine_ids:
                    row[settings_names.index('link_active')]=0;row[settings_names.index('notifications_enabled')]=0
                expected_settings.append(tuple(row))
            if work.execute('SELECT * FROM customer_tracking_settings ORDER BY order_id').fetchall()!=expected_settings: raise ValueError('Tracking quarantine changed unexpectedly')
            expected_tables['messages']=(message_names,[list(r) for r in expected_messages]);expected_tables['customer_tracking_settings']=(settings_names,[list(r) for r in expected_settings])
            if create_candidate:
                counts={name:len(rows) for name,rows in prepared.items()}; counts['appointments']=len(before_tables['appointments'][1])
                n,total,payable=work.execute('SELECT count(*),coalesce(sum(total_amount),0),coalesce(sum(payment_amount),0) FROM orders').fetchone()
                pn,ptotal=work.execute('SELECT count(*),coalesce(sum(amount),0) FROM payments').fetchone()
                summary=json.dumps({'counts':counts,'orders':{'n':n,'total':total,'payable':payable},'payments':{'n':pn,'total':ptotal}},separators=(',',':'))
                audit_names,audit_rows=expected_tables['tenancy_migration_runs']
                seq_names,seq_rows=expected_tables['sqlite_sequence']
                prior=next((r[1] for r in seq_rows if r[0]=='tenancy_migration_runs'),0)
                next_id=max(prior,max((r[0] for r in audit_rows),default=0))+1
                created=int(time.time())
                work.execute('INSERT INTO tenancy_migration_runs(mapping_digest,actor_label,summary,created_at) VALUES(?,?,?,?)',(plan_hash,actor_label,summary,created))
                audit_rows.append([next_id,plan_hash,actor_label,summary,created])
                existing=next((r for r in seq_rows if r[0]=='tenancy_migration_runs'),None)
                if existing: existing[1]=next_id
                else: seq_rows.append(['tenancy_migration_runs',next_id])
            actual_tables=table_state()
            if any(actual_tables[name][1]!=[tuple(row) for row in expected_tables[name][1]] for name in tables):raise ValueError('A resource or historical row changed unexpectedly')
            if work.execute('PRAGMA foreign_key_check').fetchone(): raise ValueError('Foreign keys failed')
            if create_candidate:
                if not inspect_messages(work)['no_unresolved_database_statuses']:
                    raise ValueError('Candidate has unresolved message statuses')
                work.execute(triggers['orders_assignment_quarantine_before'][0])
                if work.execute("SELECT type,name,tbl_name,sql FROM sqlite_master ORDER BY type,name").fetchall()!=schema: raise ValueError('Candidate schema differs')
                candidate_bytes=work.serialize()
        finally:
            work.execute('ROLLBACK TO rehearsal');work.execute('RELEASE rehearsal')
        if work.execute("SELECT type,name,tbl_name,sql FROM sqlite_master ORDER BY type,name").fetchall()!=schema or any(work.execute("SELECT sql FROM sqlite_master WHERE name=?",(name,)).fetchone()!=actual for name,actual in triggers.items()) or table_state()!=before_tables:
            raise ValueError('Rehearsal rollback failed')
        if hashlib.sha256(path.read_bytes()).hexdigest()!=before or any(Path(str(path)+s).exists() for s in ('-wal','-journal')): raise ValueError('Snapshot changed during rehearsal')
        result={'scope':'partial_seven_resource_mapping','backfill_policy_parity_verified':False,'snapshot_sha256':before,'plan_sha256':plan_hash,'digests_advisory_only':True,'orders_rehearsed':len(target),'resource_counts':{name:len(rows) for name,rows in prepared.items()},'appointments_rehearsed':len(appointments),'images_matched_supplied_reader':evidence['images_matched_supplied_reader'],'reader_independently_verified':False,'memory_rollback_verified':True,'deployment_authorized':False,'candidate_created':False}
        if candidate_bytes is not None:
            directory=Path(tempfile.mkdtemp(prefix='laundrio-assignment-candidate-'))
            try:
                candidate=directory/'candidate.db'
                fd=os.open(candidate,os.O_WRONLY|os.O_CREAT|os.O_EXCL,0o600)
                with os.fdopen(fd,'wb') as out: out.write(candidate_bytes)
                if _test_candidate_hook is not None: _test_candidate_hook(candidate)
                with closing(sqlite3.connect('file:'+quote(str(candidate),safe='/')+'?mode=ro',uri=True)) as check:
                    if check.execute('PRAGMA integrity_check').fetchone()!=('ok',) or check.execute('PRAGMA foreign_key_check').fetchone() or check.execute("SELECT type,name,tbl_name,sql FROM sqlite_master ORDER BY type,name").fetchall()!=schema: raise ValueError('Candidate validation failed')
                    for name in tables:
                        quoted='"'+name.replace('"','""')+'"'
                        if check.execute('SELECT * FROM '+quoted+' ORDER BY rowid').fetchall()!=[tuple(row) for row in expected_tables[name][1]]: raise ValueError('Candidate rows differ')
                if hashlib.sha256(path.read_bytes()).hexdigest()!=before or any(Path(str(path)+s).exists() for s in ('-wal','-journal')): raise ValueError('Snapshot changed during candidate creation')
                disk_hash=hashlib.sha256(candidate.read_bytes()).hexdigest()
                if disk_hash!=hashlib.sha256(candidate_bytes).hexdigest(): raise ValueError('Candidate bytes changed')
                result.update(candidate_created=True,candidate_path=str(candidate),candidate_sha256=disk_hash)
            except BaseException:
                shutil.rmtree(directory)
                raise
        return result
    finally:
        source.close();work.close()

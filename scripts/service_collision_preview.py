#!/usr/bin/env python3
"""Read-only duplicate service reconciliation preview on a disposable SQLite copy.

No service, historical reference, or source file is changed. This preview does
not authorize a migration, make collision choices, or establish tenant isolation.
Plan JSON requires assignments [{userId, branchId}] and collisions
[{branchId, keepId, duplicateIds: [id, ...]}], with an explicit choice for
every complete collision group. Service IDs and item references remain intact.
"""
import argparse
import json
import os
from pathlib import Path
import sqlite3
import stat
import tempfile
from urllib.parse import quote


def unique_pairs(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise ValueError('Duplicate JSON key')
        result[key] = value
    return result


def ident(value):
    return type(value) is int and 0 < value <= 9007199254740991


def preview(database, plan, _test_hook=None):
    requested = Path(os.path.abspath(database))
    source = requested.resolve(strict=True)
    if requested != source:
        raise ValueError('Symlinked database paths are not allowed')
    root = Path(tempfile.gettempdir()).resolve(strict=True)
    if not source.is_relative_to(root) or source == root:
        raise ValueError('Only disposable files under the system temporary directory are allowed')
    parent = source.parent.stat()
    if parent.st_uid != os.getuid() or parent.st_mode & 0o077:
        raise ValueError('Disposable copy directory must be private and owned by the current user')
    info = source.stat()
    if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
        raise ValueError('Database must be a regular file without hard links')
    if set(plan) != {'assignments', 'collisions'} or not isinstance(plan['assignments'], list) or not isinstance(plan['collisions'], list):
        raise ValueError('Invalid plan')
    assignments = {}
    for a in plan['assignments']:
        if not isinstance(a, dict) or set(a) != {'userId','branchId'} or not ident(a['userId']) or not ident(a['branchId']) or a['userId'] in assignments:
            raise ValueError('Invalid owner assignment')
        assignments[a['userId']] = a['branchId']
    if not assignments:
        raise ValueError('Owner assignments required')
    uri = 'file:' + quote(str(source), safe='/') + '?mode=ro'
    db = sqlite3.connect(uri, uri=True)
    try:
        db.execute('PRAGMA query_only=ON')
        version_before = db.execute('PRAGMA data_version').fetchone()[0]
        db.execute('BEGIN')
        for owner, branch in assignments.items():
            row = db.execute("SELECT 1 FROM branch_memberships m JOIN branches b ON b.id=m.branch_id JOIN organisations o ON o.id=b.organisation_id JOIN users u ON u.id=m.user_id WHERE m.user_id=? AND b.id=? AND m.active=1 AND m.role='owner' AND b.active=1 AND o.active=1 AND u.active=1",(owner,branch)).fetchone()
            if not row: raise ValueError('Assignment has no active owner membership')
        if db.execute('PRAGMA foreign_key_check').fetchone(): raise ValueError('Foreign key integrity check failed')
        rows = db.execute('SELECT id,owner_id,branch_id,lower(trim(name)),unit,unit_price,active FROM laundry_categories').fetchall()
        groups = {}
        for service, owner, existing, name, unit, price, active in rows:
            if active not in (0, 1): raise ValueError('Invalid service activity state')
            branch = existing if existing is not None else assignments.get(owner)
            if not ident(branch): raise ValueError('A service has no reviewed branch assignment')
            if not db.execute('SELECT 1 FROM branches b JOIN organisations o ON o.id=b.organisation_id WHERE b.id=? AND b.active=1 AND o.active=1',(branch,)).fetchone(): raise ValueError('Service branch is missing or inactive')
            if existing is not None and owner is not None and owner in assignments and assignments[owner] != existing:
                raise ValueError('Existing service conflicts with owner assignment')
            if active and (not name or not isinstance(unit,str) or not unit or type(price) is not int or price < 0): raise ValueError('Invalid active service fields')
            if active:
                groups.setdefault((branch,name), []).append((service,unit,price))
        if _test_hook is not None: _test_hook()
        conflicts = {key: members for key,members in groups.items() if len(members)>1}
        choices = {}
        seen = set()
        for choice in plan['collisions']:
            if not isinstance(choice,dict) or set(choice) != {'branchId','keepId','duplicateIds'} or not ident(choice['branchId']) or not ident(choice['keepId']) or not isinstance(choice['duplicateIds'],list) or not choice['duplicateIds'] or any(not ident(x) for x in choice['duplicateIds']):
                raise ValueError('Invalid collision choice')
            ids = [choice['keepId'], *choice['duplicateIds']]
            if len(set(ids)) != len(ids) or seen.intersection(ids): raise ValueError('Repeated service ID')
            seen.update(ids)
            matching = [(key,members) for key,members in conflicts.items() if key[0]==choice['branchId'] and set(ids)=={x[0] for x in members}]
            if len(matching)!=1: raise ValueError('Choice does not cover exactly one complete collision group')
            key,members = matching[0]
            if key in choices or len({(x[1],x[2]) for x in members}) != 1: raise ValueError('Service unit or price differs')
            choices[key] = choice
        if set(choices) != set(conflicts): raise ValueError('Every collision requires an explicit complete choice')
        references = {int(row[0]):int(row[1]) for row in db.execute('SELECT laundry_category_id,count(*) FROM laundry_items GROUP BY laundry_category_id')}
        report = []
        for key in sorted(choices):
            choice = choices[key]
            report.append({'branchId':choice['branchId'],'keepId':choice['keepId'],'duplicateIds':sorted(choice['duplicateIds']),'referencedDuplicateIds':[x for x in sorted(choice['duplicateIds']) if references.get(x,0)],'historicalItemReferences':sum(references.get(x,0) for x in choice['duplicateIds']),'referencesByServiceId':{str(x):references.get(x,0) for x in [choice['keepId'],*sorted(choice['duplicateIds'])]}})
        db.execute('ROLLBACK')
        after = source.stat()
        if db.execute('PRAGMA data_version').fetchone()[0] != version_before or (after.st_dev,after.st_ino,after.st_size,after.st_mtime_ns) != (info.st_dev,info.st_ino,info.st_size,info.st_mtime_ns):
            raise ValueError('Source changed during preview; take a fresh copy')
        return {'collisionGroups':len(report),'choices':report,'mode':'read-only preview','changed':False,'referencesChanged':False,'migrationAuthorized':False,'pointInTimeOnly':True,'migrationBaselineVerified':False}
    finally:
        db.close()


def main():
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('database');parser.add_argument('plan')
    args=parser.parse_args()
    try:
        with open(args.plan,encoding='utf8') as source: plan=json.load(source,object_pairs_hook=unique_pairs)
        print(json.dumps(preview(args.database,plan),indent=2))
    except (ValueError, OSError, sqlite3.Error) as exc:
        parser.exit(1, f'Preview refused: {exc}. No data was changed.\n')

if __name__=='__main__': main()

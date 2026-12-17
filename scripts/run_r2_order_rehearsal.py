"""Read-only R2-backed assignment rehearsal on a private disposable snapshot.

No live database, Cloudinary, sender, or R2 write is touched. Optional pinned
candidate mode creates a private disposable database, never authorizes release;
seven resource types and appointments are mapped in the candidate. Backfill policy
parity is not established. Environment is read from an
explicit protected local file.
"""
import argparse
import fcntl
import json
import os
import stat
import subprocess
import tempfile
import shutil
import re
from pathlib import Path
from r2_assignment_rehearsal import rehearse_assignment

ROOT=Path(__file__).resolve().parents[1]
def run(snapshot,plan_path,env_path,*,candidate=False,expected_snapshot_sha256=None,expected_plan_sha256=None):
    if candidate and any(not isinstance(v,str) or not re.fullmatch(r'[0-9a-f]{64}',v) for v in (expected_snapshot_sha256,expected_plan_sha256)):
        raise ValueError('Candidate requires snapshot and plan SHA-256 pins')
    requested=Path(os.path.abspath(env_path));env_file=requested.resolve(strict=True)
    if requested!=env_file:raise ValueError('Symlinked R2 configuration is not accepted')
    info=env_file.stat()
    if not stat.S_ISREG(info.st_mode) or info.st_uid!=os.getuid() or info.st_mode & 0o077 or info.st_nlink!=1:
        raise ValueError('R2 credentials file must be owned, private and regular')
    values={}
    fd=os.open(env_file,os.O_RDONLY|os.O_NOFOLLOW)
    with os.fdopen(fd) as f:
        current=os.fstat(f.fileno())
        if (current.st_dev,current.st_ino)!=(info.st_dev,info.st_ino) or current.st_uid!=os.getuid() or current.st_mode & 0o077 or current.st_nlink!=1:raise ValueError('R2 configuration changed')
        fcntl.flock(f.fileno(),fcntl.LOCK_SH|fcntl.LOCK_NB)
        for line in f.read().splitlines():
            if not line or line.lstrip().startswith('#'):continue
            if '=' not in line:raise ValueError('Invalid R2 configuration')
            key,value=line.split('=',1)
            if key in values:raise ValueError('Duplicate R2 configuration')
            values[key]=value
    required=('R2_ACCOUNT_ID','R2_BUCKET','R2_ACCESS_KEY_ID','R2_SECRET_ACCESS_KEY')
    if any(not values.get(k) for k in required):raise ValueError('R2 configuration unavailable')
    env={'PATH':os.environ.get('PATH',''),**{k:values[k] for k in required}}
    plan=json.loads(Path(plan_path).read_text())
    if not isinstance(plan,dict) or not {'assignments','actorLabel'}<=set(plan) or set(plan)-{'assignments','appointments','actorLabel'}:raise ValueError('Invalid plan')
    with tempfile.TemporaryDirectory(prefix='laundrio-r2-reader-') as tmp:
        def read_object(key,size):
            # A fresh 0600 output is created by the helper. Provider errors,
            # object paths and credentials are deliberately never printed.
            target=Path(tmp)/'object'
            result=subprocess.run(['node',str(ROOT/'scripts/media_s3_get.mjs'),key,str(target),str(size)],cwd=ROOT,env=env,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL,timeout=45)
            if result.returncode!=0 or not target.is_file():raise ValueError('Private R2 read unavailable')
            try:return target.read_bytes()
            finally:target.unlink(missing_ok=True)
        if candidate:
            result=rehearse_assignment(snapshot,plan['assignments'],read_object,plan.get('appointments'),actor_label=plan['actorLabel'],expected_plan_sha256=expected_plan_sha256,expected_snapshot_sha256=expected_snapshot_sha256,create_candidate=True)
        else:
            result=rehearse_assignment(snapshot,plan['assignments'],read_object,plan.get('appointments'),actor_label=plan['actorLabel'])
        if type(result.get('images_matched_supplied_reader')) is not int or result['images_matched_supplied_reader']<1:
            if result.get('candidate_created'): shutil.rmtree(Path(result['candidate_path']).parent)
            raise ValueError('No R2 images were checked')
    return {**result,'reader':'r2_get_read_only','real_r2_checked':True,'production_authorized':False,'cloudinary_used':False}


if __name__=='__main__':
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('snapshot');parser.add_argument('plan');parser.add_argument('env_file')
    parser.add_argument('--candidate',action='store_true');parser.add_argument('--snapshot-sha256');parser.add_argument('--plan-sha256')
    args=parser.parse_args()
    try:print(json.dumps(run(args.snapshot,args.plan,args.env_file,candidate=args.candidate,expected_snapshot_sha256=args.snapshot_sha256,expected_plan_sha256=args.plan_sha256)))
    except Exception:parser.exit(1,'R2 order rehearsal refused; no migration was performed.\n')

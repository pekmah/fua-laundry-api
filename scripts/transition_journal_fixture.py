"""Crash-safe transition journal for synthetic fixtures only; not a live operator.

The caller-supplied fixture is not trusted evidence of ingress/provider state.
No provider drain or production cutover is authorized by this module.
The hash chain detects accidental corruption but does not authenticate records.
"""
import fcntl
import hashlib
import json
import os
from pathlib import Path
import stat
import tempfile


class Journal:
 def __init__(self,path):
  requested=Path(os.path.abspath(path));parent=requested.parent.resolve(strict=True)
  if requested.parent!=parent or not parent.is_relative_to(Path(tempfile.gettempdir()).resolve(strict=True)):raise ValueError('Private temporary journal required')
  info=parent.stat()
  if info.st_uid!=os.getuid() or info.st_mode&0o077:raise ValueError('Unsafe directory')
  try:
   fd=os.open(requested,os.O_RDWR|os.O_CREAT|os.O_EXCL|os.O_NOFOLLOW,0o600);created=True
  except FileExistsError:
   fd=os.open(requested,os.O_RDWR|os.O_NOFOLLOW);created=False
  self.file=os.fdopen(fd,'r+')
  try:
   info=os.fstat(fd)
   if not stat.S_ISREG(info.st_mode) or info.st_nlink!=1 or info.st_uid!=os.getuid() or info.st_mode&0o077:raise ValueError('Unsafe journal')
   fcntl.flock(fd,fcntl.LOCK_EX|fcntl.LOCK_NB)
   if created:
    parent_fd=os.open(parent,os.O_RDONLY)
    try:os.fsync(parent_fd)
    finally:os.close(parent_fd)
   self.records=[];prior='0'*64
   for line in self.file:
    row=json.loads(line);data=row['data']
    digest=hashlib.sha256((prior+json.dumps(data,sort_keys=True,separators=(',',':'))).encode()).hexdigest()
    if set(row)!={'data','hash'} or row['hash']!=digest:raise ValueError('Journal corruption')
    self.records.append(data);prior=digest
   self.prior=prior
  except BaseException:self.file.close();raise
 def add(self,data):
  digest=hashlib.sha256((self.prior+json.dumps(data,sort_keys=True,separators=(',',':'))).encode()).hexdigest()
  self.file.seek(0,os.SEEK_END);self.file.write(json.dumps({'data':data,'hash':digest},sort_keys=True,separators=(',',':'))+'\n');self.file.flush();os.fsync(self.file.fileno());self.records.append(data);self.prior=digest
 def close(self):self.file.close()


def recover_stopped(journal,ops):
 """Reconcile fixture into safe paused/stopped state; never resume old sender."""
 journal.add({'event':'recovery_started'})
 try:
  for name in ('pause_ingress','hold_old_restart','stop_candidate','stop_old'):
   journal.add({'event':'intent','action':name});getattr(ops,name)();journal.add({'event':'observed','action':name})
  state=ops.observe()
  if state!={'ingress':'paused','candidate':'stopped','old':'stopped','restart':'held'}:raise ValueError('Recovery not confirmed')
  journal.add({'event':'recovery_verified','production_authorized':False});return {'fixture_recovered_stopped':True,'external_sends_drained':False,'production_authorized':False}
 except Exception:
  journal.add({'event':'recovery_uncertain','production_authorized':False});raise


def rehearse_transition(journal,ops):
 """Perform synthetic pause/stop/maintenance and conservative rollback."""
 if journal.records:raise ValueError('Use recovery on existing journal')
 try:
  for name in ('pause_ingress','hold_old_restart','stop_old','start_readonly_maintenance'):
   journal.add({'event':'intent','action':name});getattr(ops,name)();journal.add({'event':'observed','action':name})
  state=ops.observe()
  if state!={'ingress':'paused','candidate':'maintenance-readonly','old':'stopped','restart':'held'}:raise ValueError('Transition not confirmed')
  journal.add({'event':'candidate_verified','production_authorized':False})
  return {'fixture_candidate_ready':True,'external_sends_drained':False,'production_authorized':False}
 except Exception:
  journal.add({'event':'transition_uncertain','production_authorized':False})
  recover_stopped(journal,ops)
  raise

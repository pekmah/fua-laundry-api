import tempfile
import unittest
import subprocess
import sys
import json
from pathlib import Path
from transition_journal_fixture import Journal,recover_stopped,rehearse_transition

class Fixture:
 def __init__(self):self.state={'ingress':'open','candidate':'stopped','old':'running','restart':'normal'};self.crash=None
 def apply(self,name,key,value):
  self.state[key]=value
  if self.crash==name:raise KeyboardInterrupt('operator died')
 def pause_ingress(self):self.apply('pause_ingress','ingress','paused')
 def hold_old_restart(self):self.apply('hold_old_restart','restart','held')
 def stop_old(self):self.apply('stop_old','old','stopped')
 def start_readonly_maintenance(self):self.apply('start_readonly_maintenance','candidate','maintenance-readonly')
 def stop_candidate(self):self.apply('stop_candidate','candidate','stopped')
 def observe(self):return self.state.copy()

class JournalTest(unittest.TestCase):
 def test_success_and_idempotent_stopped_recovery(self):
  with tempfile.TemporaryDirectory() as root:
   j=Journal(Path(root).resolve()/'log');f=Fixture()
   try:
    result=rehearse_transition(j,f);self.assertFalse(result['production_authorized']);self.assertTrue(result['fixture_candidate_ready'])
    self.assertTrue(recover_stopped(j,f)['fixture_recovered_stopped']);self.assertTrue(recover_stopped(j,f)['fixture_recovered_stopped']);self.assertEqual(f.state['old'],'stopped')
   finally:j.close()
 def test_abrupt_failure_replays_recovery_without_resuming_old(self):
  for action in ('pause_ingress','hold_old_restart','stop_old','start_readonly_maintenance'):
   with self.subTest(action=action),tempfile.TemporaryDirectory() as root:
    path=Path(root).resolve()/'log';j=Journal(path);f=Fixture();f.crash=action
    with self.assertRaises(KeyboardInterrupt):rehearse_transition(j,f)
    j.close();f.crash=None;j=Journal(path)
    try:
     self.assertEqual(j.records[-1],{'event':'intent','action':action})
     self.assertTrue(recover_stopped(j,f)['fixture_recovered_stopped']);self.assertEqual(f.state['old'],'stopped');self.assertEqual(f.state['restart'],'held')
    finally:j.close()
 def test_corrupt_tail_and_lock_refuse(self):
  with tempfile.TemporaryDirectory() as root:
   path=Path(root).resolve()/'log';j=Journal(path);j.add({'event':'fixture'})
   with self.assertRaises(BlockingIOError):Journal(path)
   j.close()
   with path.open('a') as f:f.write('{')
   with self.assertRaises(Exception):Journal(path)
 def test_process_termination_preserves_intent_for_recovery(self):
  with tempfile.TemporaryDirectory() as root:
   path=Path(root).resolve()/'log';state=Path(root).resolve()/'state'
   code='''import os,sys,json\nfrom transition_journal_fixture import Journal,rehearse_transition\nfrom test_transition_journal_fixture import Fixture\nf=Fixture()\ndef action(name,key,value):\n f.state[key]=value\n open(sys.argv[2],"w").write(json.dumps(f.state))\n if name=="stop_old": os._exit(23)\nf.apply=action\nj=Journal(sys.argv[1]);rehearse_transition(j,f)'''
   child=subprocess.run([sys.executable,'-c',code,str(path),str(state)],capture_output=True,timeout=5)
   self.assertEqual(child.returncode,23);j=Journal(path);f=Fixture();f.state=json.loads(state.read_text())
   try:self.assertEqual(j.records[-1],{'event':'intent','action':'stop_old'});self.assertTrue(recover_stopped(j,f)['fixture_recovered_stopped'])
   finally:j.close()

if __name__=='__main__':unittest.main()

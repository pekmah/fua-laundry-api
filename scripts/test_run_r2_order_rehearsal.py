import json
import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch
import run_r2_order_rehearsal as runner


class RunnerTest(unittest.TestCase):
 def test_candidate_requires_and_passes_pins(self):
  with tempfile.TemporaryDirectory() as root:
   root=Path(root).resolve();env=root/'env';env.write_text('R2_ACCOUNT_ID=a\nR2_BUCKET=b\nR2_ACCESS_KEY_ID=c\nR2_SECRET_ACCESS_KEY=d\n');env.chmod(0o600)
   plan=root/'plan';plan.write_text('{"assignments":[],"actorLabel":"fixture reviewer"}')
   with self.assertRaisesRegex(ValueError,'requires snapshot'):
    runner.run('fixture',plan,env,candidate=True)
   def rehearsal(snapshot,assignments,reader,appointments,**kwargs):
    self.assertEqual(kwargs,{'expected_plan_sha256':'b'*64,'expected_snapshot_sha256':'a'*64,'create_candidate':True,'actor_label':'fixture reviewer'})
    self.assertEqual(reader('fixture-key',3),b'abc')
    return {'images_matched_supplied_reader':1,'candidate_created':True,'deployment_authorized':False}
   def process(args,**kwargs):
    Path(args[3]).write_bytes(b'abc');return type('Result',(),{'returncode':0})()
   with patch.object(runner,'rehearse_assignment',side_effect=rehearsal),patch.object(runner.subprocess,'run',side_effect=process):
    result=runner.run('fixture',plan,env,candidate=True,expected_snapshot_sha256='a'*64,expected_plan_sha256='b'*64)
   self.assertTrue(result['candidate_created']);self.assertFalse(result['production_authorized'])
 def test_uses_supplied_readonly_reader_and_non_authorizing_output(self):
  with tempfile.TemporaryDirectory() as root:
   root=Path(root).resolve();env=root/'env';env.write_text('R2_ACCOUNT_ID=a\nR2_BUCKET=b\nR2_ACCESS_KEY_ID=c\nR2_SECRET_ACCESS_KEY=d\n');env.chmod(0o600)
   plan=root/'plan';plan.write_text(json.dumps({'assignments':[{'userId':1,'branchId':1}],'actorLabel':'fixture reviewer'}))
   def rehearsal(snapshot,assignments,reader,appointments,**kwargs):
    self.assertEqual(reader('fixture-key',3),b'abc');return {'scope':'orders_only','images_matched_supplied_reader':1,'deployment_authorized':False}
   def process(args,**kwargs):
    Path(args[3]).write_bytes(b'abc');return type('Result',(),{'returncode':0})()
   with patch.object(runner,'rehearse_assignment',side_effect=rehearsal),patch.object(runner.subprocess,'run',side_effect=process):
    result=runner.run('fixture',plan,env)
   self.assertTrue(result['real_r2_checked']);self.assertFalse(result['production_authorized'])
 def test_rejects_unprotected_credentials(self):
  with tempfile.TemporaryDirectory() as root:
   root=Path(root).resolve();env=root/'env';env.write_text('R2_ACCOUNT_ID=a\n');env.chmod(0o644);plan=root/'plan';plan.write_text('{}')
   with self.assertRaises(ValueError):runner.run('fixture',plan,env)
 def test_rejects_symlink_empty_evidence_and_failed_read(self):
  with tempfile.TemporaryDirectory() as root:
   root=Path(root).resolve();env=root/'env';env.write_text('R2_ACCOUNT_ID=a\nR2_BUCKET=b\nR2_ACCESS_KEY_ID=c\nR2_SECRET_ACCESS_KEY=d\n');env.chmod(0o600);plan=root/'plan';plan.write_text('{"assignments":[],"actorLabel":"fixture reviewer"}')
   link=root/'link';link.symlink_to(env)
   with self.assertRaises(ValueError):runner.run('fixture',plan,link)
   with patch.object(runner,'rehearse_assignment',return_value={'images_matched_supplied_reader':0}):
    with self.assertRaises(ValueError):runner.run('fixture',plan,env)
   seen=[]
   def rehearsal(snapshot,assignments,reader,appointments,**kwargs):return reader('synthetic',2)
   def fail(args,**kwargs):
    p=Path(args[3]);seen.append(p);p.write_bytes(b'x');return type('Result',(),{'returncode':1})()
   with patch.object(runner,'rehearse_assignment',side_effect=rehearsal),patch.object(runner.subprocess,'run',side_effect=fail):
    with self.assertRaises(ValueError):runner.run('fixture',plan,env)
   self.assertTrue(seen);self.assertFalse(seen[0].exists())


if __name__=='__main__':unittest.main()

import contextlib, importlib.util, io, json, os, subprocess, tempfile, unittest
from pathlib import Path
from unittest.mock import patch
spec = importlib.util.spec_from_file_location('hostprobe', Path(__file__).with_name('live-stage-probe-host.py'))
host = importlib.util.module_from_spec(spec); spec.loader.exec_module(host)

FAKE = '''#!/usr/bin/env python3
import json,os,sys
print(json.dumps({'type':'identity','pid':12345}),flush=True)
start=json.loads(sys.stdin.readline()); assert 'email' in start
names=['stage-intent','stage-confirmed','reserve-intent','reserved','delete-intent','delete-confirmed','tombstone-intent','complete']
for i,name in enumerate(names,1):
 print(json.dumps({'type':'journal','seq':i,'record':{'event':name}}),flush=True)
 ack=json.loads(sys.stdin.readline()); assert ack=={'type':'ack','seq':i}
 files=[x for x in os.listdir(os.environ['TEST_JOURNAL_DIR']) if x.endswith('.jsonl')]
 assert len(files)==1
 with open(os.path.join(os.environ['TEST_JOURNAL_DIR'],files[0])) as f: rows=[json.loads(x) for x in f]
 assert [r['event'] for r in rows]==['host-start']+names[:i]
 if os.environ.get('TEST_BREAK') == name: sys.exit(2)
print(json.dumps({'type':'finished'}),flush=True)
'''
class TestBridge(unittest.TestCase):
 def run_case(self, stop=None):
  with tempfile.TemporaryDirectory() as path:
   tmp=os.path.realpath(path)
   Path(tmp,'docker').write_text(FAKE);os.chmod(Path(tmp,'docker'),0o700)
   env={'PATH':tmp+':'+os.environ['PATH'],'TEST_JOURNAL_DIR':str(Path(tmp,'stage-probe-journals'))}
   if stop:env['TEST_BREAK']=stop
   with patch.object(host,'ROOT',tmp),patch.object(host,'verify_container',return_value='a'*64),patch.object(host,'stop_exact',return_value=True),patch.dict(os.environ,env),patch('builtins.input',return_value='owner@example.test'),contextlib.redirect_stdout(io.StringIO()):
    if stop:
     with self.assertRaises(ValueError):host.main('a'*64)
    else:host.main('a'*64)
   journals=list(Path(tmp,'stage-probe-journals').glob('*.jsonl'));self.assertEqual(len(journals),1)
   self.assertEqual(os.stat(journals[0]).st_mode & 0o777,0o600)
   events=[json.loads(x)['event'] for x in journals[0].read_text().splitlines()]
   self.assertEqual(events[-1],stop or 'complete')
 def test_ack_only_after_durable_record(self):self.run_case()
 def test_interrupted_delete_keeps_intent(self):self.run_case('delete-intent')
if __name__=='__main__':unittest.main()

class TestContainerChecks(unittest.TestCase):
 def test_immutable_identity_image_health_mounts_and_sources(self):
  container='a'*64
  state=host.EXPECTED_IMAGE+' true healthy'
  checks='1000\nbun\n1000 644\n1000 644\n'+'\n'.join(v+'  '+k for k,v in host.PINNED.items())
  def results(c=container,st=state,mounts='[{"Destination":"/data"}]',source=checks):return [c,st,mounts,source,st]
  with patch.object(host,'cmd',side_effect=results()) as call:
   self.assertEqual(host.verify_container(container),container)
   self.assertEqual(call.call_args_list[1].args[0][-1],container)
   self.assertEqual(call.call_args_list[3].args[0][2],container)
   self.assertIn('[ ! -L',call.call_args_list[3].args[0][-1])
  for vals in [results(c='b'*64),results(st=host.EXPECTED_IMAGE+' true unhealthy'),results(st='sha256:'+'f'*64+' true healthy'),results(mounts='[{"Destination":"/app/src"}]'),results(source=checks.replace('1000 644','1000 666',1)),results(source=checks.replace('bun','root',1))]:
   with patch.object(host,'cmd',side_effect=vals):
    with self.assertRaises(ValueError):host.verify_container(container)
  with patch.object(host,'cmd',side_effect=[container,state,'[]',subprocess.CalledProcessError(1,'source')]):
   with self.assertRaises(subprocess.CalledProcessError):host.verify_container(container)
  with self.assertRaises(ValueError):host.verify_container('invalid')

import contextlib, importlib.util, io, json, os, tempfile, unittest
from pathlib import Path
from unittest.mock import patch
spec = importlib.util.spec_from_file_location('hostprobe', Path(__file__).with_name('live-stage-probe-host.py'))
host = importlib.util.module_from_spec(spec); spec.loader.exec_module(host)

FAKE = '''#!/usr/bin/env python3
import json,os,sys
start=json.loads(sys.stdin.readline()); assert 'email' in start
names=['stage-intent','stage-confirmed','reserve-intent','reserved','delete-intent','delete-confirmed','tombstone-intent','complete']
for i,name in enumerate(names,1):
 print(json.dumps({'type':'journal','seq':i,'record':{'event':name}}),flush=True)
 ack=json.loads(sys.stdin.readline()); assert ack=={'type':'ack','seq':i}
 files=[x for x in os.listdir(os.environ['TEST_JOURNAL_DIR']) if x.endswith('.jsonl')]
 assert len(files)==1
 with open(os.path.join(os.environ['TEST_JOURNAL_DIR'],files[0])) as f: rows=[json.loads(x) for x in f]
 assert [r['event'] for r in rows]==names[:i]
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
   with patch.object(host,'ROOT',tmp),patch.dict(os.environ,env),patch('builtins.input',return_value='owner@example.test'),contextlib.redirect_stdout(io.StringIO()):
    if stop:
     with self.assertRaises(ValueError):host.main()
    else:host.main()
   journals=list(Path(tmp,'stage-probe-journals').glob('*.jsonl'));self.assertEqual(len(journals),1)
   self.assertEqual(os.stat(journals[0]).st_mode & 0o777,0o600)
   events=[json.loads(x)['event'] for x in journals[0].read_text().splitlines()]
   self.assertEqual(events[-1],stop or 'complete')
 def test_ack_only_after_durable_record(self):self.run_case()
 def test_interrupted_delete_keeps_intent(self):self.run_case('delete-intent')
if __name__=='__main__':unittest.main()

#!/usr/bin/env python3
"""Run on the API host only after review; journal stays on the host, never /data.

The API image must contain src/operator-probe/live.ts. On any interruption,
inspect the journal and database manually. Do not rerun the same attempt.
"""
import json, os, re, secrets, signal, stat, subprocess, sys

ROOT = '/home/cruiz/fua-lms/backups'
CONTAINER = 'fua-lms-fua-lms-api-1'

def main():
    email = input('Account email for the owner of the known order: ').strip().lower()
    if not re.fullmatch(r'[^\s@]+@[^\s@]+', email) or len(email) > 254:
        raise ValueError('Invalid account identity')
    root = os.path.realpath(ROOT)
    if root != ROOT or not os.path.isdir(root):
        raise ValueError('Expected host journal directory is unavailable')
    if os.stat(root).st_uid != os.geteuid(): raise ValueError('Journal parent ownership mismatch')
    journal_root = os.path.join(root, 'stage-probe-journals')
    try: os.mkdir(journal_root,0o700)
    except FileExistsError: pass
    directory = os.open(journal_root, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    info = os.fstat(directory)
    if info.st_uid != os.geteuid() or stat.S_IMODE(info.st_mode) != 0o700: raise ValueError('Journal directory is not private')
    parent_fd = os.open(root, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    os.fsync(parent_fd); os.close(parent_fd)
    name = 'stage-probe-' + secrets.token_hex(16) + '.jsonl'
    fd = os.open(name, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600, dir_fd=directory)
    os.fsync(directory)
    print('Durable journal:', os.path.join(journal_root,name), flush=True)
    child = subprocess.Popen(['docker','exec','-i',CONTAINER,'bun','run','/app/src/operator-probe/live.ts'],stdin=subprocess.PIPE,stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,text=True,bufsize=1)
    seq = 0
    events = ['stage-intent','stage-confirmed','reserve-intent','reserved','delete-intent','delete-confirmed','tombstone-intent','complete']
    def timed_out(_signum, _frame): raise TimeoutError('Probe deadline exceeded')
    previous_alarm = signal.signal(signal.SIGALRM, timed_out)
    signal.alarm(180)
    try:
        child.stdin.write(json.dumps({'email':email})+'\n'); child.stdin.flush()
        while True:
            line = child.stdout.readline(8193)
            if not line: raise ValueError('Probe terminated without completion')
            if len(line) > 8192 or not line.endswith('\n'): raise ValueError('Invalid probe message')
            msg = json.loads(line)
            if msg == {'type':'finished'}:
                if seq != len(events): raise ValueError('Incomplete journal')
                break
            if set(msg) != {'type','seq','record'} or msg['type'] != 'journal' or msg['seq'] != seq+1 or not isinstance(msg['record'],dict):
                raise ValueError('Invalid probe protocol')
            record = msg['record']
            if seq >= len(events) or record.get('event') != events[seq] or set(record) - {'event','actorId','id','objectKey','requestHash','sha256','sizeBytes','state'}:
                raise ValueError('Invalid journal record')
            payload = (json.dumps(record,separators=(',',':'))+'\n').encode()
            while payload:
                written = os.write(fd,payload)
                if written <= 0: raise OSError('Journal write failed')
                payload = payload[written:]
            os.fsync(fd)
            seq += 1
            child.stdin.write(json.dumps({'type':'ack','seq':seq})+'\n'); child.stdin.flush()
        child.stdin.close()
        if child.wait(timeout=10) != 0: raise ValueError('Probe did not exit cleanly')
        print('Probe complete. Journal:', os.path.join(journal_root,name))
    finally:
        signal.alarm(0); signal.signal(signal.SIGALRM, previous_alarm)
        if child.poll() is None:
            child.terminate()
            try: child.wait(timeout=5)
            except subprocess.TimeoutExpired: child.kill(); child.wait()
        if child.stdin and not child.stdin.closed: child.stdin.close()
        if child.stdout and not child.stdout.closed: child.stdout.close()
        os.close(fd); os.close(directory)
if __name__ == '__main__':
    try: main()
    except Exception:
        print('Probe stopped. Preserve the journal and reconcile manually; do not retry automatically.',file=sys.stderr)
        sys.exit(1)

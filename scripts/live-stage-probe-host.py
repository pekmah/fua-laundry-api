#!/usr/bin/env python3
"""Host-side, single-use bridge. Never retry an interrupted journal automatically."""
import argparse, json, os, posixpath, re, secrets, signal, stat, subprocess, sys
ROOT='/home/cruiz/fua-lms/backups'
CONTAINER='fua-lms-fua-lms-api-1'
PINNED={'/app/src/operator-probe/live.ts':'90afa7e072b0a1f66244057d94d8ab3d2c790a7e26950981dc4bd59cb0113f8d','/app/src/operator-probe/run.ts':'36f914ac6ce2521a1c505d85077674a27007be380c9a25597d9110021be7c543'}

def cmd(args,timeout=10):
    return subprocess.run(args,stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,text=True,check=True,timeout=timeout).stdout.strip()

EXPECTED_IMAGE='sha256:a7832651fa1801f2dd2e1840ca046029d30dbec667ac974a15a0ee3b86e93213'

def verify_container(expected_id):
    if not re.fullmatch(r'[0-9a-f]{64}',expected_id):raise ValueError('Expected full container ID required')
    container=cmd(['docker','inspect','--format={{.Id}}',CONTAINER])
    if container!=expected_id:raise ValueError('Container identity changed')
    def check_state():
        state=cmd(['docker','inspect','--format={{.Image}} {{.State.Running}} {{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}',container]).split()
        if state!=[EXPECTED_IMAGE,'true','healthy']:raise ValueError('Unexpected container image or health')
    check_state()
    mounts=json.loads(cmd(['docker','inspect','--format={{json .Mounts}}',container]))
    if not isinstance(mounts,list):raise ValueError('Cannot verify mounts')
    for mount in mounts:
        destination=mount.get('Destination') if isinstance(mount,dict) else None
        if not isinstance(destination,str) or not destination.startswith('/') or posixpath.normpath(destination)!=destination:raise ValueError('Invalid mount destination')
        if destination=='/' or destination=='/app' or destination.startswith('/app/'):
            raise ValueError('Application source is mounted')
    check='for p in /app /app/src /app/src/operator-probe /app/src/operator-probe/live.ts /app/src/operator-probe/run.ts; do [ ! -L "$p" ] || exit 1; done; id -u; id -un; stat -c "%u %a" /app/src/operator-probe/live.ts /app/src/operator-probe/run.ts; sha256sum /app/src/operator-probe/live.ts /app/src/operator-probe/run.ts'
    lines=cmd(['docker','exec',container,'sh','-c',check]).splitlines()
    if len(lines)!=6 or not lines[0].isdigit() or int(lines[0])==0 or lines[1]!='bun':raise ValueError('Source check failed')
    for line in lines[2:4]:
        owner,mode=line.split()
        if owner!=lines[0] or int(mode,8)&0o022:raise ValueError('Unsafe source ownership')
    if dict(line.split(maxsplit=1)[::-1] for line in lines[4:])!=PINNED:raise ValueError('Source checksum mismatch')
    check_state()
    return container

def stop_exact(container,pid,nonce):
    # Verify a per-run environment marker before signalling a PID; never signal
    # a reused or unidentifiable process. Failure requires manual investigation.
    script='p="$1"; n="$2"; if [ ! -e "/proc/$p" ]; then echo stopped; exit; fi; tr "\\000" "\\n" < "/proc/$p/environ" | grep -Fx "LAUNDRIO_PROBE_RUN_ID=$n" >/dev/null || { echo unconfirmed; exit; }; kill -TERM "$p" 2>/dev/null || true; i=0; while [ -e "/proc/$p" ] && [ "$i" -lt 25 ]; do sleep .2; i=$((i+1)); done; if [ -e "/proc/$p" ]; then echo unconfirmed; else echo stopped; fi'
    try:return cmd(['docker','exec',container,'sh','-c',script,'_',str(pid),nonce],timeout=10)=='stopped'
    except Exception:return False

def main(expected_id):
    email=input('Account email for the owner of the known order: ').strip().lower()
    if not re.fullmatch(r'[^\s@]+@[^\s@]+',email) or len(email)>254:raise ValueError('Invalid identity')
    container=verify_container(expected_id);root=os.path.realpath(ROOT)
    if root!=ROOT or not os.path.isdir(root) or os.stat(root).st_uid!=os.geteuid():raise ValueError('Invalid journal parent')
    journal_root=os.path.join(root,'stage-probe-journals')
    try:os.mkdir(journal_root,0o700)
    except FileExistsError:pass
    directory=os.open(journal_root,os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW);info=os.fstat(directory)
    if info.st_uid!=os.geteuid() or stat.S_IMODE(info.st_mode)!=0o700:raise ValueError('Journal directory is not private')
    parent=os.open(root,os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW);os.fsync(parent);os.close(parent)
    name='stage-probe-'+secrets.token_hex(16)+'.jsonl';fd=os.open(name,os.O_WRONLY|os.O_CREAT|os.O_EXCL|os.O_NOFOLLOW,0o600,dir_fd=directory);os.fsync(directory)
    print('Durable journal:',os.path.join(journal_root,name),flush=True)
    def persist(record):
        data=(json.dumps(record,separators=(',',':'))+'\n').encode()
        while data:
            n=os.write(fd,data)
            if n<=0:raise OSError('Journal write failed')
            data=data[n:]
        os.fsync(fd)
    nonce=secrets.token_hex(16)
    shell='printf "{\\"type\\":\\"identity\\",\\"pid\\":%s}\\n" "$$"; exec bun run /app/src/operator-probe/live.ts'
    child=subprocess.Popen(['docker','exec','-i','-e','LAUNDRIO_PROBE_RUN_ID='+nonce,container,'sh','-c',shell],stdin=subprocess.PIPE,stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,text=True,bufsize=1)
    seq=0;pid=None;finished=False
    events=['stage-intent','stage-confirmed','reserve-intent','reserved','delete-intent','delete-confirmed','tombstone-intent','complete']
    def timed_out(_s,_f):raise TimeoutError('Probe deadline exceeded')
    previous=signal.signal(signal.SIGALRM,timed_out);signal.alarm(180)
    try:
        line=child.stdout.readline(1025);identity=json.loads(line)
        if set(identity)!={'type','pid'} or identity['type']!='identity' or type(identity['pid'])!=int or identity['pid']<2:raise ValueError('Invalid process identity')
        pid=identity['pid'];persist({'event':'host-start','containerId':container,'pid':pid,'runId':nonce})
        child.stdin.write(json.dumps({'email':email})+'\n');child.stdin.flush()
        while True:
            line=child.stdout.readline(8193)
            if not line or len(line)>8192 or not line.endswith('\n'):raise ValueError('Invalid probe message')
            msg=json.loads(line)
            if msg=={'type':'finished'}:
                if seq!=len(events):raise ValueError('Incomplete journal')
                break
            if set(msg)!={'type','seq','record'} or msg['type']!='journal' or type(msg['seq'])!=int or msg['seq']!=seq+1 or not isinstance(msg['record'],dict):raise ValueError('Invalid protocol')
            record=msg['record']
            if seq>=len(events) or record.get('event')!=events[seq] or set(record)-{'event','actorId','id','objectKey','requestHash','sha256','sizeBytes','state'}:raise ValueError('Invalid journal record')
            persist(record);seq+=1;child.stdin.write(json.dumps({'type':'ack','seq':seq})+'\n');child.stdin.flush()
        child.stdin.close()
        if child.wait(timeout=10)!=0:raise ValueError('Probe did not exit cleanly')
        finished=True;print('Probe complete. Journal:',os.path.join(journal_root,name))
    finally:
        signal.alarm(0);signal.signal(signal.SIGALRM,previous)
        if child.poll() is None:child.terminate()
        if not finished:
            stopped=pid is not None and stop_exact(container,pid,nonce)
            print('Probe process stopped.' if stopped else 'Probe process status unconfirmed; check the recorded container and PID before reconciliation.',file=sys.stderr)
        if child.poll() is None:
            try:child.wait(timeout=5)
            except subprocess.TimeoutExpired:child.kill();child.wait()
        if child.stdin and not child.stdin.closed:child.stdin.close()
        if child.stdout and not child.stdout.closed:child.stdout.close()
        os.close(fd);os.close(directory)
if __name__=='__main__':
    parser=argparse.ArgumentParser()
    parser.add_argument('--container-id',required=True)
    args=parser.parse_args()
    try:main(args.container_id)
    except Exception:
        print('Probe stopped. Preserve the journal and reconcile manually; do not retry automatically.',file=sys.stderr);sys.exit(1)

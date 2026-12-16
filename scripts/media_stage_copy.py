#!/usr/bin/env python3
"""Copy explicitly inventoried Cloudinary images to an isolated private R2 prefix.

Never modifies the input database or source objects. Verify public-access and
account policy independently before use. Manifest contains hashes and row IDs,
not URLs or credentials. No objects are made public by this tool.
"""
import argparse
import hashlib
import fcntl
import re
import json
import os
from pathlib import Path
import sqlite3
import stat
import subprocess
import tempfile
import urllib.error
import urllib.request
import uuid
from urllib.parse import quote, unquote, urlsplit
import media_inventory

ACCOUNT='0adb4bbf9f52b182fc4fb446bf3ae3c5'
BUCKET='laundrio-private-media'
WRANGLER='/Users/cruizp/Developer/web/next/pum/node_modules/.bin/wrangler'
CONFIG_PATH='/tmp/laundrio-r2-config-path'
MAX_BYTES=20 * 1024 * 1024

class RefuseRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs): return None

def image_type(data):
    if data.startswith(b'\xff\xd8\xff'): return 'image/jpeg'
    if data.startswith(b'\x89PNG\r\n\x1a\n'): return 'image/png'
    if data.startswith((b'GIF87a',b'GIF89a')): return 'image/gif'
    if len(data)>=12 and data[:4]==b'RIFF' and data[8:12]==b'WEBP': return 'image/webp'
    raise ValueError('Unsupported image signature')

def download(url):
    req=urllib.request.Request(url,headers={'User-Agent':'Laundrio-migration/1','Accept':'image/jpeg,image/png,image/gif,image/webp'})
    with urllib.request.build_opener(RefuseRedirect).open(req,timeout=30) as response:
        if response.status != 200: raise ValueError('Source unavailable')
        declared=response.headers.get('Content-Length')
        if declared and int(declared)>MAX_BYTES: raise ValueError('Source exceeds size limit')
        data=response.read(MAX_BYTES+1)
        if declared and len(data)!=int(declared): raise ValueError('Source response was truncated')
    if not data or len(data)>MAX_BYTES: raise ValueError('Source exceeds size limit or is empty')
    return data,image_type(data)

def references(path):
    report=media_inventory.inventory(path,legacy=True)
    if report['issues']: raise ValueError('Inventory contains unresolved issues; inspect the redacted inventory first')
    db=sqlite3.connect('file:'+quote(str(Path(path).resolve(strict=True)),safe='/')+'?mode=ro&immutable=1',uri=True)
    try:
        values=[]
        values.extend(("images",rid,url) for rid,url in db.execute('SELECT id,url FROM images ORDER BY id'))
        if 'unit_quality_events' not in report['skipped_tables']:
            values.extend(('unit_quality_events',rid,url) for rid,url in db.execute('SELECT id,photo_url FROM unit_quality_events WHERE photo_url IS NOT NULL OR photo_public_id IS NOT NULL ORDER BY id'))
        for rid,payload in db.execute('SELECT id,payload FROM messages ORDER BY id'):
            data=json.loads(payload)
            if isinstance(data,str) and data.startswith(('https://','http://')): values.append(('messages',rid,data))
            elif isinstance(data,dict) and data.get('kind')=='image': values.append(('messages',rid,data.get('url')))
        by_hash={}
        for table,rid,url in values:
            if not isinstance(url,str) or any(ord(c)<32 or ord(c)==127 for c in url): raise ValueError('Invalid source URL')
            u=urlsplit(url); decoded=u.path
            for _ in range(4):
                current=unquote(decoded)
                if current==decoded: break
                decoded=current
            if u.scheme!='https' or u.netloc!='res.cloudinary.com' or not u.path.startswith('/dce9cwtpw/image/upload/') or u.fragment or '%' in decoded or any(x in ('.','..') for x in decoded.replace('\\','/').split('/')): raise ValueError('Untrusted source URL')
            digest=hashlib.sha256(url.encode()).hexdigest()
            entry=by_hash.setdefault(digest,{'url':url,'rows':[]})
            entry['rows'].append({'table':table,'id':rid})
        actual = sorted((t,r,hashlib.sha256(u.encode()).hexdigest()) for t,r,u in values)
        expected = sorted((v['table'],v['id'],v['reference_sha256']) for v in report['references'])
        if actual != expected or len(by_hash)!=report['counts']['unique_exact_urls']: raise ValueError('Inventory changed while reading')
        return by_hash,report
    finally: db.close()

def run_wrangler(args, env):
    result=subprocess.run([WRANGLER,*args],env=env,cwd=env['XDG_CONFIG_HOME'],stdin=subprocess.DEVNULL,stdout=subprocess.PIPE,stderr=subprocess.PIPE,timeout=120,check=False)
    if result.returncode: raise RuntimeError('R2 operation failed; no provider output was printed')

def file_digest(path):
    digest=hashlib.sha256()
    with path.open('rb') as stream:
        for chunk in iter(lambda: stream.read(1024*1024),b''): digest.update(chunk)
    return digest.hexdigest()

def stage(path,manifest_path,fetch=download,runner=run_wrangler,resume=False):
    source = Path(path).resolve(strict=True)
    source_digest = file_digest(source)
    refs,report=references(source)
    if file_digest(source) != source_digest: raise ValueError('Input database changed during inventory')
    marker=Path(CONFIG_PATH)
    info=marker.lstat()
    if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o022: raise ValueError('Invalid OAuth config marker')
    config=marker.read_text().strip()
    config_path=Path(config)
    ci=config_path.lstat()
    if not stat.S_ISDIR(ci.st_mode) or ci.st_uid != os.getuid() or ci.st_mode & 0o077 or not Path(WRANGLER).is_file(): raise ValueError('Wrangler or isolated OAuth configuration is unavailable')
    env={name:os.environ[name] for name in ('PATH','HOME','TMPDIR','LANG') if name in os.environ}
    env['CLOUDFLARE_ACCOUNT_ID']=ACCOUNT;env['XDG_CONFIG_HOME']=config;env['HOME']=config
    env['WRANGLER_SEND_METRICS']='false'
    manifest_path=Path(os.path.abspath(manifest_path))
    # Lock a stable separate inode, not the atomically replaced manifest.
    lock_path=Path(str(manifest_path)+'.lock')
    lock_fd=os.open(lock_path,os.O_RDWR|os.O_CREAT|os.O_NOFOLLOW,0o600)
    lock_info=os.fstat(lock_fd)
    if not stat.S_ISREG(lock_info.st_mode) or lock_info.st_uid!=os.getuid() or lock_info.st_mode & 0o077: os.close(lock_fd);raise ValueError('Invalid manifest lock')
    try: fcntl.flock(lock_fd,fcntl.LOCK_EX|fcntl.LOCK_NB)
    except BaseException: os.close(lock_fd);raise
    try:
        if resume:
            fd=os.open(manifest_path,os.O_RDONLY|os.O_NOFOLLOW)
            with os.fdopen(fd,'r') as stream:
                info=os.fstat(stream.fileno())
                if not stat.S_ISREG(info.st_mode) or info.st_uid!=os.getuid() or info.st_mode & 0o077: raise ValueError('Invalid manifest permissions')
                manifest=json.load(stream)
            prefix=manifest.get('prefix','')
            if manifest.get('version')!=1 or manifest.get('account_id')!=ACCOUNT or manifest.get('bucket')!=BUCKET or manifest.get('source_sha256')!=source_digest or manifest.get('skipped_tables')!=report['skipped_tables'] or not re.fullmatch(r'migration-staging/[a-f0-9]{32}/',prefix) or not isinstance(manifest.get('objects'),list): raise ValueError('Manifest does not match this source or destination')
            seen=set()
            for record in manifest['objects']:
                ref=record.get('reference_sha256')
                if ref not in refs or ref in seen or record.get('key')!=prefix+ref or record.get('rows')!=refs[ref]['rows'] or not re.fullmatch(r'[a-f0-9]{64}',str(record.get('sha256',''))) or type(record.get('bytes')) is not int or not 0<record['bytes']<=MAX_BYTES or record.get('mime') not in ('image/jpeg','image/png','image/gif','image/webp') or type(record.get('verified')) is not bool: raise ValueError('Manifest contains an invalid object record')
                seen.add(ref)
            records=manifest['objects']
            if [r['reference_sha256'] for r in records] != list(refs)[:len(records)] or any(not r['verified'] for r in records[:-1]) or (manifest.get('complete') and (len(records)!=len(refs) or any(not r['verified'] for r in records))): raise ValueError('Manifest order or completion is invalid')
            manifest.pop('complete',None)
        else:
            run_id=uuid.uuid4().hex
            manifest={'version':1,'account_id':ACCOUNT,'bucket':BUCKET,'prefix':f'migration-staging/{run_id}/','skipped_tables':report['skipped_tables'],'source_sha256':source_digest,'objects':[]}
            fd=os.open(manifest_path,os.O_WRONLY|os.O_CREAT|os.O_EXCL|os.O_NOFOLLOW,0o600)
            os.close(fd)
    except BaseException:
        os.close(lock_fd); raise
    def save():
        encoded=json.dumps(manifest,indent=2).encode()
        tmp_fd,tmp_name=tempfile.mkstemp(prefix='.laundrio-manifest-',dir=manifest_path.parent)
        try:
            os.fchmod(tmp_fd,0o600)
            with os.fdopen(tmp_fd,'wb') as out:
                out.write(encoded);out.flush();os.fsync(out.fileno())
            os.replace(tmp_name,manifest_path)
            dir_fd=os.open(manifest_path.parent,os.O_RDONLY)
            try: os.fsync(dir_fd)
            finally: os.close(dir_fd)
        finally:
            if os.path.exists(tmp_name): os.unlink(tmp_name)
    try:
        save()
        with tempfile.TemporaryDirectory(prefix='laundrio-media-stage-') as tmp:
            existing={r['reference_sha256']:r for r in manifest['objects']}
            for ref,entry in refs.items():
                upload=Path(tmp)/'upload';downloaded=Path(tmp)/'download'
                record=existing.get(ref)
                if record is not None:
                    # Even a failed GET or mismatching bytes can mean that a PUT
                    # succeeded. Never issue a second PUT for an attempted key.
                    runner(['r2','object','get',f"{BUCKET}/{record['key']}",'--file',str(downloaded),'--remote'],env)
                    if downloaded.stat().st_size!=record['bytes'] or file_digest(downloaded)!=record['sha256']: raise ValueError('Existing R2 object failed verification')
                    record['verified']=True;save();downloaded.unlink();continue
                data,mime=fetch(entry['url']);checksum=hashlib.sha256(data).hexdigest()
                upload.write_bytes(data);os.chmod(upload,0o600)
                key=f"{manifest['prefix']}{ref}"
                record={'reference_sha256':ref,'key':key,'sha256':checksum,'bytes':len(data),'mime':mime,'rows':entry['rows'],'verified':False}
                manifest['objects'].append(record);save()
                runner(['r2','object','put',f'{BUCKET}/{key}','--file',str(upload),'--content-type',mime,'--remote'],env)
                runner(['r2','object','get',f'{BUCKET}/{key}','--file',str(downloaded),'--remote'],env)
                if downloaded.stat().st_size!=len(data) or file_digest(downloaded)!=checksum: raise ValueError('R2 readback verification failed')
                record['verified']=True;save();upload.unlink();downloaded.unlink()
        manifest['complete']=True;save()
        return {'prefix':manifest['prefix'],'objects':len(manifest['objects']),'verified':True,'manifest':str(manifest_path)}
    finally:
        fcntl.flock(lock_fd,fcntl.LOCK_UN);os.close(lock_fd)

def main():
    p=argparse.ArgumentParser(description=__doc__);p.add_argument('sqlite_copy');p.add_argument('--manifest',required=True)
    p.add_argument('--resume',action='store_true',help='Reconcile an existing partial manifest without overwriting attempted keys')
    args=p.parse_args()
    try: print(json.dumps(stage(args.sqlite_copy,args.manifest,resume=args.resume)))
    except Exception as exc:
        # Never print exception text: it can contain a source URL or credentials.
        p.exit(1,'Staging failed. Inspect the redacted partial manifest; no database or source object was changed.\n')
if __name__=='__main__': main()

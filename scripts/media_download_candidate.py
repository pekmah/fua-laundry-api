#!/usr/bin/env python3
"""Independently read verified staging objects into a private candidate-import directory.

Read-only against R2 and the source database. Never prints keys, paths or provider errors.
"""
import argparse
import json
import os
from pathlib import Path
import resource
import shutil
import stat
import subprocess

import media_import_candidate as candidate
import media_import_preview as preview
import media_stage_copy as stage


def isolated_env(env_file):
    # Only the two credential fields are accepted; account and bucket are pinned
    # to the validated manifest constants. No shell expansion is performed.
    path = candidate.private(Path(env_file))
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW)
    try:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077 or info.st_size > 16384:
            raise ValueError('Invalid private credential file')
        with os.fdopen(fd, 'r') as stream:
            fd = -1
            values = {}
            for line in stream:
                line = line.strip()
                if not line or line.startswith('#'): continue
                name, separator, value = line.partition('=')
                if not separator: raise ValueError('Invalid credential file')
                if name not in ('R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY'): continue
                if name in values: raise ValueError('Duplicate credential field')
                value = value.strip()
                if len(value) >= 2 and value[0] == value[-1] and value[0] in ('"', "'"): value = value[1:-1]
                values[name] = value
        import re
        if not re.fullmatch(r'[a-fA-F0-9]{32}', values.get('R2_ACCESS_KEY_ID', '')) or not re.fullmatch(r'[a-fA-F0-9]{64}', values.get('R2_SECRET_ACCESS_KEY', '')):
            raise ValueError('Invalid credential fields')
        env = {name: os.environ[name] for name in ('PATH', 'TMPDIR', 'LANG') if name in os.environ}
        env.update(values, R2_ACCOUNT_ID=stage.ACCOUNT, R2_BUCKET=stage.BUCKET)
        return env
    finally:
        if fd >= 0: os.close(fd)


def bounded_get(key, target, size, env):
    node = shutil.which('node')
    if not node: raise ValueError('Node unavailable')
    def cap():
        os.umask(0o077)
        limit = max(size, 1024 * 1024)
        resource.setrlimit(resource.RLIMIT_FSIZE, (limit, limit))
    result = subprocess.run([node, str(Path(__file__).with_name('media_s3_get.mjs')), key, str(target), str(size)],
                            env=env, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                            timeout=40, check=False, preexec_fn=cap)
    if result.returncode: raise RuntimeError('Independent R2 read failed')


def download(source, manifest, output, env_file, runner=bounded_get, env_factory=isolated_env):
    source = candidate.standalone(Path(source))
    manifest = candidate.private(Path(manifest))
    source_hash, manifest_hash = stage.file_digest(source), stage.file_digest(manifest)
    report = preview.preview(source, manifest)
    # Importer independently enforces blocker policy; this reader only fetches validated entries.
    entries = report['entries']
    if sum(e['bytes'] for e in entries) > 1024 * 1024 * 1024:
        raise ValueError('Download exceeds aggregate bound')
    output = Path(output)
    output.mkdir(mode=0o700)
    try:
        env = env_factory(env_file)
        for entry in entries:
            target = output / entry['reference_sha256']
            runner(entry['key'], target, entry['bytes'], env)
            candidate.private(target)
            if target.stat().st_size != entry['bytes'] or stage.file_digest(target) != entry['sha256']:
                raise ValueError('Downloaded object mismatch')
        if stage.file_digest(candidate.standalone(source)) != source_hash or stage.file_digest(candidate.private(manifest)) != manifest_hash:
            raise ValueError('Inputs changed')
        candidate.sync_directory(output)
        return {'objects_verified': len(entries)}
    except BaseException:
        shutil.rmtree(output)
        raise


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--source', required=True)
    parser.add_argument('--manifest', required=True)
    parser.add_argument('--output', required=True)
    parser.add_argument('--env-file', required=True)
    args = parser.parse_args()
    try:
        print(json.dumps(download(args.source, args.manifest, args.output, args.env_file)))
    except Exception:
        parser.exit(1, 'Independent object download refused. Check private inputs, storage access and object verification.\n')


if __name__ == '__main__':
    main()

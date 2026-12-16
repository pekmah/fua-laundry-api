#!/usr/bin/env python3
"""Prepare private, exclusive shadow config files; never modify deployment inputs."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import secrets
import shutil

import media_download_candidate as downloader
import media_import_candidate as candidate
import media_import_preview as preview
import media_stage_copy as stage

COMPOSE_SHA = '9b331ae690c76e74cf297568c1f138daaf3d1e0736208496c9e45ae7761c0699'
OLD_ADMIN = '    image: fua-admin:order-isolation-20261107'
OLD_WEB = '    image: fua-lms-tracking:20261104-initial'
OLD_VOLUME = 'volumes:\n  fua_lms_data:\n    name: fua_lms_data\n'
NAME = re.compile(r'^[A-Za-z_][A-Za-z0-9_]*$')
TAG = re.compile(r'^[a-z0-9][a-z0-9._/-]*:[A-Za-z0-9_][A-Za-z0-9_.-]{0,100}$')


def read_private(path):
    path = candidate.private(Path(path))
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW)
    with os.fdopen(fd, 'rb') as stream:
        if os.fstat(stream.fileno()).st_size > 1024 * 1024: raise ValueError('Input too large')
        return stream.read()


def env_lines(raw):
    text = raw.decode('utf-8')
    if text and not text.endswith('\n'): raise ValueError('Missing final newline')
    seen = {}
    for line in text.splitlines(keepends=True):
        stripped = line.strip()
        if not stripped or stripped.startswith('#'): continue
        name, sep, value = line.rstrip('\n').partition('=')
        if not sep or not NAME.fullmatch(name) or name in seen or '\r' in line or '\x00' in line:
            raise ValueError('Invalid or duplicate environment entry')
        seen[name] = value
    return text, seen


def update_env(text, updates):
    lines = text.splitlines(keepends=True)
    for key, value in updates.items():
        if not NAME.fullmatch(key) or '\n' in value or '\r' in value: raise ValueError('Invalid value')
        replacement = f'{key}={value}\n'
        for index, line in enumerate(lines):
            if line.startswith(key + '='):
                lines[index] = replacement
                break
        else: lines.append(replacement)
    return ''.join(lines)


def literal(value):
    if len(value) >= 2 and value[0] == value[-1] and value[0] in ('"', "'"): value = value[1:-1]
    if not value or any(c in value for c in ('$', '\\', '"', "'", '#', '\r', '\n')): raise ValueError('Unsafe environment literal')
    return value


def write_new(path, text):
    fd = os.open(path, os.O_CREAT | os.O_EXCL | os.O_WRONLY | os.O_NOFOLLOW, 0o600)
    with os.fdopen(fd, 'w') as out:
        out.write(text); out.flush(); os.fsync(out.fileno())


def prepare(compose, api_env, admin_env, credentials, manifest, source, output, api_image, admin_image, web_image, volume, canary_ref, expected_compose=COMPOSE_SHA):
    if not all(TAG.fullmatch(v) for v in (api_image, admin_image, web_image)) or len({api_image, admin_image, web_image}) != 3:
        raise ValueError('Invalid release images')
    if not api_image.startswith('fua-lms-api:') or not admin_image.startswith('fua-admin:') or not web_image.startswith('fua-lms-tracking:') or api_image == 'fua-lms-api:zoho-recovery-20261211' or admin_image == OLD_ADMIN.strip().split(' ',1)[1] or web_image == OLD_WEB.strip().split(' ',1)[1]:
        raise ValueError('Invalid release images')
    if not re.fullmatch(r'fua_lms_data_r2_[a-f0-9]{16}', volume) or not re.fullmatch(r'[a-f0-9]{64}', canary_ref): raise ValueError('Invalid selection')
    compose_raw = read_private(compose)
    if hashlib.sha256(compose_raw).hexdigest() != expected_compose: raise ValueError('Unexpected compose')
    compose_text = compose_raw.decode('utf-8')
    if any(compose_text.count(x) != 1 for x in (OLD_ADMIN, OLD_WEB, '    image: ${FUA_IMAGE}', '      - fua_lms_data:/data', OLD_VOLUME)) or not compose_text.endswith(OLD_VOLUME): raise ValueError('Unexpected compose structure')
    api_raw = read_private(api_env); admin_raw = read_private(admin_env); creds_raw = read_private(credentials)
    api_text, api_values = env_lines(api_raw); admin_text, admin_values = env_lines(admin_raw)
    required = ('AUTH_SECRET', 'FUA_PANEL_RATE_LIMIT_SECRET', 'DATABASE_URL', 'OPENWA_SESSION_ID', 'OPENWA_API_KEY', 'TRACKING_BASE_URL')
    if any(not api_values.get(key) for key in required): raise ValueError('Missing required existing configuration')
    if literal(api_values['DATABASE_URL']) != 'file:/data/fua.db' or literal(api_values.get('FUA_IMAGE','')) != 'fua-lms-api:zoho-recovery-20261211': raise ValueError('Unexpected existing API configuration')
    if literal(api_values.get('OPENWA_BASE_URL','')) != 'http://cruiz-openwa-internal-api:2785' or literal(api_values['TRACKING_BASE_URL']) != 'https://api.fua.cruizp.com/track' or literal(admin_values.get('FUA_API_URL','')) != 'https://api.fua.cruizp.com': raise ValueError('Unexpected service origin')
    if literal(admin_values.get('FUA_TRUST_REAL_IP','')) != 'true' or len(literal(admin_values.get('SESSION_SECRET',''))) < 32: raise ValueError('Unexpected panel configuration')
    if len(literal(api_values['FUA_PANEL_RATE_LIMIT_SECRET'])) < 32 or literal(api_values['FUA_PANEL_RATE_LIMIT_SECRET']) != literal(admin_values.get('FUA_PANEL_RATE_LIMIT_SECRET','')): raise ValueError('Panel secret mismatch')
    secret_env = downloader.isolated_env(credentials)
    source_path = candidate.standalone(Path(source)); manifest_path = candidate.private(Path(manifest))
    source_hash, manifest_hash = stage.file_digest(source_path), stage.file_digest(manifest_path)
    report = preview.preview(source_path, manifest_path)
    matches = [entry for entry in report['entries'] if entry['reference_sha256'] == canary_ref]
    if len(matches) != 1: raise ValueError('Invalid canary')
    selected = matches[0]
    changes = dict(FUA_IMAGE=api_image, OPENWA_BASE_URL='https://wa.cruizp.com', PRIVATE_MEDIA_ENABLED='true', PRIVATE_IMAGE_DELIVERY_ENABLED='true', R2_BUCKET=stage.BUCKET, R2_ACCOUNT_ID=stage.ACCOUNT, R2_ACCESS_KEY_ID=secret_env['R2_ACCESS_KEY_ID'], R2_SECRET_ACCESS_KEY=secret_env['R2_SECRET_ACCESS_KEY'], R2_CANARY_KEY=selected['key'], R2_CANARY_BYTES=str(selected['bytes']), R2_CANARY_SHA256=selected['sha256'])
    rendered = compose_text.replace(OLD_ADMIN, '    image: ' + admin_image).replace(OLD_WEB, '    image: ' + web_image).replace(OLD_VOLUME, 'volumes:\n  fua_lms_data:\n    external: true\n    name: ' + volume + '\n')
    canary = {'AUTH_SECRET':secrets.token_hex(32)}
    canary.update(NODE_ENV='production', PORT='9999', LOG_LEVEL='info', DATABASE_URL='file:/data/fua.db', PRIVATE_MEDIA_ENABLED='true', PRIVATE_IMAGE_DELIVERY_ENABLED='false')
    canary.update({k:v for k,v in changes.items() if k.startswith('R2_')})
    output = Path(output); output.mkdir(mode=0o700)
    try:
        write_new(output / 'compose.yml', rendered)
        write_new(output / '.env', update_env(api_text, changes))
        write_new(output / 'admin.env', update_env(admin_text, {'LAUNDRIO_PRIVATE_MEDIA_ADMIN':'true'}))
        write_new(output / 'canary.env', ''.join(f'{key}={value}\n' for key,value in canary.items()))
        if stage.file_digest(candidate.standalone(source_path)) != source_hash or stage.file_digest(candidate.private(manifest_path)) != manifest_hash or read_private(compose) != compose_raw or read_private(api_env) != api_raw or read_private(admin_env) != admin_raw or read_private(credentials) != creds_raw: raise ValueError('Input drift')
        candidate.sync_directory(output); candidate.sync_directory(output.parent)
        return {'prepared': True, 'files': 4}
    except BaseException:
        shutil.rmtree(output)
        raise


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for arg in ('compose', 'api-env', 'admin-env', 'credentials', 'manifest', 'source', 'output', 'api-image', 'admin-image', 'web-image', 'volume', 'canary-ref'):
        parser.add_argument('--' + arg, required=True)
    try: print(json.dumps(prepare(**vars(parser.parse_args()))))
    except Exception: parser.exit(1, 'Configuration preparation refused; check private inputs and validated release parameters.\n')


if __name__ == '__main__': main()

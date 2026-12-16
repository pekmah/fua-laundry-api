#!/usr/bin/env python3
"""Read-only, secret-free inventory of image references in a SQLite copy.

No network calls are made: missing objects cannot be detected without a later
provider verification. URL hashes identify exact references, including queries.
"""
import argparse
import hashlib
import json
import os
import sqlite3
from pathlib import Path
from urllib.parse import quote, unquote, urlsplit


def inventory(path, legacy=False):
    path = Path(path).resolve(strict=True)
    if not path.is_file():
        raise ValueError('Input must be a SQLite database file.')
    # A copied main file with outstanding journals may be incomplete. Refuse
    # rather than ignore uncheckpointed writes under immutable mode.
    if any(Path(str(path) + suffix).exists() for suffix in ('-wal', '-journal')):
        raise ValueError('Input has a WAL or rollback journal; use a consistent SQLite backup copy.')
    db = sqlite3.connect('file:' + quote(str(path), safe='/') + '?mode=ro&immutable=1', uri=True)
    db.execute('PRAGMA query_only=ON')
    refs, issues = [], []
    def issue(table, row_id, reason):
        issues.append({'table': table, 'id': row_id, 'reason': reason})
    def add(table, row_id, url, public_id=None):
        if not isinstance(url, str) or not url:
            issue(table, row_id, 'missing_url'); return
        try:
            u = urlsplit(url)
            decoded = u.path
            for _ in range(4):
                next_decoded = unquote(decoded)
                if next_decoded == decoded: break
                decoded = next_decoded
            segments = decoded.replace('\\', '/').split('/')
            trusted = u.scheme == 'https' and u.hostname == 'res.cloudinary.com' and '@' not in u.netloc and u.port in (None, 443) and u.path.startswith('/dce9cwtpw/') and all(part not in ('.', '..') for part in segments) and '%' not in decoded
        except ValueError:
            trusted = False
        try: digest = hashlib.sha256(url.encode()).hexdigest()
        except UnicodeEncodeError:
            issue(table, row_id, 'invalid_url_encoding'); return
        refs.append({'table': table, 'id': row_id, 'reference_sha256': digest, 'trusted_origin': trusted})
        if not trusted: issue(table, row_id, 'untrusted_origin')
        if table != 'messages' and (not isinstance(public_id, str) or not public_id.strip()): issue(table, row_id, 'missing_public_id')
    try:
        required = {'images': {'id','url','public_id'}, 'unit_quality_events': {'id','photo_url','photo_public_id'}, 'messages': {'id','payload'}}
        skipped = []
        for table, columns in required.items():
            actual = {row[1] for row in db.execute('PRAGMA table_info(' + table + ')')}
            if not actual and legacy and table == 'unit_quality_events':
                skipped.append(table); continue
            if not columns <= actual: raise ValueError('Input database is missing required media schema: ' + table)
        for rid, url, public_id in db.execute('SELECT id,url,public_id FROM images ORDER BY id'):
            add('images', rid, url, public_id)
        if 'unit_quality_events' not in skipped:
            for rid, url, public_id in db.execute('SELECT id,photo_url,photo_public_id FROM unit_quality_events WHERE photo_url IS NOT NULL OR photo_public_id IS NOT NULL ORDER BY id'):
                add('unit_quality_events', rid, url, public_id)
        for rid, payload in db.execute('SELECT id,payload FROM messages ORDER BY id'):
            try: data = json.loads(payload)
            except (ValueError, TypeError, RecursionError): issue('messages', rid, 'invalid_payload'); continue
            # Older image notices stored the URL as a JSON string. Responses
            # and other string payloads remain opaque and are never emitted.
            if isinstance(data, str):
                if data.startswith(('https://', 'http://')): add('messages', rid, data)
                else: issue('messages', rid, 'unknown_payload_kind')
                continue
            if not isinstance(data, dict): issue('messages', rid, 'invalid_payload'); continue
            if data.get('kind') == 'image': add('messages', rid, data.get('url'))
            elif data.get('kind') != 'text': issue('messages', rid, 'unknown_payload_kind')
        return {'references': refs, 'issues': issues, 'counts': {'references': len(refs), 'unique_exact_urls': len({r['reference_sha256'] for r in refs}), 'issues': len(issues)}, 'object_existence_checked': False, 'skipped_tables': skipped}
    finally:
        db.close()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('sqlite_copy', help='Path to an explicit, consistent SQLite backup copy')
    parser.add_argument('--legacy', action='store_true', help='Allow a pre-quality database with no unit_quality_events table')
    args = parser.parse_args()
    try: print(json.dumps(inventory(args.sqlite_copy, legacy=args.legacy), indent=2))
    except (OSError, ValueError, sqlite3.Error) as exc:
        # Avoid echoing file paths, URLs or database contents.
        parser.exit(2, 'Inventory failed: ' + str(exc) if isinstance(exc, ValueError) else 'Inventory failed: database could not be read.\n')

if __name__ == '__main__': main()

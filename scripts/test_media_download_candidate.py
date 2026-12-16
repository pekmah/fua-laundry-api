import os
from pathlib import Path
import unittest

import media_download_candidate as download
import media_import_candidate as candidate
import test_media_import_candidate as fixtures


class DownloadTest(fixtures.CandidateTest):
    def test_credential_file_is_private_and_only_expected_fields_are_used(self):
        env_file = self.root / 'synthetic.env'
        env_file.write_text('R2_ACCESS_KEY_ID=' + 'a' * 32 + '\nR2_SECRET_ACCESS_KEY=' + 'b' * 64 + '\nUNRELATED=ignored\n')
        env_file.chmod(0o600)
        env = download.isolated_env(env_file)
        self.assertEqual(env['R2_ACCESS_KEY_ID'], 'a' * 32)
        self.assertNotIn('UNRELATED', env)
        env_file.chmod(0o644)
        with self.assertRaises(ValueError): download.isolated_env(env_file)

    def test_independent_fetch_then_candidate(self):
        destination = self.root / 'fetched'
        calls = []
        def runner(key, target, size, env):
            calls.append(size)
            fd = os.open(target, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
            with os.fdopen(fd, 'wb') as out:
                out.write(self.data)
        result = download.download(self.source, self.manifest, destination, None, runner, lambda _: {})
        self.assertEqual(result, {'objects_verified': 1})
        self.assertEqual(len(calls), 1)
        result = candidate.prepare(self.source, self.manifest, candidate.directory_reader(destination), self.bundle, __import__('shutil').which('bun'))
        self.assertEqual(result['mapped'], 1)

    def test_refuses_corruption_and_removes_partial_download(self):
        destination = self.root / 'bad-fetched'
        def runner(key, target, size, env):
            fd = os.open(target, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
            with os.fdopen(fd, 'wb') as out:
                out.write(b'X' * len(self.data))
        with self.assertRaises(ValueError):
            download.download(self.source, self.manifest, destination, None, runner, lambda _: {})
        self.assertFalse(destination.exists())


if __name__ == '__main__':
    unittest.main()

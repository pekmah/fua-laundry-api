import hashlib
from pathlib import Path
import unittest

import media_prepare_deployment as deploy
import test_media_import_candidate as fixtures


class PrepareTest(fixtures.CandidateTest):
    def setUp(self):
        super().setUp()
        self.compose = self.root / 'compose.yml'
        self.compose.write_bytes((Path(__file__).parent / 'fixtures/production-compose-20261217.yml').read_bytes())
        self.compose.chmod(0o600)
        self.api = self.root / 'api.env'
        self.api.write_text('# retained\nAUTH_SECRET=synthetic\nFUA_PANEL_RATE_LIMIT_SECRET='+'x'*32+'\nDATABASE_URL=file:/data/fua.db\nOPENWA_BASE_URL=http://cruiz-openwa-internal-api:2785\nOPENWA_SESSION_ID=synthetic\nOPENWA_API_KEY=synthetic\nTRACKING_BASE_URL=https://api.fua.cruizp.com/track\nFUA_IMAGE=fua-lms-api:zoho-recovery-20261211\n')
        self.api.chmod(0o600)
        self.admin = self.root / 'admin.env'
        self.admin.write_text('SESSION_SECRET='+'y'*32+'\nFUA_PANEL_RATE_LIMIT_SECRET='+'x'*32+'\nFUA_TRUST_REAL_IP=true\nFUA_API_URL=https://api.fua.cruizp.com\n'); self.admin.chmod(0o600)
        self.creds = self.root / 'credentials.env'
        self.creds.write_text('R2_ACCESS_KEY_ID=' + 'a'*32 + '\nR2_SECRET_ACCESS_KEY=' + 'b'*64 + '\n'); self.creds.chmod(0o600)
        self.args = dict(compose=self.compose, api_env=self.api, admin_env=self.admin, credentials=self.creds,
                         manifest=self.manifest, source=self.source, output=self.root/'shadow', api_image='fua-lms-api:new-test',
                         admin_image='fua-admin:new-test', web_image='fua-lms-tracking:new-test', volume='fua_lms_data_r2_'+'a'*16, canary_ref=self.key)

    def test_exact_compose_and_preservation(self):
        self.assertEqual(deploy.prepare(**self.args), {'prepared':True,'files':4})
        out = self.args['output']
        self.assertEqual((out/'.env').stat().st_mode & 0o777, 0o600)
        self.assertIn('# retained\nAUTH_SECRET=synthetic\n', (out/'.env').read_text())
        self.assertIn('external: true\n    name: fua_lms_data_r2_', (out/'compose.yml').read_text())
        self.assertIn('PRIVATE_IMAGE_DELIVERY_ENABLED=false\n', (out/'canary.env').read_text())
        self.assertNotIn('OPENWA_', (out/'canary.env').read_text())
        with self.assertRaises(FileExistsError): deploy.prepare(**self.args)

    def test_invalid_inputs_are_refused_without_output(self):
        self.api.write_text(self.api.read_text()+'AUTH_SECRET=duplicate\n')
        with self.assertRaises(ValueError): deploy.prepare(**self.args)
        self.assertFalse(self.args['output'].exists())

    def test_changed_runtime_configuration_is_refused(self):
        for path, old, new in [
            (self.api, 'DATABASE_URL=file:/data/fua.db', 'DATABASE_URL=file:/tmp/wrong.db'),
            (self.api, 'FUA_IMAGE=fua-lms-api:zoho-recovery-20261211', 'FUA_IMAGE=wrong:image'),
            (self.api, 'OPENWA_BASE_URL=http://cruiz-openwa-internal-api:2785', 'OPENWA_BASE_URL=https://wrong.test'),
            (self.api, 'TRACKING_BASE_URL=https://api.fua.cruizp.com/track', 'TRACKING_BASE_URL=https://wrong.test'),
            (self.admin, 'FUA_API_URL=https://api.fua.cruizp.com', 'FUA_API_URL=https://wrong.test'),
            (self.admin, 'FUA_TRUST_REAL_IP=true', 'FUA_TRUST_REAL_IP=false'),
            (self.admin, 'SESSION_SECRET=' + 'y'*32, 'SESSION_SECRET=short'),
            (self.admin, 'FUA_PANEL_RATE_LIMIT_SECRET=' + 'x'*32, 'FUA_PANEL_RATE_LIMIT_SECRET=' + 'z'*32),
        ]:
            original = path.read_text()
            path.write_text(original.replace(old,new))
            try:
                with self.assertRaises(ValueError): deploy.prepare(**self.args)
                self.assertFalse(self.args['output'].exists())
            finally: path.write_text(original)
        self.api.write_text(self.api.read_text().replace('AUTH_SECRET=duplicate\n',''))
        self.compose.write_text(self.compose.read_text()+'# modified\n')
        with self.assertRaises(ValueError): deploy.prepare(**self.args)
        self.assertFalse(self.args['output'].exists())


if __name__ == '__main__': unittest.main()

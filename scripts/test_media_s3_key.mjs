import { test } from 'node:test';
import assert from 'node:assert/strict';
import { validPrivateMediaKey } from './media_s3_key.mjs';
test('accepts both exact private media key families and rejects malformed keys', () => {
  const tail = `${'a'.repeat(32)}/${'b'.repeat(64)}`;
  for (const prefix of ['migration-staging', 'private-uploads']) assert.equal(validPrivateMediaKey(`${prefix}/${tail}`), true);
  for (const key of [`public/${tail}`, `private-uploads/../${tail}`, `private-uploads/${tail}/extra`, `private-uploads/${tail}\n`, `private-uploads/${tail.toUpperCase()}`, null]) assert.equal(validPrivateMediaKey(key), false);
});

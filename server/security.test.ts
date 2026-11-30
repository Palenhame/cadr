import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import {
  isPrivateOrReservedIp,
  resolveSafeVideoPath,
  validateExternalUrlSyntax,
} from './security.ts';

test('isPrivateOrReservedIp blocks loopback, private RFC1918, metadata, and local IPv6 ranges', () => {
  assert.equal(isPrivateOrReservedIp('127.0.0.1'), true);
  assert.equal(isPrivateOrReservedIp('10.0.0.5'), true);
  assert.equal(isPrivateOrReservedIp('172.16.12.1'), true);
  assert.equal(isPrivateOrReservedIp('192.168.1.100'), true);
  assert.equal(isPrivateOrReservedIp('169.254.169.254'), true);
  assert.equal(isPrivateOrReservedIp('::1'), true);
  assert.equal(isPrivateOrReservedIp('fe80::1'), true);
  assert.equal(isPrivateOrReservedIp('::ffff:127.0.0.1'), true);

  assert.equal(isPrivateOrReservedIp('8.8.8.8'), false);
  assert.equal(isPrivateOrReservedIp('1.1.1.1'), false);
});

test('validateExternalUrlSyntax blocks local hostnames and dangerous protocols', () => {
  assert.throws(() => validateExternalUrlSyntax('http://localhost:3000/api'));
  assert.throws(() => validateExternalUrlSyntax('http://127.0.0.1/secret'));
  assert.throws(() => validateExternalUrlSyntax('http://169.254.169.254/latest/meta-data'));
  assert.throws(() => validateExternalUrlSyntax('file:///etc/passwd'));
  assert.throws(() => validateExternalUrlSyntax('javascript:alert(1)'));

  const ok = validateExternalUrlSyntax('https://rutube.ru/video/a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4/');
  assert.equal(ok.hostname, 'rutube.ru');
});

test('resolveSafeVideoPath prevents path traversal outside base directory', () => {
  const base = path.resolve('/tmp/kadr-videos');
  const valid = resolveSafeVideoPath(base, 'abc12345.mp4');
  assert.ok(valid.startsWith(base + path.sep));

  assert.throws(() => resolveSafeVideoPath(base, '../secret.txt'));
  assert.throws(() => resolveSafeVideoPath(base, '/etc/passwd'));
  assert.throws(() => resolveSafeVideoPath(base, 'sub/file.mp4'));
});

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  computeUploadProgress,
  extractBearerToken,
  isValidDriveFileId,
  sanitizeDriveFilename,
} from './googleDrive.ts';

test('extractBearerToken parses valid Bearer tokens and rejects malformed headers', () => {
  assert.equal(
    extractBearerToken('Bearer ya29.a0AfB_byC1234567890abcdef'),
    'ya29.a0AfB_byC1234567890abcdef',
  );
  assert.equal(extractBearerToken('Bearer short'), null);
  assert.equal(extractBearerToken('Basic abcdef12345678901234'), null);
  assert.equal(extractBearerToken('Bearer token with spaces inside'), null);
  assert.equal(extractBearerToken(undefined), null);
});

test('isValidDriveFileId accepts standard Drive IDs and blocks path traversal', () => {
  assert.equal(isValidDriveFileId('1A2b3C4d5E6f7G8h9I0j_-K'), true);
  assert.equal(isValidDriveFileId('../secret'), false);
  assert.equal(isValidDriveFileId('short'), false);
  assert.equal(isValidDriveFileId('id?alt=media'), false);
});

test('sanitizeDriveFilename strips unsafe characters and guarantees .mp4 extension', () => {
  assert.equal(
    sanitizeDriveFilename('Киберпанк: Бегущие по краю / 1 серия'),
    'Киберпанк Бегущие по краю 1 серия.mp4',
  );
  assert.equal(sanitizeDriveFilename('movie.mp4'), 'movie.mp4');
  assert.equal(sanitizeDriveFilename(':::'), 'video.mp4');
});

test('computeUploadProgress clamps cleanly within 1..99 during chunk transfer', () => {
  assert.equal(computeUploadProgress(0, 100), 1);
  assert.equal(computeUploadProgress(50, 100), 50);
  assert.equal(computeUploadProgress(100, 100), 99);
  assert.equal(computeUploadProgress(10, 0), 0);
});

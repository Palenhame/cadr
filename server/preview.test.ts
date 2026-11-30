import test from 'node:test';
import assert from 'node:assert/strict';
import { rewriteHlsManifest } from './preview.ts';

test('rewriteHlsManifest rewrites relative segments, absolute playlists, and URI attributes through token proxy', () => {
  const manifest = [
    '#EXTM3U',
    '#EXT-X-VERSION:3',
    '#EXT-X-KEY:METHOD=AES-128,URI="keys/enc.key"',
    '#EXTINF:6.0,',
    'seg_001.ts',
    '#EXTINF:6.0,',
    'https://cdn.example.com/hls/seg_002.ts?sig=abc',
  ].join('\n');

  const out = rewriteHlsManifest(
    manifest,
    'https://cdn.example.com/hls/master/index.m3u8',
    '0123456789abcdef0123456789abcdef',
  );

  assert.ok(
    out.includes(
      'URI="/api/preview/hls/0123456789abcdef0123456789abcdef?u=https%3A%2F%2Fcdn.example.com%2Fhls%2Fmaster%2Fkeys%2Fenc.key"',
    ),
  );
  assert.ok(
    out.includes(
      '\n/api/preview/hls/0123456789abcdef0123456789abcdef?u=https%3A%2F%2Fcdn.example.com%2Fhls%2Fmaster%2Fseg_001.ts\n',
    ),
  );
  assert.ok(
    out.includes(
      '\n/api/preview/hls/0123456789abcdef0123456789abcdef?u=https%3A%2F%2Fcdn.example.com%2Fhls%2Fseg_002.ts%3Fsig%3Dabc',
    ),
  );
});

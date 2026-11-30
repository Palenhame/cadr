import test from 'node:test';
import assert from 'node:assert/strict';
import { buildPlatformEmbedUrl, rewriteHlsManifest } from './preview.ts';
import { formatRutubeDetailMessage } from './videoDownloader.ts';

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

test('formatRutubeDetailMessage cleanly formats Rutube API object details without ever returning [object Object]', () => {
  const subDetail = {
    id: 1,
    name: 'subscription',
    type: 'subscription_required',
    languages: [
      { lang: 'eng', title: 'Watch with subscription' },
      { lang: 'rus', title: 'Смотрите по подписке RUTUBE x PREMIER' },
    ],
  };
  assert.equal(
    formatRutubeDetailMessage(subDetail),
    'Смотрите по подписке RUTUBE x PREMIER',
  );

  const geoDetail = {
    type: 'geo_blocked',
    message: 'Видео недоступно в вашем регионе',
  };
  assert.equal(formatRutubeDetailMessage(geoDetail), 'Видео недоступно в вашем регионе');

  const unknownObj = { foo: 123, bar: true };
  const unknownMsg = formatRutubeDetailMessage(unknownObj);
  assert.ok(!unknownMsg || !unknownMsg.includes('[object Object]'));

  assert.equal(formatRutubeDetailMessage('Прямой текст ошибки'), 'Прямой текст ошибки');
  assert.equal(formatRutubeDetailMessage(null), undefined);
});

test('buildPlatformEmbedUrl generates valid embed URLs across Rutube, VK, YouTube, Dailymotion, PeerTube, and Archive.org', () => {
  assert.equal(
    buildPlatformEmbedUrl('https://rutube.ru/video/f5c99d7910e5b9a17cc7ec616354ff27/'),
    'https://rutube.ru/play/embed/f5c99d7910e5b9a17cc7ec616354ff27',
  );
  assert.equal(
    buildPlatformEmbedUrl('https://vkvideo.ru/video-220018529_456243210'),
    'https://vkvideo.ru/video_ext.php?oid=-220018529&id=456243210&hd=2&autoplay=1',
  );
  assert.equal(
    buildPlatformEmbedUrl('https://www.youtube.com/watch?v=dQw4w9WgXcQ'),
    'https://www.youtube.com/embed/dQw4w9WgXcQ?autoplay=1&rel=0',
  );
  assert.equal(
    buildPlatformEmbedUrl('https://www.dailymotion.com/video/x8abcde'),
    'https://geo.dailymotion.com/player.html?video=x8abcde',
  );
  assert.equal(
    buildPlatformEmbedUrl('https://peertube.tv/w/abc123XYZ'),
    'https://peertube.tv/videos/embed/abc123XYZ?autoplay=1',
  );
  assert.equal(
    buildPlatformEmbedUrl('https://archive.org/details/sherlock_1984'),
    'https://archive.org/embed/sherlock_1984',
  );
});

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildByteChunks,
  chooseChunkSize,
  mapTransferProgress,
  parseContentRangeTotal,
  parseHlsMediaPlaylist,
  SpeedTracker,
} from './fastDownload.ts';
import { formatEta, formatSpeed } from '../src/shared/videoUtils.ts';
import {
  computeCliptoMergeProgress,
  normalizeProtocolRelativeUrl,
  parseNoTubeDownloadUrl,
  parseNoTubeServerPool,
  pickCliptoVideoMedia,
} from './videoDownloader.ts';

test('parseContentRangeTotal extracts total file size from HTTP 206 Content-Range headers', () => {
  assert.equal(parseContentRangeTotal('bytes 0-0/2192226209'), 2192226209);
  assert.equal(parseContentRangeTotal('bytes 100-199/5000'), 5000);
  assert.equal(parseContentRangeTotal('bytes 0-0/*'), null);
  assert.equal(parseContentRangeTotal(null), null);
});

test('chooseChunkSize scales chunk granularity smoothly with file size', () => {
  assert.equal(chooseChunkSize(34 * 1024 * 1024), 2 * 1024 * 1024);
  assert.equal(chooseChunkSize(100 * 1024 * 1024), 4 * 1024 * 1024);
  assert.equal(chooseChunkSize(1024 * 1024 * 1024), 8 * 1024 * 1024);
  assert.equal(chooseChunkSize(3 * 1024 * 1024 * 1024), 12 * 1024 * 1024);
});

test('mapTransferProgress and computeCliptoMergeProgress stay strictly monotonic', () => {
  assert.equal(mapTransferProgress(0, 55, 99), 55);
  assert.equal(mapTransferProgress(0.5, 55, 99), 77);
  assert.equal(mapTransferProgress(1, 55, 99), 99);
  assert.equal(mapTransferProgress(0.5, 0, 99), 50);

  const p0 = computeCliptoMergeProgress(0, 0, 10);
  const p5 = computeCliptoMergeProgress(5000, 0, p0);
  const p15 = computeCliptoMergeProgress(15000, 0, p5);
  const p80 = computeCliptoMergeProgress(18000, 80, p15);
  const p0Late = computeCliptoMergeProgress(20000, 0, p80);
  assert.ok(p5 > p0, 'progress should smoothly advance during server wait');
  assert.ok(p15 > p5, 'progress should keep advancing monotonically');
  assert.ok(p80 >= p15 && p80 <= 52, 'remote progress should map cleanly up to 52%');
  assert.ok(p0Late >= p80, 'progress must never jump backwards');
});

test('buildByteChunks partitions exact contiguous byte ranges covering the full file', () => {
  const chunks = buildByteChunks(10_500_000, 4_000_000);
  assert.equal(chunks.length, 3);
  assert.deepEqual(chunks[0], { index: 0, start: 0, end: 3_999_999 });
  assert.deepEqual(chunks[1], { index: 1, start: 4_000_000, end: 7_999_999 });
  assert.deepEqual(chunks[2], { index: 2, start: 8_000_000, end: 10_499_999 });
  const covered = chunks.reduce((sum, c) => sum + (c.end - c.start + 1), 0);
  assert.equal(covered, 10_500_000);
});

test('parseHlsMediaPlaylist parses standard .ts playlists and safely rejects encrypted or master playlists', () => {
  const mediaM3u8 = [
    '#EXTM3U',
    '#EXT-X-VERSION:3',
    '#EXT-X-TARGETDURATION:10',
    '#EXTINF:9.5,',
    'seg-1.ts',
    '#EXTINF:10.0,',
    '/hls/seg-2.ts?token=abc',
    '#EXT-X-ENDLIST',
  ].join('\n');

  const parsed = parseHlsMediaPlaylist(mediaM3u8, 'https://cdn.example.com/vod/index.m3u8');
  assert.equal(parsed.canFastDownload, true);
  assert.equal(parsed.segments.length, 2);
  assert.equal(parsed.segments[0].url, 'https://cdn.example.com/vod/seg-1.ts');
  assert.equal(parsed.segments[1].url, 'https://cdn.example.com/hls/seg-2.ts?token=abc');
  assert.equal(parsed.totalDuration, 19.5);

  const encrypted = `#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="key.bin"\n#EXTINF:6,\nseg1.ts`;
  const encParsed = parseHlsMediaPlaylist(encrypted, 'https://cdn.example.com/vod/index.m3u8');
  assert.equal(encParsed.canFastDownload, false);
  assert.equal(encParsed.reason, 'encrypted');

  const master = `#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=2000000\n720p.m3u8`;
  const masterParsed = parseHlsMediaPlaylist(master, 'https://cdn.example.com/vod/master.m3u8');
  assert.equal(masterParsed.canFastDownload, false);
  assert.equal(masterParsed.reason, 'master-playlist');
});

test('SpeedTracker computes smoothed bytes/sec and accurate ETA', () => {
  const tracker = new SpeedTracker(3000);
  assert.equal(tracker.record(0, 1000), 0);
  const speed = tracker.record(20 * 1024 * 1024, 2000);
  assert.equal(speed, 20 * 1024 * 1024);
  assert.equal(tracker.estimateEtaSeconds(20 * 1024 * 1024, 100 * 1024 * 1024, speed), 4);
});

test('formatSpeed and formatEta format throughput and remaining time cleanly', () => {
  assert.equal(formatSpeed(25.4 * 1024 * 1024), '25.4 МБ/с');
  assert.equal(formatSpeed(512 * 1024), '512 КБ/с');
  assert.equal(formatEta(18), '~18 сек');
  assert.equal(formatEta(95), '~1 мин 35 сек');
  assert.equal(formatEta(3900), '~1 ч 5 мин');
});

test('parseNoTubeServerPool and parseNoTubeDownloadUrl extract live YouTube download endpoints safely', () => {
  const poolHtml = `<script>var a=[40,41,42,55,65,70],i=[80];</script>`;
  assert.deepEqual(parseNoTubeServerPool(poolHtml), [40, 41, 42, 55, 65, 70]);
  assert.ok(parseNoTubeServerPool('<html>no pool</html>').length >= 10);

  const dlHtml = `<a id="downloadButton" href="https://s55.notube.net/download.php?token=abc123&amp;key=xyz789">Download</a>`;
  assert.equal(
    parseNoTubeDownloadUrl(dlHtml),
    'https://s55.notube.net/download.php?token=abc123&key=xyz789',
  );
  assert.equal(parseNoTubeDownloadUrl('<a href="https://notube.net/en/download">Back</a>'), null);
});

test('normalizeProtocolRelativeUrl and pickCliptoVideoMedia pick best H.264 MP4 stream for quality', () => {
  assert.equal(
    normalizeProtocolRelativeUrl('//cdn.example.net/video.mp4?a=1'),
    'https://cdn.example.net/video.mp4?a=1',
  );
  assert.equal(
    normalizeProtocolRelativeUrl('https://cdn.example.net/video.mp4'),
    'https://cdn.example.net/video.mp4',
  );

  const medias = [
    { itag: 399, type: 'video', height: 1080, quality: 'mp4 (1080p60) av01' },
    { itag: 299, type: 'video', height: 1080, quality: 'mp4 (1080p60) avc1' },
    { itag: 302, type: 'video', height: 720, quality: 'webm (720p60) vp9' },
    { itag: 298, type: 'video', height: 720, quality: 'mp4 (720p60) avc1' },
    { itag: 135, type: 'video', height: 480, quality: 'mp4 (480p) avc1' },
    { itag: 140, type: 'audio', quality: 'm4a (129kb/s) AAC-LC' },
  ];

  assert.equal(pickCliptoVideoMedia(medias, '480p')?.itag, 135);
  assert.equal(pickCliptoVideoMedia(medias, '720p')?.itag, 298);
  assert.equal(pickCliptoVideoMedia(medias, 'best')?.itag, 299);
});

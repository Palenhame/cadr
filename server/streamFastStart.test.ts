import test from 'node:test';
import assert from 'node:assert/strict';
import {
  computeAdaptiveRangeWindow,
  extractHlsWarmupTargets,
  LOCAL_INITIAL_PROBE_BYTES,
  LOCAL_STREAM_CHUNK_BYTES,
  REMOTE_INITIAL_PROBE_BYTES,
  REMOTE_STREAM_CHUNK_BYTES,
  WarmMediaCache,
} from './streamFastStart.ts';

test('computeAdaptiveRangeWindow returns compact initial probe for bytes=0- and full steady chunks afterwards', () => {
  const remoteInit = computeAdaptiveRangeWindow({
    rangeHeader: 'bytes=0-',
    mode: 'remote',
  });
  assert.equal(remoteInit.invalid, false);
  assert.equal(remoteInit.isInitialProbe, true);
  assert.equal(remoteInit.start, 0);
  assert.equal(remoteInit.end, REMOTE_INITIAL_PROBE_BYTES - 1);

  const remoteMid = computeAdaptiveRangeWindow({
    rangeHeader: 'bytes=262144-',
    mode: 'remote',
  });
  assert.equal(remoteMid.invalid, false);
  assert.equal(remoteMid.isInitialProbe, false);
  assert.equal(remoteMid.start, 262144);
  assert.equal(remoteMid.end, 262144 + REMOTE_STREAM_CHUNK_BYTES - 1);

  const localInit = computeAdaptiveRangeWindow({
    rangeHeader: 'bytes=0-',
    fileSize: 2 * 1024 * 1024 * 1024, // 2 GiB MP4
    mode: 'local',
  });
  assert.equal(localInit.invalid, false);
  assert.equal(localInit.start, 0);
  assert.equal(localInit.end, LOCAL_INITIAL_PROBE_BYTES - 1);

  const localTail = computeAdaptiveRangeWindow({
    rangeHeader: 'bytes=-524288',
    fileSize: 100 * 1024 * 1024,
    mode: 'local',
  });
  assert.equal(localTail.invalid, false);
  assert.equal(localTail.start, 100 * 1024 * 1024 - 524288);
  assert.equal(localTail.end, 100 * 1024 * 1024 - 1);

  const localSeek = computeAdaptiveRangeWindow({
    rangeHeader: 'bytes=10485760-',
    fileSize: 100 * 1024 * 1024,
    mode: 'local',
  });
  assert.equal(localSeek.invalid, false);
  assert.equal(localSeek.end - localSeek.start + 1, LOCAL_STREAM_CHUNK_BYTES);

  const invalidOutOfBounds = computeAdaptiveRangeWindow({
    rangeHeader: 'bytes=5000-6000',
    fileSize: 1000,
    mode: 'local',
  });
  assert.equal(invalidOutOfBounds.invalid, true);
});

test('extractHlsWarmupTargets parses master playlists (fast-start + HD variants + default audio)', () => {
  const master = [
    '#EXTM3U',
    '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="Original",DEFAULT=NO,URI="audio_orig.m3u8"',
    '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="Russian",DEFAULT=YES,URI="audio_ru.m3u8"',
    '#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=640x360,AUDIO="aud"',
    'v360/index.m3u8',
    '#EXT-X-STREAM-INF:BANDWIDTH=2500000,RESOLUTION=1280x720,AUDIO="aud"',
    'v720/index.m3u8',
    '#EXT-X-STREAM-INF:BANDWIDTH=5500000,RESOLUTION=1920x1080,AUDIO="aud"',
    'v1080/index.m3u8',
  ].join('\n');

  const targets = extractHlsWarmupTargets(master, 'https://cdn.example.com/movie/master.m3u8');
  assert.equal(targets.kind, 'master');
  assert.equal(targets.audioPlaylistUrl, 'https://cdn.example.com/movie/audio_ru.m3u8');
  assert.deepEqual(targets.variantPlaylistUrls, [
    'https://cdn.example.com/movie/v360/index.m3u8',
    'https://cdn.example.com/movie/v1080/index.m3u8',
  ]);
});

test('extractHlsWarmupTargets locates init map and exact segment for resumed startSeconds', () => {
  const media = [
    '#EXTM3U',
    '#EXT-X-TARGETDURATION:6',
    '#EXT-X-MAP:URI="init.mp4"',
    '#EXTINF:6.0,',
    'seg0.m4s',
    '#EXTINF:6.0,',
    'seg1.m4s',
    '#EXTINF:6.0,',
    'seg2.m4s',
    '#EXTINF:6.0,',
    'seg3.m4s',
    '#EXTINF:6.0,',
    'seg4.m4s',
    '#EXT-X-ENDLIST',
  ].join('\n');

  const startZero = extractHlsWarmupTargets(media, 'https://cdn.example.com/hls/v1080.m3u8', 0);
  assert.equal(startZero.kind, 'media');
  assert.equal(startZero.initSegmentUrl, 'https://cdn.example.com/hls/init.mp4');
  assert.deepEqual(startZero.segmentUrls, [
    'https://cdn.example.com/hls/seg0.m4s',
    'https://cdn.example.com/hls/seg1.m4s',
  ]);

  const resumedAt15s = extractHlsWarmupTargets(media, 'https://cdn.example.com/hls/v1080.m3u8', 15);
  assert.deepEqual(resumedAt15s.segmentUrls, [
    'https://cdn.example.com/hls/seg2.m4s',
    'https://cdn.example.com/hls/seg3.m4s',
  ]);
});

test('WarmMediaCache coalesces concurrent inflight fetches and enforces byte capacity LRU eviction', async () => {
  const cache = new WarmMediaCache({ maxTotalBytes: 1024, maxEntryBytes: 600, ttlMs: 10_000 });
  let loadCalls = 0;

  const loader = async () => {
    loadCalls += 1;
    await new Promise((r) => setTimeout(r, 25));
    return {
      body: Buffer.alloc(400, 1),
      contentType: 'video/mp2t',
      finalUrl: 'https://cdn.example.com/seg0.ts',
      status: 200,
    };
  };

  const [a, b] = await Promise.all([
    cache.getOrLoad('k1', loader),
    cache.getOrAwaitInflight('k1'),
  ]);
  assert.equal(loadCalls, 1);
  assert.ok(a && b);
  assert.equal(a.body.byteLength, 400);
  assert.equal(b.body.byteLength, 400);

  // Add two more 400-byte entries -> oldest k1 must be evicted to stay <= 1024 bytes
  cache.set('k2', {
    body: Buffer.alloc(400, 2),
    contentType: 'video/mp2t',
    finalUrl: 'https://cdn.example.com/seg1.ts',
    status: 200,
  });
  cache.set('k3', {
    body: Buffer.alloc(400, 3),
    contentType: 'video/mp2t',
    finalUrl: 'https://cdn.example.com/seg2.ts',
    status: 200,
  });

  assert.equal(cache.get('k1'), null);
  assert.ok(cache.get('k2'));
  assert.ok(cache.get('k3'));
  assert.equal(cache.sizeBytes, 800);
});

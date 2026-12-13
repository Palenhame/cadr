import test from 'node:test';
import assert from 'node:assert/strict';
import {
  computeAdaptiveRangeWindow,
  computeNextSequentialRange,
  extractHlsNextSegmentMap,
  extractHlsWarmupTargets,
  inspectMp4HeadBoxes,
  LOCAL_INITIAL_PROBE_BYTES,
  LOCAL_STREAM_CHUNK_BYTES,
  parseContentRangeTotalBytes,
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
    rangeHeader: `bytes=${REMOTE_INITIAL_PROBE_BYTES}-`,
    mode: 'remote',
  });
  assert.equal(remoteMid.invalid, false);
  assert.equal(remoteMid.isInitialProbe, false);
  assert.equal(remoteMid.start, REMOTE_INITIAL_PROBE_BYTES);
  assert.equal(remoteMid.end, REMOTE_INITIAL_PROBE_BYTES + REMOTE_STREAM_CHUNK_BYTES - 1);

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

test('extractHlsNextSegmentMap builds lookahead adjacency map for media playlists and ignores master manifests', () => {
  const media = [
    '#EXTM3U',
    '#EXTINF:6.0,',
    'seg0.ts',
    '#EXTINF:6.0,',
    'seg1.ts',
    '#EXTINF:6.0,',
    'seg2.ts',
    '#EXTINF:6.0,',
    'seg3.ts',
    '#EXT-X-ENDLIST',
  ].join('\n');

  const map = extractHlsNextSegmentMap(media, 'https://cdn.example.com/hls/index.m3u8', 2);
  assert.deepEqual(map.get('https://cdn.example.com/hls/seg0.ts'), [
    'https://cdn.example.com/hls/seg1.ts',
    'https://cdn.example.com/hls/seg2.ts',
  ]);
  assert.deepEqual(map.get('https://cdn.example.com/hls/seg2.ts'), [
    'https://cdn.example.com/hls/seg3.ts',
  ]);
  assert.equal(map.has('https://cdn.example.com/hls/seg3.ts'), false);

  const master = '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1000000\nv480.m3u8\n';
  assert.equal(extractHlsNextSegmentMap(master, 'https://cdn.example.com/master.m3u8').size, 0);
});

test('inspectMp4HeadBoxes detects oversized head moov and EOF moov tail prefetch targets', () => {
  // Case 1: ftyp (32 bytes) followed by oversized moov (12 MiB) beyond 512 KiB initial probe
  const headMoovBuf = Buffer.alloc(64);
  headMoovBuf.writeUInt32BE(32, 0);
  headMoovBuf.write('ftyp', 4, 'ascii');
  headMoovBuf.writeUInt32BE(12 * 1024 * 1024, 32);
  headMoovBuf.write('moov', 36, 'ascii');

  const resHead = inspectMp4HeadBoxes(headMoovBuf, 100 * 1024 * 1024, 4 * 1024 * 1024);
  assert.equal(resHead.moovAtEof, false);
  assert.equal(resHead.moovStart, 32);
  assert.deepEqual(resHead.suggestedWarmRanges, [
    { start: 64, end: 64 + 4 * 1024 * 1024 - 1 },
  ]);

  // Case 2: ftyp (32 bytes) followed by mdat -> moov is at EOF
  const eofMoovBuf = Buffer.alloc(64);
  eofMoovBuf.writeUInt32BE(32, 0);
  eofMoovBuf.write('ftyp', 4, 'ascii');
  eofMoovBuf.writeUInt32BE(50 * 1024 * 1024, 32);
  eofMoovBuf.write('mdat', 36, 'ascii');

  const totalSize = 55 * 1024 * 1024;
  const resEof = inspectMp4HeadBoxes(eofMoovBuf, totalSize);
  assert.equal(resEof.moovAtEof, true);
  assert.deepEqual(resEof.suggestedWarmRanges, [
    { start: totalSize - 1024 * 1024, end: totalSize - 1 },
  ]);
});

test('parseContentRangeTotalBytes and computeNextSequentialRange advance cleanly up to EOF', () => {
  assert.equal(parseContentRangeTotalBytes('bytes 0-524287/10000000'), 10_000_000);
  assert.equal(parseContentRangeTotalBytes('invalid'), undefined);

  const next1 = computeNextSequentialRange(0, 524_287, 10_000_000, 4 * 1024 * 1024);
  assert.deepEqual(next1, { start: 524_288, end: 524_288 + 4 * 1024 * 1024 - 1 });

  const nextLast = computeNextSequentialRange(9_000_000, 9_999_999, 10_000_000, 4 * 1024 * 1024);
  assert.equal(nextLast, null);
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

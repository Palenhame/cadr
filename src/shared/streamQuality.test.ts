import test from 'node:test';
import assert from 'node:assert/strict';
import {
  canonicalResolutionHeight,
  formatResolutionHeight,
  heightToVideoQualityPreset,
  normalizeStreamVariants,
  parseHlsMasterVariants,
  selectStreamVariantForQuality,
  targetHeightForVideoQuality,
  type ParsedStreamVariant,
} from './streamQuality';

const SAMPLE_MASTER_M3U8 = `#EXTM3U
#EXT-X-VERSION:3
#EXT-X-STREAM-INF:BANDWIDTH=650000,RESOLUTION=640x360
360p/index.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=1200000,RESOLUTION=854x480
480p/index.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=2600000,RESOLUTION=1280x720
720p_low/index.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=3400000,RESOLUTION=1280x720
720p_high/index.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=6200000,RESOLUTION=1920x1080
1080p/index.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=14500000,RESOLUTION=3840x2160
2160p/index.m3u8
`;

test('parseHlsMasterVariants extracts deduplicated resolutions sorted highest-first', () => {
  const variants = parseHlsMasterVariants(
    SAMPLE_MASTER_M3U8,
    'https://cdn.example.com/videos/123/master.m3u8',
  );

  assert.deepEqual(
    variants.map((v) => v.id),
    ['2160p', '1080p', '720p', '480p', '360p'],
  );
  // Keeps higher-bandwidth 720p track
  const v720 = variants.find((v) => v.id === '720p');
  assert.equal(v720?.streamUrl, 'https://cdn.example.com/videos/123/720p_high/index.m3u8');
  assert.equal(variants[0].label, '2160p (4K)');
  assert.equal(variants[1].label, '1080p');
});

test('selectStreamVariantForQuality picks true maximum for best and respects 720p/480p caps', () => {
  const variants = parseHlsMasterVariants(
    SAMPLE_MASTER_M3U8,
    'https://cdn.example.com/videos/123/master.m3u8',
  );

  assert.equal(targetHeightForVideoQuality('best'), Number.POSITIVE_INFINITY);
  assert.equal(selectStreamVariantForQuality(variants, 'best')?.id, '2160p');
  assert.equal(selectStreamVariantForQuality(variants, '720p')?.id, '720p');
  assert.equal(selectStreamVariantForQuality(variants, '480p')?.id, '480p');
});

test('selectStreamVariantForQuality honestly returns 720p max on 720p-only sources like AnimeVost', () => {
  const animeVostVariants: ParsedStreamVariant[] = [
    { id: '480p', label: '480p', height: 480, kind: 'mp4', streamUrl: 'https://cdn.av/std.mp4' },
    { id: '720p', label: '720p', height: 720, kind: 'mp4', streamUrl: 'https://cdn.av/hd.mp4' },
  ];

  const normalized = normalizeStreamVariants(animeVostVariants);
  assert.deepEqual(
    normalized.map((v) => v.id),
    ['720p', '480p'],
  );
  assert.equal(selectStreamVariantForQuality(normalized, 'best')?.id, '720p');
  assert.equal(selectStreamVariantForQuality(normalized, '720p')?.id, '720p');
  assert.equal(selectStreamVariantForQuality(normalized, '480p')?.id, '480p');
});

test('selectStreamVariantForQuality picks lowest available when all variants exceed 480p', () => {
  const hdOnly: ParsedStreamVariant[] = [
    { id: '1080p', label: '1080p', height: 1080, kind: 'hls', streamUrl: 'https://cdn/1080.m3u8' },
    { id: '720p', label: '720p', height: 720, kind: 'hls', streamUrl: 'https://cdn/720.m3u8' },
  ];

  assert.equal(selectStreamVariantForQuality(hdOnly, '480p')?.id, '720p');
  assert.equal(selectStreamVariantForQuality(hdOnly, 'best')?.id, '1080p');
});

test('canonicalResolutionHeight, formatResolutionHeight, and heightToVideoQualityPreset handle edge cases', () => {
  assert.equal(canonicalResolutionHeight(1088), 1080);
  assert.equal(canonicalResolutionHeight(718), 720);
  assert.equal(formatResolutionHeight(1080), '1080p');
  assert.equal(formatResolutionHeight(720), '720p');
  assert.equal(formatResolutionHeight(480), '480p');
  assert.equal(formatResolutionHeight(undefined), 'Авто');
  assert.equal(heightToVideoQualityPreset(1080), 'best');
  assert.equal(heightToVideoQualityPreset(720), '720p');
  assert.equal(heightToVideoQualityPreset(480), '480p');
});

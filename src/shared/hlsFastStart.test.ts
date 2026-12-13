import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildFastStartHlsConfig,
  DEFAULT_BROADBAND_ESTIMATE_BPS,
  estimateInitialBandwidthBps,
  pickFastStartLevel,
} from './hlsFastStart.ts';

test('estimateInitialBandwidthBps treats Chromium capped 10 Mbps downlink as fast broadband and respects slow links', () => {
  assert.equal(estimateInitialBandwidthBps(undefined), DEFAULT_BROADBAND_ESTIMATE_BPS);
  assert.equal(
    estimateInitialBandwidthBps({ downlink: 10, effectiveType: '4g' }),
    DEFAULT_BROADBAND_ESTIMATE_BPS,
  );
  assert.equal(estimateInitialBandwidthBps({ downlink: 3.5, effectiveType: '4g' }), 3_500_000);
  assert.equal(estimateInitialBandwidthBps({ effectiveType: '3g', downlink: 1.5 }), 3_200_000);
  assert.equal(estimateInitialBandwidthBps({ saveData: true, downlink: 10 }), 2_200_000);
});

test('pickFastStartLevel starts on 2160p/1080p on broadband instead of getting stuck on 360p', () => {
  const levels4k = [
    { height: 240, bitrate: 350_000 },
    { height: 360, bitrate: 750_000 },
    { height: 720, bitrate: 2_400_000 },
    { height: 1080, bitrate: 5_200_000 },
    { height: 1440, bitrate: 11_000_000 },
    { height: 2160, bitrate: 18_500_000 },
  ];

  // Broadband (default 26 Mbps) -> picks 2160p directly instead of 360p
  const broadbandPlan = pickFastStartLevel(levels4k);
  assert.equal(broadbandPlan.initialLevel, 5);
  assert.equal(broadbandPlan.targetMaxLevel, 5);

  // Moderate 7 Mbps Wi-Fi -> picks 1080p (5.2 Mbps fits 7 * 0.92 = 6.44 Mbps)
  const wifiPlan = pickFastStartLevel(levels4k, 7_000_000);
  assert.equal(wifiPlan.initialLevel, 3);
  assert.equal(wifiPlan.targetMaxLevel, 5);

  // Slow 1.5 Mbps mobile -> picks 360p (750 kbps fits 1.38 Mbps)
  const slowPlan = pickFastStartLevel(levels4k, 1_500_000);
  assert.equal(slowPlan.initialLevel, 1);

  const single = pickFastStartLevel([{ height: 1080, bitrate: 5_000_000 }]);
  assert.deepEqual(single, { initialLevel: 0, targetMaxLevel: 0 });
});

test('buildFastStartHlsConfig disables low-res testBandwidth probe and tunes fast ABR ramp', () => {
  const fresh = buildFastStartHlsConfig(0);
  assert.equal(fresh.autoStartLoad, false);
  assert.equal(fresh.testBandwidth, false);
  assert.equal(fresh.startFragPrefetch, true);
  assert.equal(fresh.startPosition, -1);
  assert.equal(fresh.abrEwmaDefaultEstimate, DEFAULT_BROADBAND_ESTIMATE_BPS);
  assert.equal(fresh.capLevelToPlayerSize, false);
  assert.ok(fresh.abrBandWidthUpFactor >= 0.85);

  const resumed = buildFastStartHlsConfig(1425.7, 12_000_000);
  assert.equal(resumed.startPosition, 1425);
  assert.equal(resumed.abrEwmaDefaultEstimate, 12_000_000);
});

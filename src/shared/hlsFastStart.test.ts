import test from 'node:test';
import assert from 'node:assert/strict';
import { buildFastStartHlsConfig, pickFastStartLevel } from './hlsFastStart.ts';

test('pickFastStartLevel starts on lowest >=360p level and upgrades to max HD level', () => {
  const levels = [
    { height: 240, bitrate: 350_000 },
    { height: 360, bitrate: 750_000 },
    { height: 720, bitrate: 2_400_000 },
    { height: 1080, bitrate: 5_200_000 },
  ];
  const plan = pickFastStartLevel(levels);
  assert.equal(plan.initialLevel, 1);
  assert.equal(plan.targetMaxLevel, 3);

  const single = pickFastStartLevel([{ height: 1080, bitrate: 5_000_000 }]);
  assert.deepEqual(single, { initialLevel: 0, targetMaxLevel: 0 });
});

test('buildFastStartHlsConfig sets direct startPosition on resume and enables fragment prefetch', () => {
  const fresh = buildFastStartHlsConfig(0);
  assert.equal(fresh.startFragPrefetch, true);
  assert.equal(fresh.startPosition, -1);
  assert.equal(fresh.backBufferLength, 30);

  const resumed = buildFastStartHlsConfig(1425.7);
  assert.equal(resumed.startPosition, 1425);
});

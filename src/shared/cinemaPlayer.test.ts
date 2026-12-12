import test from 'node:test';
import assert from 'node:assert/strict';
import {
  advanceTapSeek,
  clampPlaybackTime,
  classifyTapZone,
  computeBufferedPercent,
  computeScrubPosition,
  formatPlayerTime,
  mapPlayerKeyboardEvent,
  stepPlaybackSpeed,
  type TapSeekState,
} from './cinemaPlayer';

test('classifyTapZone divides stage into left (<=35%), center, and right (>=65%)', () => {
  assert.equal(classifyTapZone(100, 0, 1000), 'left');
  assert.equal(classifyTapZone(350, 0, 1000), 'left');
  assert.equal(classifyTapZone(500, 0, 1000), 'center');
  assert.equal(classifyTapZone(650, 0, 1000), 'right');
  assert.equal(classifyTapZone(990, 0, 1000), 'right');
  assert.equal(classifyTapZone(200, 100, 0), 'center');
});

test('advanceTapSeek arms on first tap, triggers +/-10s on second, stacks on rapid taps, and resets after window', () => {
  let state: TapSeekState = { side: null, accumulatedSeconds: 0, lastTapAt: 0 };

  const first = advanceTapSeek(state, 'right', 1000);
  assert.equal(first.triggered, false);
  assert.equal(first.deltaSeconds, 0);
  state = first.nextState;

  const second = advanceTapSeek(state, 'right', 1200);
  assert.equal(second.triggered, true);
  assert.equal(second.deltaSeconds, 10);
  assert.equal(second.nextState.accumulatedSeconds, 10);
  state = second.nextState;

  const third = advanceTapSeek(state, 'right', 1420);
  assert.equal(third.triggered, true);
  assert.equal(third.deltaSeconds, 10);
  assert.equal(third.nextState.accumulatedSeconds, 20);
  state = third.nextState;

  // Switching side resets arming
  const leftFirst = advanceTapSeek(state, 'left', 1500);
  assert.equal(leftFirst.triggered, false);
  assert.equal(leftFirst.deltaSeconds, 0);
  state = leftFirst.nextState;

  const leftSecond = advanceTapSeek(state, 'left', 1650);
  assert.equal(leftSecond.triggered, true);
  assert.equal(leftSecond.deltaSeconds, -10);
  assert.equal(leftSecond.nextState.accumulatedSeconds, 10);
  state = leftSecond.nextState;

  // After timeout window, next tap re-arms without seeking
  const expired = advanceTapSeek(state, 'left', 2500);
  assert.equal(expired.triggered, false);
  assert.equal(expired.deltaSeconds, 0);
  assert.equal(expired.nextState.accumulatedSeconds, 0);
});

test('clampPlaybackTime handles bounds, NaN, and unknown duration safely', () => {
  assert.equal(clampPlaybackTime(-5, 120), 0);
  assert.equal(clampPlaybackTime(150, 120), 120);
  assert.equal(clampPlaybackTime(42.5, 120), 42.5);
  assert.equal(clampPlaybackTime(Number.NaN, 120), 0);
  assert.equal(clampPlaybackTime(45, 0), 45);
});

test('computeScrubPosition clamps coordinates and scales time accurately', () => {
  assert.deepEqual(computeScrubPosition(250, 100, 300, 600), { ratio: 0.5, timeSeconds: 300 });
  assert.deepEqual(computeScrubPosition(0, 100, 300, 600), { ratio: 0, timeSeconds: 0 });
  assert.deepEqual(computeScrubPosition(999, 100, 300, 600), { ratio: 1, timeSeconds: 600 });
  assert.deepEqual(computeScrubPosition(150, 100, 0, 600), { ratio: 0, timeSeconds: 0 });
});

test('computeBufferedPercent picks the furthest buffered range ahead of current time', () => {
  const ranges = [
    { start: 0, end: 30 },
    { start: 40, end: 80 },
  ];
  assert.equal(computeBufferedPercent(ranges, 10, 100), 30);
  assert.equal(computeBufferedPercent(ranges, 45, 100), 80);
  assert.equal(computeBufferedPercent([], 10, 100), 0);
  assert.equal(computeBufferedPercent(ranges, 10, 0), 0);
});

test('formatPlayerTime formats short and long durations cleanly', () => {
  assert.equal(formatPlayerTime(0), '0:00');
  assert.equal(formatPlayerTime(65), '1:05');
  assert.equal(formatPlayerTime(3661), '1:01:01');
  assert.equal(formatPlayerTime(-10), '0:00');
  assert.equal(formatPlayerTime(Number.NaN), '0:00');
});

test('stepPlaybackSpeed steps through presets and clamps at edges', () => {
  assert.equal(stepPlaybackSpeed(1, 1), 1.25);
  assert.equal(stepPlaybackSpeed(1, -1), 0.75);
  assert.equal(stepPlaybackSpeed(2, 1), 2);
  assert.equal(stepPlaybackSpeed(0.5, -1), 0.5);
});

test('mapPlayerKeyboardEvent maps Latin, Russian, arrow, digit, and speed keys', () => {
  assert.deepEqual(mapPlayerKeyboardEvent({ key: ' ' }), { type: 'toggle_play' });
  assert.deepEqual(mapPlayerKeyboardEvent({ key: 'л' }), { type: 'toggle_play' });
  assert.deepEqual(mapPlayerKeyboardEvent({ key: 'ArrowLeft' }), { type: 'seek_delta', delta: -10 });
  assert.deepEqual(mapPlayerKeyboardEvent({ key: 'д' }), { type: 'seek_delta', delta: 10 });
  assert.deepEqual(mapPlayerKeyboardEvent({ key: 'f' }), { type: 'toggle_fullscreen' });
  assert.deepEqual(mapPlayerKeyboardEvent({ key: 'а' }), { type: 'toggle_fullscreen' });
  assert.deepEqual(mapPlayerKeyboardEvent({ key: 'm' }), { type: 'toggle_mute' });
  assert.deepEqual(mapPlayerKeyboardEvent({ key: '>', shiftKey: true }), { type: 'speed_step', direction: 1 });
  assert.deepEqual(mapPlayerKeyboardEvent({ key: '5' }), { type: 'seek_fraction', fraction: 0.5 });
  assert.equal(mapPlayerKeyboardEvent({ key: 'f', ctrlKey: true }), null);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  clampPreviewCardPercent,
  computeSleepFadeMultiplier,
  computeThumbnailBucket,
  decodeSubtitleBuffer,
  findActiveSubtitleCues,
  findSkipMarkerAtTime,
  formatSleepCountdown,
  getSkipTimelineMarkers,
  normalizeSkipSegments,
  parseSubtitleText,
  resolveActiveSkipAction,
  resolvePiPMode,
  selectLightweightPreviewSource,
  parseAutoPlayPreference,
  shouldStartAutoNextCountdown,
  shouldRestoreFullscreenAfterPiP,
} from './playerEnhancements';

test('parseSubtitleText parses SRT with BOM, commas, HTML tags and multi-line cues', () => {
  const srt = `\uFEFF1
00:00:01,500 --> 00:00:04,250
<i>Привет, мир!</i>
Вторая строка

2
00:01:05,000 --> 00:01:08,500
{\\an8}Текст &amp; кавычки &quot;ок&quot;
`;
  const cues = parseSubtitleText(srt);
  assert.equal(cues.length, 2);
  assert.equal(cues[0].start, 1.5);
  assert.equal(cues[0].end, 4.25);
  assert.equal(cues[0].text, 'Привет, мир!\nВторая строка');
  assert.equal(cues[1].start, 65);
  assert.equal(cues[1].text, 'Текст & кавычки "ок"');
});

test('parseSubtitleText parses WebVTT ignoring headers, NOTE and cue settings', () => {
  const vtt = `WEBVTT

NOTE comment block

00:10.000 --> 00:13.500 align:center line:90%
Первая реплика

01:00:00.200 --> 01:00:03.000
Часовая отметка
`;
  const cues = parseSubtitleText(vtt);
  assert.equal(cues.length, 2);
  assert.equal(cues[0].start, 10);
  assert.equal(cues[0].end, 13.5);
  assert.equal(cues[0].text, 'Первая реплика');
  assert.equal(cues[1].start, 3600.2);
});

test('decodeSubtitleBuffer falls back to Windows-1251 for Cyrillic SRT bytes', () => {
  // "Привет" in Windows-1251: 0xCF 0xF0 0xE8 0xE2 0xE5 0xF2
  const win1251Bytes = new Uint8Array([0xcf, 0xf0, 0xe8, 0xe2, 0xe5, 0xf2]);
  assert.equal(decodeSubtitleBuffer(win1251Bytes), 'Привет');

  const utf8Bytes = new TextEncoder().encode('Привет UTF-8');
  assert.equal(decodeSubtitleBuffer(utf8Bytes), 'Привет UTF-8');
});

test('findActiveSubtitleCues applies sync offset accurately', () => {
  const cues = [
    { start: 10, end: 14, text: 'Реплика A' },
    { start: 20, end: 24, text: 'Реплика B' },
  ];
  assert.equal(findActiveSubtitleCues(cues, 12, 0)[0]?.text, 'Реплика A');
  // +1.5s offset means cue starting at 10s appears at 11.5s..15.5s
  assert.equal(findActiveSubtitleCues(cues, 11, 1.5).length, 0);
  assert.equal(findActiveSubtitleCues(cues, 15, 1.5)[0]?.text, 'Реплика A');
});

test('normalizeSkipSegments extracts AniLibria opening/ending { start, stop } safely', () => {
  const normalized = normalizeSkipSegments({
    opening: { start: 84, stop: 174 },
    ending: { start: 1320, stop: 1410 },
  });
  assert.deepEqual(normalized, {
    opening: { start: 84, end: 174 },
    ending: { start: 1320, end: 1410 },
  });
  assert.equal(normalizeSkipSegments({ opening: { start: 10, stop: 12 } }), undefined);
});

test('resolveActiveSkipAction shows only verified opening/ending intervals and never false-triggers during dialogue', () => {
  const skipSegments = {
    opening: { start: 80, end: 171 },
    ending: { start: 1300, end: 1390 },
  };
  // At 0:32 before the opening starts -> MUST be null (no fake button!)
  assert.equal(
    resolveActiveSkipAction({
      currentTimeSec: 32,
      durationSec: 1440,
      skipSegments,
      isEpisodic: true,
    }),
    null,
  );

  // Inside verified opening [80..171] -> shows Skip Opening targeting 171
  const opAction = resolveActiveSkipAction({
    currentTimeSec: 105,
    durationSec: 1440,
    skipSegments,
    isEpisodic: true,
  });
  assert.equal(opAction?.kind, 'opening');
  assert.equal(opAction?.targetSeconds, 171);
  assert.equal(opAction?.isExact, true);

  // Inside verified ending [1300..1390] -> shows Skip Ending targeting 1390
  const edAction = resolveActiveSkipAction({
    currentTimeSec: 1320,
    durationSec: 1440,
    skipSegments,
    isEpisodic: true,
  });
  assert.equal(edAction?.kind, 'ending');
  assert.equal(edAction?.targetSeconds, 1390);

  // Without verified timestamps -> never shows a fake popup
  assert.equal(
    resolveActiveSkipAction({
      currentTimeSec: 40,
      durationSec: 1440,
      isEpisodic: true,
    }),
    null,
  );
});

test('getSkipTimelineMarkers and findSkipMarkerAtTime compute timeline segments', () => {
  const markers = getSkipTimelineMarkers(
    { opening: { start: 100, end: 200 }, ending: { start: 900, end: 1000 } },
    1000,
  );
  assert.equal(markers.length, 2);
  assert.equal(markers[0].leftPercent, 10);
  assert.equal(markers[0].widthPercent, 10);
  assert.equal(findSkipMarkerAtTime(markers, 150)?.label, 'Опенинг');
  assert.equal(findSkipMarkerAtTime(markers, 950)?.label, 'Эндинг');
  assert.equal(findSkipMarkerAtTime(markers, 500), null);
});

test('computeThumbnailBucket quantizes timestamps and clamps preview card inside track', () => {
  const shortBucket = computeThumbnailBucket(13.2, 240);
  assert.equal(shortBucket.stepSec, 2);
  assert.equal(shortBucket.bucketIndex, 7);

  const longBucket = computeThumbnailBucket(1804, 7200);
  assert.equal(longBucket.stepSec, 15);
  assert.equal(longBucket.bucketTimeSec, 1800);

  // Near left edge of 800px track with 192px card should clamp to >= ~13%
  const leftClamped = clampPreviewCardPercent(0.01, 800, 192);
  assert.ok(leftClamped >= 12 && leftClamped <= 15);
  const rightClamped = clampPreviewCardPercent(0.99, 800, 192);
  assert.ok(rightClamped >= 85 && rightClamped <= 88);
});

test('selectLightweightPreviewSource prefers lowest-resolution MP4/HLS variant for instant scrubbing', () => {
  const picked = selectLightweightPreviewSource(
    [
      { id: '1080p', label: '1080p', height: 1080, kind: 'mp4', mediaUrl: '/api/preview/media/t?q=1080p' },
      { id: '480p', label: '480p', height: 480, kind: 'mp4', mediaUrl: '/api/preview/media/t?q=480p' },
      { id: '720p', label: '720p', height: 720, kind: 'mp4', mediaUrl: '/api/preview/media/t?q=720p' },
    ],
    '/api/preview/media/t',
    'mp4',
  );
  assert.deepEqual(picked, { url: '/api/preview/media/t?q=480p', kind: 'mp4' });
});

test('sleep timer formatting and 3-second audio fade-out work smoothly', () => {
  assert.equal(formatSleepCountdown(900), '15:00');
  assert.equal(formatSleepCountdown(3665), '1:01:05');
  assert.equal(computeSleepFadeMultiplier(10), 1);
  assert.equal(computeSleepFadeMultiplier(1.5), 0.5);
  assert.equal(computeSleepFadeMultiplier(0), 0);
});

test('resolvePiPMode selects right strategy for Android, iPhone Safari, and iOS fallback', () => {
  assert.equal(
    resolvePiPMode({ hasStandardPiP: true, hasWebkitPiP: false, hasWebkitFullscreen: false, isIOS: false }),
    'standard',
  );
  assert.equal(
    resolvePiPMode({ hasStandardPiP: false, hasWebkitPiP: true, hasWebkitFullscreen: true, isIOS: true }),
    'webkit_pip',
  );
  assert.equal(
    resolvePiPMode({ hasStandardPiP: false, hasWebkitPiP: false, hasWebkitFullscreen: true, isIOS: true }),
    'webkit_fullscreen_pip',
  );
  assert.equal(
    resolvePiPMode({ hasStandardPiP: false, hasWebkitPiP: false, hasWebkitFullscreen: false, isIOS: false }),
    'unsupported',
  );
});

test('parseAutoPlayPreference defaults to true and respects explicit false/0 values', () => {
  assert.equal(parseAutoPlayPreference(null), true);
  assert.equal(parseAutoPlayPreference(undefined), true);
  assert.equal(parseAutoPlayPreference('1'), true);
  assert.equal(parseAutoPlayPreference('0'), false);
  assert.equal(parseAutoPlayPreference('false'), false);
});

test('shouldStartAutoNextCountdown honors next episode availability, toggle, and sleep end_of_video', () => {
  assert.equal(
    shouldStartAutoNextCountdown({ hasNextEpisode: true, autoPlayNext: true, sleepPreset: 'off' }),
    true,
  );
  assert.equal(
    shouldStartAutoNextCountdown({ hasNextEpisode: true, autoPlayNext: true, sleepPreset: '30' }),
    true,
  );
  assert.equal(
    shouldStartAutoNextCountdown({ hasNextEpisode: true, autoPlayNext: true, sleepPreset: 'end_of_video' }),
    false,
  );
  assert.equal(
    shouldStartAutoNextCountdown({ hasNextEpisode: true, autoPlayNext: false, sleepPreset: 'off' }),
    false,
  );
  assert.equal(
    shouldStartAutoNextCountdown({ hasNextEpisode: false, autoPlayNext: true, sleepPreset: 'off' }),
    false,
  );
});

test('shouldRestoreFullscreenAfterPiP handles Android Home-button order, background PiP, and explicit exits', () => {
  // Android exited fullscreen 400ms before PiP/hidden fired
  assert.equal(
    shouldRestoreFullscreenAfterPiP({
      isFullscreenNow: false,
      lastUnexpectedFullscreenExitAt: 10_000,
      lastExplicitExitFullscreenAt: 0,
      nowMs: 10_400,
      wasBackgroundedInPiP: true,
      isAndroid: true,
    }),
    true,
  );

  // Android returning from minimized browser PiP even if fullscreen lost >4s ago
  assert.equal(
    shouldRestoreFullscreenAfterPiP({
      isFullscreenNow: false,
      lastUnexpectedFullscreenExitAt: 0,
      lastExplicitExitFullscreenAt: 0,
      nowMs: 25_000,
      wasBackgroundedInPiP: true,
      isAndroid: true,
    }),
    true,
  );

  // User explicitly tapped Exit Fullscreen -> do not hijack back to fullscreen
  assert.equal(
    shouldRestoreFullscreenAfterPiP({
      isFullscreenNow: false,
      lastUnexpectedFullscreenExitAt: 0,
      lastExplicitExitFullscreenAt: 10_000,
      nowMs: 10_500,
      wasBackgroundedInPiP: true,
      isAndroid: true,
    }),
    false,
  );

  // Desktop inline PiP without prior fullscreen -> stay inline
  assert.equal(
    shouldRestoreFullscreenAfterPiP({
      isFullscreenNow: false,
      lastUnexpectedFullscreenExitAt: 0,
      lastExplicitExitFullscreenAt: 0,
      nowMs: 20_000,
      wasBackgroundedInPiP: true,
      isAndroid: false,
    }),
    false,
  );

  // Desktop fullscreen -> PiP -> restore fullscreen
  assert.equal(
    shouldRestoreFullscreenAfterPiP({
      isFullscreenNow: true,
      lastUnexpectedFullscreenExitAt: 0,
      lastExplicitExitFullscreenAt: 0,
      nowMs: 20_000,
      wasBackgroundedInPiP: false,
      isAndroid: false,
    }),
    true,
  );
});

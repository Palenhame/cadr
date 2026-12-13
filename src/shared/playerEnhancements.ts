import type { PreviewQualityOption, PreviewSkipSegment, PreviewSkipSegments } from './types';

export interface SubtitleCue {
  start: number;
  end: number;
  text: string;
}

export type SubtitleFontSize = 'sm' | 'md' | 'lg';

export type SleepTimerPreset = 'off' | '15' | '30' | '45' | '60' | 'end_of_video';

export interface ActiveSkipAction {
  kind: 'opening' | 'ending' | 'quick_opening';
  label: string;
  targetSeconds: number;
  isExact: boolean;
}

export interface TimelineSkipMarker {
  kind: 'opening' | 'ending';
  label: string;
  leftPercent: number;
  widthPercent: number;
  start: number;
  end: number;
}

export type PiPModeStrategy =
  | 'standard'
  | 'webkit_pip'
  | 'webkit_fullscreen_pip'
  | 'unsupported';

export const QUICK_OPENING_SKIP_SECONDS = 85;
export const SLEEP_TIMER_FADE_SECONDS = 3;

/**
 * Decodes a raw subtitle file buffer as UTF-8, falling back cleanly to Windows-1251
 * for legacy Russian `.srt` subtitle files.
 */
export function decodeSubtitleBuffer(buffer: ArrayBuffer | Uint8Array): string {
  const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    try {
      return new TextDecoder('windows-1251').decode(bytes);
    } catch {
      return new TextDecoder('utf-8', { fatal: false }).decode(bytes);
    }
  }
}

function parseTimestampToSeconds(raw: string): number | null {
  const cleaned = raw.trim().replace(',', '.');
  const match = cleaned.match(/^(?:(\d{1,2}):)?(\d{1,2}):(\d{1,2})(?:\.(\d{1,3}))?$/);
  if (!match) return null;
  const hours = match[1] ? Number(match[1]) : 0;
  const minutes = Number(match[2]);
  const seconds = Number(match[3]);
  const msRaw = match[4] ?? '0';
  const millis = Number(msRaw.padEnd(3, '0').slice(0, 3));
  if (!Number.isFinite(hours) || !Number.isFinite(minutes) || !Number.isFinite(seconds)) {
    return null;
  }
  return hours * 3600 + minutes * 60 + seconds + millis / 1000;
}

function sanitizeCueText(raw: string): string {
  return raw
    .replace(/\{\\[^}]*\}/g, '') // ASS/SSA override tags sometimes embedded in SRT
    .replace(/<[^>]+>/g, '') // HTML tags (<i>, <b>, <font>, <c>)
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .join('\n')
    .trim();
}

/**
 * Parses both SubRip (.srt) and WebVTT (.vtt) subtitle text into sorted cues.
 */
export function parseSubtitleText(rawText: string): SubtitleCue[] {
  if (!rawText || typeof rawText !== 'string') return [];
  const normalized = rawText
    .replace(/^\uFEFF/, '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .trim();

  if (!normalized) return [];

  const blocks = normalized.split(/\n{2,}/);
  const cues: SubtitleCue[] = [];

  for (const block of blocks) {
    const lines = block
      .split('\n')
      .map((line) => line.trimEnd())
      .filter((line) => line.trim().length > 0);
    if (lines.length === 0) continue;

    // Skip WEBVTT header, NOTE, STYLE, REGION metadata blocks
    const firstUpper = lines[0].trim().toUpperCase();
    if (
      firstUpper.startsWith('WEBVTT') ||
      firstUpper.startsWith('NOTE') ||
      firstUpper.startsWith('STYLE') ||
      firstUpper.startsWith('REGION')
    ) {
      continue;
    }

    const timingIdx = lines.findIndex((line) => line.includes('-->'));
    if (timingIdx < 0) continue;

    const timingLine = lines[timingIdx];
    const parts = timingLine.split('-->');
    if (parts.length < 2) continue;

    const startRaw = parts[0].trim();
    const endRaw = parts[1].trim().split(/\s+/)[0] ?? '';
    const start = parseTimestampToSeconds(startRaw);
    const end = parseTimestampToSeconds(endRaw);
    if (start === null || end === null || end <= start) continue;

    const bodyText = sanitizeCueText(lines.slice(timingIdx + 1).join('\n'));
    if (!bodyText) continue;

    cues.push({ start, end, text: bodyText });
  }

  cues.sort((a, b) => a.start - b.start || a.end - b.end);
  return cues;
}

/**
 * Returns active subtitle cues for the given playback time and user sync offset.
 * Positive offset shifts subtitles later; negative shifts subtitles earlier.
 */
export function findActiveSubtitleCues(
  cues: SubtitleCue[],
  currentTimeSec: number,
  offsetSec = 0,
): SubtitleCue[] {
  if (!cues.length || !Number.isFinite(currentTimeSec)) return [];
  const effectiveTime = currentTimeSec - offsetSec;
  const active: SubtitleCue[] = [];
  for (const cue of cues) {
    if (cue.start > effectiveTime + 0.05) break;
    if (effectiveTime >= cue.start && effectiveTime <= cue.end) {
      active.push(cue);
    }
  }
  return active;
}

function normalizeSingleSkipSegment(
  raw: { start?: unknown; end?: unknown; stop?: unknown } | null | undefined,
): PreviewSkipSegment | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const start = Number(raw.start);
  const end = Number(raw.end ?? raw.stop);
  if (!Number.isFinite(start) || !Number.isFinite(end)) return undefined;
  if (start < 0 || end <= start + 5) return undefined;
  return {
    start: Math.floor(start),
    end: Math.ceil(end),
  };
}

/**
 * Normalizes opening/ending skip timestamps (e.g. from AniLibria's `opening: { start, stop }`).
 */
export function normalizeSkipSegments(raw: {
  opening?: { start?: unknown; end?: unknown; stop?: unknown } | null;
  ending?: { start?: unknown; end?: unknown; stop?: unknown } | null;
} | null | undefined): PreviewSkipSegments | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const opening = normalizeSingleSkipSegment(raw.opening);
  const ending = normalizeSingleSkipSegment(raw.ending);
  if (!opening && !ending) return undefined;
  return {
    ...(opening ? { opening } : {}),
    ...(ending ? { ending } : {}),
  };
}

/**
 * Determines which floating skip action (verified Opening or Ending segment)
 * should be shown at `currentTimeSec`. Never shows a false-positive button when no verified timestamps exist.
 */
export function resolveActiveSkipAction(params: {
  currentTimeSec: number;
  durationSec: number;
  skipSegments?: PreviewSkipSegments;
  isEpisodic?: boolean;
  quickSkipDismissed?: boolean;
}): ActiveSkipAction | null {
  const { currentTimeSec, skipSegments } = params;
  if (!Number.isFinite(currentTimeSec) || currentTimeSec < 0) return null;

  const op = skipSegments?.opening;
  if (op && currentTimeSec >= Math.max(0, op.start - 1) && currentTimeSec < op.end - 1) {
    return {
      kind: 'opening',
      label: 'Пропустить опенинг',
      targetSeconds: op.end,
      isExact: true,
    };
  }

  const ed = skipSegments?.ending;
  if (ed && currentTimeSec >= Math.max(0, ed.start - 1) && currentTimeSec < ed.end - 1) {
    return {
      kind: 'ending',
      label: 'Пропустить эндинг',
      targetSeconds: ed.end,
      isExact: true,
    };
  }

  return null;
}

/**
 * Computes percentage positions of opening/ending segments on the scrubber bar.
 */
export function getSkipTimelineMarkers(
  skipSegments: PreviewSkipSegments | undefined,
  durationSec: number,
): TimelineSkipMarker[] {
  if (!skipSegments || !Number.isFinite(durationSec) || durationSec <= 0) return [];
  const markers: TimelineSkipMarker[] = [];

  const pushMarker = (kind: 'opening' | 'ending', label: string, seg?: PreviewSkipSegment) => {
    if (!seg) return;
    const clampedStart = Math.max(0, Math.min(durationSec, seg.start));
    const clampedEnd = Math.max(clampedStart, Math.min(durationSec, seg.end));
    if (clampedEnd - clampedStart < 3) return;
    markers.push({
      kind,
      label,
      start: clampedStart,
      end: clampedEnd,
      leftPercent: (clampedStart / durationSec) * 100,
      widthPercent: ((clampedEnd - clampedStart) / durationSec) * 100,
    });
  };

  pushMarker('opening', 'Опенинг', skipSegments.opening);
  pushMarker('ending', 'Эндинг', skipSegments.ending);
  return markers;
}

/**
 * Picks the segment label (if any) when the user hovers over a point on the timeline.
 */
export function findSkipMarkerAtTime(
  markers: TimelineSkipMarker[],
  timeSec: number,
): TimelineSkipMarker | null {
  for (const m of markers) {
    if (timeSec >= m.start && timeSec <= m.end) return m;
  }
  return null;
}

/**
 * Quantizes any scrub timestamp into a discrete thumbnail bucket so frames can be cached & reused.
 * Aims for ~100-140 evenly spaced frames per video (step between 2s and 15s depending on length).
 */
export function computeThumbnailBucket(
  timeSec: number,
  durationSec: number,
): { bucketIndex: number; bucketTimeSec: number; stepSec: number } {
  if (!Number.isFinite(durationSec) || durationSec <= 0 || !Number.isFinite(timeSec)) {
    return { bucketIndex: 0, bucketTimeSec: 0, stepSec: 5 };
  }
  const idealStep = durationSec / 110;
  const stepSec = Math.max(2, Math.min(15, Math.round(idealStep)));
  const clamped = Math.max(0, Math.min(durationSec - 0.25, timeSec));
  const bucketIndex = Math.max(0, Math.round(clamped / stepSec));
  const bucketTimeSec = Math.max(0, Math.min(durationSec - 0.25, bucketIndex * stepSec));
  return { bucketIndex, bucketTimeSec, stepSec };
}

/**
 * Clamps the horizontal center percentage of the floating timeline thumbnail card so it never clips
 * past the left or right edge of the player stage.
 */
export function clampPreviewCardPercent(
  ratio: number,
  trackWidthPx: number,
  cardWidthPx: number,
): number {
  const safeRatio = Math.max(0, Math.min(1, Number.isFinite(ratio) ? ratio : 0));
  if (!Number.isFinite(trackWidthPx) || trackWidthPx <= 0 || !Number.isFinite(cardWidthPx) || cardWidthPx <= 0) {
    return Math.max(12, Math.min(88, safeRatio * 100));
  }
  const halfCardRatio = Math.min(0.45, (cardWidthPx / 2 + 8) / trackWidthPx);
  const clamped = Math.max(halfCardRatio, Math.min(1 - halfCardRatio, safeRatio));
  return clamped * 100;
}

/**
 * Picks the lightest (lowest-height) playable quality option for fast scrubbing thumbnail decoding,
 * so hovering the scrubber never competes with 1080p/4K playback bandwidth.
 */
export function selectLightweightPreviewSource(
  qualities: PreviewQualityOption[] | undefined,
  fallbackUrl: string | undefined,
  fallbackKind: 'mp4' | 'hls',
): { url: string; kind: 'mp4' | 'hls' } | null {
  if (qualities && qualities.length > 0) {
    const fixed = qualities.filter((q) => q.id !== 'auto' && Boolean(q.mediaUrl));
    const mp4Fixed = fixed
      .filter((q) => q.kind === 'mp4')
      .sort((a, b) => (a.height ?? 9999) - (b.height ?? 9999));
    if (mp4Fixed.length > 0) {
      return { url: mp4Fixed[0].mediaUrl, kind: 'mp4' };
    }
    const sortedFixed = [...fixed].sort((a, b) => (a.height ?? 9999) - (b.height ?? 9999));
    if (sortedFixed.length > 0) {
      return { url: sortedFixed[0].mediaUrl, kind: sortedFixed[0].kind };
    }
  }
  if (fallbackUrl) {
    return { url: fallbackUrl, kind: fallbackKind };
  }
  return null;
}

/**
 * Formats remaining sleep timer seconds cleanly as `MM:SS` or `H:MM:SS`.
 */
export function formatSleepCountdown(remainingSec: number): string {
  const clamped = Math.max(0, Math.ceil(Number.isFinite(remainingSec) ? remainingSec : 0));
  const hrs = Math.floor(clamped / 3600);
  const mins = Math.floor((clamped % 3600) / 60);
  const secs = clamped % 60;
  const pad = (n: number) => String(n).padStart(2, '0');
  if (hrs > 0) {
    return `${hrs}:${pad(mins)}:${pad(secs)}`;
  }
  return `${pad(mins)}:${pad(secs)}`;
}

/**
 * Smoothly ramps volume down to 0 during the final 3 seconds before the sleep timer pauses playback.
 */
export function computeSleepFadeMultiplier(remainingSec: number): number {
  if (!Number.isFinite(remainingSec) || remainingSec > SLEEP_TIMER_FADE_SECONDS) return 1;
  if (remainingSec <= 0) return 0;
  return Math.max(0, Math.min(1, remainingSec / SLEEP_TIMER_FADE_SECONDS));
}

/**
 * Selects the best cross-platform Picture-in-Picture strategy across Android Chrome, Desktop, and iPhone Safari.
 */
export function resolvePiPMode(capabilities: {
  hasStandardPiP: boolean;
  hasWebkitPiP: boolean;
  hasWebkitFullscreen: boolean;
  isIOS: boolean;
}): PiPModeStrategy {
  if (capabilities.hasStandardPiP && !capabilities.isIOS) {
    return 'standard';
  }
  if (capabilities.hasWebkitPiP) {
    return 'webkit_pip';
  }
  if (capabilities.hasStandardPiP) {
    return 'standard';
  }
  if (capabilities.isIOS && capabilities.hasWebkitFullscreen) {
    return 'webkit_fullscreen_pip';
  }
  return 'unsupported';
}

export const AUTOPLAY_NEXT_COUNTDOWN_SECONDS = 5;
export const AUTOPLAY_NEXT_STORAGE_KEY = 'kadr_autoplay_next_episode';

/**
 * Parses persisted boolean preference for automatic next-episode playback (defaults to enabled).
 */
export function parseAutoPlayPreference(rawValue: string | null | undefined): boolean {
  if (rawValue === '0' || rawValue === 'false') return false;
  return true;
}

/**
 * Determines whether the 5-second auto-next countdown should begin when an episode ends.
 * Respects Sleep Timer "end_of_video" so playback pauses instead of advancing while asleep.
 */
export function shouldStartAutoNextCountdown(params: {
  hasNextEpisode: boolean;
  autoPlayNext: boolean;
  sleepPreset: SleepTimerPreset;
}): boolean {
  if (!params.hasNextEpisode) return false;
  if (!params.autoPlayNext) return false;
  if (params.sleepPreset === 'end_of_video') return false;
  return true;
}

export const PIP_FULLSCREEN_RECENT_WINDOW_MS = 4000;

export interface PiPFullscreenRestoreInput {
  isFullscreenNow: boolean;
  lastUnexpectedFullscreenExitAt: number;
  lastExplicitExitFullscreenAt: number;
  nowMs: number;
  wasBackgroundedInPiP: boolean;
  isAndroid: boolean;
}

/**
 * Determines whether returning from Picture-in-Picture / background tab should restore fullscreen.
 * Handles Android Chrome's event order where pressing Home exits fullscreen right before
 * `enterpictureinpicture` / `visibilitychange(hidden)` fire, as well as returning via the
 * Android PiP window's "Return to tab" button.
 */
export function shouldRestoreFullscreenAfterPiP(input: PiPFullscreenRestoreInput): boolean {
  const {
    isFullscreenNow,
    lastUnexpectedFullscreenExitAt,
    lastExplicitExitFullscreenAt,
    nowMs,
    wasBackgroundedInPiP,
    isAndroid,
  } = input;

  if (lastExplicitExitFullscreenAt > 0 && nowMs - lastExplicitExitFullscreenAt < 1500) {
    return false;
  }

  if (isFullscreenNow) return true;

  if (
    lastUnexpectedFullscreenExitAt > 0 &&
    nowMs - lastUnexpectedFullscreenExitAt <= PIP_FULLSCREEN_RECENT_WINDOW_MS
  ) {
    return true;
  }

  if (isAndroid && wasBackgroundedInPiP) {
    return true;
  }

  return false;
}

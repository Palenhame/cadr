export type PlayerTapZone = 'left' | 'center' | 'right';

export type PlayerFitMode = 'contain' | 'cover';

export const CINEMA_PLAYBACK_SPEEDS = [0.5, 0.75, 1, 1.25, 1.5, 1.75, 2] as const;

export const DOUBLE_TAP_WINDOW_MS = 320;
export const DOUBLE_TAP_SEEK_SECONDS = 10;
export const LONG_PRESS_BOOST_MS = 420;
export const LONG_PRESS_SPEED = 2;
export const CONTROLS_AUTO_HIDE_MS = 3200;

export interface TapSeekState {
  side: 'left' | 'right' | null;
  accumulatedSeconds: number;
  lastTapAt: number;
}

export interface TapSeekResult {
  nextState: TapSeekState;
  deltaSeconds: number;
  triggered: boolean;
}

/**
 * Classifies a pointer tap/click X position inside the player stage into
 * left rewind zone (0..35%), center play/fullscreen zone (35..65%), or right forward zone (65..100%).
 */
export function classifyTapZone(clientX: number, rectLeft: number, rectWidth: number): PlayerTapZone {
  if (!Number.isFinite(rectWidth) || rectWidth <= 0) return 'center';
  const ratio = (clientX - rectLeft) / rectWidth;
  if (ratio <= 0.35) return 'left';
  if (ratio >= 0.65) return 'right';
  return 'center';
}

/**
 * Resolves consecutive double/multi-taps on left/right zones:
 * - First tap arms the window (does not seek yet).
 * - Second tap within `windowMs` on the same side triggers +/-10s.
 * - Subsequent rapid taps within `windowMs` on the same side stack cumulatively (+20s, +30s, ...).
 */
export function advanceTapSeek(
  prev: TapSeekState,
  side: 'left' | 'right',
  nowMs: number,
  options?: { stepSeconds?: number; windowMs?: number },
): TapSeekResult {
  const step = options?.stepSeconds ?? DOUBLE_TAP_SEEK_SECONDS;
  const windowMs = options?.windowMs ?? DOUBLE_TAP_WINDOW_MS;
  const withinWindow = prev.side === side && nowMs - prev.lastTapAt <= windowMs;

  if (!withinWindow) {
    return {
      nextState: {
        side,
        accumulatedSeconds: 0,
        lastTapAt: nowMs,
      },
      deltaSeconds: 0,
      triggered: false,
    };
  }

  const nextAccumulated = prev.accumulatedSeconds + step;
  const deltaSeconds = side === 'right' ? step : -step;
  return {
    nextState: {
      side,
      accumulatedSeconds: nextAccumulated,
      lastTapAt: nowMs,
    },
    deltaSeconds,
    triggered: true,
  };
}

/**
 * Clamps a target playback time safely within [0, duration].
 */
export function clampPlaybackTime(targetSeconds: number, durationSeconds: number): number {
  if (!Number.isFinite(targetSeconds)) return 0;
  if (!Number.isFinite(durationSeconds) || durationSeconds <= 0) {
    return Math.max(0, targetSeconds);
  }
  return Math.max(0, Math.min(durationSeconds, targetSeconds));
}

/**
 * Computes scrubbed playback time (seconds) and normalized ratio [0, 1] from a pointer X coordinate.
 */
export function computeScrubPosition(
  clientX: number,
  trackLeft: number,
  trackWidth: number,
  durationSeconds: number,
): { ratio: number; timeSeconds: number } {
  if (!Number.isFinite(trackWidth) || trackWidth <= 0) {
    return { ratio: 0, timeSeconds: 0 };
  }
  const ratio = Math.max(0, Math.min(1, (clientX - trackLeft) / trackWidth));
  const safeDuration = Number.isFinite(durationSeconds) && durationSeconds > 0 ? durationSeconds : 0;
  return {
    ratio,
    timeSeconds: ratio * safeDuration,
  };
}

/**
 * Computes the furthest buffered end time covering or ahead of `currentTime`, as a percentage [0, 100].
 */
export function computeBufferedPercent(
  ranges: Array<{ start: number; end: number }>,
  currentTime: number,
  durationSeconds: number,
): number {
  if (!Number.isFinite(durationSeconds) || durationSeconds <= 0 || ranges.length === 0) {
    return 0;
  }
  let bestEnd = 0;
  for (const range of ranges) {
    if (range.start <= currentTime + 1.5 && range.end > bestEnd) {
      bestEnd = range.end;
    }
  }
  if (bestEnd === 0) {
    for (const range of ranges) {
      if (range.end > bestEnd) bestEnd = range.end;
    }
  }
  return Math.max(0, Math.min(100, (bestEnd / durationSeconds) * 100));
}

/**
 * Formats playback time cleanly as `M:SS` or `H:MM:SS`.
 */
export function formatPlayerTime(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return '0:00';
  const total = Math.floor(seconds);
  const hrs = Math.floor(total / 3600);
  const mins = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  const pad = (n: number) => String(n).padStart(2, '0');
  if (hrs > 0) {
    return `${hrs}:${pad(mins)}:${pad(secs)}`;
  }
  return `${mins}:${pad(secs)}`;
}

/**
 * Steps playback speed up (+1) or down (-1) through CINEMA_PLAYBACK_SPEEDS.
 */
export function stepPlaybackSpeed(currentSpeed: number, direction: 1 | -1): number {
  let closestIdx = 0;
  let bestDiff = Infinity;
  for (let i = 0; i < CINEMA_PLAYBACK_SPEEDS.length; i += 1) {
    const diff = Math.abs(CINEMA_PLAYBACK_SPEEDS[i] - currentSpeed);
    if (diff < bestDiff) {
      bestDiff = diff;
      closestIdx = i;
    }
  }
  const nextIdx = Math.max(
    0,
    Math.min(CINEMA_PLAYBACK_SPEEDS.length - 1, closestIdx + direction),
  );
  return CINEMA_PLAYBACK_SPEEDS[nextIdx];
}

export type PlayerKeyboardAction =
  | { type: 'toggle_play' }
  | { type: 'seek_delta'; delta: number }
  | { type: 'seek_fraction'; fraction: number }
  | { type: 'volume_delta'; delta: number }
  | { type: 'toggle_mute' }
  | { type: 'toggle_fullscreen' }
  | { type: 'speed_step'; direction: 1 | -1 }
  | null;

/**
 * Maps standard media player keyboard shortcuts (both Latin and Russian layout keys)
 * to deterministic player actions.
 */
export function mapPlayerKeyboardEvent(params: {
  key: string;
  shiftKey?: boolean;
  ctrlKey?: boolean;
  metaKey?: boolean;
  altKey?: boolean;
}): PlayerKeyboardAction {
  if (params.ctrlKey || params.metaKey || params.altKey) return null;
  const { key, shiftKey = false } = params;
  const lower = key.toLowerCase();

  if (key === ' ' || lower === 'k' || lower === 'л') {
    return { type: 'toggle_play' };
  }
  if (key === 'ArrowLeft' || lower === 'j' || lower === 'о') {
    return { type: 'seek_delta', delta: -DOUBLE_TAP_SEEK_SECONDS };
  }
  if (key === 'ArrowRight' || lower === 'l' || lower === 'д') {
    return { type: 'seek_delta', delta: DOUBLE_TAP_SEEK_SECONDS };
  }
  if (key === 'ArrowUp') {
    return { type: 'volume_delta', delta: 0.1 };
  }
  if (key === 'ArrowDown') {
    return { type: 'volume_delta', delta: -0.1 };
  }
  if (lower === 'm' || lower === 'ь') {
    return { type: 'toggle_mute' };
  }
  if (lower === 'f' || lower === 'а') {
    return { type: 'toggle_fullscreen' };
  }
  if (shiftKey && (key === '>' || key === '.' || key === 'Ю')) {
    return { type: 'speed_step', direction: 1 };
  }
  if (shiftKey && (key === '<' || key === ',' || key === 'Б')) {
    return { type: 'speed_step', direction: -1 };
  }
  if (/^[0-9]$/.test(key)) {
    return { type: 'seek_fraction', fraction: Number(key) / 10 };
  }
  return null;
}

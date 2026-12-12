export interface HlsLevelLike {
  height?: number;
  bitrate?: number;
}

export interface FastStartLevelPlan {
  /** Level index to fetch the very first segment from (small & instant). */
  initialLevel: number;
  /** Target HD level index to upgrade to immediately on segment #2+. */
  targetMaxLevel: number;
}

/**
 * Picks a fast-start initial HLS level (lowest usable >= 360p) and the highest available HD level
 * so large multi-bitrate streams display their first frame immediately and ramp to full HD on segment 2.
 */
export function pickFastStartLevel(levels: HlsLevelLike[]): FastStartLevelPlan {
  if (levels.length <= 1) {
    return { initialLevel: 0, targetMaxLevel: 0 };
  }

  const indexed = levels.map((lvl, index) => ({
    index,
    height: typeof lvl.height === 'number' && lvl.height > 0 ? lvl.height : 0,
    bitrate: typeof lvl.bitrate === 'number' && lvl.bitrate > 0 ? lvl.bitrate : 0,
  }));

  const sortedAsc = [...indexed].sort((a, b) => a.height - b.height || a.bitrate - b.bitrate);
  const targetMaxLevel = sortedAsc[sortedAsc.length - 1].index;
  const fastStartCandidate = sortedAsc.find((item) => item.height >= 360) ?? sortedAsc[0];

  return {
    initialLevel: fastStartCandidate.index,
    targetMaxLevel,
  };
}

/**
 * Builds an optimized hls.js configuration for fast startup and smooth playback on long/large videos.
 * When `startPositionSeconds >= 5`, hls.js loads the resumed segment directly without fetching segment #0.
 */
export function buildFastStartHlsConfig(startPositionSeconds = 0) {
  const normalizedStart =
    Number.isFinite(startPositionSeconds) && startPositionSeconds >= 5
      ? Math.floor(startPositionSeconds)
      : -1;

  return {
    enableWorker: true,
    lowLatencyMode: false,
    startFragPrefetch: true,
    startPosition: normalizedStart,
    maxBufferLength: 24,
    maxMaxBufferLength: 60,
    backBufferLength: 30,
    capLevelToPlayerSize: false,
    startLevel: -1,
    abrEwmaDefaultEstimate: 2_000_000,
    manifestLoadingTimeOut: 12_000,
    levelLoadingTimeOut: 12_000,
    fragLoadingTimeOut: 15_000,
  };
}

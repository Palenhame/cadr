export interface HlsLevelLike {
  height?: number;
  bitrate?: number;
}

export interface NetworkConnectionLike {
  /** Effective downlink in Mbps (note: Chromium caps this at 10 even on gigabit links). */
  downlink?: number;
  effectiveType?: string;
  saveData?: boolean;
}

export interface FastStartLevelPlan {
  /** Level index to fetch the very first segment from. */
  initialLevel: number;
  /** Highest available quality level index in the manifest. */
  targetMaxLevel: number;
}

/** Default assumed broadband throughput (26 Mbps) when the browser does not report a slow link. */
export const DEFAULT_BROADBAND_ESTIMATE_BPS = 26_000_000;

/**
 * Estimates initial link throughput in bps from Network Information API hints.
 * Chromium caps `navigator.connection.downlink` at 10 Mbps even on 100–1000 Mbps broadband,
 * so `downlink >= 8` (and `4g`) is treated as fast broadband rather than a hard 10 Mbps ceiling.
 */
export function estimateInitialBandwidthBps(
  connection?: NetworkConnectionLike | null,
): number {
  if (!connection) return DEFAULT_BROADBAND_ESTIMATE_BPS;
  if (connection.saveData) return 2_200_000;

  const eff = (connection.effectiveType || '').toLowerCase();
  if (eff === 'slow-2g' || eff === '2g') return 900_000;
  if (eff === '3g') return 3_200_000;

  const downlinkMbps = connection.downlink;
  if (typeof downlinkMbps === 'number' && Number.isFinite(downlinkMbps) && downlinkMbps > 0) {
    // Chromium clamps downlink at 10 Mbps on fast connections -> assume full broadband
    if (downlinkMbps >= 8) {
      return DEFAULT_BROADBAND_ESTIMATE_BPS;
    }
    return Math.max(900_000, Math.round(downlinkMbps * 1_000_000));
  }

  return DEFAULT_BROADBAND_ESTIMATE_BPS;
}

/**
 * Picks the optimal starting HLS level for Auto mode so fast connections immediately begin in
 * Full HD / 4K instead of getting trapped in tiny 360p segments whose RTT distorts ABR estimates,
 * while slower links start at a level matching their actual bandwidth.
 */
export function pickFastStartLevel(
  levels: HlsLevelLike[],
  estimatedBandwidthBps = DEFAULT_BROADBAND_ESTIMATE_BPS,
): FastStartLevelPlan {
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

  const safeBudgetBps = Math.max(
    900_000,
    Number.isFinite(estimatedBandwidthBps) && estimatedBandwidthBps > 0
      ? estimatedBandwidthBps
      : DEFAULT_BROADBAND_ESTIMATE_BPS,
  );
  // Allow slight headroom so a 20 Mbps 2160p stream starts directly on a 26 Mbps broadband estimate
  const usableBudgetBps = safeBudgetBps * 0.92;

  const hasBitrates = sortedAsc.some((item) => item.bitrate > 0);
  let chosen = sortedAsc[sortedAsc.length - 1];

  if (hasBitrates) {
    const fitting = sortedAsc.filter(
      (item) => item.bitrate > 0 && item.bitrate <= usableBudgetBps,
    );
    if (fitting.length > 0) {
      chosen = fitting[fitting.length - 1];
    } else {
      // Even if all advertised peak bitrates exceed the estimate, prefer >=720p on normal links
      // instead of falling all the way down to 240p/360p
      const preferMinHeight = safeBudgetBps >= 8_000_000 ? 720 : 360;
      chosen = sortedAsc.find((item) => item.height >= preferMinHeight) ?? sortedAsc[0];
    }
  } else {
    // Manifest omitted BANDWIDTH values: pick 1080p (or highest <= 1080p) on broadband, 480p on slow links
    const capHeight = safeBudgetBps >= 12_000_000 ? 2160 : safeBudgetBps >= 5_000_000 ? 1080 : 480;
    const withinCap = sortedAsc.filter((item) => item.height > 0 && item.height <= capHeight);
    chosen = withinCap.length > 0 ? withinCap[withinCap.length - 1] : sortedAsc[sortedAsc.length - 1];
  }

  return {
    initialLevel: chosen.index,
    targetMaxLevel,
  };
}

/**
 * Builds an optimized hls.js configuration for fast startup, accurate high-resolution Auto ABR,
 * and smooth playback on long/4K videos.
 * Uses `autoStartLoad: false` + `testBandwidth: false` so `MANIFEST_PARSED` selects the exact
 * `initialLevel` cleanly without wasting segment #0 on a low-res 240p/360p probe.
 */
export function buildFastStartHlsConfig(
  startPositionSeconds = 0,
  estimatedBandwidthBps = DEFAULT_BROADBAND_ESTIMATE_BPS,
) {
  const normalizedStart =
    Number.isFinite(startPositionSeconds) && startPositionSeconds >= 5
      ? Math.floor(startPositionSeconds)
      : -1;
  const safeEstimate =
    Number.isFinite(estimatedBandwidthBps) && estimatedBandwidthBps > 0
      ? Math.round(estimatedBandwidthBps)
      : DEFAULT_BROADBAND_ESTIMATE_BPS;

  return {
    enableWorker: true,
    lowLatencyMode: false,
    autoStartLoad: false,
    testBandwidth: false,
    startFragPrefetch: true,
    startPosition: normalizedStart,
    maxBufferLength: 18,
    maxMaxBufferLength: 36,
    maxBufferSize: 45 * 1000 * 1000,
    maxBufferHole: 1.0,
    backBufferLength: 10,
    capLevelToPlayerSize: false,
    startLevel: -1,
    abrEwmaDefaultEstimate: safeEstimate,
    abrEwmaFastVoD: 1.5,
    abrEwmaSlowVoD: 3.5,
    abrBandWidthFactor: 0.95,
    abrBandWidthUpFactor: 0.88,
    manifestLoadingTimeOut: 20_000,
    manifestLoadingMaxRetry: 3,
    levelLoadingTimeOut: 20_000,
    levelLoadingMaxRetry: 3,
    fragLoadingTimeOut: 30_000,
    fragLoadingMaxRetry: 5,
    nudgeMaxRetry: 8,
  };
}

export interface AdaptiveRangeInput {
  rangeHeader?: string;
  fileSize?: number;
  mode: 'remote' | 'local';
}

export interface AdaptiveRangeResult {
  start: number;
  end: number;
  isInitialProbe: boolean;
  invalid: boolean;
}

// Compact initial probe lets browsers parse MP4 `ftyp`/`moov` quickly, while larger 4 MiB steady chunks
// (well within Cloud Run's 32 MiB response cap) slash HTTP Range round-trips on high-bitrate 1080p/4K streams.
export const REMOTE_INITIAL_PROBE_BYTES = 512 * 1024; // 512 KiB
export const REMOTE_STREAM_CHUNK_BYTES = 4 * 1024 * 1024; // 4 MiB
export const LOCAL_INITIAL_PROBE_BYTES = 512 * 1024; // 512 KiB
export const LOCAL_STREAM_CHUNK_BYTES = 4 * 1024 * 1024; // 4 MiB

/**
 * Computes a fast-start HTTP Range window for streaming large MP4 files through proxies.
 * Open-ended `bytes=0-` probes receive a compact initial chunk (512 KiB) so `<video>` parses metadata
 * and seeks immediately, while subsequent requests get 4 MiB steady chunks to eliminate Range stalls.
 */
export function computeAdaptiveRangeWindow(input: AdaptiveRangeInput): AdaptiveRangeResult {
  const { rangeHeader, fileSize, mode } = input;
  const initialCap = mode === 'local' ? LOCAL_INITIAL_PROBE_BYTES : REMOTE_INITIAL_PROBE_BYTES;
  const steadyCap = mode === 'local' ? LOCAL_STREAM_CHUNK_BYTES : REMOTE_STREAM_CHUNK_BYTES;

  const hasKnownSize = typeof fileSize === 'number' && Number.isFinite(fileSize) && fileSize > 0;
  const maxByteIndex = hasKnownSize ? fileSize - 1 : Number.POSITIVE_INFINITY;

  if (!rangeHeader || !rangeHeader.trim()) {
    const end = Math.min(initialCap - 1, maxByteIndex);
    return {
      start: 0,
      end: Math.max(0, end),
      isInitialProbe: true,
      invalid: hasKnownSize && fileSize <= 0,
    };
  }

  const match = rangeHeader.match(/bytes=(\d*)-(\d*)/i);
  if (!match) {
    return { start: 0, end: 0, isInitialProbe: false, invalid: true };
  }

  const rawStart = match[1];
  const rawEnd = match[2];

  // Suffix range: e.g. `bytes=-524288` (last N bytes, commonly used for tail `moov` probes)
  if (!rawStart && rawEnd) {
    const suffixLen = Number(rawEnd);
    if (!Number.isFinite(suffixLen) || suffixLen <= 0 || !hasKnownSize) {
      return { start: 0, end: 0, isInitialProbe: false, invalid: true };
    }
    const clampedLen = Math.min(suffixLen, steadyCap, fileSize);
    const start = Math.max(0, fileSize - clampedLen);
    return {
      start,
      end: fileSize - 1,
      isInitialProbe: false,
      invalid: false,
    };
  }

  const start = rawStart ? Number(rawStart) : 0;
  if (!Number.isFinite(start) || start < 0 || (hasKnownSize && start >= fileSize)) {
    return { start: 0, end: 0, isInitialProbe: false, invalid: true };
  }

  const isOpenEndedStartProbe = start === 0 && !rawEnd;
  const cap = isOpenEndedStartProbe ? initialCap : steadyCap;

  if (rawEnd) {
    const requestedEnd = Number(rawEnd);
    if (!Number.isFinite(requestedEnd) || requestedEnd < start) {
      return { start: 0, end: 0, isInitialProbe: false, invalid: true };
    }
    const end = Math.min(requestedEnd, start + cap - 1, maxByteIndex);
    return {
      start,
      end,
      isInitialProbe: start === 0 && end < initialCap,
      invalid: false,
    };
  }

  const end = Math.min(start + cap - 1, maxByteIndex);
  return {
    start,
    end,
    isInitialProbe: isOpenEndedStartProbe,
    invalid: false,
  };
}

/**
 * Extracts total entity length in bytes from an HTTP `Content-Range` header (e.g. `bytes 0-524287/3800000000`).
 */
export function parseContentRangeTotalBytes(contentRange?: string | null): number | undefined {
  if (!contentRange) return undefined;
  const match = contentRange.match(/bytes\s+\d+-\d+\/(\d+)/i);
  if (!match?.[1]) return undefined;
  const total = Number(match[1]);
  return Number.isFinite(total) && total > 0 ? total : undefined;
}

/**
 * Computes the next sequential MP4 Range window to read-ahead into RAM immediately after serving `[servedStart, servedEnd]`.
 */
export function computeNextSequentialRange(
  servedStart: number,
  servedEnd: number,
  totalFileSize?: number,
  chunkBytes = REMOTE_STREAM_CHUNK_BYTES,
): { start: number; end: number } | null {
  if (!Number.isFinite(servedStart) || !Number.isFinite(servedEnd) || servedEnd < servedStart) {
    return null;
  }
  const nextStart = servedEnd + 1;
  if (typeof totalFileSize === 'number' && Number.isFinite(totalFileSize) && totalFileSize > 0) {
    if (nextStart >= totalFileSize) return null;
    const nextEnd = Math.min(nextStart + chunkBytes - 1, totalFileSize - 1);
    return { start: nextStart, end: nextEnd };
  }
  return { start: nextStart, end: nextStart + chunkBytes - 1 };
}

export interface Mp4HeadInspection {
  moovStart?: number;
  moovEnd?: number;
  moovAtEof: boolean;
  suggestedWarmRanges: Array<{ start: number; end: number }>;
}

/**
 * Inspects top-level ISO BMFF (MP4) boxes at the start of a file to predict the exact byte range(s)
 * `<video>` will immediately request next:
 * - If `moov` starts near offset 0 and extends past the initial probe, suggests warming the continuation chunk.
 * - If `mdat` precedes `moov` (non-faststart MP4) and total size is known, suggests warming the EOF tail.
 */
export function inspectMp4HeadBoxes(
  buffer: Buffer,
  totalFileSize?: number,
  steadyChunkBytes = REMOTE_STREAM_CHUNK_BYTES,
): Mp4HeadInspection {
  let offset = 0;
  let moovStart: number | undefined;
  let moovEnd: number | undefined;
  let sawMdatBeforeMoov = false;

  while (offset + 8 <= buffer.byteLength) {
    const rawSize = buffer.readUInt32BE(offset);
    const boxType = buffer.subarray(offset + 4, offset + 8).toString('ascii');
    if (!/^[\x20-\x7e]{4}$/.test(boxType)) break;

    let boxSize = rawSize;
    if (rawSize === 1) {
      if (offset + 16 > buffer.byteLength) break;
      const hi = buffer.readUInt32BE(offset + 8);
      const lo = buffer.readUInt32BE(offset + 12);
      boxSize = hi * 2 ** 32 + lo;
    } else if (rawSize === 0) {
      boxSize =
        typeof totalFileSize === 'number' && totalFileSize > offset
          ? totalFileSize - offset
          : buffer.byteLength - offset;
    }

    if (!Number.isFinite(boxSize) || boxSize < 8) break;

    if (boxType === 'moov') {
      moovStart = offset;
      moovEnd = offset + boxSize - 1;
      break;
    }
    if (boxType === 'mdat') {
      sawMdatBeforeMoov = true;
      break;
    }

    offset += boxSize;
    if (offset >= buffer.byteLength) break;
  }

  const suggestedWarmRanges: Array<{ start: number; end: number }> = [];
  const hasKnownTotal =
    typeof totalFileSize === 'number' && Number.isFinite(totalFileSize) && totalFileSize > 0;

  if (typeof moovEnd === 'number' && moovEnd >= buffer.byteLength) {
    const nextStart = buffer.byteLength;
    const rawNextEnd = nextStart + steadyChunkBytes - 1;
    const nextEnd = hasKnownTotal ? Math.min(rawNextEnd, totalFileSize - 1) : rawNextEnd;
    if (nextEnd >= nextStart) {
      suggestedWarmRanges.push({ start: nextStart, end: nextEnd });
    }
  } else if (sawMdatBeforeMoov && hasKnownTotal && totalFileSize > buffer.byteLength) {
    const tailBytes = Math.min(1024 * 1024, totalFileSize - buffer.byteLength);
    const tailStart = totalFileSize - tailBytes;
    if (tailStart >= buffer.byteLength) {
      suggestedWarmRanges.push({ start: tailStart, end: totalFileSize - 1 });
    }
  }

  return {
    moovStart,
    moovEnd,
    moovAtEof: sawMdatBeforeMoov,
    suggestedWarmRanges,
  };
}

export interface HlsWarmupTargets {
  kind: 'master' | 'media';
  variantPlaylistUrls: string[];
  audioPlaylistUrl?: string;
  initSegmentUrl?: string;
  segmentUrls: string[];
}

function resolveRelativeUrl(rawRef: string, baseUrl: string): string | null {
  try {
    return new URL(rawRef.trim(), baseUrl).toString();
  } catch {
    return null;
  }
}

/**
 * Parses an HLS media playlist and maps each segment URL to its next `lookahead` segment URLs
 * so the server proxy can prefetch upcoming segments into RAM while the current segment plays.
 */
export function extractHlsNextSegmentMap(
  manifestText: string,
  baseUrl: string,
  lookahead = 2,
): Map<string, string[]> {
  const map = new Map<string, string[]>();
  const lines = manifestText
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  if (lines.some((l) => l.startsWith('#EXT-X-STREAM-INF'))) {
    return map;
  }

  const segments: string[] = [];
  for (const line of lines) {
    if (line.startsWith('#')) continue;
    const resolved = resolveRelativeUrl(line, baseUrl);
    if (resolved) segments.push(resolved);
  }

  const count = Math.max(1, Math.min(4, Math.floor(lookahead)));
  for (let i = 0; i < segments.length; i += 1) {
    const upcoming = segments.slice(i + 1, i + 1 + count);
    if (upcoming.length > 0) {
      map.set(segments[i], upcoming);
    }
  }
  return map;
}

/**
 * Inspects an HLS master or media playlist and extracts the minimal set of URLs to prefetch
 * in the background so playback starts immediately at `startSeconds` (default 0).
 */
export function extractHlsWarmupTargets(
  manifestText: string,
  baseUrl: string,
  startSeconds = 0,
): HlsWarmupTargets {
  const lines = manifestText
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  const isMaster = lines.some((l) => l.startsWith('#EXT-X-STREAM-INF'));

  if (isMaster) {
    const variants: Array<{ url: string; bandwidth: number; height: number }> = [];
    let audioPlaylistUrl: string | undefined;
    let fallbackAudioUrl: string | undefined;

    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];

      if (line.startsWith('#EXT-X-MEDIA:') && /TYPE=AUDIO/i.test(line)) {
        const uriMatch = line.match(/URI="([^"]+)"/i);
        if (uriMatch?.[1]) {
          const resolved = resolveRelativeUrl(uriMatch[1], baseUrl);
          if (resolved) {
            if (!fallbackAudioUrl) fallbackAudioUrl = resolved;
            if (/DEFAULT=YES/i.test(line) && !audioPlaylistUrl) {
              audioPlaylistUrl = resolved;
            }
          }
        }
        continue;
      }

      if (line.startsWith('#EXT-X-STREAM-INF')) {
        const bwMatch = line.match(/BANDWIDTH=(\d+)/i);
        const resMatch = line.match(/RESOLUTION=(\d+)x(\d+)/i);
        const bandwidth = bwMatch ? Number(bwMatch[1]) : 0;
        const height = resMatch ? Number(resMatch[2]) : 0;

        for (let j = i + 1; j < lines.length; j += 1) {
          if (lines[j].startsWith('#')) continue;
          const resolved = resolveRelativeUrl(lines[j], baseUrl);
          if (resolved) {
            variants.push({ url: resolved, bandwidth, height });
          }
          break;
        }
      }
    }

    // Sort ascending so we can warm both the fast-start variant (lowest >= 360p) and the max HD variant
    variants.sort((a, b) => a.height - b.height || a.bandwidth - b.bandwidth);
    const chosen: string[] = [];
    if (variants.length > 0) {
      const fastStart = variants.find((v) => v.height >= 360) ?? variants[0];
      chosen.push(fastStart.url);
      const highest = variants[variants.length - 1];
      if (highest && !chosen.includes(highest.url)) {
        chosen.push(highest.url);
      }
    }

    return {
      kind: 'master',
      variantPlaylistUrls: chosen,
      audioPlaylistUrl: audioPlaylistUrl ?? fallbackAudioUrl,
      segmentUrls: [],
    };
  }

  // Media playlist: locate optional EXT-X-MAP init segment + target segment at `startSeconds`
  let initSegmentUrl: string | undefined;
  const segments: Array<{ url: string; duration: number }> = [];
  let pendingDuration = 4;

  for (const line of lines) {
    if (line.startsWith('#EXT-X-MAP:')) {
      const uriMatch = line.match(/URI="([^"]+)"/i);
      if (uriMatch?.[1] && !initSegmentUrl) {
        initSegmentUrl = resolveRelativeUrl(uriMatch[1], baseUrl) ?? undefined;
      }
      continue;
    }
    if (line.startsWith('#EXTINF:')) {
      const durMatch = line.match(/#EXTINF:([0-9.]+)/i);
      const parsed = durMatch ? Number(durMatch[1]) : 4;
      pendingDuration = Number.isFinite(parsed) && parsed > 0 ? parsed : 4;
      continue;
    }
    if (line.startsWith('#')) continue;
    const resolved = resolveRelativeUrl(line, baseUrl);
    if (resolved) {
      segments.push({ url: resolved, duration: pendingDuration });
    }
  }

  if (segments.length === 0) {
    return {
      kind: 'media',
      variantPlaylistUrls: [],
      initSegmentUrl,
      segmentUrls: [],
    };
  }

  let targetIndex = 0;
  if (startSeconds > 2) {
    let elapsed = 0;
    for (let i = 0; i < segments.length; i += 1) {
      if (elapsed + segments[i].duration >= startSeconds) {
        targetIndex = i;
        break;
      }
      elapsed += segments[i].duration;
      targetIndex = i;
    }
  }

  const segmentUrls: string[] = [segments[targetIndex].url];
  if (segments[targetIndex + 1]) {
    segmentUrls.push(segments[targetIndex + 1].url);
  }

  return {
    kind: 'media',
    variantPlaylistUrls: [],
    initSegmentUrl,
    segmentUrls,
  };
}

export interface WarmCacheEntry {
  body: Buffer;
  contentType: string;
  finalUrl: string;
  status: number;
  contentRange?: string;
  storedAt: number;
}

/**
 * Bounded in-memory LRU cache with in-flight request coalescing for prefetched HLS manifests,
 * first segments, and MP4 initial header probes.
 */
export class WarmMediaCache {
  private readonly maxTotalBytes: number;
  private readonly maxEntryBytes: number;
  private readonly ttlMs: number;
  private readonly entries = new Map<string, WarmCacheEntry>();
  private readonly inflight = new Map<string, Promise<WarmCacheEntry | null>>();
  private totalBytes = 0;

  constructor(options?: { maxTotalBytes?: number; maxEntryBytes?: number; ttlMs?: number }) {
    this.maxTotalBytes = options?.maxTotalBytes ?? 28 * 1024 * 1024;
    this.maxEntryBytes = options?.maxEntryBytes ?? 4 * 1024 * 1024;
    this.ttlMs = options?.ttlMs ?? 90_000;
  }

  get(key: string): WarmCacheEntry | null {
    const entry = this.entries.get(key);
    if (!entry) return null;
    if (Date.now() - entry.storedAt > this.ttlMs) {
      this.delete(key);
      return null;
    }
    // Refresh LRU order
    this.entries.delete(key);
    this.entries.set(key, entry);
    return entry;
  }

  set(key: string, entry: Omit<WarmCacheEntry, 'storedAt'>): boolean {
    if (entry.body.byteLength > this.maxEntryBytes) return false;
    this.delete(key);
    this.pruneExpired();

    while (this.totalBytes + entry.body.byteLength > this.maxTotalBytes && this.entries.size > 0) {
      const oldestKey = this.entries.keys().next().value;
      if (!oldestKey) break;
      this.delete(oldestKey);
    }

    if (this.totalBytes + entry.body.byteLength > this.maxTotalBytes) {
      return false;
    }

    const fullEntry: WarmCacheEntry = { ...entry, storedAt: Date.now() };
    this.entries.set(key, fullEntry);
    this.totalBytes += fullEntry.body.byteLength;
    return true;
  }

  delete(key: string): void {
    const existing = this.entries.get(key);
    if (existing) {
      this.totalBytes = Math.max(0, this.totalBytes - existing.body.byteLength);
      this.entries.delete(key);
    }
  }

  pruneExpired(): void {
    const now = Date.now();
    for (const [key, entry] of this.entries.entries()) {
      if (now - entry.storedAt > this.ttlMs) {
        this.delete(key);
      }
    }
  }

  /**
   * Returns a cached entry immediately, awaits an existing in-flight prefetch if one is running,
   * or invokes `loader` once while coalescing concurrent callers.
   */
  async getOrLoad(
    key: string,
    loader: () => Promise<Omit<WarmCacheEntry, 'storedAt'> | null>,
  ): Promise<WarmCacheEntry | null> {
    const cached = this.get(key);
    if (cached) return cached;

    const existingPromise = this.inflight.get(key);
    if (existingPromise) {
      return existingPromise;
    }

    const promise = (async () => {
      try {
        const loaded = await loader();
        if (!loaded) return null;
        const stored = this.set(key, loaded);
        return stored ? this.get(key) : { ...loaded, storedAt: Date.now() };
      } catch {
        return null;
      } finally {
        this.inflight.delete(key);
      }
    })();

    this.inflight.set(key, promise);
    return promise;
  }

  /**
   * Checks cache or awaits an already-running background prefetch (without starting a new one).
   */
  async getOrAwaitInflight(key: string): Promise<WarmCacheEntry | null> {
    const cached = this.get(key);
    if (cached) return cached;
    const existing = this.inflight.get(key);
    if (existing) {
      return existing.catch(() => null);
    }
    return null;
  }

  get sizeBytes(): number {
    return this.totalBytes;
  }

  get entryCount(): number {
    return this.entries.size;
  }
}

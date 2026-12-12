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

// Small initial probe chunk lets browsers read MP4 `ftyp`/`moov` atoms (or discover `moov` is at EOF)
// in a fraction of a second instead of stalling on a 2 MiB upfront fetch.
export const REMOTE_INITIAL_PROBE_BYTES = 256 * 1024; // 256 KiB
export const REMOTE_STREAM_CHUNK_BYTES = 1536 * 1024; // 1.5 MiB
export const LOCAL_INITIAL_PROBE_BYTES = 512 * 1024; // 512 KiB
export const LOCAL_STREAM_CHUNK_BYTES = 2 * 1024 * 1024; // 2 MiB

/**
 * Computes a fast-start HTTP Range window for streaming large MP4 files through proxies.
 * Open-ended `bytes=0-` probes receive a compact initial chunk (256 KiB remote / 512 KiB local)
 * so `<video>` parses metadata and seeks to EOF `moov` atoms immediately without waiting on megabytes.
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

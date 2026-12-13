import crypto from 'node:crypto';
import type { PreviewInfo, PreviewQualityOption, VideoQuality } from '../src/shared/types.ts';
import { formatResolutionHeight } from '../src/shared/streamQuality.ts';
import {
  detectPlatform,
  extractArchiveOrgId,
  extractDailymotionId,
  extractPeerTubeInfo,
  extractRutubeId,
  extractRutubePlaylistId,
  extractVkVideoIds,
  extractYouTubeId,
  formatDuration,
  isSafeHttpUrl,
} from '../src/shared/videoUtils.ts';
import { fetchReleaseEpisodes } from './episodes.ts';
import {
  fetchBlockedSourceMetadata,
  findFreePlayableMirror,
  isPaywallOrBlockedError,
} from './freeMirror.ts';
import { assertSafeExternalUrl, safeFetch } from './security.ts';
import { fetchAndSmartParsePage } from './smartWebParser.ts';
import {
  extractHlsNextSegmentMap,
  extractHlsWarmupTargets,
  inspectMp4HeadBoxes,
  parseContentRangeTotalBytes,
  REMOTE_INITIAL_PROBE_BYTES,
  WarmMediaCache,
  type WarmCacheEntry,
} from './streamFastStart.ts';
import { extractStreamForUrl, type ExtractedStream } from './videoDownloader.ts';
import { fetchVerifiedAnimeSkipSegments } from './skipTimes.ts';

export interface PreviewSessionVariant {
  id: string;
  streamUrl: string;
  fallbackStreamUrls?: string[];
  kind: 'mp4' | 'hls';
  height?: number;
  label: string;
}

export interface PreviewSession {
  token: string;
  streamUrl: string;
  fallbackStreamUrls?: string[];
  kind: 'mp4' | 'hls';
  referer?: string;
  variants?: Record<string, PreviewSessionVariant>;
  prefetchedManifestText?: string;
  prefetchedManifestUrl?: string;
  hlsNextSegments?: Map<string, string[]>;
  createdAt: number;
}

const PREVIEW_TTL_MS = 20 * 60 * 1000;
const MAX_PREVIEW_SESSIONS = 150;
const RESOLVED_CACHE_TTL_MS = 4 * 60 * 1000;
const MAX_RESOLVED_CACHE_ENTRIES = 80;
const MAX_CONCURRENT_PREFETCHES = 2;
const MAX_READAHEAD_ENTRY_BYTES = 10 * 1024 * 1024;

const sessions = new Map<string, PreviewSession>();
const resolvedPreviewCache = new Map<string, { info: PreviewInfo; cachedAt: number }>();
const inFlightResolutions = new Map<string, Promise<PreviewInfo>>();
const warmMediaCache = new WarmMediaCache({
  maxTotalBytes: 96 * 1024 * 1024,
  maxEntryBytes: MAX_READAHEAD_ENTRY_BYTES,
  ttlMs: 120_000,
});
let activeBackgroundPrefetches = 0;

function buildResolvedCacheKey(rawUrl: string, quality: VideoQuality): string {
  return `${rawUrl.trim().toLowerCase()}|${quality}`;
}

export function buildWarmUrlKey(token: string, targetUrl: string): string {
  return `${token}:u:${targetUrl}`;
}

export function buildMp4HeadCacheKey(token: string, streamUrl: string): string {
  return `${token}:mp4:${streamUrl}:0-${REMOTE_INITIAL_PROBE_BYTES - 1}`;
}

export function buildMp4RangeCacheKey(
  token: string,
  streamUrl: string,
  start: number,
  end: number,
): string {
  return `${token}:mp4:${streamUrl}:${start}-${end}`;
}

export async function getWarmPreviewEntry(
  token: string,
  cacheKey: string,
): Promise<WarmCacheEntry | null> {
  if (!getPreviewSession(token)) return null;
  return warmMediaCache.getOrAwaitInflight(cacheKey);
}

export function setWarmPreviewEntry(
  cacheKey: string,
  entry: Omit<WarmCacheEntry, 'storedAt'>,
): void {
  warmMediaCache.set(cacheKey, entry);
}

/**
 * Registers ordered segment adjacency from a media `.m3u8` playlist onto the preview session
 * so serving segment `k` immediately triggers background read-ahead for segments `k+1` and `k+2`.
 */
export function registerHlsPlaylistSegments(
  session: PreviewSession,
  manifestText: string,
  baseUrl: string,
): void {
  const nextMap = extractHlsNextSegmentMap(manifestText, baseUrl, 2);
  if (nextMap.size === 0) return;
  if (!session.hlsNextSegments) {
    session.hlsNextSegments = new Map();
  }
  for (const [segUrl, upcoming] of nextMap.entries()) {
    session.hlsNextSegments.set(segUrl, upcoming);
  }
  // Keep per-session map bounded on marathon playlists
  if (session.hlsNextSegments.size > 12_000) {
    session.hlsNextSegments = nextMap;
  }
}

/**
 * Fire-and-forget background read-ahead for the next 2 HLS segments after `currentSegmentUrl`.
 */
export function prefetchNextHlsSegments(
  session: PreviewSession,
  currentSegmentUrl: string,
): void {
  const upcoming = session.hlsNextSegments?.get(currentSegmentUrl);
  if (!upcoming || upcoming.length === 0) return;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10_000);
  void Promise.allSettled(
    upcoming.map((segUrl) =>
      fetchIntoWarmCache(
        session.token,
        segUrl,
        session.referer,
        controller.signal,
        MAX_READAHEAD_ENTRY_BYTES,
      ),
    ),
  ).finally(() => clearTimeout(timer));
}

/**
 * Fire-and-forget background read-ahead for a specific MP4 byte range `[start, end]`.
 */
export function prefetchMp4RangeInBackground(
  session: PreviewSession,
  streamUrl: string,
  start: number,
  end: number,
): void {
  const expectedBytes = end - start + 1;
  if (expectedBytes <= 0 || expectedBytes > MAX_READAHEAD_ENTRY_BYTES) return;
  const key = buildMp4RangeCacheKey(session.token, streamUrl, start, end);
  if (warmMediaCache.get(key)) return;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 12_000);
  void warmMediaCache
    .getOrLoad(key, async () => {
      await assertSafeExternalUrl(streamUrl);
      const headers: Record<string, string> = {
        Range: `bytes=${start}-${end}`,
      };
      if (session.referer) headers.Referer = session.referer;
      const { response, finalUrl } = await safeFetch(streamUrl, {
        signal: controller.signal,
        timeoutMs: 11_000,
        headers,
      });
      if (!response.ok && response.status !== 206) {
        await response.body?.cancel().catch(() => {});
        return null;
      }
      const lenHeader = response.headers.get('content-length');
      if (lenHeader && Number(lenHeader) > MAX_READAHEAD_ENTRY_BYTES) {
        await response.body?.cancel().catch(() => {});
        return null;
      }
      const buf = Buffer.from(await response.arrayBuffer());
      if (buf.byteLength === 0 || buf.byteLength > MAX_READAHEAD_ENTRY_BYTES) {
        return null;
      }
      return {
        body: buf,
        contentType: response.headers.get('content-type') || 'video/mp4',
        finalUrl,
        status: response.status === 206 ? 206 : 200,
        contentRange: response.headers.get('content-range') || undefined,
      };
    })
    .finally(() => clearTimeout(timer));
}

async function fetchIntoWarmCache(
  token: string,
  targetUrl: string,
  referer: string | undefined,
  signal: AbortSignal,
  maxBytes = MAX_READAHEAD_ENTRY_BYTES,
): Promise<WarmCacheEntry | null> {
  const key = buildWarmUrlKey(token, targetUrl);
  return warmMediaCache.getOrLoad(key, async () => {
    await assertSafeExternalUrl(targetUrl);
    const { response, finalUrl } = await safeFetch(targetUrl, {
      signal,
      timeoutMs: 9000,
      headers: referer ? { Referer: referer } : undefined,
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      return null;
    }
    const lenHeader = response.headers.get('content-length');
    if (lenHeader && Number(lenHeader) > maxBytes) {
      await response.body?.cancel().catch(() => {});
      return null;
    }
    const buf = Buffer.from(await response.arrayBuffer());
    if (buf.byteLength === 0 || buf.byteLength > maxBytes) {
      return null;
    }
    return {
      body: buf,
      contentType: response.headers.get('content-type') || 'application/octet-stream',
      finalUrl,
      status: response.status,
    };
  });
}

/**
 * Fire-and-forget server-side warm-up for a resolved preview session.
 * Prefetches the initial HLS playlist + first segment(s) (or target resume segment)
 * or initial 256 KiB MP4 header probe into RAM while the browser initializes the player.
 */
export function warmPreviewSession(session: PreviewSession, startSeconds = 0): void {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 11_000);

  void (async () => {
    try {
      if (session.kind === 'mp4') {
        const key = buildMp4HeadCacheKey(session.token, session.streamUrl);
        const headEntry = await warmMediaCache.getOrLoad(key, async () => {
          await assertSafeExternalUrl(session.streamUrl);
          const headers: Record<string, string> = {
            Range: `bytes=0-${REMOTE_INITIAL_PROBE_BYTES - 1}`,
          };
          if (session.referer) headers.Referer = session.referer;
          const { response, finalUrl } = await safeFetch(session.streamUrl, {
            signal: controller.signal,
            timeoutMs: 8000,
            headers,
          });
          if (!response.ok && response.status !== 206) {
            await response.body?.cancel().catch(() => {});
            return null;
          }
          const lenHeader = response.headers.get('content-length');
          if (lenHeader && Number(lenHeader) > REMOTE_INITIAL_PROBE_BYTES + 64 * 1024) {
            await response.body?.cancel().catch(() => {});
            return null;
          }
          const buf = Buffer.from(await response.arrayBuffer());
          if (buf.byteLength === 0 || buf.byteLength > REMOTE_INITIAL_PROBE_BYTES + 64 * 1024) {
            return null;
          }
          return {
            body: buf,
            contentType: response.headers.get('content-type') || 'video/mp4',
            finalUrl,
            status: response.status === 206 ? 206 : 200,
            contentRange: response.headers.get('content-range') || undefined,
          };
        });
        // Predict the exact next MP4 byte range (oversized head `moov` or EOF `moov` tail)
        // and warm it into RAM before the browser finishes parsing the initial probe.
        if (headEntry) {
          const totalBytes = parseContentRangeTotalBytes(headEntry.contentRange);
          const inspection = inspectMp4HeadBoxes(headEntry.body, totalBytes);
          for (const range of inspection.suggestedWarmRanges) {
            prefetchMp4RangeInBackground(session, session.streamUrl, range.start, range.end);
          }
        }
        return;
      }

      // HLS warm-up: seed or fetch primary playlist, then prefetch sub-playlist + first segment(s)
      let manifestText = session.prefetchedManifestText;
      let manifestFinalUrl = session.prefetchedManifestUrl || session.streamUrl;

      if (manifestText && manifestText.includes('#EXTM3U')) {
        warmMediaCache.set(buildWarmUrlKey(session.token, session.streamUrl), {
          body: Buffer.from(manifestText, 'utf8'),
          contentType: 'application/vnd.apple.mpegurl; charset=utf-8',
          finalUrl: manifestFinalUrl,
          status: 200,
        });
      } else {
        const entry = await fetchIntoWarmCache(
          session.token,
          session.streamUrl,
          session.referer,
          controller.signal,
          2 * 1024 * 1024,
        );
        if (!entry) return;
        const text = entry.body.toString('utf8');
        if (!text.includes('#EXTM3U')) return;
        manifestText = text;
        manifestFinalUrl = entry.finalUrl || session.streamUrl;
      }

      const targets = extractHlsWarmupTargets(manifestText, manifestFinalUrl, startSeconds);

      if (targets.kind === 'master') {
        const primaryVariantUrl = targets.variantPlaylistUrls[0];
        const secondaryVariantUrl = targets.variantPlaylistUrls[1];

        const [primaryVarEntry, audioEntry, secondaryVarEntry] = await Promise.all([
          primaryVariantUrl
            ? fetchIntoWarmCache(session.token, primaryVariantUrl, session.referer, controller.signal, 2 * 1024 * 1024)
            : Promise.resolve(null),
          targets.audioPlaylistUrl
            ? fetchIntoWarmCache(session.token, targets.audioPlaylistUrl, session.referer, controller.signal, 2 * 1024 * 1024)
            : Promise.resolve(null),
          secondaryVariantUrl
            ? fetchIntoWarmCache(session.token, secondaryVariantUrl, session.referer, controller.signal, 2 * 1024 * 1024)
            : Promise.resolve(null),
        ]);

        const segTasks: Promise<unknown>[] = [];
        if (primaryVarEntry) {
          const primaryText = primaryVarEntry.body.toString('utf8');
          registerHlsPlaylistSegments(session, primaryText, primaryVarEntry.finalUrl);
          const varTargets = extractHlsWarmupTargets(
            primaryText,
            primaryVarEntry.finalUrl,
            startSeconds,
          );
          if (varTargets.initSegmentUrl) {
            segTasks.push(fetchIntoWarmCache(session.token, varTargets.initSegmentUrl, session.referer, controller.signal));
          }
          for (const segUrl of varTargets.segmentUrls.slice(0, 2)) {
            segTasks.push(fetchIntoWarmCache(session.token, segUrl, session.referer, controller.signal));
          }
        }
        if (secondaryVarEntry) {
          registerHlsPlaylistSegments(
            session,
            secondaryVarEntry.body.toString('utf8'),
            secondaryVarEntry.finalUrl,
          );
        }
        if (audioEntry) {
          const audioText = audioEntry.body.toString('utf8');
          registerHlsPlaylistSegments(session, audioText, audioEntry.finalUrl);
          const audTargets = extractHlsWarmupTargets(
            audioText,
            audioEntry.finalUrl,
            startSeconds,
          );
          if (audTargets.initSegmentUrl) {
            segTasks.push(fetchIntoWarmCache(session.token, audTargets.initSegmentUrl, session.referer, controller.signal));
          }
          if (audTargets.segmentUrls[0]) {
            segTasks.push(fetchIntoWarmCache(session.token, audTargets.segmentUrls[0], session.referer, controller.signal));
          }
        }
        await Promise.allSettled(segTasks);
      } else {
        registerHlsPlaylistSegments(session, manifestText, manifestFinalUrl);
        const segTasks: Promise<unknown>[] = [];
        if (targets.initSegmentUrl) {
          segTasks.push(fetchIntoWarmCache(session.token, targets.initSegmentUrl, session.referer, controller.signal));
        }
        for (const segUrl of targets.segmentUrls.slice(0, 2)) {
          segTasks.push(fetchIntoWarmCache(session.token, segUrl, session.referer, controller.signal));
        }
        await Promise.allSettled(segTasks);
      }
    } catch {
      // Non-fatal background warm-up
    } finally {
      clearTimeout(timer);
    }
  })();
}

function pruneExpiredSessions(): void {
  const now = Date.now();
  for (const [token, session] of sessions.entries()) {
    if (now - session.createdAt > PREVIEW_TTL_MS) {
      sessions.delete(token);
    }
  }
  while (sessions.size > MAX_PREVIEW_SESSIONS) {
    const oldestKey = sessions.keys().next().value;
    if (!oldestKey) break;
    sessions.delete(oldestKey);
  }
}

export function getPreviewSession(token: string): PreviewSession | null {
  if (!/^[a-f0-9]{32}$/.test(token)) return null;
  const session = sessions.get(token);
  if (!session) return null;
  if (Date.now() - session.createdAt > PREVIEW_TTL_MS) {
    sessions.delete(token);
    return null;
  }
  return session;
}

/**
 * Rewrites an HLS playlist (.m3u8) so every segment, sub-playlist, and URI="..." tag
 * routes cleanly through the server-authenticated preview proxy (avoiding browser CORS/Referer blocks).
 */
export function rewriteHlsManifest(
  manifestText: string,
  baseUrl: string,
  token: string,
  options?: { thumb?: boolean },
): string {
  const proxyPrefix = `/api/preview/hls/${encodeURIComponent(token)}?u=`;
  const thumbSuffix = options?.thumb ? '&thumb=1' : '';

  const toProxyUrl = (rawRef: string): string => {
    try {
      const resolved = new URL(rawRef.trim(), baseUrl).toString();
      return `${proxyPrefix}${encodeURIComponent(resolved)}${thumbSuffix}`;
    } catch {
      return rawRef;
    }
  };

  return manifestText
    .split(/\r?\n/)
    .map((rawLine) => {
      const line = rawLine.trim();
      if (!line) return rawLine;
      if (line.startsWith('#')) {
        return rawLine.replace(/URI="([^"]+)"/gi, (_, uri: string) => {
          return `URI="${toProxyUrl(uri)}"`;
        });
      }
      return toProxyUrl(line);
    })
    .join('\n');
}

/**
 * Builds an official, browser-playable embed URL for supported video platforms.
 * Used as a seamless fallback when direct stream extraction fails (e.g. server-IP geo-blocking,
 * DRM, or CDN restrictions) so in-modal preview works reliably from the user's own browser.
 */
export function buildPlatformEmbedUrl(rawUrl: string): string | undefined {
  const rutubeId = extractRutubeId(rawUrl);
  if (rutubeId) {
    return `https://rutube.ru/play/embed/${rutubeId}`;
  }

  const vkIds = extractVkVideoIds(rawUrl);
  if (vkIds) {
    return `https://vkvideo.ru/video_ext.php?oid=${encodeURIComponent(vkIds.oid)}&id=${encodeURIComponent(vkIds.id)}&hd=2&autoplay=1`;
  }

  const ytId = extractYouTubeId(rawUrl);
  if (ytId) {
    return `https://www.youtube.com/embed/${encodeURIComponent(ytId)}?autoplay=1&rel=0`;
  }

  const dmId = extractDailymotionId(rawUrl);
  if (dmId) {
    return `https://geo.dailymotion.com/player.html?video=${encodeURIComponent(dmId)}`;
  }

  const pt = extractPeerTubeInfo(rawUrl);
  if (pt) {
    return `${pt.origin}/videos/embed/${encodeURIComponent(pt.uuid)}?autoplay=1`;
  }

  const archiveId = extractArchiveOrgId(rawUrl);
  if (archiveId) {
    return `https://archive.org/embed/${encodeURIComponent(archiveId)}`;
  }

  // Mail.ru embed URLs or standard /video/embed/<id>
  try {
    const parsed = new URL(rawUrl);
    if (parsed.hostname.toLowerCase().includes('mail.ru')) {
      const embedMatch = parsed.pathname.match(/\/video\/embed\/(\d+)/i);
      if (embedMatch?.[1]) {
        return `https://my.mail.ru/video/embed/${embedMatch[1]}`;
      }
      const idMatch = parsed.pathname.match(/\/(\d+)\.html$/i);
      if (idMatch?.[1]) {
        return `https://my.mail.ru/video/embed/${idMatch[1]}`;
      }
    }
  } catch {
    // Ignore malformed URL
  }

  return undefined;
}

function cleanErrorMessage(err: unknown): string {
  if (err instanceof Error) {
    const msg = err.message?.trim();
    if (msg && msg !== '[object Object]') return msg;
  }
  if (typeof err === 'string' && err.trim() && err.trim() !== '[object Object]') {
    return err.trim();
  }
  return 'Прямой поток недоступен с сервера — открыт встроенный плеер площадки';
}

function buildPreviewInfoFromExtracted(params: {
  extracted: ExtractedStream;
  targetUrl: string;
  platform: PreviewInfo['platform'];
  embedUrl?: string;
  fallbackTitle?: string;
  fallbackDuration?: number;
  fallbackThumb?: string;
  replacedFromUrl?: string;
  replacedReason?: string;
}): PreviewInfo {
  const {
    extracted,
    targetUrl,
    platform,
    embedUrl,
    fallbackTitle,
    fallbackDuration,
    fallbackThumb,
    replacedFromUrl,
    replacedReason,
  } = params;
  const token = crypto.randomBytes(16).toString('hex');
  const sessionVariants: Record<string, PreviewSessionVariant> = {};
  const qualityOptions: PreviewQualityOption[] = [];

  if (extracted.variants && extracted.variants.length > 0) {
    for (const variant of extracted.variants) {
      if (!isSafeHttpUrl(variant.streamUrl)) continue;
      const safeFallbacks = (variant.fallbackStreamUrls ?? []).filter((u) => isSafeHttpUrl(u));
      sessionVariants[variant.id] = {
        id: variant.id,
        streamUrl: variant.streamUrl,
        fallbackStreamUrls: safeFallbacks.length > 0 ? safeFallbacks : undefined,
        kind: variant.kind,
        height: variant.height,
        label: variant.label,
      };
      qualityOptions.push({
        id: variant.id,
        label: variant.label,
        height: variant.height,
        kind: variant.kind,
        mediaUrl: `/api/preview/media/${token}?q=${encodeURIComponent(variant.id)}`,
      });
    }
  }

  const activeVariant =
    qualityOptions.find((opt) => sessionVariants[opt.id]?.streamUrl === extracted.streamUrl) ??
    qualityOptions[0];

  const fallbackQualityId = extracted.selectedHeight ? `${extracted.selectedHeight}p` : undefined;
  if (qualityOptions.length === 0 && fallbackQualityId) {
    sessionVariants[fallbackQualityId] = {
      id: fallbackQualityId,
      streamUrl: extracted.streamUrl,
      kind: extracted.kind,
      height: extracted.selectedHeight,
      label: formatResolutionHeight(extracted.selectedHeight),
    };
    qualityOptions.push({
      id: fallbackQualityId,
      label: formatResolutionHeight(extracted.selectedHeight),
      height: extracted.selectedHeight,
      kind: extracted.kind,
      mediaUrl: `/api/preview/media/${token}?q=${encodeURIComponent(fallbackQualityId)}`,
    });
  }

  const activeFallbackUrls = activeVariant
    ? sessionVariants[activeVariant.id]?.fallbackStreamUrls
    : undefined;

  const session: PreviewSession = {
    token,
    streamUrl: extracted.streamUrl,
    fallbackStreamUrls: activeFallbackUrls,
    kind: extracted.kind,
    referer: extracted.referer,
    variants: Object.keys(sessionVariants).length > 0 ? sessionVariants : undefined,
    prefetchedManifestText: extracted.prefetchedManifestText,
    prefetchedManifestUrl: extracted.prefetchedManifestUrl,
    createdAt: Date.now(),
  };
  sessions.set(token, session);

  const activeQualityId = activeVariant?.id ?? fallbackQualityId;
  const activeQualityHeight = activeVariant?.height ?? extracted.selectedHeight;
  const primaryMediaUrl = activeVariant ? activeVariant.mediaUrl : `/api/preview/media/${token}`;

  return {
    token,
    kind: extracted.kind,
    mediaUrl: primaryMediaUrl,
    fallbackEmbedUrl: embedUrl,
    title: extracted.title || fallbackTitle || 'Предпросмотр видео',
    channel: extracted.channel,
    platform,
    durationSeconds: extracted.durationSeconds ?? fallbackDuration,
    durationLabel: formatDuration(extracted.durationSeconds ?? fallbackDuration),
    thumbnail: extracted.thumbnail || fallbackThumb,
    sourceUrl: targetUrl,
    ...(replacedFromUrl ? { replacedFromUrl } : {}),
    ...(replacedReason ? { replacedReason } : {}),
    activeQualityId,
    activeQualityHeight,
    qualities: qualityOptions.length > 0 ? qualityOptions : undefined,
    ...(extracted.skipSegments ? { skipSegments: extracted.skipSegments } : {}),
  };
}

function pruneResolvedPreviewCache(): void {
  const now = Date.now();
  for (const [k, entry] of resolvedPreviewCache.entries()) {
    if (now - entry.cachedAt > RESOLVED_CACHE_TTL_MS || !getPreviewSession(entry.info.token)) {
      resolvedPreviewCache.delete(k);
    }
  }
  while (resolvedPreviewCache.size > MAX_RESOLVED_CACHE_ENTRIES) {
    const oldest = resolvedPreviewCache.keys().next().value;
    if (!oldest) break;
    resolvedPreviewCache.delete(oldest);
  }
}

export function prefetchPreviewSession(
  rawUrl: string,
  requestedQuality: VideoQuality = 'best',
  hints?: { title?: string; durationSeconds?: number; startSeconds?: number },
): boolean {
  const cacheKey = buildResolvedCacheKey(rawUrl, requestedQuality);
  const cached = resolvedPreviewCache.get(cacheKey);
  if (cached && Date.now() - cached.cachedAt <= RESOLVED_CACHE_TTL_MS) {
    const existingSession = getPreviewSession(cached.info.token);
    if (existingSession) {
      warmPreviewSession(existingSession, hints?.startSeconds ?? 0);
      return true;
    }
  }
  if (inFlightResolutions.has(cacheKey) || activeBackgroundPrefetches >= MAX_CONCURRENT_PREFETCHES) {
    return false;
  }

  activeBackgroundPrefetches += 1;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 14_000);

  void resolvePreviewSession(rawUrl, controller.signal, requestedQuality, hints)
    .catch(() => {
      // Silent background prefetch failure
    })
    .finally(() => {
      clearTimeout(timer);
      activeBackgroundPrefetches = Math.max(0, activeBackgroundPrefetches - 1);
    });

  return true;
}

export async function resolvePreviewSession(
  rawUrl: string,
  signal: AbortSignal,
  requestedQuality: VideoQuality = 'best',
  hints?: { title?: string; durationSeconds?: number; startSeconds?: number },
): Promise<PreviewInfo> {
  await assertSafeExternalUrl(rawUrl);
  pruneExpiredSessions();
  pruneResolvedPreviewCache();

  const startSeconds =
    typeof hints?.startSeconds === 'number' && Number.isFinite(hints.startSeconds) && hints.startSeconds > 0
      ? Math.floor(hints.startSeconds)
      : 0;
  const cacheKey = buildResolvedCacheKey(rawUrl, requestedQuality);

  // Instant hit from warm session cache (e.g. after hover prefetch or repeat open)
  const cached = resolvedPreviewCache.get(cacheKey);
  if (cached && Date.now() - cached.cachedAt <= RESOLVED_CACHE_TTL_MS) {
    const liveSession = getPreviewSession(cached.info.token);
    if (liveSession) {
      liveSession.createdAt = Date.now();
      warmPreviewSession(liveSession, startSeconds);
      return cached.info;
    }
    resolvedPreviewCache.delete(cacheKey);
  }

  // Coalesce concurrent requests (e.g. hover prefetch + click arriving 150ms later)
  const existingInFlight = inFlightResolutions.get(cacheKey);
  if (existingInFlight) {
    const info = await new Promise<PreviewInfo>((resolve, reject) => {
      if (signal.aborted) {
        reject(new Error('Запрос отменён'));
        return;
      }
      const onAbort = () => reject(new Error('Запрос отменён'));
      signal.addEventListener('abort', onAbort, { once: true });
      existingInFlight.then(
        (val) => {
          signal.removeEventListener('abort', onAbort);
          resolve(val);
        },
        (err) => {
          signal.removeEventListener('abort', onAbort);
          reject(err);
        },
      );
    });
    const liveSession = getPreviewSession(info.token);
    if (liveSession && startSeconds > 0) {
      warmPreviewSession(liveSession, startSeconds);
    }
    return info;
  }

  const sharedController = new AbortController();
  const sharedTimer = setTimeout(() => sharedController.abort(), 22_000);

  const workPromise = resolvePreviewSessionUncached(
    rawUrl,
    sharedController.signal,
    requestedQuality,
    hints,
  )
    .then((info) => {
      if (info.kind === 'hls' || info.kind === 'mp4') {
        resolvedPreviewCache.set(cacheKey, { info, cachedAt: Date.now() });
        const liveSession = getPreviewSession(info.token);
        if (liveSession) {
          warmPreviewSession(liveSession, startSeconds);
        }
      }
      return info;
    })
    .finally(() => {
      clearTimeout(sharedTimer);
      inFlightResolutions.delete(cacheKey);
    });

  inFlightResolutions.set(cacheKey, workPromise);

  return new Promise<PreviewInfo>((resolve, reject) => {
    if (signal.aborted) {
      reject(new Error('Запрос отменён'));
      return;
    }
    const onAbort = () => reject(new Error('Запрос отменён'));
    signal.addEventListener('abort', onAbort, { once: true });
    workPromise.then(
      (val) => {
        signal.removeEventListener('abort', onAbort);
        resolve(val);
      },
      (err) => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      },
    );
  });
}

async function resolvePreviewSessionUncached(
  rawUrl: string,
  signal: AbortSignal,
  requestedQuality: VideoQuality = 'best',
  hints?: { title?: string; durationSeconds?: number; startSeconds?: number },
): Promise<PreviewInfo> {
  // If the user previewed a Rutube playlist directly, unwrap Episode 1 so playback starts immediately
  let targetUrl = rawUrl;
  let fallbackTitle: string | undefined = hints?.title?.trim() || undefined;
  let fallbackDuration: number | undefined =
    typeof hints?.durationSeconds === 'number' && hints.durationSeconds > 0
      ? hints.durationSeconds
      : undefined;
  let fallbackThumb: string | undefined;

  if (extractRutubePlaylistId(rawUrl)) {
    try {
      const playlist = await fetchReleaseEpisodes(rawUrl);
      const firstEp = playlist.episodes[0];
      if (firstEp?.downloadUrl && isSafeHttpUrl(firstEp.downloadUrl)) {
        targetUrl = firstEp.downloadUrl;
        fallbackTitle = `${playlist.title} — ${firstEp.title}`;
        fallbackDuration = firstEp.durationSeconds;
        fallbackThumb = firstEp.thumbnail || playlist.poster;
        await assertSafeExternalUrl(targetUrl);
      }
    } catch {
      // Proceed with original URL
    }
  }

  const platform = detectPlatform(targetUrl);
  let embedUrl = buildPlatformEmbedUrl(targetUrl);

  try {
    // Tier 1: Direct ad-free stream at requested quality (prefer adaptive HLS on VK for instant startup!)
    const extracted = await extractStreamForUrl(targetUrl, requestedQuality, signal, undefined, {
      preferHls: true,
    });
    await assertSafeExternalUrl(extracted.streamUrl);

    // Enrich anime episodes (AnimeVost, YummyAnime, Anime365, etc.) with verified AniSkip OP/ED timestamps
    if (
      !extracted.skipSegments &&
      (platform === 'animevost' ||
        platform === 'anime' ||
        platform === 'anime365' ||
        platform === 'animego' ||
        platform === 'anilibria' ||
        /серия\s*\d+/i.test(extracted.title || fallbackTitle || ''))
    ) {
      const verifiedSkips = await fetchVerifiedAnimeSkipSegments({
        title: extracted.title || fallbackTitle || '',
        originalTitle: extracted.originalTitle,
        sourceUrl: targetUrl,
        durationSeconds: extracted.durationSeconds ?? fallbackDuration,
        signal,
      }).catch(() => undefined);
      if (verifiedSkips) {
        extracted.skipSegments = verifiedSkips;
      }
    }

    return buildPreviewInfoFromExtracted({
      extracted,
      targetUrl,
      platform,
      embedUrl,
      fallbackTitle,
      fallbackDuration,
      fallbackThumb,
    });
  } catch (directErr) {
    if (signal.aborted) {
      throw directErr;
    }

    const errText = cleanErrorMessage(directErr);

    // Tier 1.5: Automatic Free Playable Mirror Fallback for ANY Rutube extraction failure
    // (subscription paywall, copyright, region/geo-block, CDN restriction) or blocked non-Rutube source.
    if (platform === 'rutube' || isPaywallOrBlockedError(errText)) {
      try {
        const mirror = await findFreePlayableMirror({
          blockedUrl: targetUrl,
          title: fallbackTitle,
          durationSeconds: fallbackDuration,
          requestedQuality,
          signal,
          deps: {
            extractStream: (u, q, sig) =>
              extractStreamForUrl(u, q, sig, undefined, { preferHls: true }),
          },
        });
        if (mirror) {
          await assertSafeExternalUrl(mirror.extracted.streamUrl);
          return buildPreviewInfoFromExtracted({
            extracted: mirror.extracted,
            targetUrl: mirror.mirrorUrl,
            platform: mirror.mirrorPlatform,
            embedUrl: mirror.fallbackEmbedUrl || buildPlatformEmbedUrl(mirror.mirrorUrl),
            fallbackTitle: fallbackTitle || mirror.mirrorTitle,
            fallbackDuration: mirror.extracted.durationSeconds ?? fallbackDuration,
            fallbackThumb: mirror.extracted.thumbnail || fallbackThumb,
            replacedFromUrl: rawUrl,
            replacedReason: mirror.replacedReason,
          });
        }
      } catch {
        // Proceed to embed fallback if mirror search fails
      }
    }

    // Tier 2: Try to find an embedded player on generic web pages if we don't have one yet
    if (!embedUrl && platform === 'web') {
      try {
        const parsed = await fetchAndSmartParsePage(targetUrl, { timeoutMs: 6500 });
        const foundEmbed = parsed?.playableEmbeds?.find((u: string) => isSafeHttpUrl(u));
        if (foundEmbed) {
          embedUrl = buildPlatformEmbedUrl(foundEmbed) || foundEmbed;
          if (!fallbackTitle && parsed?.title) fallbackTitle = parsed.title;
          if (!fallbackThumb && parsed?.poster) fallbackThumb = parsed.poster;
        }
      } catch {
        // Ignore parse failure
      }
    }

    // Tier 3: Seamless browser-side platform embed fallback (ensures geo-blocked or exclusive
    // Rutube videos still open and play in the user's browser instead of showing a dead error screen)
    if (embedUrl && isSafeHttpUrl(embedUrl)) {
      if (platform === 'rutube' && (!fallbackTitle || !fallbackDuration || !fallbackThumb)) {
        try {
          const meta = await fetchBlockedSourceMetadata(targetUrl, signal);
          if (!fallbackTitle && meta.title) fallbackTitle = meta.title;
          if (!fallbackDuration && meta.durationSeconds) fallbackDuration = meta.durationSeconds;
          if (!fallbackThumb && meta.thumbnail) fallbackThumb = meta.thumbnail;
        } catch {
          // Non-fatal metadata enrichment
        }
      }
      const token = crypto.randomBytes(16).toString('hex');
      return {
        token,
        kind: 'embed',
        mediaUrl: embedUrl,
        embedUrl,
        fallbackEmbedUrl: embedUrl,
        fallbackReason: errText,
        title: fallbackTitle || 'Предпросмотр видео',
        channel: platform,
        platform,
        durationSeconds: fallbackDuration,
        durationLabel: formatDuration(fallbackDuration),
        thumbnail: fallbackThumb,
        sourceUrl: targetUrl,
      };
    }

    throw new Error(errText);
  }
}

import { spawn, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import type {
  DownloadJob,
  LibraryVideo,
  PreviewSkipSegments,
  VideoPlatform,
  VideoQuality,
} from '../src/shared/types.ts';
import { normalizeSkipSegments } from '../src/shared/playerEnhancements.ts';
import {
  detectPlatform,
  extractAnilibriaSlug,
  extractAnime365Id,
  extractAnimeVostId,
  extractArchiveOrgId,
  extractDailymotionId,
  extractPeerTubeInfo,
  extractRutubeId,
  extractShikimoriId,
  extractVkVideoIds,
  extractYouTubeId,
  extractYummyAnimeSlug,
  formatBytes,
  formatDuration,
  isDirectMediaUrl,
  isSafeHttpUrl,
  MAX_TOTAL_MEDIA_BYTES,
  platformLabel,
} from '../src/shared/videoUtils.ts';
import {
  analyzeSearchQuery,
  scoreSearchResult,
} from '../src/shared/searchRelevance.ts';
import {
  formatResolutionHeight,
  normalizeStreamVariants,
  parseHlsMasterVariants,
  selectStreamVariantForQuality,
  targetHeightForVideoQuality,
  type ParsedStreamVariant,
} from '../src/shared/streamQuality.ts';
import {
  extractDatavexStreamByUrl,
  extractKinovibeStreamByUrl,
  isDatavexEmbedUrl,
  isKinovibeUrl,
} from './catalogMirrors.ts';
import {
  searchAnilibriaDirect,
  searchAnimeVostDirect,
  searchRutubeDirect,
  searchVkVideoDirect,
} from './directSearch.ts';
import {
  assertSafeExternalUrl,
  DEFAULT_USER_AGENT,
  resolveSafeVideoPath,
  safeFetch,
} from './security.ts';
import { downloadHlsFast, downloadMp4Fast } from './fastDownload.ts';
import { decodeResponseHtml, parseWebPageHtml } from './smartWebParser.ts';
import {
  addLibraryVideo,
  ensureStorageDirs,
  getLibraryVideos,
  VIDEOS_DIR,
} from './storage.ts';

const MAX_CONCURRENT_DOWNLOADS = 3;

async function getTotalUsedMediaBytes(excludeJobId?: string): Promise<number> {
  const library = await getLibraryVideos();
  let total = library
    .filter((item) => item.storageLocation !== 'drive')
    .reduce((sum, item) => sum + Math.max(0, item.fileSizeBytes || 0), 0);

  for (const [id, handle] of jobs.entries()) {
    if (excludeJobId && id === excludeJobId) continue;
    const status = handle.job.status;
    if (status === 'queued' || status === 'extracting' || status === 'downloading') {
      total += Math.max(handle.job.downloadedBytes || 0, handle.job.totalBytes || 0);
    }
  }
  return total;
}

async function getRemainingMediaQuotaBytes(
  excludeJobId?: string,
): Promise<{ usedBytes: number; remainingBytes: number }> {
  const usedBytes = await getTotalUsedMediaBytes(excludeJobId);
  const remainingBytes = Math.max(0, MAX_TOTAL_MEDIA_BYTES - usedBytes);
  return { usedBytes, remainingBytes };
}

export interface ExtractedStream {
  streamUrl: string;
  kind: 'mp4' | 'hls';
  title: string;
  channel: string;
  durationSeconds?: number;
  thumbnail?: string;
  referer?: string;
  singleStreamOnly?: boolean;
  progressStart?: number;
  selectedHeight?: number;
  variants?: ParsedStreamVariant[];
  prefetchedManifestText?: string;
  prefetchedManifestUrl?: string;
  skipSegments?: PreviewSkipSegments;
  originalTitle?: string;
}

interface ActiveJobHandle {
  job: DownloadJob;
  abortController: AbortController;
  ffmpegProc?: ChildProcess;
}

const jobs = new Map<string, ActiveJobHandle>();

function updateJob(
  jobId: string,
  patch: Partial<DownloadJob>,
): DownloadJob | null {
  const handle = jobs.get(jobId);
  if (!handle) return null;
  Object.assign(handle.job, patch, { updatedAt: new Date().toISOString() });
  return handle.job;
}

export function listDownloadJobs(): DownloadJob[] {
  return Array.from(jobs.values())
    .map((h) => ({ ...h.job }))
    .sort(
      (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime(),
    );
}

export function getDownloadJob(jobId: string): DownloadJob | null {
  const handle = jobs.get(jobId);
  return handle ? { ...handle.job } : null;
}

export function cancelDownloadJob(jobId: string): boolean {
  const handle = jobs.get(jobId);
  if (!handle) return false;
  if (
    handle.job.status === 'completed' ||
    handle.job.status === 'error' ||
    handle.job.status === 'cancelled'
  ) {
    jobs.delete(jobId);
    return true;
  }
  handle.abortController.abort();
  if (handle.ffmpegProc && !handle.ffmpegProc.killed) {
    handle.ffmpegProc.kill('SIGTERM');
  }
  updateJob(jobId, {
    status: 'cancelled',
    statusDetail: 'Загрузка отменена пользователем',
  });
  return true;
}

export function clearFinishedDownloadJobs(): number {
  let removed = 0;
  for (const [id, handle] of jobs.entries()) {
    if (
      handle.job.status === 'completed' ||
      handle.job.status === 'error' ||
      handle.job.status === 'cancelled'
    ) {
      jobs.delete(id);
      removed += 1;
    }
  }
  return removed;
}

function targetHeightForQuality(quality: VideoQuality): number {
  return targetHeightForVideoQuality(quality);
}

export async function resolveHlsVariants(
  masterUrl: string,
  quality: VideoQuality,
  signal: AbortSignal,
  referer?: string,
  options?: { preferAdaptiveMaster?: boolean },
): Promise<{
  streamUrl: string;
  selectedHeight?: number;
  variants: ParsedStreamVariant[];
  manifestText?: string;
  manifestUrl?: string;
}> {
  try {
    const { response, finalUrl } = await safeFetch(masterUrl, {
      signal,
      timeoutMs: 12000,
      headers: referer ? { Referer: referer } : undefined,
    });
    if (!response.ok) return { streamUrl: masterUrl, variants: [] };
    const text = await response.text();
    const resolvedMasterUrl = finalUrl || masterUrl;
    const isM3u8 = text.includes('#EXTM3U');
    const variants = parseHlsMasterVariants(text, resolvedMasterUrl);
    if (variants.length === 0) {
      return {
        streamUrl: resolvedMasterUrl,
        variants: [],
        manifestText: isM3u8 ? text : undefined,
        manifestUrl: isM3u8 ? resolvedMasterUrl : undefined,
      };
    }
    const chosen = selectStreamVariantForQuality(variants, quality) ?? variants[0];

    // CRITICAL: When an HLS master manifest declares separate audio tracks (#EXT-X-MEDIA:TYPE=AUDIO),
    // pointing directly at a single video variant sub-playlist strips the audio track.
    // Keep the master manifest URL intact so hls.js and ffmpeg mux both video and Russian audio.
    const hasSeparateAudioTracks = /#EXT-X-MEDIA:[^\r\n]*TYPE=AUDIO/i.test(text);
    if (hasSeparateAudioTracks) {
      return {
        streamUrl: resolvedMasterUrl,
        selectedHeight: chosen.height,
        manifestText: isM3u8 ? text : undefined,
        manifestUrl: isM3u8 ? resolvedMasterUrl : undefined,
        variants: [
          {
            id: `${chosen.height}p`,
            label: formatResolutionHeight(chosen.height),
            height: chosen.height,
            streamUrl: resolvedMasterUrl,
            kind: 'hls',
          },
        ],
      };
    }

    // For adaptive streaming previews at 'best' quality with multiple bitrate tiers,
    // serve the master manifest as the default 'auto' option so hls.js starts in <300ms on a small
    // segment and smoothly upgrades up to full HD/4K while still letting users lock any exact resolution.
    if (options?.preferAdaptiveMaster && quality === 'best' && variants.length > 1) {
      const topHeight = variants[0].height ?? 0;
      const adaptiveOption: ParsedStreamVariant = {
        id: 'auto',
        label: topHeight > 0 ? `Авто (до ${formatResolutionHeight(topHeight)})` : 'Авто',
        height: topHeight > 0 ? topHeight : undefined,
        streamUrl: resolvedMasterUrl,
        kind: 'hls',
      };
      return {
        streamUrl: resolvedMasterUrl,
        selectedHeight: topHeight > 0 ? topHeight : undefined,
        manifestText: isM3u8 ? text : undefined,
        manifestUrl: isM3u8 ? resolvedMasterUrl : undefined,
        variants: [adaptiveOption, ...variants],
      };
    }

    return {
      streamUrl: chosen.streamUrl,
      selectedHeight: chosen.height,
      variants,
    };
  } catch {
    return { streamUrl: masterUrl, variants: [] };
  }
}

export function formatRutubeDetailMessage(detail: unknown): string | undefined {
  if (!detail) return undefined;
  if (typeof detail === 'string') {
    const clean = detail.trim();
    return clean.length > 0 ? clean : undefined;
  }
  if (typeof detail === 'object') {
    const obj = detail as {
      type?: unknown;
      name?: unknown;
      title?: unknown;
      description?: unknown;
      message?: unknown;
      languages?: Array<{ lang?: unknown; title?: unknown; description?: unknown }>;
    };
    if (Array.isArray(obj.languages)) {
      const ru =
        obj.languages.find((l) => typeof l?.lang === 'string' && /ru/i.test(l.lang)) ??
        obj.languages[0];
      const ruTitle = typeof ru?.title === 'string' ? ru.title.trim() : '';
      const ruDesc = typeof ru?.description === 'string' ? ru.description.trim() : '';
      const combined = [ruTitle, ruDesc].filter(Boolean).join(' — ');
      if (combined) return combined;
    }
    for (const field of [obj.title, obj.message, obj.description]) {
      if (typeof field === 'string' && field.trim().length > 0) {
        return field.trim();
      }
    }
    if (typeof obj.type === 'string') {
      if (/subscription|paywall|paid/i.test(obj.type)) {
        return 'Это видео на Rutube доступно только по платной подписке — выберите бесплатный источник из поиска';
      }
      if (/blocking_rule|geo|country|region|copyright|ban/i.test(obj.type)) {
        return 'Видео на Rutube недоступно по решению правообладателя или из-за региональных ограничений — выберите другой источник';
      }
    }
    if (typeof obj.name === 'string' && obj.name.trim().length > 0) {
      const nameTrim = obj.name.trim();
      if (/^blocking_rule/i.test(nameTrim)) {
        return 'Видео на Rutube недоступно по решению правообладателя или из-за региональных ограничений — выберите другой источник';
      }
      if (/subscription|start|premier/i.test(nameTrim)) {
        return 'Это видео на Rutube доступно только по платной подписке — выберите бесплатный источник из поиска';
      }
      return nameTrim;
    }
  }
  return undefined;
}

async function extractRutubeStream(
  url: string,
  quality: VideoQuality,
  signal: AbortSignal,
): Promise<ExtractedStream> {
  const videoId = extractRutubeId(url);
  if (!videoId) {
    throw new Error('Не удалось определить идентификатор видео Rutube');
  }

  const optionsUrl = `https://rutube.ru/api/play/options/${videoId}/?format=json&no_404=true&referer=https://rutube.ru`;
  const { response } = await safeFetch(optionsUrl, { signal, timeoutMs: 15000 });

  if (!response.ok) {
    throw new Error(`Rutube вернул ошибку ${response.status} — возможно, видео недоступно`);
  }

  const data = (await response.json()) as {
    title?: string;
    duration?: number;
    thumbnail_url?: string;
    author?: { name?: string };
    video_balancer?: { m3u8?: string; default?: string };
    detail?: unknown;
    acl_access?: { allowed?: boolean; err_code?: string };
  };

  if (data.acl_access && data.acl_access.allowed === false) {
    throw new Error(
      formatRutubeDetailMessage(data.detail) ||
        'Видео на Rutube ограничено по региону или доступно только по подписке',
    );
  }

  const m3u8 = data.video_balancer?.m3u8 || data.video_balancer?.default;
  if (!m3u8 || !isSafeHttpUrl(m3u8)) {
    throw new Error(
      formatRutubeDetailMessage(data.detail) ||
        'Rutube не предоставил открытый видеопоток для скачивания (возможно, DRM, подписка или региональное ограничение)',
    );
  }

  const resolvedHls = await resolveHlsVariants(m3u8, quality, signal, 'https://rutube.ru/');
  await assertSafeExternalUrl(resolvedHls.streamUrl);

  return {
    streamUrl: resolvedHls.streamUrl,
    kind: 'hls',
    title: data.title?.trim() || 'Видео с Rutube',
    channel: data.author?.name?.trim() || 'Rutube',
    durationSeconds:
      typeof data.duration === 'number' && data.duration > 0
        ? Math.round(data.duration / (data.duration > 100000 ? 1000 : 1))
        : undefined,
    thumbnail:
      data.thumbnail_url && isSafeHttpUrl(data.thumbnail_url)
        ? data.thumbnail_url
        : undefined,
    referer: 'https://rutube.ru/',
    selectedHeight: resolvedHls.selectedHeight,
    variants: resolvedHls.variants.length > 0 ? resolvedHls.variants : undefined,
    prefetchedManifestText:
      resolvedHls.manifestUrl === resolvedHls.streamUrl ? resolvedHls.manifestText : undefined,
    prefetchedManifestUrl:
      resolvedHls.manifestUrl === resolvedHls.streamUrl ? resolvedHls.manifestUrl : undefined,
  };
}

function unescapeJsonUrl(raw: string): string {
  return raw
    .replace(/\\\//g, '/')
    .replace(/\\u0026/g, '&')
    .replace(/&amp;/g, '&');
}

function decodeHtmlTitle(html: string): string | undefined {
  const og = html.match(
    /<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']+)["']/i,
  )?.[1];
  const titleTag = html.match(/<title[^>]*>([^<]+)<\/title>/i)?.[1];
  const raw = og || titleTag;
  return raw
    ? raw
        .replace(/&amp;/g, '&')
        .replace(/&quot;/g, '"')
        .replace(/&#39;/g, "'")
        .trim()
    : undefined;
}

function decodeJsonStringField(raw: string): string {
  return raw
    .replace(/\\u([0-9a-f]{4})/gi, (_, hex: string) =>
      String.fromCharCode(Number.parseInt(hex, 16)),
    )
    .replace(/\\\//g, '/')
    .replace(/\\"/g, '"')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .trim();
}

async function verifyStreamReachable(
  streamUrl: string,
  referer: string,
  signal: AbortSignal,
): Promise<boolean> {
  try {
    const { response } = await safeFetch(streamUrl, {
      signal,
      timeoutMs: 6000,
      headers: {
        Referer: referer,
        Range: 'bytes=0-1023',
      },
    });
    await response.body?.cancel().catch(() => {});
    return response.status === 200 || response.status === 206;
  } catch {
    return false;
  }
}

async function parseVkPayloadForStream(
  payloadText: string,
  quality: VideoQuality,
  signal: AbortSignal,
  options?: { preferHls?: boolean },
): Promise<ExtractedStream | null> {
  const referer = 'https://vkvideo.ru/';
  const durMatch = payloadText.match(/"duration"\s*:\s*(\d+)/);
  const titleMatch = payloadText.match(/"md_title"\s*:\s*"([^"]+)"/);
  const authorMatch = payloadText.match(/"md_author"\s*:\s*"([^"]+)"/);
  const thumbMatch =
    payloadText.match(/"jpg"\s*:\s*"(https?:\\?\/\\?\/[^"]+)"/i) ??
    payloadText.match(/<meta[^>]+property=["']og:image["'][^>]+content=["']([^"']+)["']/i);

  const title =
    (titleMatch?.[1] ? decodeJsonStringField(titleMatch[1]) : undefined) ||
    decodeHtmlTitle(payloadText) ||
    'Видео с VK Видео';
  const channel =
    (authorMatch?.[1] ? decodeJsonStringField(authorMatch[1]) : undefined) || 'VK Видео';
  const rawThumb = thumbMatch?.[1] ? unescapeJsonUrl(thumbMatch[1]) : undefined;
  const thumbnail = rawThumb && isSafeHttpUrl(rawThumb) ? rawThumb : undefined;
  const durationSeconds = durMatch ? Number(durMatch[1]) : undefined;

  const tryExtractVkHls = async (): Promise<ExtractedStream | null> => {
    const hlsMatch = payloadText.match(
      /"hls(?:_ondemand)?"\s*:\s*"(https?:\\?\/\\?\/[^"]+\.m3u8[^"]*)"/i,
    );
    if (!hlsMatch?.[1]) return null;
    const hlsUrl = unescapeJsonUrl(hlsMatch[1]);
    if (!isSafeHttpUrl(hlsUrl)) return null;
    try {
      await assertSafeExternalUrl(hlsUrl);
      const resolvedHls = await resolveHlsVariants(hlsUrl, quality, signal, referer, {
        preferAdaptiveMaster: Boolean(options?.preferHls),
      });
      // Only accept HLS when we confirmed a valid M3U8 playlist or parsed bitrate variants
      if (!resolvedHls.manifestText && resolvedHls.variants.length === 0) {
        return null;
      }
      await assertSafeExternalUrl(resolvedHls.streamUrl);
      return {
        streamUrl: resolvedHls.streamUrl,
        kind: 'hls',
        title,
        channel,
        durationSeconds,
        thumbnail,
        referer,
        selectedHeight: resolvedHls.selectedHeight,
        variants: resolvedHls.variants.length > 0 ? resolvedHls.variants : undefined,
        prefetchedManifestText: resolvedHls.manifestText,
        prefetchedManifestUrl: resolvedHls.manifestUrl,
      };
    } catch {
      return null;
    }
  };

  // For streaming preview, prefer VK's adaptive HLS stream when available:
  // eliminates downloading multi-megabyte MP4 moov atoms (12+ MB on 4K movies) and starts in <0.5s.
  if (options?.preferHls) {
    const hlsResult = await tryExtractVkHls();
    if (hlsResult) return hlsResult;
  }

  const allHeights = [2160, 1440, 1080, 720, 480, 360, 240];
  const collectedMp4Variants: ParsedStreamVariant[] = [];
  for (const h of allHeights) {
    const mp4Pattern = new RegExp(
      `"(?:url|mp4_)${h}"\\s*:\\s*"(https?:\\\\?\\/\\\\?\\/[^"]+)"`,
      'i',
    );
    const match = payloadText.match(mp4Pattern);
    if (match?.[1]) {
      const streamUrl = unescapeJsonUrl(match[1]);
      if (!isSafeHttpUrl(streamUrl)) continue;
      collectedMp4Variants.push({
        id: `${h}p`,
        label: formatResolutionHeight(h),
        height: h,
        kind: 'mp4',
        streamUrl,
      });
    }
  }

  const normalizedMp4 = normalizeStreamVariants(collectedMp4Variants);
  if (normalizedMp4.length > 0) {
    const preferredFirst = selectStreamVariantForQuality(normalizedMp4, quality);
    const orderedToVerify = preferredFirst
      ? [preferredFirst, ...normalizedMp4.filter((v) => v.id !== preferredFirst.id)]
      : normalizedMp4;

    for (const candidate of orderedToVerify) {
      try {
        await assertSafeExternalUrl(candidate.streamUrl);
        if (await verifyStreamReachable(candidate.streamUrl, referer, signal)) {
          return {
            streamUrl: candidate.streamUrl,
            kind: 'mp4',
            title,
            channel,
            durationSeconds,
            thumbnail,
            referer,
            selectedHeight: candidate.height,
            variants: normalizedMp4,
          };
        }
      } catch {
        // Try next quality
      }
    }
  }

  // Fallback to HLS stream URL when MP4 wasn't available or preferred
  if (!options?.preferHls) {
    const hlsResult = await tryExtractVkHls();
    if (hlsResult) return hlsResult;
  }

  return null;
}

async function extractVkVideoStream(
  url: string,
  quality: VideoQuality,
  signal: AbortSignal,
  options?: { preferHls?: boolean },
): Promise<ExtractedStream> {
  const vkIds = extractVkVideoIds(url);
  if (!vkIds) {
    throw new Error('Не удалось распознать идентификатор ролика VK Видео');
  }

  const videoKey = `${vkIds.oid}_${vkIds.id}`;

  // 1. Primary path: VK AJAX player endpoint (avoids 429 & login redirects on public HTML pages)
  const ajaxEndpoints = [
    {
      endpoint: 'https://vkvideo.ru/al_video.php?act=show',
      origin: 'https://vkvideo.ru',
      referer: `https://vkvideo.ru/video${videoKey}`,
    },
    {
      endpoint: 'https://vk.com/al_video.php?act=show',
      origin: 'https://vk.com',
      referer: `https://vk.com/video${videoKey}`,
    },
  ];

  const formBody = new URLSearchParams({
    act: 'show',
    al: '1',
    autoplay: '0',
    list: '',
    module: 'direct',
    video: videoKey,
  }).toString();

  for (const target of ajaxEndpoints) {
    try {
      const { response } = await safeFetch(target.endpoint, {
        method: 'POST',
        signal,
        timeoutMs: 14000,
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          'X-Requested-With': 'XMLHttpRequest',
          Origin: target.origin,
          Referer: target.referer,
          'Accept-Language': 'ru-RU,ru;q=0.9,en;q=0.8',
        },
        body: formBody,
      });
      if (!response.ok) continue;
      const buf = await response.arrayBuffer();
      const ct = (response.headers.get('content-type') || '').toLowerCase();
      const decoded = new TextDecoder(ct.includes('1251') ? 'windows-1251' : 'utf-8').decode(buf);
      const parsed = await parseVkPayloadForStream(decoded, quality, signal, options);
      if (parsed) return parsed;
    } catch {
      // Try next endpoint
    }
  }

  // 2. Fallback: public embed / watch HTML pages
  const htmlCandidates = [
    `https://vkvideo.ru/video_ext.php?oid=${vkIds.oid}&id=${vkIds.id}`,
    `https://vk.com/video_ext.php?oid=${vkIds.oid}&id=${vkIds.id}`,
    `https://vkvideo.ru/video${videoKey}`,
  ];

  let lastHtml = '';
  for (const pageUrl of htmlCandidates) {
    try {
      const { response } = await safeFetch(pageUrl, {
        signal,
        timeoutMs: 12000,
        headers: {
          'Accept-Language': 'ru-RU,ru;q=0.9,en;q=0.8',
          Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        },
      });
      if (!response.ok) continue;
      const html = await response.text();
      lastHtml = html;
      const parsed = await parseVkPayloadForStream(html, quality, signal, options);
      if (parsed) return parsed;
    } catch {
      // Try next candidate
    }
  }

  if (lastHtml.includes('login') || lastHtml.includes('auth')) {
    throw new Error(
      'VK Видео требует авторизацию для этого ролика (видео закрыто или доступно только после входа).',
    );
  }
  throw new Error(
    'Не удалось извлечь открытый поток из VK Видео (возможно, видео приватное или удалено).',
  );
}

async function extractGenericStream(
  url: string,
  quality: VideoQuality,
  signal: AbortSignal,
): Promise<ExtractedStream> {
  await assertSafeExternalUrl(url);

  if (isDirectMediaUrl(url)) {
    const isHls = /\.m3u8(\?|$)/i.test(new URL(url).pathname);
    const resolvedHls = isHls
      ? await resolveHlsVariants(url, quality, signal)
      : { streamUrl: url, selectedHeight: undefined, variants: [] };
    const baseName = decodeURIComponent(
      new URL(url).pathname.split('/').pop() || 'Видео',
    ).replace(/\.[a-z0-9]+$/i, '');
    return {
      streamUrl: resolvedHls.streamUrl,
      kind: isHls ? 'hls' : 'mp4',
      title: baseName || 'Видео из сети',
      channel: new URL(url).hostname.replace(/^www\./, ''),
      selectedHeight: resolvedHls.selectedHeight,
      variants: resolvedHls.variants.length > 0 ? resolvedHls.variants : undefined,
    };
  }

  const { response, finalUrl } = await safeFetch(url, { signal, timeoutMs: 15000 });
  if (!response.ok) {
    throw new Error(`Источник вернул ошибку HTTP ${response.status}`);
  }

  const contentType = (response.headers.get('content-type') || '').toLowerCase();
  if (contentType.startsWith('video/')) {
    await response.body?.cancel().catch(() => {});
    return {
      streamUrl: finalUrl,
      kind: 'mp4',
      title: new URL(finalUrl).hostname.replace(/^www\./, ''),
      channel: new URL(finalUrl).hostname.replace(/^www\./, ''),
    };
  }
  if (
    contentType.includes('mpegurl') ||
    contentType.includes('application/x-mpegurl')
  ) {
    await response.body?.cancel().catch(() => {});
    const resolvedHls = await resolveHlsVariants(finalUrl, quality, signal);
    return {
      streamUrl: resolvedHls.streamUrl,
      kind: 'hls',
      title: new URL(finalUrl).hostname.replace(/^www\./, ''),
      channel: new URL(finalUrl).hostname.replace(/^www\./, ''),
      selectedHeight: resolvedHls.selectedHeight,
      variants: resolvedHls.variants.length > 0 ? resolvedHls.variants : undefined,
    };
  }

  const rawBuf = new Uint8Array(await response.arrayBuffer());
  const html = decodeResponseHtml(rawBuf.subarray(0, 350_000), contentType);
  const parsed = parseWebPageHtml(html, finalUrl, response.status);

  // 1. Direct .m3u8 / .mp4 stream discovered by smart parser (PlayerJS, VideoJS, <video>, JSON-LD, og:video)
  if (parsed.directStreams.length > 0) {
    const resolvedMedia = parsed.directStreams[0];
    await assertSafeExternalUrl(resolvedMedia);
    const isHls = /\.m3u8(\?|$)/i.test(resolvedMedia);
    const resolvedHls = isHls
      ? await resolveHlsVariants(resolvedMedia, quality, signal, finalUrl)
      : { streamUrl: resolvedMedia, selectedHeight: undefined, variants: [] };

    return {
      streamUrl: resolvedHls.streamUrl,
      kind: isHls ? 'hls' : 'mp4',
      title: parsed.title || decodeHtmlTitle(html) || 'Видео из сети',
      channel: new URL(finalUrl).hostname.replace(/^www\./, ''),
      thumbnail: parsed.poster,
      referer: finalUrl,
      selectedHeight: resolvedHls.selectedHeight,
      variants: resolvedHls.variants.length > 0 ? resolvedHls.variants : undefined,
    };
  }

  // 2. Embedded Rutube / VK Video / Dailymotion player discovered on the website -> delegate cleanly!
  if (parsed.playableEmbeds.length > 0) {
    const embedUrl = parsed.playableEmbeds[0];
    if (embedUrl !== finalUrl) {
      const delegated = await extractStreamForUrl(embedUrl, quality, signal);
      return {
        ...delegated,
        title: parsed.title && parsed.title !== parsed.hostname ? parsed.title : delegated.title,
        thumbnail: delegated.thumbnail || parsed.poster,
      };
    }
  }

  throw new Error(
    parsed.hasVideoPlayer
      ? 'На этом сайте используется защищённый внешний плеер — откройте страницу кнопкой «Открыть сайт».'
      : 'На странице не найден открытый видеопоток (.mp4 или .m3u8). Попробуйте видео с Rutube, VK Видео или откройте сайт напрямую.',
  );
}

async function probeDurationSeconds(filePath: string): Promise<number> {
  return new Promise((resolve) => {
    const proc = spawn(
      'ffprobe',
      [
        '-v',
        'error',
        '-show_entries',
        'format=duration',
        '-of',
        'default=noprint_wrappers=1:nokey=1',
        filePath,
      ],
      { shell: false },
    );

    let output = '';
    proc.stdout.on('data', (chunk) => {
      output += chunk.toString();
    });
    proc.on('error', () => resolve(0));
    proc.on('close', () => {
      const parsed = Number(output.trim());
      resolve(Number.isFinite(parsed) && parsed > 0 ? Math.round(parsed) : 0);
    });
  });
}

async function downloadDirectMp4(
  jobId: string,
  stream: ExtractedStream,
  outputPath: string,
  maxBytes: number,
  signal: AbortSignal,
): Promise<void> {
  await downloadMp4Fast({
    streamUrl: stream.streamUrl,
    referer: stream.referer,
    outputPath,
    maxFileSizeBytes: maxBytes,
    singleStreamOnly: stream.singleStreamOnly,
    progressStart: stream.progressStart,
    signal,
    onProgress: (info) => {
      updateJob(jobId, {
        status: 'downloading',
        progress: info.progress,
        downloadedBytes: info.downloadedBytes,
        totalBytes: info.totalBytes,
        speedBytesPerSec: info.speedBytesPerSec,
        etaSeconds: info.etaSeconds,
        statusDetail: info.statusDetail,
      });
    },
  });
}

function parseFfmpegTimeSeconds(line: string): number | null {
  const match = line.match(/time=(\d{2}):(\d{2}):(\d{2}(?:\.\d+)?)/);
  if (!match) return null;
  return Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3]);
}

async function downloadHlsWithFfmpeg(
  jobId: string,
  stream: ExtractedStream,
  outputPath: string,
  maxBytes: number,
  signal: AbortSignal,
): Promise<void> {
  await assertSafeExternalUrl(stream.streamUrl);

  // Fast path: 10-connection parallel HLS segment download + ~1s local MP4 remux (5x–15x faster than ffmpeg HLS)
  try {
    const fastResult = await downloadHlsFast({
      playlistUrl: stream.streamUrl,
      referer: stream.referer,
      outputPath,
      maxFileSizeBytes: maxBytes,
      signal,
      onProgress: (info) => {
        updateJob(jobId, {
          status: 'downloading',
          progress: info.progress,
          downloadedBytes: info.downloadedBytes,
          totalBytes: info.totalBytes,
          speedBytesPerSec: info.speedBytesPerSec,
          etaSeconds: info.etaSeconds,
          statusDetail: info.statusDetail,
        });
      },
      onSpawnFfmpeg: (proc) => {
        const handle = jobs.get(jobId);
        if (handle) {
          handle.ffmpegProc = proc;
        }
      },
    });
    if (fastResult.usedFastPath) {
      if (!stream.durationSeconds && fastResult.durationSeconds) {
        stream.durationSeconds = fastResult.durationSeconds;
      }
      return;
    }
  } catch (err) {
    if (signal.aborted) {
      throw new Error('Загрузка отменена');
    }
    if (err instanceof Error && err.message.includes('превышает лимит')) {
      throw err;
    }
    // Non-fatal fast-path error (e.g., unusual HLS format or server-side segment restriction): fall back to ffmpeg
    await fs.unlink(outputPath).catch(() => {});
  }

  const args: string[] = [
    '-y',
    '-loglevel',
    'info',
    '-protocol_whitelist',
    'https,http,tcp,tls,crypto',
    '-http_persistent',
    '1',
    '-multiple_requests',
    '1',
    '-reconnect',
    '1',
    '-reconnect_streamed',
    '1',
    '-reconnect_delay_max',
    '5',
    '-user_agent',
    DEFAULT_USER_AGENT,
  ];
  if (stream.referer) {
    args.push('-headers', `Referer: ${stream.referer}\r\n`);
  }
  args.push(
    '-i',
    stream.streamUrl,
    '-c',
    'copy',
    '-bsf:a',
    'aac_adtstoasc',
    '-movflags',
    '+faststart',
    outputPath,
  );

  return new Promise((resolve, reject) => {
    const proc = spawn('ffmpeg', args, { shell: false });
    const handle = jobs.get(jobId);
    if (handle) {
      handle.ffmpegProc = proc;
    }

    const onAbort = () => {
      if (!proc.killed) proc.kill('SIGTERM');
    };
    signal.addEventListener('abort', onAbort, { once: true });

    let stderrTail = '';
    let detectedDuration = stream.durationSeconds ?? 0;

    proc.stderr.on('data', (chunk: Buffer) => {
      const text = chunk.toString();
      stderrTail = (stderrTail + text).slice(-1200);

      if (!detectedDuration) {
        const durMatch = text.match(/Duration:\s*(\d{2}):(\d{2}):(\d{2}(?:\.\d+)?)/);
        if (durMatch) {
          detectedDuration =
            Number(durMatch[1]) * 3600 +
            Number(durMatch[2]) * 60 +
            Number(durMatch[3]);
        }
      }

      const currentSec = parseFfmpegTimeSeconds(text);
      if (currentSec !== null) {
        const progress =
          detectedDuration > 0
            ? Math.min(99, Math.round((currentSec / detectedDuration) * 100))
            : Math.min(95, Math.round(currentSec));
        const sizeMatch = text.match(/size=\s*(\d+)kB/i);
        const downloadedBytes = sizeMatch ? Number(sizeMatch[1]) * 1024 : 0;
        updateJob(jobId, {
          status: 'downloading',
          progress,
          downloadedBytes,
          statusDetail: 'Сборка чистого MP4 без рекламных вставок',
        });
      }
    });

    proc.on('error', (err) => {
      signal.removeEventListener('abort', onAbort);
      reject(new Error(`Не удалось запустить загрузчик: ${err.message}`));
    });

    proc.on('close', (code) => {
      signal.removeEventListener('abort', onAbort);
      if (signal.aborted) {
        reject(new Error('Загрузка отменена'));
        return;
      }
      if (code === 0) {
        resolve();
      } else {
        reject(
          new Error(
            'Не удалось скачать HLS-поток (источник закрыл соединение или поток защищён)',
          ),
        );
      }
    });
  });
}

export interface StartDownloadInput {
  url: string;
  title?: string;
  channel?: string;
  thumbnail?: string;
  quality?: VideoQuality;
}

export async function startVideoDownload(
  input: StartDownloadInput,
): Promise<DownloadJob> {
  await ensureStorageDirs();
  const validated = await assertSafeExternalUrl(input.url);
  const cleanUrl = validated.toString();

  const activeCount = Array.from(jobs.values()).filter(
    (h) =>
      h.job.status === 'queued' ||
      h.job.status === 'extracting' ||
      h.job.status === 'downloading',
  ).length;

  if (activeCount >= MAX_CONCURRENT_DOWNLOADS) {
    throw new Error(
      `Одновременно можно скачивать не более ${MAX_CONCURRENT_DOWNLOADS} видео. Дождитесь завершения текущих загрузок.`,
    );
  }

  const { usedBytes, remainingBytes } = await getRemainingMediaQuotaBytes();
  if (remainingBytes < 1024 * 1024) {
    throw new Error(
      `Превышен общий лимит медиатеки ${formatBytes(MAX_TOTAL_MEDIA_BYTES)} (занято ${formatBytes(usedBytes)}). Удалите ненужные видео из медиатеки.`,
    );
  }

  const platform: VideoPlatform = detectPlatform(cleanUrl);
  const quality: VideoQuality =
    input.quality === '480p' || input.quality === '720p' ? input.quality : 'best';

  const jobId = crypto.randomUUID();
  const now = new Date().toISOString();
  const job: DownloadJob = {
    id: jobId,
    url: cleanUrl,
    title: input.title?.trim() || 'Определение названия видео…',
    platform,
    channel: input.channel?.trim() || platformLabel(platform),
    thumbnail:
      input.thumbnail && isSafeHttpUrl(input.thumbnail)
        ? input.thumbnail
        : undefined,
    quality,
    status: 'queued',
    progress: 0,
    downloadedBytes: 0,
    statusDetail: 'Подготовка к загрузке',
    createdAt: now,
    updatedAt: now,
  };

  const abortController = new AbortController();
  jobs.set(jobId, { job, abortController });

  // Run extraction and download asynchronously
  void runDownloadPipeline(jobId, cleanUrl, platform, quality, input, abortController.signal);

  return { ...job };
}

async function extractAnilibriaStream(
  url: string,
  quality: VideoQuality,
  signal: AbortSignal,
): Promise<ExtractedStream> {
  const slug = extractAnilibriaSlug(url);
  if (!slug) {
    throw new Error('Не удалось распознать релиз AniLibria в ссылке');
  }

  const hosts = ['https://anilibria.top', 'https://aniliberty.top'];
  interface AnilibriaReleasePayload {
    name?: { main?: string; english?: string };
    poster?: { preview?: string; src?: string };
    episodes?: Array<{
      ordinal?: number;
      name?: string | null;
      duration?: number;
      hls_1080?: string | null;
      hls_720?: string | null;
      hls_480?: string | null;
      opening?: { start?: number | null; stop?: number | null } | null;
      ending?: { start?: number | null; stop?: number | null } | null;
    }>;
  }

  let releaseData: AnilibriaReleasePayload | null = null;
  let usedHost = hosts[0];

  for (const host of hosts) {
    try {
      const { response } = await safeFetch(
        `${host}/api/v1/anime/releases/${encodeURIComponent(slug)}`,
        { signal, timeoutMs: 12000 },
      );
      if (!response.ok) continue;
      releaseData = (await response.json()) as AnilibriaReleasePayload;
      usedHost = host;
      if (releaseData?.episodes?.length) break;
    } catch {
      // Try mirror
    }
  }

  const episodes = releaseData?.episodes ?? [];
  if (episodes.length === 0) {
    throw new Error('У этого релиза AniLibria нет доступных серий для скачивания');
  }

  // Pick episode 1 (or lowest ordinal) by default, or ?episode=N if provided in URL
  const requestedEpParam = Number(new URL(url).searchParams.get('episode'));
  const sorted = [...episodes].sort(
    (a, b) => (a.ordinal ?? 9999) - (b.ordinal ?? 9999),
  );
  const chosen =
    (Number.isFinite(requestedEpParam) && requestedEpParam > 0
      ? sorted.find((e) => e.ordinal === requestedEpParam)
      : undefined) ?? sorted[0];

  const makeCleanHls = (candidate?: string | null): string | undefined => {
    if (typeof candidate !== 'string' || !isSafeHttpUrl(candidate)) return undefined;
    try {
      const parsedHls = new URL(candidate);
      parsedHls.searchParams.set('isWithVideoAds', '0');
      parsedHls.searchParams.set('isWithVideoAdsAlways', '0');
      return parsedHls.toString();
    } catch {
      return undefined;
    }
  };

  const rawVariants: ParsedStreamVariant[] = [];
  const url1080 = makeCleanHls(chosen.hls_1080);
  const url720 = makeCleanHls(chosen.hls_720);
  const url480 = makeCleanHls(chosen.hls_480);
  if (url1080) {
    rawVariants.push({ id: '1080p', label: '1080p', height: 1080, kind: 'hls', streamUrl: url1080 });
  }
  if (url720) {
    rawVariants.push({ id: '720p', label: '720p', height: 720, kind: 'hls', streamUrl: url720 });
  }
  if (url480) {
    rawVariants.push({ id: '480p', label: '480p', height: 480, kind: 'hls', streamUrl: url480 });
  }

  const variants = normalizeStreamVariants(rawVariants);
  const selected = selectStreamVariantForQuality(variants, quality);
  if (!selected) {
    throw new Error('Для выбранной серии AniLibria не найден HLS-поток');
  }

  await assertSafeExternalUrl(selected.streamUrl);

  const mainName =
    releaseData?.name?.main?.trim() ||
    releaseData?.name?.english?.trim() ||
    'Аниме AniLibria';
  const epLabel = chosen.ordinal ? ` — Серия ${chosen.ordinal}` : '';
  const posterRel = releaseData?.poster?.preview || releaseData?.poster?.src;
  const thumbnail = posterRel
    ? posterRel.startsWith('http')
      ? posterRel
      : `${usedHost}${posterRel}`
    : undefined;

  const skipSegments = normalizeSkipSegments({
    opening: chosen.opening,
    ending: chosen.ending,
  });

  return {
    streamUrl: selected.streamUrl,
    kind: 'hls',
    title: `${mainName}${epLabel}`,
    channel: 'AniLibria',
    durationSeconds:
      typeof chosen.duration === 'number' && chosen.duration > 0
        ? chosen.duration
        : undefined,
    thumbnail: thumbnail && isSafeHttpUrl(thumbnail) ? thumbnail : undefined,
    referer: `${usedHost}/`,
    selectedHeight: selected.height,
    variants,
    ...(skipSegments ? { skipSegments } : {}),
  };
}

async function probeMp4StreamReachable(
  streamUrl: string,
  signal: AbortSignal,
  referer?: string,
): Promise<boolean> {
  try {
    await assertSafeExternalUrl(streamUrl);
    const { response } = await safeFetch(streamUrl, {
      method: 'GET',
      signal,
      timeoutMs: 3800,
      headers: {
        Range: 'bytes=0-1',
        ...(referer ? { Referer: referer } : {}),
      },
    });
    const ct = (response.headers.get('content-type') || '').toLowerCase();
    await response.body?.cancel().catch(() => {});
    const isErrorPage = ct.includes('text/html') || ct.includes('application/json') || ct.includes('text/plain');
    return (response.ok || response.status === 206) && !isErrorPage;
  } catch {
    return false;
  }
}

/**
 * AnimeVost API frequently emits synthetic `/720/<id>.mp4` URLs that return HTTP 404
 * on older releases where only the 480p `std` MP4 actually exists on the CDN.
 * Verifies the HD variant before returning it, dropping dead 720p URLs and attaching
 * `std` as a fallbackStreamUrl when HD is reachable.
 */
export async function resolvePlayableAnimeVostVariants(
  rawVariants: ParsedStreamVariant[],
  probeUrl: (url: string) => Promise<boolean>,
): Promise<ParsedStreamVariant[]> {
  const normalized = normalizeStreamVariants(rawVariants);
  if (normalized.length <= 1) return normalized;

  const hdVariant = normalized.find((v) => (v.height ?? 0) >= 720);
  const stdVariant = normalized.find((v) => (v.height ?? 0) < 720);
  if (!hdVariant || !stdVariant) return normalized;

  const hdAlive = await probeUrl(hdVariant.streamUrl);
  if (!hdAlive) {
    return normalized.filter((v) => v.id !== hdVariant.id);
  }

  return normalized.map((v) =>
    v.id === hdVariant.id
      ? {
          ...v,
          fallbackStreamUrls: Array.from(
            new Set([...(v.fallbackStreamUrls ?? []), stdVariant.streamUrl]),
          ),
        }
      : v,
  );
}

async function extractAnimeVostStream(
  url: string,
  quality: VideoQuality,
  signal: AbortSignal,
): Promise<ExtractedStream> {
  const releaseId = extractAnimeVostId(url);
  if (!releaseId) {
    throw new Error('Не удалось распознать ID релиза AnimeVost в ссылке');
  }

  const [infoRes, playlistRes] = await Promise.all([
    safeFetch('https://api.animetop.info/v1/info', {
      method: 'POST',
      signal,
      timeoutMs: 10000,
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ id: releaseId }).toString(),
    }).catch(() => null),
    safeFetch('https://api.animetop.info/v1/playlist', {
      method: 'POST',
      signal,
      timeoutMs: 12000,
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ id: releaseId }).toString(),
    }),
  ]);

  if (!playlistRes.response.ok) {
    throw new Error('Не удалось получить список серий от AnimeVost');
  }

  const playlist = (await playlistRes.response.json()) as Array<{
    name?: string;
    hd?: string;
    std?: string;
    preview?: string;
  }>;

  if (!Array.isArray(playlist) || playlist.length === 0) {
    throw new Error('У этого релиза AnimeVost нет доступных серий');
  }

  const requestedEp = Number(new URL(url).searchParams.get('episode'));
  const normalizedList = playlist.map((ep, idx) => {
    const match = ep.name?.match(/(\d+)/);
    const num = match?.[1] ? Number(match[1]) : idx + 1;
    return { ...ep, num };
  });
  normalizedList.sort((a, b) => a.num - b.num);

  const chosen =
    (Number.isFinite(requestedEp) && requestedEp > 0
      ? normalizedList.find((e) => e.num === requestedEp)
      : undefined) ?? normalizedList[0];

  // AnimeVost API natively provides hd (720p) and std (480p) — verify hd exists so dead 404 720p URLs never crash playback
  const rawVariants: ParsedStreamVariant[] = [];
  if (typeof chosen.hd === 'string' && isSafeHttpUrl(chosen.hd)) {
    rawVariants.push({ id: '720p', label: '720p', height: 720, kind: 'mp4', streamUrl: chosen.hd });
  }
  if (typeof chosen.std === 'string' && isSafeHttpUrl(chosen.std)) {
    rawVariants.push({ id: '480p', label: '480p', height: 480, kind: 'mp4', streamUrl: chosen.std });
  }
  const variants = await resolvePlayableAnimeVostVariants(rawVariants, (u) =>
    probeMp4StreamReachable(u, signal, 'https://animevost.org/'),
  );
  const selected = selectStreamVariantForQuality(variants, quality);

  if (!selected) {
    throw new Error('Для выбранной серии AnimeVost не найден видеопоток');
  }

  await assertSafeExternalUrl(selected.streamUrl);

  let title = 'Аниме AnimeVost';
  let rawFullTitle: string | undefined;
  let thumbnail = chosen.preview && isSafeHttpUrl(chosen.preview) ? chosen.preview : undefined;
  if (infoRes?.response.ok) {
    try {
      const infoJson = (await infoRes.response.json()) as {
        data?: Array<{ title?: string; urlImagePreview?: string }>;
      };
      const item = infoJson.data?.[0];
      if (item?.title) {
        rawFullTitle = item.title.trim();
        title = item.title.split('/')[0].replace(/\[[^\]]+\]/g, '').trim() || item.title.trim();
      }
      if (!thumbnail && item?.urlImagePreview && isSafeHttpUrl(item.urlImagePreview)) {
        thumbnail = item.urlImagePreview;
      }
    } catch {
      // Optional
    }
  }

  return {
    streamUrl: selected.streamUrl,
    kind: 'mp4',
    title: `${title} — Серия ${chosen.num}`,
    originalTitle: rawFullTitle,
    channel: 'AnimeVost',
    thumbnail,
    referer: 'https://animevost.org/',
    selectedHeight: selected.height,
    variants,
  };
}

/**
 * Resolves an anime catalog entry (YummyAnime / Shikimori) to a clean ad-free stream
 * by trying: 1) AniLibria exact alias/search, 2) AnimeVost direct HD MP4, 3) VK Video episode.
 */
async function resolveCatalogAnimeStream(
  animeTitle: string,
  episodeNumber: number,
  quality: VideoQuality,
  signal: AbortSignal,
  anilibriaAlias?: string,
): Promise<ExtractedStream> {
  // 1. Direct AniLibria alias if provided by YummyAnime remote_ids
  if (anilibriaAlias) {
    try {
      return await extractAnilibriaStream(
        `https://anilibria.top/anime/releases/release/${encodeURIComponent(anilibriaAlias)}?episode=${episodeNumber}`,
        quality,
        signal,
      );
    } catch {
      // Release might not be available on AniLibria; continue to AnimeVost
    }
  }

  const analyzed = analyzeSearchQuery(animeTitle);

  // 2. Try AniLibria search match
  try {
    const alHits = await searchAnilibriaDirect(analyzed.catalogQuery, 6);
    const bestAl = alHits
      .map((c) => ({ c, s: scoreSearchResult(c.result, analyzed, c.extraText) }))
      .filter((x) => x.s.passes)
      .sort((a, b) => b.s.score - a.s.score)[0];
    if (bestAl) {
      const targetUrl = `${bestAl.c.result.url}?episode=${episodeNumber}`;
      return await extractAnilibriaStream(targetUrl, quality, signal);
    }
  } catch {
    // Continue to AnimeVost
  }

  // 3. Try AnimeVost direct HD MP4 match
  try {
    const avHits = await searchAnimeVostDirect(analyzed.catalogQuery, 8);
    const bestAv = avHits
      .map((c) => ({ c, s: scoreSearchResult(c.result, analyzed, c.extraText) }))
      .filter((x) => x.s.passes)
      .sort((a, b) => b.s.score - a.s.score)[0];
    if (bestAv) {
      const targetUrl = `${bestAv.c.result.url}?episode=${episodeNumber}`;
      return await extractAnimeVostStream(targetUrl, quality, signal);
    }
  } catch {
    // Continue to VK Video fallback
  }

  // 4. Fallback: search VK Video for that exact episode
  const vkQuery = `${analyzed.videoQuery} ${episodeNumber} серия`;
  const vkHits = await searchVkVideoDirect(vkQuery, analyzed.catalogQuery, { limit: 10 });
  const bestVk = vkHits
    .map((c) => ({ c, s: scoreSearchResult(c.result, analyzed) }))
    .filter((x) => x.s.passes)
    .sort((a, b) => b.s.score - a.s.score)[0];
  if (bestVk) {
    return extractVkVideoStream(bestVk.c.result.url, quality, signal);
  }

  throw new Error(
    `Не удалось найти открытый видеопоток для «${animeTitle}» (серия ${episodeNumber}). Попробуйте выбрать версию с AnimeVost, AniLibria или VK Видео.`,
  );
}

async function extractYummyAnimeStream(
  url: string,
  quality: VideoQuality,
  signal: AbortSignal,
): Promise<ExtractedStream> {
  const slug = extractYummyAnimeSlug(url);
  if (!slug) {
    throw new Error('Не удалось распознать релиз YummyAnime');
  }

  const parsed = new URL(url);
  const epParam = Number(parsed.searchParams.get('episode'));
  const episodeNumber = Number.isFinite(epParam) && epParam > 0 ? epParam : 1;

  const { response } = await safeFetch(
    `https://api.yani.tv/anime/${encodeURIComponent(slug)}`,
    { signal, timeoutMs: 10000 },
  );
  if (!response.ok) {
    throw new Error('Не удалось получить данные релиза на YummyAnime');
  }

  const payload = (await response.json()) as {
    response?: {
      title?: string;
      remote_ids?: { anilibria_alias?: string };
      poster?: { fullsize?: string; big?: string };
    };
  };
  const anime = payload.response;
  const title = anime?.title?.trim() || slug;
  const rawPoster = anime?.poster?.fullsize || anime?.poster?.big;
  const poster = rawPoster
    ? rawPoster.startsWith('//')
      ? `https:${rawPoster}`
      : rawPoster
    : undefined;

  const resolved = await resolveCatalogAnimeStream(
    title,
    episodeNumber,
    quality,
    signal,
    anime?.remote_ids?.anilibria_alias || undefined,
  );

  return {
    ...resolved,
    thumbnail: resolved.thumbnail || (poster && isSafeHttpUrl(poster) ? poster : undefined),
  };
}

async function extractShikimoriStream(
  url: string,
  quality: VideoQuality,
  signal: AbortSignal,
): Promise<ExtractedStream> {
  const id = extractShikimoriId(url);
  if (!id) {
    throw new Error('Не удалось распознать релиз Shikimori');
  }

  const epParam = Number(new URL(url).searchParams.get('episode'));
  const episodeNumber = Number.isFinite(epParam) && epParam > 0 ? epParam : 1;

  const { response } = await safeFetch(`https://shikimori.one/api/animes/${id}`, {
    signal,
    timeoutMs: 10000,
  });
  if (!response.ok) {
    throw new Error('Не удалось загрузить данные с Shikimori');
  }
  const data = (await response.json()) as { russian?: string; name?: string };
  const title = data.russian?.trim() || data.name?.trim() || 'Аниме';

  return resolveCatalogAnimeStream(title, episodeNumber, quality, signal);
}

async function extractDailymotionStream(
  url: string,
  quality: VideoQuality,
  signal: AbortSignal,
): Promise<ExtractedStream> {
  const videoId = extractDailymotionId(url);
  if (!videoId) {
    throw new Error('Не удалось распознать ID видео Dailymotion');
  }

  const { response } = await safeFetch(
    `https://www.dailymotion.com/player/metadata/video/${encodeURIComponent(videoId)}`,
    { signal, timeoutMs: 12000 },
  );
  if (!response.ok) {
    throw new Error('Не удалось получить видеопоток с Dailymotion');
  }

  const data = (await response.json()) as {
    title?: string;
    duration?: number;
    owner?: { screenname?: string };
    posters?: Record<string, string>;
    qualities?: Record<string, Array<{ type?: string; url?: string }>>;
    error?: { message?: string };
  };

  if (data.error?.message) {
    throw new Error(`Dailymotion: ${data.error.message}`);
  }

  const rawVariants: ParsedStreamVariant[] = [];
  for (const [key, list] of Object.entries(data.qualities ?? {})) {
    const height = Number(key);
    if (!Number.isFinite(height) || height <= 0 || !Array.isArray(list)) continue;
    const hit = list.find((c) => typeof c.url === 'string' && isSafeHttpUrl(c.url));
    if (hit?.url) {
      rawVariants.push({
        id: `${height}p`,
        label: formatResolutionHeight(height),
        height,
        kind: 'hls',
        streamUrl: hit.url,
      });
    }
  }

  let variants = normalizeStreamVariants(rawVariants);
  let chosenUrl: string | undefined;
  let selectedHeight: number | undefined;

  if (variants.length > 0) {
    const picked = selectStreamVariantForQuality(variants, quality) ?? variants[0];
    chosenUrl = picked.streamUrl;
    selectedHeight = picked.height;
  } else {
    const autoUrl = (data.qualities?.auto ?? []).find(
      (c) => typeof c.url === 'string' && isSafeHttpUrl(c.url),
    )?.url;
    if (autoUrl) {
      const resolvedHls = await resolveHlsVariants(
        autoUrl,
        quality,
        signal,
        'https://www.dailymotion.com/',
      );
      chosenUrl = resolvedHls.streamUrl;
      selectedHeight = resolvedHls.selectedHeight;
      variants = resolvedHls.variants;
    }
  }

  if (!chosenUrl) {
    throw new Error('Для этого ролика Dailymotion не найден открытый HLS-поток');
  }

  await assertSafeExternalUrl(chosenUrl);
  const poster =
    data.posters?.['1080'] ||
    data.posters?.['720'] ||
    data.posters?.['480'] ||
    Object.values(data.posters ?? {})[0];

  return {
    streamUrl: chosenUrl,
    kind: 'hls',
    title: data.title?.trim() || 'Видео Dailymotion',
    channel: data.owner?.screenname?.trim() || 'Dailymotion',
    durationSeconds:
      typeof data.duration === 'number' && data.duration > 0 ? data.duration : undefined,
    thumbnail: poster && isSafeHttpUrl(poster) ? poster : undefined,
    referer: 'https://www.dailymotion.com/',
    selectedHeight,
    variants: variants.length > 0 ? variants : undefined,
  };
}

async function extractArchiveOrgStream(
  url: string,
  quality: VideoQuality,
  signal: AbortSignal,
): Promise<ExtractedStream> {
  const id = extractArchiveOrgId(url);
  if (!id) {
    throw new Error('Не удалось распознать идентификатор Archive.org');
  }

  const { response } = await safeFetch(
    `https://archive.org/metadata/${encodeURIComponent(id)}`,
    { signal, timeoutMs: 12000 },
  );
  if (!response.ok) {
    throw new Error('Не удалось получить метаданные Archive.org');
  }

  const data = (await response.json()) as {
    metadata?: { title?: string | string[]; creator?: string | string[] };
    files?: Array<{ name?: string; format?: string; size?: string; length?: string }>;
  };

  const mp4Files = (data.files ?? [])
    .filter((f) => typeof f.name === 'string' && f.name.toLowerCase().endsWith('.mp4'))
    .filter((f) => Number(f.size || 0) < MAX_TOTAL_MEDIA_BYTES)
    .sort((a, b) =>
      quality === '480p'
        ? Number(a.size || 0) - Number(b.size || 0)
        : Number(b.size || 0) - Number(a.size || 0),
    );

  const chosen =
    mp4Files.find((f) => Number(f.size || 0) > 0) ?? mp4Files[0];

  if (!chosen?.name) {
    throw new Error('В этом материале Archive.org нет MP4-файла');
  }

  const streamUrl = `https://archive.org/download/${encodeURIComponent(id)}/${chosen.name
    .split('/')
    .map(encodeURIComponent)
    .join('/')}`;
  await assertSafeExternalUrl(streamUrl);

  const title = Array.isArray(data.metadata?.title)
    ? data.metadata?.title[0]
    : data.metadata?.title;
  const creator = Array.isArray(data.metadata?.creator)
    ? data.metadata?.creator[0]
    : data.metadata?.creator;

  return {
    streamUrl,
    kind: 'mp4',
    title: title?.trim() || id,
    channel: creator?.trim() || 'Archive.org',
    durationSeconds: chosen.length ? Number(chosen.length) || undefined : undefined,
    thumbnail: `https://archive.org/services/img/${encodeURIComponent(id)}`,
  };
}

async function extractAnime365Stream(
  url: string,
  quality: VideoQuality,
  signal: AbortSignal,
): Promise<ExtractedStream> {
  const seriesId = extractAnime365Id(url);
  if (!seriesId) {
    throw new Error('Не удалось распознать релиз Anime365');
  }

  const epParam = Number(new URL(url).searchParams.get('episode'));
  const episodeNumber = Number.isFinite(epParam) && epParam > 0 ? epParam : 1;

  const { response } = await safeFetch(
    `https://smotret-anime.com/api/series/${encodeURIComponent(seriesId)}`,
    { signal, timeoutMs: 10000 },
  );
  if (!response.ok) {
    throw new Error('Не удалось получить данные релиза Anime365');
  }

  const payload = (await response.json()) as {
    data?: {
      titles?: { ru?: string; romaji?: string };
      posterUrl?: string;
    };
  };
  const title =
    payload.data?.titles?.ru?.trim() ||
    payload.data?.titles?.romaji?.trim() ||
    'Аниме';
  const poster =
    payload.data?.posterUrl && isSafeHttpUrl(payload.data.posterUrl)
      ? payload.data.posterUrl
      : undefined;

  const resolved = await resolveCatalogAnimeStream(title, episodeNumber, quality, signal);
  return {
    ...resolved,
    thumbnail: resolved.thumbnail || poster,
  };
}

async function extractPeerTubeStream(
  url: string,
  quality: VideoQuality,
  signal: AbortSignal,
): Promise<ExtractedStream> {
  const info = extractPeerTubeInfo(url);
  if (!info) {
    throw new Error('Не удалось распознать видео PeerTube');
  }

  const { response } = await safeFetch(
    `${info.origin}/api/v1/videos/${encodeURIComponent(info.uuid)}`,
    { signal, timeoutMs: 10000 },
  );
  if (!response.ok) {
    throw new Error('Не удалось получить поток от сервера PeerTube');
  }

  const data = (await response.json()) as {
    name?: string;
    duration?: number;
    previewPath?: string;
    channel?: { displayName?: string };
    files?: Array<{
      resolution?: { id?: number };
      fileDownloadUrl?: string;
      fileUrl?: string;
    }>;
    streamingPlaylists?: Array<{
      playlistUrl?: string;
      files?: Array<{
        resolution?: { id?: number };
        fileDownloadUrl?: string;
        fileUrl?: string;
      }>;
    }>;
  };

  const directFiles = [
    ...(data.files ?? []),
    ...(data.streamingPlaylists?.[0]?.files ?? []),
  ].filter((f) => Boolean(f.fileDownloadUrl || f.fileUrl));

  if (directFiles.length > 0) {
    const rawVariants: ParsedStreamVariant[] = [];
    for (const f of directFiles) {
      const fileUrl = f.fileDownloadUrl || f.fileUrl;
      if (!fileUrl || !isSafeHttpUrl(fileUrl)) continue;
      const height = f.resolution?.id && f.resolution.id > 0 ? f.resolution.id : undefined;
      rawVariants.push({
        id: height ? `${height}p` : `mp4-${rawVariants.length + 1}`,
        label: formatResolutionHeight(height),
        height,
        kind: 'mp4',
        streamUrl: fileUrl,
      });
    }
    const variants = normalizeStreamVariants(rawVariants);
    const selected = selectStreamVariantForQuality(variants, quality) ?? variants[0];
    if (selected) {
      await assertSafeExternalUrl(selected.streamUrl);
      return {
        streamUrl: selected.streamUrl,
        kind: 'mp4',
        title: data.name?.trim() || 'Видео PeerTube',
        channel: data.channel?.displayName?.trim() || 'PeerTube',
        durationSeconds: typeof data.duration === 'number' ? data.duration : undefined,
        thumbnail: data.previewPath ? `${info.origin}${data.previewPath}` : undefined,
        selectedHeight: selected.height,
        variants,
      };
    }
  }

  const hlsUrl = data.streamingPlaylists?.[0]?.playlistUrl;
  if (hlsUrl && isSafeHttpUrl(hlsUrl)) {
    const resolvedHls = await resolveHlsVariants(hlsUrl, quality, signal);
    await assertSafeExternalUrl(resolvedHls.streamUrl);
    return {
      streamUrl: resolvedHls.streamUrl,
      kind: 'hls',
      title: data.name?.trim() || 'Видео PeerTube',
      channel: data.channel?.displayName?.trim() || 'PeerTube',
      durationSeconds: typeof data.duration === 'number' ? data.duration : undefined,
      thumbnail: data.previewPath ? `${info.origin}${data.previewPath}` : undefined,
      selectedHeight: resolvedHls.selectedHeight,
      variants: resolvedHls.variants.length > 0 ? resolvedHls.variants : undefined,
    };
  }

  throw new Error('Для этого ролика PeerTube не найден открытый поток');
}

async function extractMailRuStream(
  url: string,
  quality: VideoQuality,
  signal: AbortSignal,
): Promise<ExtractedStream> {
  const { response } = await safeFetch(url, { signal, timeoutMs: 12000 });
  if (!response.ok) {
    throw new Error(`Mail.ru вернул ошибку HTTP ${response.status}`);
  }
  const html = await response.text();
  const metaMatch = html.match(/metaUrl["']?\s*[:=]\s*["']([^"']+)["']/);
  if (!metaMatch?.[1]) {
    throw new Error('Не удалось найти видеопоток на странице Mail.ru');
  }
  const rawMeta = metaMatch[1];
  const metaUrl = rawMeta.startsWith('//')
    ? `https:${rawMeta}`
    : rawMeta.startsWith('/')
      ? `https://my.mail.ru${rawMeta}`
      : rawMeta;
  await assertSafeExternalUrl(metaUrl);

  const { response: metaRes } = await safeFetch(metaUrl, {
    signal,
    timeoutMs: 12000,
    headers: { Referer: url },
  });
  if (!metaRes.ok) {
    throw new Error('Не удалось загрузить метаданные видео Mail.ru');
  }
  const metaJson = (await metaRes.json()) as {
    meta?: { title?: string; duration?: number; poster?: string };
    author?: { name?: string };
    videos?: Array<{ key?: string; url?: string }>;
  };

  const videos = metaJson.videos ?? [];
  const rawVariants: ParsedStreamVariant[] = [];
  for (const v of videos) {
    if (!v.url) continue;
    const normalizedUrl = v.url.startsWith('//') ? `https:${v.url}` : v.url;
    if (!isSafeHttpUrl(normalizedUrl)) continue;
    const heightMatch = v.key?.match(/(\d{3,4})/);
    const height = heightMatch ? Number(heightMatch[1]) : undefined;
    rawVariants.push({
      id: height ? `${height}p` : (v.key || `mp4-${rawVariants.length + 1}`),
      label: formatResolutionHeight(height),
      height,
      kind: 'mp4',
      streamUrl: normalizedUrl,
    });
  }

  const variants = normalizeStreamVariants(rawVariants);
  const selected = selectStreamVariantForQuality(variants, quality) ?? variants[0];
  if (!selected) {
    throw new Error('У этого видео Mail.ru нет открытых MP4-потоков');
  }
  await assertSafeExternalUrl(selected.streamUrl);

  const rawPoster = metaJson.meta?.poster;
  const poster = rawPoster
    ? rawPoster.startsWith('//')
      ? `https:${rawPoster}`
      : rawPoster
    : undefined;

  return {
    streamUrl: selected.streamUrl,
    kind: 'mp4',
    title: metaJson.meta?.title?.trim() || 'Видео Mail.ru',
    channel: metaJson.author?.name?.trim() || 'Mail.ru',
    durationSeconds: metaJson.meta?.duration,
    thumbnail: poster && isSafeHttpUrl(poster) ? poster : undefined,
    referer: 'https://my.mail.ru/',
    selectedHeight: selected.height,
    variants,
  };
}

const DEFAULT_NOTUBE_SERVERS = Array.from({ length: 37 }, (_, i) => 40 + i);
let cachedNoTubeServers: { servers: number[]; expiresAt: number } | null = null;

export interface CliptoMediaItem {
  itag?: number | string;
  quality?: string;
  type?: string;
  height?: number;
  width?: number;
  contentLength?: string | number;
  url?: string;
}

export function normalizeProtocolRelativeUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (trimmed.startsWith('//')) {
    return `https:${trimmed}`;
  }
  return trimmed;
}

export function pickCliptoVideoMedia(
  medias: CliptoMediaItem[],
  quality: VideoQuality,
): CliptoMediaItem | null {
  const target = targetHeightForQuality(quality);
  const videoItems = medias.filter(
    (m) =>
      m.type === 'video' &&
      typeof m.height === 'number' &&
      m.height > 0 &&
      m.itag !== undefined,
  );
  if (videoItems.length === 0) return null;

  const codecRank = (q = ''): number => {
    const lower = q.toLowerCase();
    if (lower.includes('avc1') || (lower.includes('mp4') && !lower.includes('av01'))) return 3;
    if (lower.includes('vp9')) return 2;
    if (lower.includes('av01')) return 1;
    return 0;
  };

  const sorted = [...videoItems].sort((a, b) => {
    const ha = a.height ?? 0;
    const hb = b.height ?? 0;
    const aFits = ha <= target ? 1 : 0;
    const bFits = hb <= target ? 1 : 0;
    if (aFits !== bFits) return bFits - aFits;
    if (aFits === 1 && ha !== hb) return hb - ha; // highest within target
    if (aFits === 0 && ha !== hb) return ha - hb; // closest above target
    return codecRank(b.quality) - codecRank(a.quality);
  });

  return sorted[0] ?? null;
}

async function sleepWithSignal(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) throw new Error('Загрузка отменена');
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error('Загрузка отменена'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

let innerTubeBlockedUntil = 0;
const INNERTUBE_BLOCK_CACHE_MS = 30 * 60 * 1000;

export function computeCliptoMergeProgress(
  elapsedMs: number,
  remoteProgress: number,
  prevProgress = 10,
): number {
  const safePrev = Math.max(10, Math.min(52, Math.round(prevProgress)));
  const safeRemote = Math.max(0, Math.min(99, Number(remoteProgress) || 0));
  if (safeRemote > 0) {
    const mapped = 15 + Math.round((safeRemote / 100) * 37);
    return Math.min(52, Math.max(safePrev, mapped));
  }
  const safeElapsed = Math.max(0, elapsedMs);
  const smooth = 10 + Math.round(28 * (1 - Math.exp(-safeElapsed / 18_000)));
  return Math.max(safePrev, Math.min(38, smooth));
}

async function extractYouTubeViaClipto(
  watchUrl: string,
  videoId: string,
  quality: VideoQuality,
  signal: AbortSignal,
  jobId: string | undefined,
  initialTitle: string,
  initialChannel: string,
  initialThumbnail: string | undefined,
): Promise<ExtractedStream | null> {
  const sessionID = crypto.randomUUID().replace(/-/g, '');
  const headers = {
    'Content-Type': 'application/json',
    Cookie: `uu=${sessionID}; country=US`,
    Origin: 'https://www.clipto.com',
    Referer: 'https://www.clipto.com/media-downloader/youtube-downloader',
  };

  if (jobId) {
    updateJob(jobId, {
      progress: 7,
      statusDetail: 'Получение форматов YouTube…',
    });
  }

  const { response: metaRes } = await safeFetch('https://www.clipto.com/api/youtube', {
    method: 'POST',
    signal,
    timeoutMs: 25_000,
    headers,
    body: JSON.stringify({ url: watchUrl }),
  });

  if (!metaRes.ok) return null;
  const meta = (await metaRes.json()) as {
    success?: boolean;
    title?: string;
    author?: string;
    thumbnail?: string;
    duration?: number;
    medias?: CliptoMediaItem[];
  };

  if (!meta.success || !Array.isArray(meta.medias) || meta.medias.length === 0) {
    return null;
  }

  const resolvedTitle = initialTitle || meta.title?.trim() || 'Видео с YouTube';
  const resolvedChannel =
    initialChannel !== 'YouTube' ? initialChannel : meta.author?.trim() || 'YouTube';
  const resolvedThumb =
    initialThumbnail || (meta.thumbnail && isSafeHttpUrl(meta.thumbnail) ? meta.thumbnail : undefined);
  const durationSeconds =
    typeof meta.duration === 'number' && meta.duration > 0 ? Math.round(meta.duration) : undefined;

  if (jobId) {
    updateJob(jobId, {
      title: resolvedTitle,
      channel: resolvedChannel,
      thumbnail: resolvedThumb,
    });
  }

  const pickedVideo = pickCliptoVideoMedia(meta.medias, quality);
  if (!pickedVideo) return null;

  const pickedAudio = meta.medias.find(
    (m) => m.type === 'audio' && Number(m.contentLength) > 0,
  );
  const estTotalBytes =
    (Number(pickedVideo.contentLength) || 0) + (Number(pickedAudio?.contentLength) || 0);
  if (estTotalBytes > 0) {
    const { remainingBytes } = await getRemainingMediaQuotaBytes(jobId);
    if (estTotalBytes > remainingBytes) {
      throw new Error(
        `Превышен общий лимит медиатеки ${formatBytes(MAX_TOTAL_MEDIA_BYTES)} (файл ~${formatBytes(estTotalBytes)}, свободно ${formatBytes(remainingBytes)}). Удалите ненужные видео из медиатеки или выберите качество 480p.`,
      );
    }
  }

  const targetH = targetHeightForQuality(quality);
  const height = pickedVideo.height || (Number.isFinite(targetH) ? targetH : 2160);
  let lastProgress = 10;
  if (jobId) {
    updateJob(jobId, {
      progress: lastProgress,
      totalBytes: estTotalBytes > 0 ? estTotalBytes : undefined,
      statusDetail: `Сервер YouTube собирает MP4 (${height}p)…`,
    });
  }

  const mergeStartMs = Date.now();
  const { response: addRes } = await safeFetch(
    'https://www.clipto.com/clipto-api/asrtask/addVideoMerge',
    {
      method: 'POST',
      signal,
      timeoutMs: 20_000,
      headers,
      body: JSON.stringify({
        youtubeURL: watchUrl,
        height,
        duration: durationSeconds || 600,
        isMobile: false,
        sessionID,
        formatID: String(pickedVideo.itag),
        thumbnail: resolvedThumb || '',
        title: resolvedTitle,
        ext: 'mp4',
        format: `${height}p`,
        userLocation: 'US',
        mediaSource: 'youtube',
        mediaType: 'video',
        videoID: videoId,
        isSound: true,
      }),
    },
  );

  if (!addRes.ok) return null;
  const addPayload = (await addRes.json()) as {
    head?: { code?: number };
    data?: { taskID?: string; videoMergeURL?: string };
  };

  if (addPayload.head?.code !== 0) return null;
  let mergeUrl = addPayload.data?.videoMergeURL?.trim() || '';
  const taskID = addPayload.data?.taskID?.trim() || '';

  if (!mergeUrl && taskID) {
    for (let attempt = 0; attempt < 225; attempt += 1) {
      await sleepWithSignal(800, signal);

      const { response: listRes } = await safeFetch(
        'https://www.clipto.com/clipto-api/asrtask/getTasksList',
        {
          method: 'POST',
          signal,
          timeoutMs: 12_000,
          headers,
          body: JSON.stringify({ sessionID }),
        },
      );
      if (!listRes.ok) continue;

      const listData = (await listRes.json()) as {
        data?: {
          tasks?: Array<{
            taskID?: string;
            status?: number;
            progress?: number;
            videoMergeURL?: string;
          }>;
        };
      };

      const task =
        listData.data?.tasks?.find((t) => t.taskID === taskID) ?? listData.data?.tasks?.[0];
      if (!task) continue;

      if (task.videoMergeURL?.trim()) {
        mergeUrl = task.videoMergeURL.trim();
        break;
      }

      if (task.status === 3 || task.status === 5) {
        return null;
      }

      if (jobId) {
        const elapsedMs = Date.now() - mergeStartMs;
        const elapsedSec = Math.max(1, Math.round(elapsedMs / 1000));
        const pct = Math.max(0, Math.min(99, Number(task.progress) || 0));
        lastProgress = computeCliptoMergeProgress(elapsedMs, pct, lastProgress);
        updateJob(jobId, {
          progress: lastProgress,
          statusDetail:
            pct > 0
              ? `Сервер YouTube собирает MP4 (${height}p): ${pct}%…`
              : `Сервер YouTube собирает MP4 (${height}p) — ${elapsedSec} сек…`,
        });
      }
    }
  }

  if (!mergeUrl) return null;
  const normalizedUrl = normalizeProtocolRelativeUrl(mergeUrl);
  if (!isSafeHttpUrl(normalizedUrl)) return null;
  await assertSafeExternalUrl(normalizedUrl);

  return {
    streamUrl: normalizedUrl,
    kind: 'mp4',
    title: resolvedTitle,
    channel: resolvedChannel,
    durationSeconds,
    thumbnail: resolvedThumb,
    progressStart: 55,
  };
}

export function parseNoTubeServerPool(html: string): number[] {
  const match = html.match(/\ba\s*=\s*\[(\s*\d+(?:\s*,\s*\d+){4,}\s*)\]/);
  if (!match?.[1]) return DEFAULT_NOTUBE_SERVERS;
  const nums = match[1]
    .split(',')
    .map((s) => Number(s.trim()))
    .filter((n) => Number.isInteger(n) && n >= 1 && n <= 250);
  return nums.length >= 3 ? nums : DEFAULT_NOTUBE_SERVERS;
}

export function parseNoTubeDownloadUrl(html: string): string | null {
  const match = html.match(
    /href="(https:\/\/s\d+\.notube\.net\/download\.php\?[^"]+)"/i,
  );
  if (!match?.[1]) return null;
  const unescaped = match[1].replace(/&amp;/g, '&');
  if (!unescaped.includes('key=') || !unescaped.includes('token=')) {
    return null;
  }
  return isSafeHttpUrl(unescaped) ? unescaped : null;
}

async function getNoTubeServerPool(signal: AbortSignal): Promise<number[]> {
  const now = Date.now();
  if (cachedNoTubeServers && cachedNoTubeServers.expiresAt > now) {
    return cachedNoTubeServers.servers;
  }
  try {
    const { response } = await safeFetch('https://notube.net/', {
      signal,
      timeoutMs: 6000,
    });
    if (response.ok) {
      const html = await response.text();
      const parsed = parseNoTubeServerPool(html);
      cachedNoTubeServers = { servers: parsed, expiresAt: now + 10 * 60_000 };
      return parsed;
    }
  } catch {
    // Fall back to default server pool
  }
  return DEFAULT_NOTUBE_SERVERS;
}

async function pickHealthyNoTubeServers(
  signal: AbortSignal,
  sampleSize = 8,
): Promise<number[]> {
  const pool = [...(await getNoTubeServerPool(signal))];
  for (let i = pool.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1));
    [pool[i], pool[j]] = [pool[j], pool[i]];
  }
  const sample = pool.slice(0, sampleSize);
  const alive: Array<{ num: number; rtt: number }> = [];

  await Promise.all(
    sample.map(async (num) => {
      const started = Date.now();
      try {
        const { response } = await safeFetch(`https://s${num}.notube.net/weight.php`, {
          signal,
          timeoutMs: 3500,
        });
        await response.body?.cancel().catch(() => {});
        if (response.ok) {
          alive.push({ num, rtt: Date.now() - started });
        }
      } catch {
        // Ignore offline/slow node
      }
    }),
  );

  alive.sort((a, b) => a.rtt - b.rtt);
  return alive.length > 0 ? alive.map((a) => a.num) : sample.slice(0, 3);
}

async function extractYouTubeViaNoTube(
  watchUrl: string,
  quality: VideoQuality,
  signal: AbortSignal,
  jobId: string | undefined,
  initialTitle: string,
  channel: string,
  thumbnail: string | undefined,
): Promise<ExtractedStream | null> {
  if (jobId) {
    updateJob(jobId, {
      statusDetail: 'Подключение к серверу подготовки YouTube MP4…',
    });
  }

  const servers = await pickHealthyNoTubeServers(signal);
  const formats: Array<'mp4hd' | 'mp4'> =
    quality === '480p' ? ['mp4'] : ['mp4hd', 'mp4'];

  const commonHeaders = {
    'Content-Type': 'application/x-www-form-urlencoded',
    Origin: 'https://notube.net',
    Referer: 'https://notube.net/',
  };

  let serverCursor = 0;

  for (const format of formats) {
    const attemptsForFormat = Math.min(2, servers.length);
    for (let attempt = 0; attempt < attemptsForFormat; attempt += 1) {
      if (signal.aborted) throw new Error('Загрузка отменена');

      const serverNum = servers[serverCursor % servers.length];
      serverCursor += 1;
      const base = `https://s${serverNum}.notube.net`;

      try {
        if (jobId) {
          updateJob(jobId, {
            progress: 7,
            statusDetail:
              format === 'mp4hd'
                ? 'Подготовка YouTube видео (HD MP4)…'
                : 'Подготовка YouTube видео (MP4)…',
          });
        }

        const { response: weightRes } = await safeFetch(`${base}/recover_weight.php`, {
          method: 'POST',
          signal,
          timeoutMs: 18_000,
          headers: commonHeaders,
          body: new URLSearchParams({
            url: watchUrl,
            format,
            lang: 'en',
            subscribed: 'false',
          }).toString(),
        });

        if (!weightRes.ok) continue;
        const weightRaw = await weightRes.text();
        let weight: {
          token?: string;
          name_mp4?: string;
          titre_mp4?: string;
          weight_total?: string | number;
          VevoUSA?: string;
          VideoDuration?: string;
        };
        try {
          weight = JSON.parse(weightRaw);
        } catch {
          continue;
        }

        if (!weight.token) continue;
        if (weight.VevoUSA === '1' || weight.VideoDuration === '1') {
          break; // Try lower format or move on
        }

        const expectedBytes = Number(weight.weight_total);
        if (Number.isFinite(expectedBytes) && expectedBytes > 0) {
          const { remainingBytes } = await getRemainingMediaQuotaBytes(jobId);
          if (expectedBytes > remainingBytes) {
            throw new Error(
              `Превышен общий лимит медиатеки ${formatBytes(MAX_TOTAL_MEDIA_BYTES)} (файл ~${formatBytes(expectedBytes)}, свободно ${formatBytes(remainingBytes)}). Удалите ненужные видео из медиатеки или выберите качество 480p.`,
            );
          }
          if (jobId) {
            updateJob(jobId, {
              totalBytes: expectedBytes,
              progress: 9,
              statusDetail:
                format === 'mp4hd'
                  ? `Сборка HD MP4 на сервере (~${formatBytes(expectedBytes)})…`
                  : `Сборка MP4 на сервере (~${formatBytes(expectedBytes)})…`,
            });
          }
        }

        let resolvedTitle = initialTitle;
        if (!resolvedTitle && weight.titre_mp4) {
          try {
            resolvedTitle = decodeURIComponent(weight.titre_mp4.replace(/\+/g, ' ')).trim();
          } catch {
            resolvedTitle = weight.titre_mp4.trim();
          }
          if (jobId && resolvedTitle) {
            updateJob(jobId, { title: resolvedTitle });
          }
        }

        const { response: fileRes } = await safeFetch(`${base}/recover_file.php`, {
          method: 'POST',
          signal,
          timeoutMs: 75_000,
          headers: commonHeaders,
          body: new URLSearchParams({
            url: watchUrl,
            format,
            name_mp4: weight.name_mp4 || '',
            lang: 'en',
            token: weight.token,
            subscribed: 'false',
            playlist: 'false',
            adblock: 'false',
          }).toString(),
        });

        if (!fileRes.ok) continue;
        const fileRaw = (await fileRes.text()).trim();
        if (fileRaw.includes('challenges.cloudflare.com')) {
          return null; // IP temporarily challenged by Turnstile — abort retries immediately
        }
        let retour = fileRaw;
        let finalToken = weight.token;
        try {
          const parsed = JSON.parse(fileRaw) as { retour?: string; token?: string };
          if (typeof parsed.retour === 'string') retour = parsed.retour;
          if (parsed.token) finalToken = parsed.token;
        } catch {
          // Plain text response
        }

        if (retour !== 'OK') continue;

        const { response: dlPageRes } = await safeFetch(
          `https://notube.net/en/download?token=${encodeURIComponent(finalToken)}`,
          {
            signal,
            timeoutMs: 12_000,
            headers: { Referer: 'https://notube.net/' },
          },
        );
        if (!dlPageRes.ok) continue;

        const dlHtml = await dlPageRes.text();
        const downloadUrl = parseNoTubeDownloadUrl(dlHtml);
        if (!downloadUrl) continue;

        await assertSafeExternalUrl(downloadUrl);
        return {
          streamUrl: downloadUrl,
          kind: 'mp4',
          title: resolvedTitle || 'Видео с YouTube',
          channel,
          thumbnail,
          referer: 'https://notube.net/',
          singleStreamOnly: true,
          progressStart: 55,
        };
      } catch (err) {
        if (signal.aborted) throw err;
        if (err instanceof Error && err.message.includes('лимит медиатеки')) {
          throw err;
        }
        // Try next healthy server
      }
    }
  }

  return null;
}

async function extractYouTubeStream(
  url: string,
  quality: VideoQuality,
  signal: AbortSignal,
  jobId?: string,
): Promise<ExtractedStream> {
  const videoId = extractYouTubeId(url);
  if (!videoId) {
    throw new Error('Не удалось распознать идентификатор видео YouTube в ссылке');
  }

  const watchUrl = `https://www.youtube.com/watch?v=${videoId}`;
  let title = '';
  let channel = 'YouTube';
  let thumbnail: string | undefined = `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`;

  // 1. Kick off oEmbed metadata in the background so it never stalls stream extraction
  const oembedPromise = safeFetch(
    `https://www.youtube.com/oembed?url=${encodeURIComponent(watchUrl)}&format=json`,
    { signal, timeoutMs: 8000 },
  )
    .then(async ({ response }) => {
      if (!response.ok) return;
      const meta = (await response.json()) as {
        title?: string;
        author_name?: string;
        thumbnail_url?: string;
      };
      if (meta.title?.trim()) title = meta.title.trim();
      if (meta.author_name?.trim()) channel = meta.author_name.trim();
      if (meta.thumbnail_url && isSafeHttpUrl(meta.thumbnail_url)) {
        thumbnail = meta.thumbnail_url;
      }
      if (jobId && title) {
        updateJob(jobId, { title, channel, thumbnail });
      }
    })
    .catch(() => {
      // Non-critical metadata lookup
    });

  // 2. Attempt direct InnerTube IOS client extraction unless IP is already known bot-gated
  let botBlocked = Date.now() < innerTubeBlockedUntil;
  if (!botBlocked) {
    try {
      const { response } = await safeFetch(
        'https://www.youtube.com/youtubei/v1/player?prettyPrint=false',
        {
          method: 'POST',
          signal,
          timeoutMs: 6_000,
          headers: {
            'Content-Type': 'application/json',
            'User-Agent':
              'com.google.ios.youtube/19.29.1 (iPhone16,2; U; CPU iOS 17_5_1 like Mac OS X;)',
          },
          body: JSON.stringify({
            videoId,
            context: {
              client: {
                clientName: 'IOS',
                clientVersion: '19.29.1',
                deviceMake: 'Apple',
                deviceModel: 'iPhone16,2',
                hl: 'ru',
                gl: 'RU',
              },
            },
          }),
        },
      );

      if (response.ok) {
        const data = (await response.json()) as {
          playabilityStatus?: { status?: string; reason?: string };
          videoDetails?: { title?: string; author?: string; lengthSeconds?: string };
          streamingData?: {
            hlsManifestUrl?: string;
            formats?: Array<{
              url?: string;
              height?: number;
              mimeType?: string;
            }>;
          };
        };

        if (!title && data.videoDetails?.title?.trim()) {
          title = data.videoDetails.title.trim();
          if (jobId) updateJob(jobId, { title });
        }
        if (channel === 'YouTube' && data.videoDetails?.author?.trim()) {
          channel = data.videoDetails.author.trim();
        }

        const durationSeconds = data.videoDetails?.lengthSeconds
          ? Number(data.videoDetails.lengthSeconds) || undefined
          : undefined;

        const status = data.playabilityStatus?.status;
        if (status === 'LOGIN_REQUIRED') {
          botBlocked = true;
          innerTubeBlockedUntil = Date.now() + INNERTUBE_BLOCK_CACHE_MS;
        }

        const target = targetHeightForQuality(quality);
        const mp4Formats = (data.streamingData?.formats ?? [])
          .filter(
            (f): f is { url: string; height?: number; mimeType?: string } =>
              typeof f.url === 'string' &&
              isSafeHttpUrl(f.url) &&
              (!f.mimeType || f.mimeType.includes('mp4')),
          )
          .sort((a, b) => {
            const ha = a.height ?? 0;
            const hb = b.height ?? 0;
            const aFits = ha > 0 && ha <= target ? 1 : 0;
            const bFits = hb > 0 && hb <= target ? 1 : 0;
            if (aFits !== bFits) return bFits - aFits;
            return hb - ha;
          });

        for (const fmt of mp4Formats) {
          try {
            await assertSafeExternalUrl(fmt.url);
            if (await verifyStreamReachable(fmt.url, 'https://www.youtube.com/', signal)) {
              await oembedPromise;
              return {
                streamUrl: fmt.url,
                kind: 'mp4',
                title: title || 'Видео с YouTube',
                channel,
                durationSeconds,
                thumbnail,
                referer: 'https://www.youtube.com/',
              };
            }
          } catch {
            // Try next format
          }
        }

        const hlsManifest = data.streamingData?.hlsManifestUrl;
        if (hlsManifest && isSafeHttpUrl(hlsManifest)) {
          const resolvedHls = await resolveHlsVariants(
            hlsManifest,
            quality,
            signal,
            'https://www.youtube.com/',
          );
          await assertSafeExternalUrl(resolvedHls.streamUrl);
          await oembedPromise;
          return {
            streamUrl: resolvedHls.streamUrl,
            kind: 'hls',
            title: title || 'Видео с YouTube',
            channel,
            durationSeconds,
            thumbnail,
            referer: 'https://www.youtube.com/',
            selectedHeight: resolvedHls.selectedHeight,
            variants: resolvedHls.variants.length > 0 ? resolvedHls.variants : undefined,
          };
        }
      }
    } catch {
      // Fall through to external YouTube MP4 extractor
    }
  }

  // 2.5. Primary server-side YouTube MP4 merge extractor (Clipto CloudFront, 206 Range supported)
  try {
    const merged = await extractYouTubeViaClipto(
      watchUrl,
      videoId,
      quality,
      signal,
      jobId,
      title,
      channel,
      thumbnail,
    );
    if (merged) {
      await oembedPromise;
      return {
        ...merged,
        title: title || merged.title,
        channel: channel !== 'YouTube' ? channel : merged.channel,
        thumbnail: thumbnail || merged.thumbnail,
      };
    }
  } catch (err) {
    if (signal.aborted) throw err;
    if (err instanceof Error && err.message.includes('лимит медиатеки')) {
      throw err;
    }
    // Fall through to secondary YouTube MP4 extractor
  }

  await oembedPromise;

  // 2.6. Secondary YouTube MP4 converter pool (NoTube fallback)
  try {
    const converted = await extractYouTubeViaNoTube(
      watchUrl,
      quality,
      signal,
      jobId,
      title,
      channel,
      thumbnail,
    );
    if (converted) {
      return converted;
    }
  } catch (err) {
    if (signal.aborted) throw err;
    if (err instanceof Error && err.message.includes('лимит медиатеки')) {
      throw err;
    }
    // Fall through to VK / Rutube mirror lookup
  }

  // 3. Automatic strict mirror lookup on VK Видео & Rutube when YouTube blocks cloud IP
  if (title) {
    if (jobId) {
      updateJob(jobId, {
        statusDetail: 'YouTube ограничил доступ — ищем зеркало на VK Видео и Rutube…',
      });
    }

    const analyzed = analyzeSearchQuery(title);
    const searchQuery = analyzed.videoQuery || title;
    const mirrorQueryWithAuthor =
      channel && channel !== 'YouTube' ? `${title} ${channel}` : title;

    if (analyzed.coreTerms.length >= 2) {
      const [vkRes, rtRes] = await Promise.allSettled([
        searchVkVideoDirect(searchQuery, analyzed.catalogQuery, {
          limit: 8,
          rawQuery: mirrorQueryWithAuthor,
        }),
        searchRutubeDirect(searchQuery, analyzed.catalogQuery, 8, mirrorQueryWithAuthor),
      ]);

      const candidates = [
        ...(vkRes.status === 'fulfilled' ? vkRes.value : []),
        ...(rtRes.status === 'fulfilled' ? rtRes.value : []),
      ];

      const strictMatches = candidates
        .map((c) => {
          const rel = scoreSearchResult(c.result, analyzed, c.extraText);
          const titleMatchedRatio =
            analyzed.coreTerms.length > 0 ? rel.matchedInTitle / analyzed.coreTerms.length : 0;
          const authorBonus =
            channel !== 'YouTube' &&
            (c.result.title.toLowerCase().includes(channel.toLowerCase()) ||
              c.result.channel.toLowerCase().includes(channel.toLowerCase()))
              ? 35
              : 0;
          return { candidate: c, rel, titleMatchedRatio, totalScore: rel.score + authorBonus };
        })
        .filter((x) => x.rel.passes && x.titleMatchedRatio >= 0.75)
        .sort((a, b) => b.totalScore - a.totalScore);

      for (const match of strictMatches.slice(0, 2)) {
        try {
          const mirrorUrl = match.candidate.result.url;
          const mirrorStream =
            match.candidate.result.platform === 'vk'
              ? await extractVkVideoStream(mirrorUrl, quality, signal)
              : await extractRutubeStream(mirrorUrl, quality, signal);
          return {
            ...mirrorStream,
            title: title || mirrorStream.title,
            thumbnail: thumbnail || mirrorStream.thumbnail,
          };
        } catch {
          // Try next mirror candidate
        }
      }
    }
  }

  if (botBlocked || title) {
    throw new Error(
      `YouTube заблокировал прямое скачивание с сервера (требует вход для проверки «не бот»), а точная копия на VK Видео и Rutube не найдена.${
        title ? ` Попробуйте найти «${title}» через поиск на VK Видео или Rutube.` : ''
      }`,
    );
  }

  throw new Error(
    'YouTube заблокировал прямое скачивание этого ролика с сервера. Попробуйте найти перезалив на VK Видео или Rutube.',
  );
}

export async function extractStreamForUrl(
  url: string,
  quality: VideoQuality,
  signal: AbortSignal,
  jobId?: string,
  options?: { preferHls?: boolean },
): Promise<ExtractedStream> {
  const platform = detectPlatform(url);
  if (platform === 'youtube') {
    return extractYouTubeStream(url, quality, signal, jobId);
  }
  if (platform === 'rutube') {
    return extractRutubeStream(url, quality, signal);
  }
  if (platform === 'vk') {
    return extractVkVideoStream(url, quality, signal, options);
  }
  if (platform === 'anilibria') {
    return extractAnilibriaStream(url, quality, signal);
  }
  if (platform === 'animevost') {
    return extractAnimeVostStream(url, quality, signal);
  }
  if (platform === 'anime365' || extractAnime365Id(url)) {
    return extractAnime365Stream(url, quality, signal);
  }
  if (extractYummyAnimeSlug(url)) {
    return extractYummyAnimeStream(url, quality, signal);
  }
  if (extractShikimoriId(url)) {
    return extractShikimoriStream(url, quality, signal);
  }
  if (platform === 'dailymotion') {
    return extractDailymotionStream(url, quality, signal);
  }
  if (platform === 'peertube' || extractPeerTubeInfo(url)) {
    return extractPeerTubeStream(url, quality, signal);
  }
  if (platform === 'mailru') {
    return extractMailRuStream(url, quality, signal);
  }
  if (platform === 'archive') {
    return extractArchiveOrgStream(url, quality, signal);
  }
  if (isDatavexEmbedUrl(url)) {
    return extractDatavexStreamByUrl(url, quality, signal);
  }
  if (isKinovibeUrl(url)) {
    return extractKinovibeStreamByUrl(url, quality, signal);
  }
  return extractGenericStream(url, quality, signal);
}

async function runDownloadPipeline(
  jobId: string,
  url: string,
  platform: VideoPlatform,
  quality: VideoQuality,
  input: StartDownloadInput,
  signal: AbortSignal,
): Promise<void> {
  const videoId = crypto.randomUUID();
  const fileName = `${videoId}.mp4`;
  const tempFileName = `${videoId}.part.mp4`;
  const tempPath = resolveSafeVideoPath(VIDEOS_DIR, tempFileName);
  const finalPath = resolveSafeVideoPath(VIDEOS_DIR, fileName);

  try {
    updateJob(jobId, {
      status: 'extracting',
      progress: 5,
      statusDetail: 'Извлечение чистого видеопотока',
    });

    let extracted: ExtractedStream;
    try {
      extracted = await extractStreamForUrl(url, quality, signal, jobId);
    } catch (extractErr) {
      const msg = extractErr instanceof Error ? extractErr.message : String(extractErr);
      const { findFreePlayableMirror, isPaywallOrBlockedError } = await import('./freeMirror.ts');
      if (!signal.aborted && isPaywallOrBlockedError(msg)) {
        updateJob(jobId, {
          status: 'extracting',
          progress: 7,
          statusDetail: 'Источник ограничен — ищем бесплатное зеркало без рекламы…',
        });
        const mirror = await findFreePlayableMirror({
          blockedUrl: url,
          title: input.title,
          requestedQuality: quality,
          signal,
          deps: {
            extractStream: (u, q, sig) => extractStreamForUrl(u, q, sig, jobId),
          },
        });
        if (!mirror) throw extractErr;
        extracted = mirror.extracted;
      } else {
        throw extractErr;
      }
    }

    const { usedBytes, remainingBytes } = await getRemainingMediaQuotaBytes(jobId);
    if (remainingBytes < 1024 * 1024) {
      throw new Error(
        `Превышен общий лимит медиатеки ${formatBytes(MAX_TOTAL_MEDIA_BYTES)} (занято ${formatBytes(usedBytes)}). Удалите ненужные видео из медиатеки.`,
      );
    }

    const finalTitle =
      input.title?.trim() && input.title.trim() !== 'Видео'
        ? input.title.trim()
        : extracted.title;
    const finalChannel =
      input.channel?.trim() || extracted.channel || platformLabel(platform);
    const finalThumb =
      input.thumbnail && isSafeHttpUrl(input.thumbnail)
        ? input.thumbnail
        : extracted.thumbnail;

    const currentProgress = jobs.get(jobId)?.job.progress ?? 10;
    const downloadStartProgress = Math.max(currentProgress, extracted.progressStart ?? 10);
    updateJob(jobId, {
      title: finalTitle,
      channel: finalChannel,
      thumbnail: finalThumb,
      status: 'downloading',
      progress: downloadStartProgress,
      statusDetail: 'Загрузка видеофайла',
    });

    try {
      if (extracted.kind === 'hls') {
        await downloadHlsWithFfmpeg(jobId, extracted, tempPath, remainingBytes, signal);
      } else {
        await downloadDirectMp4(jobId, extracted, tempPath, remainingBytes, signal);
      }
    } catch (dlErr) {
      if (dlErr instanceof Error && dlErr.message.includes('превышает лимит')) {
        throw new Error(
          `Превышен общий лимит медиатеки ${formatBytes(MAX_TOTAL_MEDIA_BYTES)} (свободно ${formatBytes(remainingBytes)} из ${formatBytes(MAX_TOTAL_MEDIA_BYTES)}). Удалите ненужные видео из медиатеки или выберите качество ниже.`,
        );
      }
      throw dlErr;
    }

    const stat = await fs.stat(tempPath);
    if (stat.size < 1024) {
      throw new Error('Загруженный файл оказался пустым или повреждённым');
    }

    const postCheckUsed = await getTotalUsedMediaBytes(jobId);
    if (postCheckUsed + stat.size > MAX_TOTAL_MEDIA_BYTES) {
      throw new Error(
        `Превышен общий лимит медиатеки ${formatBytes(MAX_TOTAL_MEDIA_BYTES)} (свободно ${formatBytes(Math.max(0, MAX_TOTAL_MEDIA_BYTES - postCheckUsed))}). Удалите ненужные видео из медиатеки.`,
      );
    }

    await fs.rename(tempPath, finalPath);

    const probedDuration =
      extracted.durationSeconds && extracted.durationSeconds > 0
        ? extracted.durationSeconds
        : await probeDurationSeconds(finalPath);

    const libraryEntry: LibraryVideo = {
      id: videoId,
      title: finalTitle,
      sourceUrl: url,
      platform,
      channel: finalChannel,
      durationSeconds: probedDuration,
      durationLabel: formatDuration(probedDuration),
      fileSizeBytes: stat.size,
      fileName,
      mimeType: 'video/mp4',
      thumbnail: finalThumb,
      quality,
      downloadedAt: new Date().toISOString(),
      watchedSeconds: 0,
    };

    await addLibraryVideo(libraryEntry);

    updateJob(jobId, {
      status: 'completed',
      progress: 100,
      downloadedBytes: stat.size,
      totalBytes: stat.size,
      libraryVideoId: libraryEntry.id,
      statusDetail: 'Готово к просмотру без рекламы',
    });
  } catch (err) {
    await fs.unlink(tempPath).catch(() => {});
    if (signal.aborted) return;
    const message =
      err instanceof Error ? err.message : 'Неизвестная ошибка при скачивании';
    updateJob(jobId, {
      status: 'error',
      errorMessage: message,
      statusDetail: 'Не удалось скачать видео',
    });
  }
}

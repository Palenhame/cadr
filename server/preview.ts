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
import { assertSafeExternalUrl } from './security.ts';
import { fetchAndSmartParsePage } from './smartWebParser.ts';
import { extractStreamForUrl, type ExtractedStream } from './videoDownloader.ts';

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
  createdAt: number;
}

const PREVIEW_TTL_MS = 20 * 60 * 1000;
const MAX_PREVIEW_SESSIONS = 150;
const sessions = new Map<string, PreviewSession>();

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
): string {
  const proxyPrefix = `/api/preview/hls/${encodeURIComponent(token)}?u=`;

  const toProxyUrl = (rawRef: string): string => {
    try {
      const resolved = new URL(rawRef.trim(), baseUrl).toString();
      return `${proxyPrefix}${encodeURIComponent(resolved)}`;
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

  sessions.set(token, {
    token,
    streamUrl: extracted.streamUrl,
    fallbackStreamUrls: activeFallbackUrls,
    kind: extracted.kind,
    referer: extracted.referer,
    variants: Object.keys(sessionVariants).length > 0 ? sessionVariants : undefined,
    createdAt: Date.now(),
  });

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
  };
}

export async function resolvePreviewSession(
  rawUrl: string,
  signal: AbortSignal,
  requestedQuality: VideoQuality = 'best',
  hints?: { title?: string; durationSeconds?: number },
): Promise<PreviewInfo> {
  await assertSafeExternalUrl(rawUrl);
  pruneExpiredSessions();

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
    // Tier 1: Direct ad-free stream at requested quality (defaults to unrestricted 'best' maximum!)
    const extracted = await extractStreamForUrl(targetUrl, requestedQuality, signal);
    await assertSafeExternalUrl(extracted.streamUrl);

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
            extractStream: (u, q, sig) => extractStreamForUrl(u, q, sig),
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

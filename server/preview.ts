import crypto from 'node:crypto';
import type { PreviewInfo } from '../src/shared/types.ts';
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
import { assertSafeExternalUrl } from './security.ts';
import { fetchAndSmartParsePage } from './smartWebParser.ts';
import { extractStreamForUrl } from './videoDownloader.ts';

export interface PreviewSession {
  token: string;
  streamUrl: string;
  kind: 'mp4' | 'hls';
  referer?: string;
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

export async function resolvePreviewSession(
  rawUrl: string,
  signal: AbortSignal,
): Promise<PreviewInfo> {
  await assertSafeExternalUrl(rawUrl);
  pruneExpiredSessions();

  // If the user previewed a Rutube playlist directly, unwrap Episode 1 so playback starts immediately
  let targetUrl = rawUrl;
  let fallbackTitle: string | undefined;
  let fallbackDuration: number | undefined;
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
    // Tier 1: Fast 480p ad-free direct stream (falls back to 720p/best automatically)
    const extracted = await extractStreamForUrl(targetUrl, '480p', signal);
    await assertSafeExternalUrl(extracted.streamUrl);

    const token = crypto.randomBytes(16).toString('hex');
    sessions.set(token, {
      token,
      streamUrl: extracted.streamUrl,
      kind: extracted.kind,
      referer: extracted.referer,
      createdAt: Date.now(),
    });

    return {
      token,
      kind: extracted.kind,
      mediaUrl: `/api/preview/media/${token}`,
      fallbackEmbedUrl: embedUrl,
      title: extracted.title || fallbackTitle || 'Предпросмотр видео',
      channel: extracted.channel,
      platform,
      durationSeconds: extracted.durationSeconds ?? fallbackDuration,
      durationLabel: formatDuration(extracted.durationSeconds ?? fallbackDuration),
      thumbnail: extracted.thumbnail || fallbackThumb,
      sourceUrl: targetUrl,
    };
  } catch (directErr) {
    if (signal.aborted) {
      throw directErr;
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

    if (embedUrl && isSafeHttpUrl(embedUrl)) {
      const token = crypto.randomBytes(16).toString('hex');
      return {
        token,
        kind: 'embed',
        mediaUrl: embedUrl,
        embedUrl,
        fallbackEmbedUrl: embedUrl,
        fallbackReason: cleanErrorMessage(directErr),
        title: fallbackTitle || 'Предпросмотр видео',
        channel: platform,
        platform,
        durationSeconds: fallbackDuration,
        durationLabel: formatDuration(fallbackDuration),
        thumbnail: fallbackThumb,
        sourceUrl: targetUrl,
      };
    }

    throw new Error(cleanErrorMessage(directErr));
  }
}

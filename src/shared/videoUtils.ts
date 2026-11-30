import type {
  EconomyMode,
  SearchScope,
  VideoPlatform,
  VideoQuality,
  VideoSearchResult,
} from './types.ts';
import { analyzeSearchQuery, scoreSearchResult } from './searchRelevance.ts';

export const AVG_TOKENS_WITHOUT_OPTIMIZATION = 1650;
declare const KADR_MEDIA_LIMIT_GIB: number;
const configuredMediaLimitGiB =
  typeof KADR_MEDIA_LIMIT_GIB === 'number'
    ? KADR_MEDIA_LIMIT_GIB
    : Number(globalThis.process?.env.KADR_MEDIA_LIMIT_GIB);
const mediaLimitGiB =
  Number.isFinite(configuredMediaLimitGiB) && configuredMediaLimitGiB > 0 ? configuredMediaLimitGiB : 20;
export const MAX_TOTAL_MEDIA_BYTES = mediaLimitGiB * 1024 * 1024 * 1024;

export function isSafeHttpUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl.trim());
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

export function detectPlatform(rawUrl: string): VideoPlatform {
  try {
    const host = new URL(rawUrl).hostname.toLowerCase().replace(/^www\./, '');
    if (
      host === 'vkvideo.ru' ||
      host.endsWith('.vkvideo.ru') ||
      host === 'vk.com' ||
      host === 'm.vk.com' ||
      host === 'vk.ru'
    ) {
      return 'vk';
    }
    if (host === 'rutube.ru' || host.endsWith('.rutube.ru')) {
      return 'rutube';
    }
    if (
      host === 'youtu.be' ||
      host === 'youtube.com' ||
      host.endsWith('.youtube.com') ||
      host === 'youtube-nocookie.com' ||
      host.endsWith('.youtube-nocookie.com')
    ) {
      return 'youtube';
    }
    if (
      host.includes('anilibria') ||
      host.includes('aniliberty') ||
      host.includes('libria.fun')
    ) {
      return 'anilibria';
    }
    if (host.includes('animevost') || host.includes('animetop.info')) {
      return 'animevost';
    }
    if (host.includes('animego')) {
      return 'animego';
    }
    if (host.includes('smotret-anime') || host.includes('anime365')) {
      return 'anime365';
    }
    if (host.includes('dailymotion.com') || host === 'dai.ly') {
      return 'dailymotion';
    }
    if (host === 'my.mail.ru' || host.endsWith('.my.mail.ru')) {
      return 'mailru';
    }
    if (host === 'archive.org' || host.endsWith('.archive.org')) {
      return 'archive';
    }
    if (
      host.includes('yummy-anime') ||
      host.includes('yummyanime') ||
      host.includes('yani.tv') ||
      host.includes('jut.su') ||
      host.includes('jutsu') ||
      host.includes('shikimori') ||
      host.includes('anidub') ||
      host.includes('amedia') ||
      host.includes('kodik') ||
      host.includes('animestars') ||
      host.includes('sovetromantica') ||
      host.includes('anilist.co')
    ) {
      return 'anime';
    }
    const pathname = new URL(rawUrl).pathname;
    if (
      /\/videos\/watch\/[a-z0-9-]{8,}/i.test(pathname) ||
      ((host.includes('peertube') || host.includes('tube.')) && /^\/w\/[a-z0-9]{8,36}\/?$/i.test(pathname))
    ) {
      return 'peertube';
    }
    return 'web';
  } catch {
    return 'web';
  }
}

export function isAnimePlatform(platform: VideoPlatform): boolean {
  return (
    platform === 'anilibria' ||
    platform === 'animevost' ||
    platform === 'animego' ||
    platform === 'anime365' ||
    platform === 'anime'
  );
}

export function platformLabel(platform: VideoPlatform): string {
  switch (platform) {
    case 'vk':
      return 'VK Видео';
    case 'rutube':
      return 'Rutube';
    case 'youtube':
      return 'YouTube';
    case 'anilibria':
      return 'AniLibria';
    case 'animevost':
      return 'AnimeVost';
    case 'animego':
      return 'AnimeGO';
    case 'anime365':
      return 'Anime365';
    case 'anime':
      return 'Аниме';
    case 'dailymotion':
      return 'Dailymotion';
    case 'peertube':
      return 'PeerTube';
    case 'mailru':
      return 'Mail.ru';
    case 'archive':
      return 'Archive.org';
    default:
      return 'Сеть';
  }
}

export function extractRutubeId(rawUrl: string): string | null {
  try {
    const parsed = new URL(rawUrl);
    const host = parsed.hostname.toLowerCase().replace(/^www\./, '');
    if (host !== 'rutube.ru' && !host.endsWith('.rutube.ru')) {
      return null;
    }
    const match = parsed.pathname.match(
      /\/(?:video|shorts|play\/embed|video\/private)\/([a-f0-9]{32})/i,
    );
    return match ? match[1].toLowerCase() : null;
  } catch {
    return null;
  }
}

export function extractRutubePlaylistId(rawUrl: string): string | null {
  try {
    const parsed = new URL(rawUrl);
    const host = parsed.hostname.toLowerCase().replace(/^www\./, '');
    if (host !== 'rutube.ru' && !host.endsWith('.rutube.ru')) {
      return null;
    }
    const match = parsed.pathname.match(/\/plst\/(\d+)/i);
    return match ? match[1] : null;
  } catch {
    return null;
  }
}

export function extractHostnameLabel(rawUrl: string): string {
  try {
    return new URL(rawUrl).hostname.toLowerCase().replace(/^www\./, '');
  } catch {
    return 'Сеть';
  }
}

export function extractYouTubeId(rawUrl: string): string | null {
  try {
    const parsed = new URL(rawUrl);
    const host = parsed.hostname.toLowerCase().replace(/^www\./, '');
    if (host === 'youtu.be') {
      const m = parsed.pathname.match(/^\/([a-zA-Z0-9_-]{11})(?:\/|$)/);
      return m?.[1] ?? null;
    }
    if (
      host === 'youtube.com' ||
      host.endsWith('.youtube.com') ||
      host === 'youtube-nocookie.com' ||
      host.endsWith('.youtube-nocookie.com')
    ) {
      const vParam = parsed.searchParams.get('v');
      if (vParam && /^[a-zA-Z0-9_-]{11}$/.test(vParam)) {
        return vParam;
      }
      const pathMatch = parsed.pathname.match(
        /^\/(?:shorts|embed|live|v)\/([a-zA-Z0-9_-]{11})(?:\/|$)/i,
      );
      return pathMatch?.[1] ?? null;
    }
    return null;
  } catch {
    return null;
  }
}

export function extractAnilibriaSlug(rawUrl: string): string | null {
  try {
    const parsed = new URL(rawUrl);
    const host = parsed.hostname.toLowerCase().replace(/^www\./, '');
    if (!host.includes('anilibria') && !host.includes('aniliberty')) {
      return null;
    }
    const match = parsed.pathname.match(
      /\/(?:anime\/releases\/release|release|releases)\/([a-z0-9_-]+)/i,
    );
    if (match?.[1]) {
      return match[1].replace(/\.html$/i, '');
    }
    return null;
  } catch {
    return null;
  }
}

export function extractAnimeVostId(rawUrl: string): string | null {
  try {
    const parsed = new URL(rawUrl);
    const host = parsed.hostname.toLowerCase().replace(/^www\./, '');
    if (!host.includes('animevost') && !host.includes('animetop.info')) {
      return null;
    }
    const idParam = parsed.searchParams.get('id');
    if (idParam && /^\d+$/.test(idParam)) return idParam;
    const match = parsed.pathname.match(/\/(?:release|tip\/[^/]+)\/(\d+)/i);
    return match?.[1] ?? null;
  } catch {
    return null;
  }
}

export function extractYummyAnimeSlug(rawUrl: string): string | null {
  try {
    const parsed = new URL(rawUrl);
    const host = parsed.hostname.toLowerCase().replace(/^www\./, '');
    if (!host.includes('yummy-anime') && !host.includes('yummyanime') && !host.includes('yani.tv')) {
      return null;
    }
    const match = parsed.pathname.match(/\/(?:catalog\/item|anime)\/([a-z0-9_-]+)/i);
    return match?.[1] ?? null;
  } catch {
    return null;
  }
}

export function extractShikimoriId(rawUrl: string): string | null {
  try {
    const parsed = new URL(rawUrl);
    const host = parsed.hostname.toLowerCase().replace(/^www\./, '');
    if (!host.includes('shikimori')) return null;
    const match = parsed.pathname.match(/\/animes\/[a-z]?(\d+)/i);
    return match?.[1] ?? null;
  } catch {
    return null;
  }
}

export function extractDailymotionId(rawUrl: string): string | null {
  try {
    const parsed = new URL(rawUrl);
    const host = parsed.hostname.toLowerCase().replace(/^www\./, '');
    if (host === 'dai.ly') {
      const m = parsed.pathname.match(/^\/([a-z0-9]+)/i);
      return m?.[1] ?? null;
    }
    if (!host.includes('dailymotion.com')) return null;
    const match = parsed.pathname.match(/\/(?:video|embed\/video)\/([a-z0-9]+)/i);
    return match?.[1] ?? null;
  } catch {
    return null;
  }
}

export function extractArchiveOrgId(rawUrl: string): string | null {
  try {
    const parsed = new URL(rawUrl);
    const host = parsed.hostname.toLowerCase().replace(/^www\./, '');
    if (host !== 'archive.org' && !host.endsWith('.archive.org')) return null;
    const match = parsed.pathname.match(/\/(?:details|embed)\/([^/?#]+)/i);
    return match?.[1] ?? null;
  } catch {
    return null;
  }
}

export function extractAnime365Id(rawUrl: string): string | null {
  try {
    const parsed = new URL(rawUrl);
    const host = parsed.hostname.toLowerCase().replace(/^www\./, '');
    if (!host.includes('smotret-anime') && !host.includes('anime365')) return null;
    const match = parsed.pathname.match(/-(\d+)(?:\/|$)/) ?? parsed.pathname.match(/\/(?:series|catalog)\/(\d+)/i);
    return match?.[1] ?? null;
  } catch {
    return null;
  }
}

export function extractPeerTubeInfo(rawUrl: string): { origin: string; uuid: string } | null {
  try {
    const parsed = new URL(rawUrl);
    const match =
      parsed.pathname.match(/\/videos\/watch\/([a-z0-9-]{8,64})/i) ??
      parsed.pathname.match(/^\/w\/([a-z0-9]{8,36})\/?$/i);
    if (!match?.[1]) return null;
    return { origin: parsed.origin, uuid: match[1] };
  } catch {
    return null;
  }
}

export interface VkVideoIds {
  oid: string;
  id: string;
}

export function extractVkVideoIds(rawUrl: string): VkVideoIds | null {
  try {
    const parsed = new URL(rawUrl);
    const host = parsed.hostname.toLowerCase().replace(/^www\./, '');
    if (
      host !== 'vkvideo.ru' &&
      !host.endsWith('.vkvideo.ru') &&
      host !== 'vk.com' &&
      host !== 'm.vk.com' &&
      host !== 'vk.ru'
    ) {
      return null;
    }

    const oidParam = parsed.searchParams.get('oid');
    const idParam = parsed.searchParams.get('id');
    if (oidParam && idParam && /^-?\d+$/.test(oidParam) && /^\d+$/.test(idParam)) {
      return { oid: oidParam, id: idParam };
    }

    const zParam = parsed.searchParams.get('z');
    if (zParam) {
      const zMatch = zParam.match(/(?:video|clip)(-?\d+)_(\d+)/i);
      if (zMatch) {
        return { oid: zMatch[1], id: zMatch[2] };
      }
    }

    const pathMatch = parsed.pathname.match(/(?:video|clip)(-?\d+)_(\d+)/i);
    if (pathMatch) {
      return { oid: pathMatch[1], id: pathMatch[2] };
    }

    return null;
  } catch {
    return null;
  }
}

export function isDirectMediaUrl(rawUrl: string): boolean {
  try {
    const pathname = new URL(rawUrl).pathname.toLowerCase();
    return /\.(mp4|webm|m4v|mov|m3u8)(\?|$)/i.test(pathname);
  } catch {
    return false;
  }
}

export function normalizeQuery(query: string): string {
  return query.trim().replace(/\s+/g, ' ').toLowerCase();
}

export function buildSearchCacheKey(
  query: string,
  scope: SearchScope,
  mode: EconomyMode,
): string {
  return `v16:${scope}:${mode}:${normalizeQuery(query)}`;
}

/**
 * Builds an ultra-compact Russian prompt (~45–60 input tokens) to minimize
 * Gemini token spend while prioritizing VK Video, Rutube, AnimeVost, AniLibria, and AnimeGO.
 */
export function buildCompactSearchPrompt(
  query: string,
  scope: SearchScope,
): string {
  const cleanQuery = query.trim().replace(/\s+/g, ' ').slice(0, 180);

  let targetInstruction =
    'Приоритет: vkvideo.ru, vk.com/video, rutube.ru, animevost.org, anilibria.top, animego.org, yummy-anime.ru, dailymotion.com.';
  if (scope === 'vk') {
    targetInstruction = 'Только vkvideo.ru или vk.com/video.';
  } else if (scope === 'rutube') {
    targetInstruction = 'Только rutube.ru/video.';
  } else if (scope === 'anime') {
    targetInstruction =
      'Приоритет: animevost.org, anilibria.top, animego.org, animego.me, yummy-anime.ru, shikimori.one, jut.su.';
  } else if (scope === 'movies') {
    targetInstruction =
      'Фильмы и мультфильмы целиком (не обзоры): vkvideo.ru, rutube.ru, ok.ru/video, dailymotion.com, archive.org.';
  } else if (scope === 'all') {
    targetInstruction =
      'Видеохостинги, фильмы, мультфильмы и аниме (vkvideo.ru, rutube.ru, animevost.org, anilibria.top, animego.org и др.).';
  }

  return [
    `Найди до 10 реальных видео/серий/фильмов по запросу: "${cleanQuery}".`,
    targetInstruction,
    'Формат ответа — строго строки без пояснений: Название | URL | Канал | Длительность',
  ].join('\n');
}

export interface GroundingChunkLike {
  web?: {
    uri?: string;
    title?: string;
  };
}

function stableIdFromUrl(url: string): string {
  let hash = 2166136261;
  for (let i = 0; i < url.length; i += 1) {
    hash ^= url.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return `vid_${(hash >>> 0).toString(16)}`;
}

function cleanTitleField(value: string | undefined): string {
  if (!value) return '';
  return value
    .replace(/^(?:\d+[.)]\s+|[-*•]\s+)/, '')
    .replace(/[*`[\]]/g, '')
    .trim();
}

function cleanMetaField(value: string | undefined): string {
  if (!value) return '';
  return value.replace(/[*`[\]]/g, '').trim();
}

function extractUrlFromText(text: string): string | null {
  const mdLink = text.match(/\((https?:\/\/[^\s)]+)\)/i);
  if (mdLink) return mdLink[1];
  const bare = text.match(/https?:\/\/[^\s|<>)"']+/i);
  return bare ? bare[0].replace(/[.,;]+$/, '') : null;
}

export function isLikelyVideoPage(url: string): boolean {
  if (!isSafeHttpUrl(url)) return false;
  if (isDirectMediaUrl(url)) return true;
  if (extractRutubeId(url)) return true;
  if (extractVkVideoIds(url)) return true;
  if (extractAnilibriaSlug(url)) return true;
  if (extractAnimeVostId(url)) return true;
  if (extractDailymotionId(url)) return true;
  if (extractArchiveOrgId(url)) return true;

  const platform = detectPlatform(url);
  if (
    platform === 'anilibria' ||
    platform === 'animevost' ||
    platform === 'animego' ||
    platform === 'anime'
  ) {
    return true;
  }

  try {
    const parsed = new URL(url);
    const host = parsed.hostname.toLowerCase().replace(/^www\./, '');
    const path = parsed.pathname.toLowerCase();

    if (host.includes('vkvideo.ru') || host === 'vk.com' || host === 'vk.ru') {
      return path.includes('video') || path.includes('clip') || path.includes('playlist');
    }
    if (host.includes('rutube.ru')) {
      return path.includes('/video/') || path.includes('/shorts/') || path.includes('/plst/');
    }
    if (
      host.includes('youtube.com') ||
      host === 'youtu.be' ||
      host.includes('vimeo.com') ||
      host.includes('dailymotion.com') ||
      host.includes('dzen.ru') ||
      host.includes('ok.ru') ||
      host.includes('twitch.tv') ||
      host.includes('kinescope.io') ||
      host.includes('archive.org')
    ) {
      return true;
    }
    return path.includes('video') || path.includes('watch') || path.includes('anime');
  } catch {
    return false;
  }
}

export function platformRankScore(
  platform: VideoPlatform,
  scope: SearchScope,
  url: string,
): number {
  const hasSpecificId =
    Boolean(extractRutubeId(url)) ||
    Boolean(extractVkVideoIds(url)) ||
    Boolean(extractAnilibriaSlug(url)) ||
    Boolean(extractAnimeVostId(url)) ||
    Boolean(extractAnime365Id(url)) ||
    Boolean(extractDailymotionId(url)) ||
    Boolean(extractPeerTubeInfo(url)) ||
    Boolean(extractArchiveOrgId(url)) ||
    isDirectMediaUrl(url);
  const idBonus = hasSpecificId ? 20 : 0;

  if (scope === 'vk') {
    return (platform === 'vk' ? 100 : 10) + idBonus;
  }
  if (scope === 'rutube') {
    return (platform === 'rutube' ? 100 : 10) + idBonus;
  }
  if (scope === 'movies') {
    if (platform === 'vk') return 104 + idBonus;
    if (platform === 'rutube') return 100 + idBonus;
    if (platform === 'mailru') return 94 + idBonus;
    if (platform === 'dailymotion') return 88 + idBonus;
    if (platform === 'peertube') return 86 + idBonus;
    if (platform === 'archive') return 84 + idBonus;
    if (isAnimePlatform(platform)) return 82 + idBonus;
    return 45 + idBonus;
  }
  if (scope === 'anime') {
    if (platform === 'anilibria') return 105 + idBonus;
    if (platform === 'animevost') return 104 + idBonus;
    if (platform === 'anime365') return 103 + idBonus;
    if (platform === 'animego') return 102 + idBonus;
    if (platform === 'anime') return 95 + idBonus;
    return 20 + idBonus;
  }
  if (scope === 'priority') {
    if (platform === 'vk') return 102 + idBonus;
    if (platform === 'rutube') return 100 + idBonus;
    if (platform === 'anilibria') return 97 + idBonus;
    if (platform === 'animevost') return 96 + idBonus;
    if (platform === 'anime365') return 95 + idBonus;
    if (platform === 'animego') return 94 + idBonus;
    if (platform === 'anime') return 90 + idBonus;
    if (platform === 'mailru') return 88 + idBonus;
    if (platform === 'dailymotion' || platform === 'peertube' || platform === 'archive') {
      return 82 + idBonus;
    }
    return 40 + idBonus;
  }
  if (
    platform === 'vk' ||
    platform === 'rutube' ||
    platform === 'anilibria' ||
    platform === 'animevost' ||
    platform === 'anime365' ||
    platform === 'animego' ||
    platform === 'anime' ||
    platform === 'mailru' ||
    platform === 'dailymotion' ||
    platform === 'peertube' ||
    platform === 'archive'
  ) {
    return 75 + idBonus;
  }
  return 60 + idBonus;
}

export function canonicalizeVideoUrl(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl.trim());
    parsed.hash = '';
    const utmKeys: string[] = [];
    parsed.searchParams.forEach((_, key) => {
      if (key.toLowerCase().startsWith('utm_') || key === 'ref') {
        utmKeys.push(key);
      }
    });
    for (const key of utmKeys) {
      parsed.searchParams.delete(key);
    }
    return parsed.toString();
  } catch {
    return rawUrl.trim();
  }
}

/**
 * Interleaves results across platforms in round-robin order (VK -> Rutube -> AniLibria -> AnimeGO -> Anime)
 * so simultaneous multi-site direct search surfaces every active platform near the top.
 */
export function interleaveByPlatform(
  groups: VideoSearchResult[][],
  maxItems = 18,
): VideoSearchResult[] {
  const seen = new Set<string>();
  const out: VideoSearchResult[] = [];
  const queues = groups.map((g) => [...g]);

  let added = true;
  while (added && out.length < maxItems) {
    added = false;
    for (const queue of queues) {
      while (queue.length > 0) {
        const next = queue.shift()!;
        const canonical = canonicalizeVideoUrl(next.url);
        if (seen.has(canonical)) continue;
        seen.add(canonical);
        out.push(next);
        added = true;
        break;
      }
      if (out.length >= maxItems) break;
    }
  }

  return out;
}

/**
 * Parses compact pipe-delimited model output and merges Google Search grounding chunks,
 * then deduplicates and ranks VK Video, Rutube, AniLibria, and AnimeGO first.
 */
export function mergeAndRankVideoResults(
  rawText: string,
  groundingChunks: GroundingChunkLike[] = [],
  scope: SearchScope = 'priority',
  query?: string,
): VideoSearchResult[] {
  const byUrl = new Map<string, VideoSearchResult>();

  const upsert = (candidate: Omit<VideoSearchResult, 'id' | 'downloadableHint'>) => {
    if (!isSafeHttpUrl(candidate.url)) return;
    const canonical = canonicalizeVideoUrl(candidate.url);
    const platform = detectPlatform(canonical);

    if (scope === 'vk' && platform !== 'vk') return;
    if (scope === 'rutube' && platform !== 'rutube') return;
    if (scope === 'anime' && !isAnimePlatform(platform)) return;

    const existing = byUrl.get(canonical);
    const downloadableHint: VideoSearchResult['downloadableHint'] = isDirectMediaUrl(canonical)
      ? 'direct'
      : platform === 'rutube' ||
          platform === 'vk' ||
          platform === 'anilibria' ||
          platform === 'animevost' ||
          platform === 'anime' ||
          platform === 'dailymotion' ||
          platform === 'archive'
        ? 'extractor'
        : 'web';

    if (!existing) {
      byUrl.set(canonical, {
        ...candidate,
        id: stableIdFromUrl(canonical),
        url: canonical,
        platform,
        title: candidate.title || 'Видео без названия',
        channel: candidate.channel || platformLabel(platform),
        duration: candidate.duration || '—',
        downloadableHint,
      });
    } else {
      if (existing.title === 'Видео без названия' && candidate.title) {
        existing.title = candidate.title;
      }
      if (
        (existing.duration === '—' || !existing.duration) &&
        candidate.duration &&
        candidate.duration !== '—'
      ) {
        existing.duration = candidate.duration;
      }
      if (
        (existing.channel === platformLabel(platform) || !existing.channel) &&
        candidate.channel
      ) {
        existing.channel = candidate.channel;
      }
    }
  };

  // 1. Parse compact pipe-delimited lines from model output
  const lines = (rawText || '').split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;

    if (line.includes('|')) {
      const parts = line.split('|').map((p) => p.trim());
      const urlPartIndex = parts.findIndex((p) => Boolean(extractUrlFromText(p)));
      if (urlPartIndex !== -1) {
        const extractedUrl = extractUrlFromText(parts[urlPartIndex]);
        if (extractedUrl) {
          const title = cleanTitleField(parts[urlPartIndex === 0 ? 1 : 0]);
          const channel = cleanMetaField(parts[urlPartIndex + 1]);
          const duration = cleanMetaField(parts[urlPartIndex + 2]);
          upsert({
            title: title || 'Видео',
            url: extractedUrl,
            platform: detectPlatform(extractedUrl),
            channel: channel || platformLabel(detectPlatform(extractedUrl)),
            duration: /^\d{1,2}:\d{2}(:\d{2})?$/.test(duration) ? duration : '—',
          });
          continue;
        }
      }
    }

    // Fallback: line with a bare or markdown URL
    const fallbackUrl = extractUrlFromText(line);
    if (fallbackUrl && isLikelyVideoPage(fallbackUrl)) {
      const strippedTitle = cleanTitleField(
        line
          .replace(fallbackUrl, '')
          .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
          .replace(/[|—–-]+$/g, ''),
      );
      upsert({
        title: strippedTitle || 'Видео',
        url: fallbackUrl,
        platform: detectPlatform(fallbackUrl),
        channel: platformLabel(detectPlatform(fallbackUrl)),
        duration: '—',
      });
    }
  }

  // 2. Merge grounding chunks from Google Search
  for (const chunk of groundingChunks) {
    const uri = chunk.web?.uri;
    const title = chunk.web?.title?.trim();
    if (!uri || !isSafeHttpUrl(uri)) continue;
    const host = new URL(uri).hostname.toLowerCase();
    if (host.includes('vertexaisearch.cloud.google.com')) continue;
    if (!isLikelyVideoPage(uri)) continue;

    upsert({
      title: title || 'Видео из поиска',
      url: uri,
      platform: detectPlatform(uri),
      channel: platformLabel(detectPlatform(uri)),
      duration: '—',
    });
  }

  const candidates = Array.from(byUrl.values());
  const analyzed = query?.trim() ? analyzeSearchQuery(query) : null;

  if (analyzed && analyzed.coreTerms.length > 0) {
    const scored = candidates.map((item) => ({
      item,
      rel: scoreSearchResult(item, analyzed),
    }));
    const passing = scored.filter((entry) => entry.rel.passes);
    const pool = passing.length > 0 ? passing : scored;

    return pool
      .sort((a, b) => {
        const scoreDiff =
          b.rel.score * 2 +
          platformRankScore(b.item.platform, scope, b.item.url) * 0.25 -
          (a.rel.score * 2 +
            platformRankScore(a.item.platform, scope, a.item.url) * 0.25);
        return scoreDiff;
      })
      .map((entry) => entry.item)
      .slice(0, 15);
  }

  return candidates
    .sort(
      (a, b) =>
        platformRankScore(b.platform, scope, b.url) -
        platformRankScore(a.platform, scope, a.url),
    )
    .slice(0, 15);
}

export function formatDuration(totalSeconds: number | undefined): string {
  if (!totalSeconds || !Number.isFinite(totalSeconds) || totalSeconds <= 0) {
    return '—';
  }
  const rounded = Math.floor(totalSeconds);
  const hours = Math.floor(rounded / 3600);
  const minutes = Math.floor((rounded % 3600) / 60);
  const seconds = rounded % 60;
  const pad = (n: number) => String(n).padStart(2, '0');
  if (hours > 0) {
    return `${hours}:${pad(minutes)}:${pad(seconds)}`;
  }
  return `${minutes}:${pad(seconds)}`;
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 Б';
  if (bytes < 1024) return `${bytes} Б`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(1)} КБ`;
  const mb = kb / 1024;
  if (mb < 1024) return `${mb.toFixed(1)} МБ`;
  return `${(mb / 1024).toFixed(2)} ГБ`;
}

export function formatSpeed(bytesPerSec: number | undefined): string {
  if (!bytesPerSec || !Number.isFinite(bytesPerSec) || bytesPerSec <= 0) return '';
  if (bytesPerSec < 1024) return `${Math.round(bytesPerSec)} Б/с`;
  const kb = bytesPerSec / 1024;
  if (kb < 1024) return `${kb.toFixed(0)} КБ/с`;
  const mb = kb / 1024;
  return `${mb.toFixed(1)} МБ/с`;
}

export function formatEta(seconds: number | undefined): string {
  if (!seconds || !Number.isFinite(seconds) || seconds <= 0) return '';
  const rounded = Math.ceil(seconds);
  if (rounded < 60) return `~${rounded} сек`;
  const mins = Math.floor(rounded / 60);
  const secs = rounded % 60;
  if (mins < 60) {
    return secs > 0 ? `~${mins} мин ${secs} сек` : `~${mins} мин`;
  }
  const hrs = Math.floor(mins / 60);
  const remMins = mins % 60;
  return `~${hrs} ч ${remMins} мин`;
}

/**
 * Parses human duration labels like "24:00", "~24:00", or "2:37:04" into seconds.
 */
export function parseDurationLabelToSeconds(
  durationLabel: string | undefined,
): number | undefined {
  if (!durationLabel) return undefined;
  const cleaned = durationLabel.trim().replace(/^~\s*/, '');
  const parts = cleaned.split(':');
  if (parts.length !== 2 && parts.length !== 3) return undefined;
  if (!parts.every((p) => /^\d+$/.test(p))) return undefined;
  const nums = parts.map(Number);
  if (nums.length === 2) {
    const total = nums[0] * 60 + nums[1];
    return total > 0 ? total : undefined;
  }
  const total = nums[0] * 3600 + nums[1] * 60 + nums[2];
  return total > 0 ? total : undefined;
}

/**
 * Estimates final MP4 size in bytes from duration and selected quality.
 * Calibrated against typical VK/Rutube/AniLibria H.264 + AAC streams:
 *  - 480p: ~1.3 Mbps (~9.7 MB/min)
 *  - 720p: ~2.7 Mbps (~19.9 MB/min)
 *  - best (1080p): ~5.0 Mbps (~36.3 MB/min)
 */
export function estimateVideoSizeBytes(
  durationSeconds: number | undefined,
  quality: VideoQuality,
): number | undefined {
  if (!durationSeconds || !Number.isFinite(durationSeconds) || durationSeconds <= 0) {
    return undefined;
  }
  const bytesPerSec =
    quality === '480p'
      ? 165 * 1024
      : quality === '720p'
        ? 340 * 1024
        : 620 * 1024;
  return Math.round(durationSeconds * bytesPerSec);
}

export function formatEstimatedSize(
  durationSeconds: number | undefined,
  durationLabel: string | undefined,
  quality: VideoQuality,
): string {
  const seconds =
    durationSeconds && Number.isFinite(durationSeconds) && durationSeconds > 0
      ? durationSeconds
      : parseDurationLabelToSeconds(durationLabel);
  const bytes = estimateVideoSizeBytes(seconds, quality);
  if (!bytes) return '';
  if (bytes >= 1024 * 1024 * 1024) {
    return `~${(bytes / (1024 * 1024 * 1024)).toFixed(2)} ГБ`;
  }
  const mb = bytes / (1024 * 1024);
  if (mb >= 10) {
    return `~${Math.round(mb)} МБ`;
  }
  return `~${Math.max(0.5, Number(mb.toFixed(1)))} МБ`;
}

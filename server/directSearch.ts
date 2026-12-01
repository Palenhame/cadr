import type { SearchScope, VideoSearchResult } from '../src/shared/types.ts';
import { formatDuration, isSafeHttpUrl } from '../src/shared/videoUtils.ts';
import {
  analyzeSearchQuery,
  rankAndBalanceDirectResults,
  type ScoredCandidate,
} from '../src/shared/searchRelevance.ts';
import { safeFetch } from './security.ts';

function stripHtmlTags(raw: string): string {
  return raw
    .replace(/<[^>]+>/g, ' ')
    .replace(/&#x([0-9a-f]+);/gi, (_, hex: string) => {
      const cp = Number.parseInt(hex, 16);
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff
        ? String.fromCodePoint(cp)
        : '';
    })
    .replace(/&#(\d+);/g, (_, dec: string) => {
      const cp = Number.parseInt(dec, 10);
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff
        ? String.fromCodePoint(cp)
        : '';
    })
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&nbsp;/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function parseClockDurationToSeconds(clock: string): number | undefined {
  const parts = clock.trim().split(':').map(Number);
  if (parts.some((n) => !Number.isFinite(n) || n < 0)) return undefined;
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  return undefined;
}

type VkRowLike = unknown[] | Record<string, unknown>;

function readVkField(row: VkRowLike, index: number): unknown {
  if (Array.isArray(row)) {
    return row[index];
  }
  return row[String(index)];
}

async function fetchVkVideoOnce(
  query: string,
  limit: number,
  extraParams: { longer?: number; hd?: boolean; offset?: number } = {},
): Promise<ScoredCandidate[]> {
  const params: Record<string, string> = {
    al: '1',
    q: query,
    section: 'search',
  };
  if (extraParams.longer && extraParams.longer > 0) {
    params.longer = String(extraParams.longer);
  }
  if (extraParams.hd) {
    params.hd = '1';
  }
  if (extraParams.offset && extraParams.offset > 0) {
    params.offset = String(extraParams.offset);
  }
  const body = new URLSearchParams(params).toString();

  const { response } = await safeFetch('https://vk.com/al_video.php?act=search_video', {
    method: 'POST',
    timeoutMs: 8000,
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      'X-Requested-With': 'XMLHttpRequest',
      'Accept-Language': 'ru-RU,ru;q=0.9',
    },
    body,
  });

  if (!response.ok) return [];

  const buffer = await response.arrayBuffer();
  const contentType = (response.headers.get('content-type') || '').toLowerCase();
  const encoding = contentType.includes('1251') ? 'windows-1251' : 'utf-8';
  const decoded = new TextDecoder(encoding).decode(buffer);

  const json = JSON.parse(decoded) as {
    payload?: [number, [number, string, { list?: VkRowLike[] | Record<string, VkRowLike> }]];
  };
  const rawList = json?.payload?.[1]?.[2]?.list;
  const rows: VkRowLike[] = Array.isArray(rawList)
    ? rawList
    : rawList && typeof rawList === 'object'
      ? Object.values(rawList)
      : [];

  if (rows.length === 0) return [];

  const results: ScoredCandidate[] = [];
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    const rawOid = readVkField(row, 0);
    const rawVid = readVkField(row, 1);
    const oid = typeof rawOid === 'number' ? rawOid : Number(rawOid);
    const vid = typeof rawVid === 'number' ? rawVid : Number(rawVid);

    if (!Number.isFinite(oid) || !Number.isFinite(vid) || vid <= 0) continue;

    const thumbVal = readVkField(row, 2);
    const thumb = typeof thumbVal === 'string' ? thumbVal : undefined;
    const rawTitleVal = readVkField(row, 3);
    const rawTitle = typeof rawTitleVal === 'string' ? rawTitleVal : '';
    const durationVal = readVkField(row, 5);
    const durationStr = typeof durationVal === 'string' ? durationVal : '—';
    const validDuration = /^\d{1,2}:\d{2}(:\d{2})?$/.test(durationStr) ? durationStr : '—';
    const durationSeconds =
      validDuration !== '—' ? parseClockDurationToSeconds(validDuration) : undefined;
    const ownerVal = readVkField(row, 8);
    const ownerHtml = typeof ownerVal === 'string' ? ownerVal : '';

    const title = stripHtmlTags(rawTitle) || 'Видео на VK Видео';
    const channel = stripHtmlTags(ownerHtml) || 'VK Видео';

    results.push({
      result: {
        id: `vk_${oid}_${vid}`,
        title,
        url: `https://vkvideo.ru/video${oid}_${vid}`,
        platform: 'vk',
        channel,
        duration: validDuration,
        durationSeconds,
        thumbnail: thumb && isSafeHttpUrl(thumb) ? thumb : undefined,
        downloadableHint: 'extractor',
      },
    });

    if (results.length >= limit) break;
  }

  return results;
}

/**
 * Direct VK Video search via public VK AJAX endpoint (0 LLM tokens).
 * Queries multiple variants in parallel — including HD long-form (longer=1800) for full movies & cartoons —
 * so real full-length movies, cartoons, episodes, and compilations dominate over short clips/letsplays.
 */
export async function searchVkVideoDirect(
  videoQuery: string,
  catalogQuery: string,
  options: {
    limit?: number;
    offset?: number;
    includeEpisodeVariant?: boolean;
    includeMovieVariant?: boolean;
    includeLongHdVariant?: boolean;
    rawQuery?: string;
    includeAllEpisodesVariant?: boolean;
  } = {},
): Promise<ScoredCandidate[]> {
  const limit = options.limit ?? 22;
  const baseOffset = options.offset && options.offset > 0 ? options.offset : undefined;
  const requests: Array<{ q: string; extra?: { longer?: number; hd?: boolean; offset?: number } }> =
    [{ q: videoQuery, extra: baseOffset ? { offset: baseOffset } : undefined }];
  const seenQ = new Set<string>([`${videoQuery.toLowerCase()}|0|0|${baseOffset ?? 0}`]);
  const addQ = (q: string, extra?: { longer?: number; hd?: boolean; offset?: number }) => {
    const clean = q.trim();
    if (!clean) return;
    const mergedExtra = baseOffset ? { ...extra, offset: extra?.offset ?? baseOffset } : extra;
    const key = `${clean.toLowerCase()}|${mergedExtra?.longer ?? 0}|${mergedExtra?.hd ? 1 : 0}|${mergedExtra?.offset ?? 0}`;
    if (seenQ.has(key)) return;
    seenQ.add(key);
    requests.push({ q: clean, extra: mergedExtra });
  };

  if (catalogQuery && catalogQuery.toLowerCase() !== videoQuery.toLowerCase()) {
    addQ(catalogQuery);
  }
  if (options.rawQuery && options.rawQuery.trim()) {
    addQ(options.rawQuery.trim());
  }
  if (options.includeAllEpisodesVariant && catalogQuery) {
    addQ(`${videoQuery} все серии`);
    addQ(catalogQuery, { longer: 1800, hd: true });
  }
  if (options.includeEpisodeVariant && catalogQuery && !/сери/i.test(videoQuery)) {
    addQ(`${videoQuery} 1 серия`);
  }
  if (options.includeLongHdVariant && catalogQuery) {
    addQ(catalogQuery, { longer: 1800, hd: true });
  }
  if (options.includeMovieVariant && catalogQuery && !/(?:фильм|мультфильм)/i.test(catalogQuery)) {
    addQ(`${catalogQuery} фильм`, { longer: 1800, hd: true });
  }

  const settled = await Promise.allSettled(
    requests.map((req) => fetchVkVideoOnce(req.q, limit, req.extra)),
  );

  const merged: ScoredCandidate[] = [];
  for (const outcome of settled) {
    if (outcome.status === 'fulfilled') {
      merged.push(...outcome.value);
    }
  }
  return merged;
}

const RUTUBE_PAYWALL_CHANNEL_RE =
  /^(?:start|premier|viju|иви|ivi|amediateka|амедиатека|wink|kion|more\.?tv|okko|кинопоиск|rutube\s*[×x]\s*start)$/i;

export function isRutubePaywallChannel(channel?: string): boolean {
  if (!channel) return false;
  const clean = channel.trim();
  if (!clean) return false;
  return (
    RUTUBE_PAYWALL_CHANNEL_RE.test(clean) ||
    /(?:^|\s|[×x|·-])(?:rutube\s*[×x]\s*start|подписка\s+premier|библиотека\s+start)(?=$|\s|[|·-])/i.test(
      clean,
    )
  );
}

const rutubePlayableCache = new Map<string, { playable: boolean; expiresAt: number }>();
const RUTUBE_PLAYABLE_TTL_MS = 10 * 60 * 1000;

/**
 * Verifies against Rutube's live /api/play/options/{id}/ endpoint whether a video
 * actually provides a free playable m3u8 stream (rejecting RUTUBE×START / PREMIER paywalls
 * and copyright/VPN geo-blocks with detail.type = 'blocking_rule' or 'common_subscription').
 */
export async function checkRutubeVideoPlayable(videoId: string): Promise<boolean> {
  const cleanId = videoId.trim();
  if (!cleanId) return false;
  const now = Date.now();
  const cached = rutubePlayableCache.get(`v:${cleanId}`);
  if (cached && cached.expiresAt > now) {
    return cached.playable;
  }

  try {
    const { response } = await safeFetch(
      `https://rutube.ru/api/play/options/${encodeURIComponent(cleanId)}/?format=json&no_404=true&referer=https://rutube.ru`,
      { timeoutMs: 2400 },
    );
    if (!response.ok) {
      if (response.status === 403 || response.status === 404 || response.status === 410) {
        rutubePlayableCache.set(`v:${cleanId}`, { playable: false, expiresAt: now + RUTUBE_PLAYABLE_TTL_MS });
        return false;
      }
      return true;
    }
    const data = (await response.json()) as {
      acl_access?: { allowed?: boolean };
      video_balancer?: { m3u8?: string };
      detail?: { type?: string; name?: string; product_codes?: unknown[] } | string;
    };

    if (data.acl_access && data.acl_access.allowed === false) {
      rutubePlayableCache.set(`v:${cleanId}`, { playable: false, expiresAt: now + RUTUBE_PLAYABLE_TTL_MS });
      return false;
    }

    const detailObj =
      data.detail && typeof data.detail === 'object'
        ? (data.detail as { type?: string; name?: string; product_codes?: unknown[] })
        : undefined;
    const detailType = (detailObj?.type || '').toLowerCase();
    const detailName = (detailObj?.name || '').toLowerCase();
    const hasBlockedDetail = Boolean(
      detailObj &&
        (/(?:subscription|blocking_rule|block|geo|country|copyright|ban|deleted|not_found|restrict|paid)/i.test(
          `${detailType} ${detailName}`,
        ) ||
          (Array.isArray(detailObj.product_codes) && detailObj.product_codes.length > 0)),
    );

    const hasStream = Boolean(data.video_balancer?.m3u8 && isSafeHttpUrl(data.video_balancer.m3u8));
    const playable = hasStream && !hasBlockedDetail;
    rutubePlayableCache.set(`v:${cleanId}`, { playable, expiresAt: now + RUTUBE_PLAYABLE_TTL_MS });
    return playable;
  } catch {
    // Transient network timeout: don't spuriously drop an otherwise clean video
    return true;
  }
}

/**
 * Checks the first episode of a Rutube playlist to confirm the playlist is actually playable
 * (and not copyright/VPN-blocked or locked behind START/PREMIER subscription).
 */
export async function checkRutubePlaylistPlayable(playlistId: string): Promise<boolean> {
  const cleanId = playlistId.trim();
  if (!cleanId) return false;
  const now = Date.now();
  const cached = rutubePlayableCache.get(`p:${cleanId}`);
  if (cached && cached.expiresAt > now) {
    return cached.playable;
  }

  try {
    const { response } = await safeFetch(
      `https://rutube.ru/api/playlist/custom/${encodeURIComponent(cleanId)}/videos/?format=json&page=1`,
      { timeoutMs: 2800 },
    );
    if (!response.ok) {
      if (response.status === 404 || response.status === 403) {
        rutubePlayableCache.set(`p:${cleanId}`, { playable: false, expiresAt: now + RUTUBE_PLAYABLE_TTL_MS });
        return false;
      }
      return true;
    }
    const payload = (await response.json()) as {
      results?: Array<{
        id?: string;
        is_paid?: boolean;
        is_deleted?: boolean;
        is_hidden?: boolean;
        author?: { name?: string };
      }>;
    };
    const first = payload.results?.[0];
    if (!first?.id) {
      rutubePlayableCache.set(`p:${cleanId}`, { playable: false, expiresAt: now + RUTUBE_PLAYABLE_TTL_MS });
      return false;
    }
    if (first.is_paid || first.is_deleted || first.is_hidden || isRutubePaywallChannel(first.author?.name)) {
      rutubePlayableCache.set(`p:${cleanId}`, { playable: false, expiresAt: now + RUTUBE_PLAYABLE_TTL_MS });
      return false;
    }
    const playable = await checkRutubeVideoPlayable(first.id);
    rutubePlayableCache.set(`p:${cleanId}`, { playable, expiresAt: now + RUTUBE_PLAYABLE_TTL_MS });
    return playable;
  } catch {
    return true;
  }
}

async function fetchRutubeOnce(
  query: string,
  limit: number,
): Promise<ScoredCandidate[]> {
  const apiUrl = `https://rutube.ru/api/search/video/?query=${encodeURIComponent(query)}&page_size=${limit}&format=json`;
  const { response } = await safeFetch(apiUrl, { timeoutMs: 8000 });
  if (!response.ok) return [];

  const payload = (await response.json()) as {
    results?: Array<{
      id?: string;
      title?: string;
      video_url?: string;
      thumbnail_url?: string;
      duration?: number;
      author?: { name?: string };
      publication_ts?: string;
      is_paid?: boolean;
      is_hidden?: boolean;
      is_deleted?: boolean;
    }>;
  };

  return (payload.results ?? [])
    .filter(
      (item) =>
        Boolean(item.id || item.video_url) &&
        !item.is_paid &&
        !item.is_hidden &&
        !item.is_deleted &&
        !isRutubePaywallChannel(item.author?.name),
    )
    .slice(0, limit)
    .map((item) => {
      const url =
        item.video_url && isSafeHttpUrl(item.video_url)
          ? item.video_url
          : `https://rutube.ru/video/${item.id}/`;
      const durationSeconds =
        typeof item.duration === 'number' && item.duration > 0
          ? item.duration
          : undefined;
      return {
        result: {
          id: `rt_${item.id || Math.random().toString(36).slice(2)}`,
          title: item.title?.trim() || 'Видео на Rutube',
          url,
          platform: 'rutube' as const,
          channel: item.author?.name?.trim() || 'Rutube',
          duration: formatDuration(durationSeconds),
          durationSeconds,
          thumbnail:
            item.thumbnail_url && isSafeHttpUrl(item.thumbnail_url)
              ? item.thumbnail_url
              : undefined,
          publishedAt: item.publication_ts,
          downloadableHint: 'extractor' as const,
        },
      };
    });
}

/**
 * Direct Rutube public search API (0 LLM tokens).
 */
export interface RutubeDirectSearchOptions {
  includeMovieVariant?: boolean;
  includeAllEpisodesVariant?: boolean;
  includeEpisodeVariant?: boolean;
}

export async function searchRutubeDirect(
  videoQuery: string,
  catalogQuery: string,
  limit = 24,
  rawQuery?: string,
  includeMovieOrOptions: boolean | RutubeDirectSearchOptions = false,
): Promise<ScoredCandidate[]> {
  const opts: RutubeDirectSearchOptions =
    typeof includeMovieOrOptions === 'boolean'
      ? { includeMovieVariant: includeMovieOrOptions }
      : includeMovieOrOptions;

  const querySet = new Set<string>([videoQuery]);
  if (catalogQuery && catalogQuery !== videoQuery) {
    querySet.add(catalogQuery);
  }
  if (rawQuery && rawQuery.trim() && rawQuery.trim() !== videoQuery) {
    querySet.add(rawQuery.trim());
  }
  if (opts.includeAllEpisodesVariant && catalogQuery && !/все\s+сери/i.test(videoQuery)) {
    querySet.add(`${videoQuery} все серии`);
  }
  if (opts.includeEpisodeVariant && catalogQuery && !/сери/i.test(videoQuery)) {
    querySet.add(`${videoQuery} 1 серия`);
  }
  if (opts.includeMovieVariant && catalogQuery && !/(?:фильм|мультфильм|сери)/i.test(catalogQuery)) {
    querySet.add(`${catalogQuery} фильм`);
  }

  const settled = await Promise.allSettled(
    Array.from(querySet).map((q) => fetchRutubeOnce(q, limit)),
  );

  const merged: ScoredCandidate[] = [];
  for (const outcome of settled) {
    if (outcome.status === 'fulfilled') {
      merged.push(...outcome.value);
    }
  }

  // Verify top unique Rutube hits in parallel so geo-blocked / START / PREMIER paywalled videos are dropped immediately
  const idsToCheck: string[] = [];
  const seenIds = new Set<string>();
  for (const cand of merged) {
    const m = cand.result.url.match(/\/video\/([a-f0-9]{16,32})/i);
    if (m?.[1] && !seenIds.has(m[1])) {
      seenIds.add(m[1]);
      idsToCheck.push(m[1]);
      if (idsToCheck.length >= 10) break;
    }
  }
  if (idsToCheck.length > 0) {
    const blockedIds = new Set<string>();
    await Promise.all(
      idsToCheck.map(async (vid) => {
        const ok = await checkRutubeVideoPlayable(vid);
        if (!ok) blockedIds.add(vid);
      }),
    );
    if (blockedIds.size > 0) {
      return merged.filter((cand) => {
        const m = cand.result.url.match(/\/video\/([a-f0-9]{16,32})/i);
        return !(m?.[1] && blockedIds.has(m[1]));
      });
    }
  }

  return merged;
}

/**
 * Direct AnimeVost public REST API (0 LLM tokens).
 * Exposes full Russian anime episode playlists with direct ad-free 720p/480p MP4 streams.
 */
export async function searchAnimeVostDirect(
  catalogQuery: string,
  limit = 10,
): Promise<ScoredCandidate[]> {
  try {
    const { response } = await safeFetch('https://api.animetop.info/v1/search', {
      method: 'POST',
      timeoutMs: 7500,
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ name: catalogQuery }).toString(),
    });
    if (!response.ok) return [];

    const payload = (await response.json()) as {
      data?: Array<{
        id?: number;
        title?: string;
        year?: string;
        type?: string;
        series?: string;
        urlImagePreview?: string;
      }>;
    };

    const list = payload?.data;
    if (!Array.isArray(list)) return [];

    return list
      .filter((item) => Boolean(item.id && item.title))
      .slice(0, limit)
      .map((item) => {
        const fullTitle = item.title!.trim();
        const ruTitle = fullTitle.split('/')[0].replace(/\[[^\]]+\]/g, '').trim() || fullTitle;
        const altPart = fullTitle.includes('/') ? fullTitle.split('/').slice(1).join(' ') : '';

        // Count episodes from AnimeVost's single-quoted series map
        const epMatches = item.series ? item.series.match(/:\s*'\d+'/g) : null;
        const episodesCount = epMatches ? epMatches.length : undefined;

        const metaParts = [
          item.type?.trim(),
          item.year?.trim(),
          episodesCount ? `${episodesCount} сер.` : undefined,
        ].filter(Boolean);

        const isMovie = /полнометраж|фильм/i.test(item.type || '');
        const approxDurationSec = isMovie ? 5400 : 1440;

        return {
          result: {
            id: `av_${item.id}`,
            title: ruTitle,
            url: `https://animevost.org/release/${item.id}`,
            platform: 'animevost' as const,
            channel: metaParts.length > 0 ? metaParts.join(' · ') : 'AnimeVost',
            duration: isMovie ? '~1:30:00' : '~24:00',
            durationSeconds: approxDurationSec,
            thumbnail:
              item.urlImagePreview && isSafeHttpUrl(item.urlImagePreview)
                ? item.urlImagePreview
                : undefined,
            episodesCount,
            hasEpisodes: Boolean(episodesCount && episodesCount > 1),
            downloadableHint: 'extractor' as const,
          },
          extraText: altPart || fullTitle,
        };
      });
  } catch {
    return [];
  }
}

/**
 * Direct AniLibria / AniLiberty public v1 REST API (0 LLM tokens).
 * Exposes full episode lists with exact durations and direct ad-free HLS streams.
 */
export async function searchAnilibriaDirect(
  catalogQuery: string,
  limit = 10,
): Promise<ScoredCandidate[]> {
  const hosts = ['https://anilibria.top', 'https://aniliberty.top'];

  for (const base of hosts) {
    try {
      const { response } = await safeFetch(
        `${base}/api/v1/app/search/releases?query=${encodeURIComponent(catalogQuery)}`,
        { timeoutMs: 7000 },
      );
      if (!response.ok) continue;

      const releases = (await response.json()) as Array<{
        id?: number;
        alias?: string;
        year?: number;
        type?: { description?: string };
        episodes_total?: number | null;
        average_duration_of_episode?: number | null;
        name?: { main?: string; english?: string; alternative?: string | null };
        poster?: {
          src?: string;
          preview?: string;
          optimized?: { src?: string; preview?: string };
        };
      }>;

      if (!Array.isArray(releases)) continue;

      return releases
        .filter((r) => Boolean(r.alias || r.id))
        .slice(0, limit)
        .map((r) => {
          const slug = r.alias || String(r.id);
          const title = r.name?.main?.trim() || r.name?.english?.trim() || 'Аниме AniLibria';
          const posterRel =
            r.poster?.preview ||
            r.poster?.src ||
            r.poster?.optimized?.preview ||
            r.poster?.optimized?.src;
          const thumbnail = posterRel
            ? posterRel.startsWith('http')
              ? posterRel
              : `${base}${posterRel}`
            : undefined;
          const episodesCount =
            typeof r.episodes_total === 'number' && r.episodes_total > 0
              ? r.episodes_total
              : undefined;
          const metaParts = [
            r.type?.description,
            r.year ? String(r.year) : undefined,
            episodesCount ? `${episodesCount} сер.` : undefined,
          ].filter(Boolean);
          const durationSeconds =
            typeof r.average_duration_of_episode === 'number' &&
            r.average_duration_of_episode > 0
              ? r.average_duration_of_episode * 60
              : 1440;

          const extraText = [r.name?.english, r.name?.alternative]
            .filter((s): s is string => typeof s === 'string' && s.trim().length > 0)
            .join(' ');

          return {
            result: {
              id: `al_${r.id ?? slug}`,
              title,
              url: `${base}/anime/releases/release/${slug}`,
              platform: 'anilibria' as const,
              channel: metaParts.length > 0 ? metaParts.join(' · ') : 'AniLibria',
              duration: formatDuration(durationSeconds),
              durationSeconds,
              thumbnail: thumbnail && isSafeHttpUrl(thumbnail) ? thumbnail : undefined,
              episodesCount,
              hasEpisodes: true,
              downloadableHint: 'extractor' as const,
            },
            extraText: extraText || undefined,
          };
        });
    } catch {
      // Try fallback mirror
    }
  }

  return [];
}

/**
 * Direct YummyAnime public catalog API (0 LLM tokens).
 * Enriches top hits with real episode counts & per-episode duration from /anime/{id}.
 */
export async function searchYummyAnimeDirect(
  catalogQuery: string,
  limit = 8,
): Promise<ScoredCandidate[]> {
  try {
    const { response } = await safeFetch(
      `https://api.yani.tv/search?q=${encodeURIComponent(catalogQuery)}&limit=${limit}`,
      { timeoutMs: 6500 },
    );
    if (!response.ok) return [];

    const payload = (await response.json()) as {
      response?: Array<{
        anime_id?: number;
        title?: string;
        anime_url?: string;
        year?: number;
        anime_status?: { value?: number; title?: string; alias?: string };
        type?: { shortname?: string; alias?: string };
        other_titles?: string[];
        poster?: { big?: string; fullsize?: string; medium?: string };
      }>;
    };

    const isYummyAnnouncement = (status?: { value?: number; title?: string; alias?: string }): boolean => {
      if (!status) return false;
      const alias = (status.alias || '').toLowerCase();
      const title = (status.title || '').toLowerCase();
      return status.value === 2 || alias === 'announcement' || alias === 'anons' || title.includes('анонс');
    };

    const currentYear = new Date().getFullYear();

    // Immediately drop announced/unreleased entries (e.g., 2027 Part 2 with status "анонс")
    const items = (payload?.response ?? [])
      .filter((item) => Boolean(item.anime_url && item.title) && !isYummyAnnouncement(item.anime_status))
      .slice(0, limit);

    // Enrich top 5 with exact aired vs planned episode counts & durations in parallel (0 LLM tokens)
    const detailMap = new Map<
      number,
      {
        episodesAired?: number;
        episodesTotal?: number;
        perEpisodeSec?: number;
        isOngoing?: boolean;
        unreleased?: boolean;
      }
    >();
    await Promise.allSettled(
      items.slice(0, 5).map(async (item) => {
        if (!item.anime_id) return;
        const { response: dRes } = await safeFetch(
          `https://api.yani.tv/anime/${item.anime_id}`,
          { timeoutMs: 4500 },
        );
        if (!dRes.ok) return;
        const dJson = (await dRes.json()) as {
          response?: {
            duration?: number;
            anime_status?: { value?: number; title?: string; alias?: string };
            episodes?: { count?: number; aired?: number };
          };
        };
        const dStatus = dJson.response?.anime_status;
        const rawAired =
          typeof dJson.response?.episodes?.aired === 'number'
            ? dJson.response.episodes.aired
            : undefined;
        const rawCount =
          typeof dJson.response?.episodes?.count === 'number' && dJson.response.episodes.count > 0
            ? dJson.response.episodes.count
            : undefined;

        // Explicitly detect unreleased entries (announcement status OR 0 aired episodes!)
        if (isYummyAnnouncement(dStatus) || rawAired === 0) {
          detailMap.set(item.anime_id, { unreleased: true });
          return;
        }

        const effectiveAired =
          typeof rawAired === 'number' && rawAired > 0 ? rawAired : rawCount;
        const isOngoing =
          dStatus?.value === 1 ||
          (dStatus?.alias || '').toLowerCase() === 'ongoing' ||
          (typeof rawAired === 'number' &&
            typeof rawCount === 'number' &&
            rawAired > 0 &&
            rawAired < rawCount);
        const totalDur = dJson.response?.duration;
        const perEpisodeSec =
          totalDur && totalDur > 60
            ? effectiveAired && effectiveAired > 1
              ? Math.round(totalDur / effectiveAired)
              : totalDur
            : undefined;
        detailMap.set(item.anime_id, {
          episodesAired: effectiveAired && effectiveAired > 0 ? effectiveAired : undefined,
          episodesTotal: rawCount,
          perEpisodeSec,
          isOngoing,
        });
      }),
    );

    const mapped: ScoredCandidate[] = [];
    for (const item of items) {
      const detail = item.anime_id ? detailMap.get(item.anime_id) : undefined;
      if (detail?.unreleased) continue;
      // Extra guard: if year is strictly in the future and we couldn't verify aired > 0, never show as playable
      if (typeof item.year === 'number' && item.year > currentYear && !detail?.episodesAired) {
        continue;
      }

      const rawPoster = item.poster?.fullsize || item.poster?.big || item.poster?.medium;
      const thumbnail = rawPoster
        ? rawPoster.startsWith('//')
          ? `https:${rawPoster}`
          : rawPoster
        : undefined;

      const extraText = Array.isArray(item.other_titles)
        ? item.other_titles.join(' ')
        : undefined;

      const isMovie = item.type?.alias === 'movie';
      const durationSeconds = detail?.perEpisodeSec ?? (isMovie ? 5400 : 1440);
      const episodesAired = detail?.episodesAired;
      const episodesTotal = detail?.episodesTotal;
      const isOngoing =
        Boolean(detail?.isOngoing) ||
        item.anime_status?.value === 1 ||
        (item.anime_status?.alias || '').toLowerCase() === 'ongoing';
      const episodesCount = episodesAired;

      const epsLabel =
        episodesAired && episodesTotal && episodesAired < episodesTotal
          ? `${episodesAired} из ${episodesTotal} сер.`
          : episodesCount && episodesCount > 1
            ? `${episodesCount} сер.`
            : isMovie
              ? 'Фильм'
              : undefined;

      const metaParts = [
        'YummyAnime',
        item.year ? String(item.year) : undefined,
        epsLabel,
        isOngoing ? 'онгоинг' : undefined,
      ].filter(Boolean);

      mapped.push({
        result: {
          id: `yani_${item.anime_id ?? item.anime_url}`,
          title: item.title!.trim(),
          url: `https://yummy-anime.ru/catalog/item/${item.anime_url}`,
          platform: 'anime' as const,
          channel: metaParts.join(' · '),
          duration: detail?.perEpisodeSec
            ? formatDuration(detail.perEpisodeSec)
            : isMovie
              ? '~1:30:00'
              : '~24:00',
          durationSeconds,
          thumbnail: thumbnail && isSafeHttpUrl(thumbnail) ? thumbnail : undefined,
          episodesCount,
          episodesAired,
          episodesTotal,
          releaseStatus: isOngoing ? 'ongoing' : 'released',
          hasEpisodes: !isMovie && (!episodesCount || episodesCount > 1),
          downloadableHint: 'extractor' as const,
        },
        extraText,
      });
    }
    return mapped;
  } catch {
    return [];
  }
}

/**
 * Direct Shikimori public anime & anime-film catalog API (0 LLM tokens).
 */
export async function searchShikimoriDirect(
  catalogQuery: string,
  limit = 6,
): Promise<ScoredCandidate[]> {
  try {
    const { response } = await safeFetch(
      `https://shikimori.one/api/animes?search=${encodeURIComponent(catalogQuery)}&limit=${limit}`,
      { timeoutMs: 6500 },
    );
    if (!response.ok) return [];

    const items = (await response.json()) as Array<{
      id?: number;
      name?: string;
      russian?: string;
      url?: string;
      kind?: string;
      episodes?: number;
      episodes_aired?: number;
      aired_on?: string;
      image?: { original?: string; preview?: string };
    }>;

    if (!Array.isArray(items)) return [];

    return items
      .filter((item) => Boolean(item.id && (item.russian || item.name)))
      .slice(0, limit)
      .map((item) => {
        const title = item.russian?.trim() || item.name!.trim();
        const year = item.aired_on?.slice(0, 4);
        const eps = item.episodes || item.episodes_aired || undefined;
        const isMovie = item.kind === 'movie';
        const imgRel = item.image?.original || item.image?.preview;
        const thumbnail = imgRel
          ? imgRel.startsWith('http')
            ? imgRel
            : `https://shikimori.one${imgRel}`
          : undefined;
        const fullUrl = item.url
          ? item.url.startsWith('http')
            ? item.url
            : `https://shikimori.one${item.url}`
          : `https://shikimori.one/animes/${item.id}`;

        const metaParts = [
          'Shikimori',
          year && /^\d{4}$/.test(year) ? year : undefined,
          eps && eps > 1 ? `${eps} сер.` : isMovie ? 'Фильм' : undefined,
        ].filter(Boolean);

        return {
          result: {
            id: `shiki_${item.id}`,
            title,
            url: fullUrl,
            platform: 'anime' as const,
            channel: metaParts.join(' · '),
            duration: isMovie ? '~1:40:00' : '~24:00',
            durationSeconds: isMovie ? 6000 : 1440,
            thumbnail: thumbnail && isSafeHttpUrl(thumbnail) ? thumbnail : undefined,
            episodesCount: eps,
            downloadableHint: 'extractor' as const,
          },
          extraText: item.name,
        };
      });
  } catch {
    return [];
  }
}

/**
 * Direct Dailymotion public video API (0 LLM tokens, direct HLS download supported).
 * Filters out short clips (longer_than=10 min) unless user explicitly searched for clips/meta.
 */
export async function searchDailymotionDirect(
  query: string,
  limit = 12,
  minMinutes = 10,
): Promise<ScoredCandidate[]> {
  try {
    const durationParam = minMinutes > 0 ? `&longer_than=${minMinutes}` : '';
    const apiUrl =
      `https://api.dailymotion.com/videos?search=${encodeURIComponent(query)}` +
      `${durationParam}&fields=id,title,duration,thumbnail_720_url,url,owner.screenname&limit=${limit}`;
    const { response } = await safeFetch(apiUrl, { timeoutMs: 6500 });
    if (!response.ok) return [];

    const payload = (await response.json()) as {
      list?: Array<{
        id?: string;
        title?: string;
        duration?: number;
        thumbnail_720_url?: string;
        url?: string;
        'owner.screenname'?: string;
      }>;
    };

    return (payload.list ?? [])
      .filter((item) => Boolean(item.id && item.title))
      .slice(0, limit)
      .map((item) => {
        const durationSeconds =
          typeof item.duration === 'number' && item.duration > 0
            ? item.duration
            : undefined;
        const url =
          item.url && isSafeHttpUrl(item.url)
            ? item.url
            : `https://www.dailymotion.com/video/${item.id}`;
        return {
          result: {
            id: `dm_${item.id}`,
            title: item.title!.trim(),
            url,
            platform: 'dailymotion' as const,
            channel: item['owner.screenname']?.trim() || 'Dailymotion',
            duration: formatDuration(durationSeconds),
            durationSeconds,
            thumbnail:
              item.thumbnail_720_url && isSafeHttpUrl(item.thumbnail_720_url)
                ? item.thumbnail_720_url
                : undefined,
            downloadableHint: 'extractor' as const,
          },
        };
      });
  } catch {
    return [];
  }
}

async function fetchAnime365AiredCount(seriesId: number): Promise<number | undefined> {
  try {
    const { response } = await safeFetch(
      `https://smotret-anime.com/api/series/${seriesId}`,
      { timeoutMs: 3200 },
    );
    if (!response.ok) return undefined;
    const detail = (await response.json()) as {
      data?: {
        episodes?: Array<{
          episodeType?: string;
          episodeInt?: string;
          isActive?: number;
        }>;
      };
    };
    const rawEpisodes = detail.data?.episodes ?? [];
    // Filter out trailers/previews (episodeType === 'preview') and inactive placeholders
    const playableTv = rawEpisodes.filter((ep) => {
      if (ep.isActive === 0) return false;
      const t = (ep.episodeType || '').toLowerCase();
      return t !== 'preview' && t !== 'pv' && t !== 'cm';
    });
    const tvOnly = playableTv.filter((ep) => {
      const t = (ep.episodeType || '').toLowerCase();
      return !t || t === 'tv' || t === 'ova' || t === 'ona' || t === 'movie';
    });
    return tvOnly.length > 0 ? tvOnly.length : playableTv.length;
  } catch {
    return undefined;
  }
}

/**
 * Direct Anime365 (smotret-anime.com) public REST API (0 LLM tokens).
 * Exposes Russian & Romaji titles, REAL aired vs planned episode counts, posters, and episode lists.
 */
export async function searchAnime365Direct(
  catalogQuery: string,
  limit = 10,
): Promise<ScoredCandidate[]> {
  try {
    const { response } = await safeFetch(
      `https://smotret-anime.com/api/series?query=${encodeURIComponent(catalogQuery)}&limit=${limit}`,
      { timeoutMs: 6500 },
    );
    if (!response.ok) return [];

    const payload = (await response.json()) as {
      data?: Array<{
        id?: number;
        titles?: { ru?: string; romaji?: string; en?: string };
        year?: number;
        type?: string;
        numberOfEpisodes?: number;
        isActive?: number;
        isAiring?: number;
        posterUrl?: string;
        url?: string;
      }>;
    };

    const validItems = (payload.data ?? [])
      .filter((item) => Boolean(item.id && (item.titles?.ru || item.titles?.romaji)))
      .slice(0, limit);

    // For currently airing or inactive/announced releases, verify real aired episodes via /api/series/{id}
    // so ongoing seasons show "9 из 12 сер." instead of falsely claiming all 12 episodes exist inside!
    const currentYear = new Date().getFullYear();
    const airedMap = new Map<number, number>();
    const itemsToVerify = validItems
      .filter(
        (item) =>
          item.id &&
          (item.isAiring === 1 ||
            item.isActive === 0 ||
            (typeof item.year === 'number' && item.year >= currentYear)),
      )
      .slice(0, 4);

    if (itemsToVerify.length > 0) {
      const counts = await Promise.all(
        itemsToVerify.map(async (item) => ({
          id: item.id!,
          aired: await fetchAnime365AiredCount(item.id!),
        })),
      );
      for (const entry of counts) {
        if (typeof entry.aired === 'number') {
          airedMap.set(entry.id, entry.aired);
        }
      }
    }

    const mapped: ScoredCandidate[] = [];
    for (const item of validItems) {
      const title = item.titles?.ru?.trim() || item.titles?.romaji?.trim() || 'Аниме';
      const isMovie = item.type === 'movie';
      const plannedEps =
        typeof item.numberOfEpisodes === 'number' && item.numberOfEpisodes > 0
          ? item.numberOfEpisodes
          : undefined;
      const verifiedAired = item.id ? airedMap.get(item.id) : undefined;

      // Skip unreleased/announced entries that have 0 playable episodes on Anime365
      if (item.isActive === 0 && (verifiedAired === undefined || verifiedAired === 0)) {
        continue;
      }
      if (verifiedAired === 0 && item.isAiring === 1) {
        continue;
      }

      const isOngoing =
        item.isAiring === 1 ||
        (typeof verifiedAired === 'number' &&
          typeof plannedEps === 'number' &&
          verifiedAired > 0 &&
          verifiedAired < plannedEps);
      const effectiveEpisodesCount =
        typeof verifiedAired === 'number' && verifiedAired > 0
          ? verifiedAired
          : plannedEps;

      const epsLabel =
        isOngoing &&
        typeof verifiedAired === 'number' &&
        verifiedAired > 0 &&
        typeof plannedEps === 'number' &&
        plannedEps > verifiedAired
          ? `${verifiedAired} из ${plannedEps} сер. · онгоинг`
          : effectiveEpisodesCount && effectiveEpisodesCount > 1
            ? isOngoing
              ? `${effectiveEpisodesCount} сер. · онгоинг`
              : `${effectiveEpisodesCount} сер.`
            : undefined;

      const metaParts = [
        isMovie ? 'Фильм' : item.type?.toUpperCase(),
        item.year ? String(item.year) : undefined,
        epsLabel,
      ].filter(Boolean);
      const rawUrl = item.url?.trim() || `https://smotret-anime.com/catalog/anime-${item.id}`;
      const url = rawUrl.replace('smotret-anime.co/', 'smotret-anime.com/');
      const extraText = [item.titles?.romaji, item.titles?.en]
        .filter((s): s is string => typeof s === 'string' && s.trim().length > 0)
        .join(' ');

      mapped.push({
        result: {
          id: `a365_${item.id}`,
          title,
          url,
          platform: 'anime365' as const,
          channel: metaParts.length > 0 ? metaParts.join(' · ') : 'Anime365',
          duration: isMovie ? '~1:35:00' : '~24:00',
          durationSeconds: isMovie ? 5700 : 1440,
          thumbnail:
            item.posterUrl && isSafeHttpUrl(item.posterUrl) ? item.posterUrl : undefined,
          episodesCount: effectiveEpisodesCount,
          episodesAired:
            typeof verifiedAired === 'number' && verifiedAired > 0 ? verifiedAired : undefined,
          episodesTotal: plannedEps,
          releaseStatus: isOngoing ? 'ongoing' : 'released',
          hasEpisodes: !isMovie && (!effectiveEpisodesCount || effectiveEpisodesCount > 1),
          downloadableHint: 'extractor' as const,
        },
        extraText: extraText || undefined,
      });
    }

    return mapped;
  } catch {
    return [];
  }
}

/**
 * Direct PeerTube federated search via SepiaSearch public API (0 LLM tokens, direct MP4/HLS).
 */
export async function searchPeerTubeDirect(
  query: string,
  limit = 10,
  minSeconds = 480,
): Promise<ScoredCandidate[]> {
  try {
    const durParam = minSeconds > 0 ? `&durationMin=${minSeconds}` : '';
    const { response } = await safeFetch(
      `https://sepiasearch.org/api/v1/search/videos?search=${encodeURIComponent(query)}${durParam}&count=${limit}`,
      { timeoutMs: 6000 },
    );
    if (!response.ok) return [];

    const payload = (await response.json()) as {
      data?: Array<{
        uuid?: string;
        name?: string;
        duration?: number;
        url?: string;
        thumbnailUrl?: string;
        previewUrl?: string;
        channel?: { displayName?: string };
        account?: { displayName?: string; host?: string };
      }>;
    };

    return (payload.data ?? [])
      .filter((item) => Boolean(item.uuid && item.name && item.url && isSafeHttpUrl(item.url)))
      .slice(0, limit)
      .map((item) => {
        const durationSeconds =
          typeof item.duration === 'number' && item.duration > 0 ? item.duration : undefined;
        const thumb = item.previewUrl || item.thumbnailUrl;
        const channel =
          item.channel?.displayName?.trim() ||
          item.account?.displayName?.trim() ||
          item.account?.host ||
          'PeerTube';

        return {
          result: {
            id: `pt_${item.uuid}`,
            title: item.name!.trim(),
            url: item.url!,
            platform: 'peertube' as const,
            channel,
            duration: formatDuration(durationSeconds),
            durationSeconds,
            thumbnail: thumb && isSafeHttpUrl(thumb) ? thumb : undefined,
            downloadableHint: 'extractor' as const,
          },
        };
      });
  } catch {
    return [];
  }
}

/**
 * Direct Archive.org Movies & Cartoons search (0 LLM tokens, direct MP4 download supported).
 */
export async function searchArchiveOrgDirect(
  catalogQuery: string,
  limit = 6,
): Promise<ScoredCandidate[]> {
  try {
    const safeTerm = catalogQuery.replace(/["\\()]/g, ' ').trim();
    if (!safeTerm) return [];
    const qParam = `mediatype:(movies) AND title:(${safeTerm})`;
    const apiUrl =
      `https://archive.org/advancedsearch.php?q=${encodeURIComponent(qParam)}` +
      `&fl[]=identifier,title,runtime,year,creator&rows=${limit}&output=json`;
    const { response } = await safeFetch(apiUrl, { timeoutMs: 6500 });
    if (!response.ok) return [];

    const payload = (await response.json()) as {
      response?: {
        docs?: Array<{
          identifier?: string;
          title?: string | string[];
          runtime?: string;
          year?: string | number;
          creator?: string | string[];
        }>;
      };
    };

    return (payload.response?.docs ?? [])
      .filter((doc) => Boolean(doc.identifier && doc.title))
      .slice(0, limit)
      .map((doc) => {
        const rawTitle = Array.isArray(doc.title) ? doc.title[0] : doc.title!;
        const creator = Array.isArray(doc.creator) ? doc.creator[0] : doc.creator;
        const durationSeconds = doc.runtime
          ? parseClockDurationToSeconds(doc.runtime)
          : undefined;
        const metaParts = [
          creator?.trim(),
          doc.year ? String(doc.year) : undefined,
        ].filter(Boolean);

        return {
          result: {
            id: `arch_${doc.identifier}`,
            title: rawTitle.trim(),
            url: `https://archive.org/details/${encodeURIComponent(doc.identifier!)}`,
            platform: 'archive' as const,
            channel: metaParts.length > 0 ? metaParts.join(' · ') : 'Archive.org',
            duration: durationSeconds ? formatDuration(durationSeconds) : '—',
            durationSeconds,
            thumbnail: `https://archive.org/services/img/${encodeURIComponent(doc.identifier!)}`,
            downloadableHint: 'extractor' as const,
          },
        };
      });
  } catch {
    return [];
  }
}

/**
 * Best-effort direct AnimeGO search (gracefully returns empty if DDoS-Guard geo-blocks server IP).
 */
export async function searchAnimeGoDirect(
  catalogQuery: string,
  limit = 6,
): Promise<ScoredCandidate[]> {
  const hosts = ['https://animego.me', 'https://animego.org'];
  for (const base of hosts) {
    try {
      const { response } = await safeFetch(
        `${base}/search/anime?q=${encodeURIComponent(catalogQuery)}`,
        {
          timeoutMs: 3000,
          headers: { 'Accept-Language': 'ru-RU,ru;q=0.9' },
        },
      );
      if (!response.ok) continue;
      const html = await response.text();
      if (html.includes('DDoS-Guard') || html.includes('ddos-guard')) {
        continue;
      }

      const matches = Array.from(
        html.matchAll(
          /<a[^>]+href=["'](https?:\/\/animego\.(?:me|org)\/anime\/[^"'#]+|\/anime\/[^"'#]+)["'][^>]*title=["']([^"']+)["']/gi,
        ),
      );
      const seen = new Set<string>();
      const out: ScoredCandidate[] = [];
      for (const m of matches) {
        const fullUrl = m[1].startsWith('http') ? m[1] : `${base}${m[1]}`;
        if (seen.has(fullUrl) || !isSafeHttpUrl(fullUrl)) continue;
        seen.add(fullUrl);
        out.push({
          result: {
            id: `ago_${out.length}_${fullUrl.slice(-16)}`,
            title: stripHtmlTags(m[2]),
            url: fullUrl,
            platform: 'animego',
            channel: 'AnimeGO',
            duration: '~24:00',
            durationSeconds: 1440,
            downloadableHint: 'web',
          },
        });
        if (out.length >= limit) break;
      }
      if (out.length > 0) return out;
    } catch {
      // Ignore geo-block or timeout
    }
  }
  return [];
}

/**
 * Free, 0-token Russian/English typo correction via Yandex Speller API.
 * Fixes common user typos like "гари потер" -> "гарри поттер" or "монолог формацевта" -> "монолог фармацевта".
 */
export async function spellcheckQuery(rawQuery: string): Promise<string | undefined> {
  const clean = rawQuery.trim();
  if (clean.length < 3 || clean.length > 160) return undefined;
  try {
    const { response } = await safeFetch(
      `https://speller.yandex.net/services/spellservice.json/checkText?text=${encodeURIComponent(clean)}&lang=ru,en`,
      { timeoutMs: 1800 },
    );
    if (!response.ok) return undefined;
    const items = (await response.json()) as Array<{
      pos?: number;
      len?: number;
      word?: string;
      s?: string[];
    }>;
    if (!Array.isArray(items) || items.length === 0) return undefined;

    // Apply suggestions from right to left so offsets stay valid
    let fixed = clean;
    const ordered = [...items]
      .filter(
        (it) =>
          typeof it.pos === 'number' &&
          typeof it.len === 'number' &&
          Array.isArray(it.s) &&
          it.s.length > 0 &&
          typeof it.s[0] === 'string' &&
          it.s[0].trim().length > 0,
      )
      .sort((a, b) => (b.pos ?? 0) - (a.pos ?? 0));

    for (const item of ordered) {
      const suggestion = item.s![0].trim();
      const pos = item.pos!;
      const len = item.len!;
      if (pos >= 0 && pos + len <= fixed.length) {
        fixed = fixed.slice(0, pos) + suggestion + fixed.slice(pos + len);
      }
    }

    const normalizedOrig = clean.toLowerCase().replace(/ё/g, 'е').replace(/\s+/g, ' ');
    const normalizedFixed = fixed.toLowerCase().replace(/ё/g, 'е').replace(/\s+/g, ' ');
    if (normalizedFixed !== normalizedOrig) {
      return fixed;
    }
    return undefined;
  } catch {
    return undefined;
  }
}

export interface DirectMultiSearchResult {
  results: VideoSearchResult[];
  sourcesUsed: string[];
  correctedQuery?: string;
}

/**
 * Runs simultaneous parallel direct search across 11 platforms:
 * VK Video, Rutube, AnimeVost, AniLibria, Anime365, YummyAnime, Shikimori,
 * Dailymotion, PeerTube, Archive.org, and AnimeGO (0 LLM tokens),
 * with automatic spell-correction and strict junk filtering.
 */
export async function runDirectMultiSearch(
  query: string,
  scope: SearchScope,
  options?: { inferredMediaType?: import('../src/shared/types.ts').MediaContentType },
): Promise<DirectMultiSearchResult> {
  const correctedQuery = await spellcheckQuery(query);
  const effectiveQuery = correctedQuery ?? query;
  const analyzed = analyzeSearchQuery(effectiveQuery);
  const { videoQuery, catalogQuery } = analyzed;
  const inferredType = options?.inferredMediaType;
  const isNonAnimeInferred =
    inferredType === 'series' || inferredType === 'movie' || inferredType === 'cartoon';
  const wantsLongMovies = !analyzed.wantsMetaVideo && !analyzed.episodeNumber;
  const wantsExplicitMovieOnly = /(?:^|[^a-zа-я0-9])фильм(?=$|[^a-zа-я0-9])/i.test(analyzed.normalized);
  const canHaveEpisodes = !analyzed.wantsMetaVideo && !analyzed.episodeNumber && !wantsExplicitMovieOnly;
  const dmMinMinutes = analyzed.wantsMetaVideo ? 0 : 8;
  const ptMinSeconds = analyzed.wantsMetaVideo ? 0 : 300;

  const tasks: Array<{ name: string; promise: Promise<ScoredCandidate[]> }> = [];

  if (scope === 'vk') {
    tasks.push({
      name: 'VK Видео',
      promise: searchVkVideoDirect(videoQuery, catalogQuery, {
        limit: 28,
        rawQuery: analyzed.rawQuery,
        includeEpisodeVariant: canHaveEpisodes || Boolean(analyzed.seasonNumber),
        includeAllEpisodesVariant: canHaveEpisodes || analyzed.wantsAllEpisodes,
        includeLongHdVariant: wantsLongMovies,
        includeMovieVariant: wantsLongMovies && !analyzed.seasonNumber,
      }),
    });
  } else if (scope === 'rutube') {
    tasks.push({
      name: 'Rutube',
      promise: searchRutubeDirect(videoQuery, catalogQuery, 30, analyzed.rawQuery, {
        includeMovieVariant: wantsLongMovies && !analyzed.seasonNumber,
        includeAllEpisodesVariant: canHaveEpisodes || analyzed.wantsAllEpisodes,
        includeEpisodeVariant: canHaveEpisodes || Boolean(analyzed.seasonNumber),
      }),
    });
  } else if (scope === 'movies') {
    tasks.push(
      {
        name: 'VK Видео',
        promise: searchVkVideoDirect(videoQuery, catalogQuery, {
          limit: 24,
          rawQuery: analyzed.rawQuery,
          includeMovieVariant: true,
          includeLongHdVariant: true,
          includeAllEpisodesVariant: canHaveEpisodes,
          includeEpisodeVariant: canHaveEpisodes,
        }),
      },
      {
        name: 'Rutube',
        promise: searchRutubeDirect(videoQuery, catalogQuery, 26, analyzed.rawQuery, {
          includeMovieVariant: true,
          includeAllEpisodesVariant: canHaveEpisodes,
          includeEpisodeVariant: canHaveEpisodes,
        }),
      },
      { name: 'Dailymotion', promise: searchDailymotionDirect(videoQuery, 14, dmMinMinutes) },
      { name: 'PeerTube', promise: searchPeerTubeDirect(catalogQuery, 10, ptMinSeconds) },
      { name: 'Archive.org', promise: searchArchiveOrgDirect(catalogQuery, 10) },
      { name: 'Anime365', promise: searchAnime365Direct(catalogQuery, 6) },
      { name: 'YummyAnime', promise: searchYummyAnimeDirect(catalogQuery, 6) },
      { name: 'Shikimori', promise: searchShikimoriDirect(catalogQuery, 6) },
    );
  } else if (scope === 'anime') {
    tasks.push(
      { name: 'AnimeVost', promise: searchAnimeVostDirect(catalogQuery, 14) },
      { name: 'AniLibria', promise: searchAnilibriaDirect(catalogQuery, 14) },
      { name: 'Anime365', promise: searchAnime365Direct(catalogQuery, 12) },
      { name: 'YummyAnime', promise: searchYummyAnimeDirect(catalogQuery, 10) },
      { name: 'Shikimori', promise: searchShikimoriDirect(catalogQuery, 8) },
      {
        name: 'VK Видео',
        promise: searchVkVideoDirect(videoQuery, catalogQuery, {
          limit: 18,
          rawQuery: analyzed.rawQuery,
          includeEpisodeVariant: true,
          includeAllEpisodesVariant: true,
          includeLongHdVariant: analyzed.wantsAllEpisodes,
        }),
      },
      {
        name: 'Rutube',
        promise: searchRutubeDirect(videoQuery, catalogQuery, 16, analyzed.rawQuery, {
          includeAllEpisodesVariant: true,
          includeEpisodeVariant: true,
        }),
      },
      { name: 'AnimeGO', promise: searchAnimeGoDirect(catalogQuery, 6) },
    );
  } else {
    // 'priority' or 'all': simultaneous multi-source search across movies, cartoons, series, and anime!
    tasks.push(
      {
        name: 'VK Видео',
        promise: searchVkVideoDirect(videoQuery, catalogQuery, {
          limit: 24,
          rawQuery: analyzed.rawQuery,
          includeEpisodeVariant: canHaveEpisodes || Boolean(analyzed.seasonNumber),
          includeAllEpisodesVariant: canHaveEpisodes || analyzed.wantsAllEpisodes,
          includeLongHdVariant: wantsLongMovies,
          includeMovieVariant: wantsLongMovies && !analyzed.seasonNumber,
        }),
      },
      {
        name: 'Rutube',
        promise: searchRutubeDirect(videoQuery, catalogQuery, 26, analyzed.rawQuery, {
          includeMovieVariant: wantsLongMovies && !analyzed.seasonNumber,
          includeAllEpisodesVariant: canHaveEpisodes || analyzed.wantsAllEpisodes,
          includeEpisodeVariant: canHaveEpisodes || Boolean(analyzed.seasonNumber),
        }),
      },
      { name: 'Dailymotion', promise: searchDailymotionDirect(videoQuery, 12, dmMinMinutes) },
      { name: 'PeerTube', promise: searchPeerTubeDirect(catalogQuery, 10, ptMinSeconds) },
      { name: 'Archive.org', promise: searchArchiveOrgDirect(catalogQuery, 8) },
    );

    if (!isNonAnimeInferred) {
      tasks.push(
        { name: 'AnimeVost', promise: searchAnimeVostDirect(catalogQuery, 10) },
        { name: 'AniLibria', promise: searchAnilibriaDirect(catalogQuery, 10) },
        { name: 'Anime365', promise: searchAnime365Direct(catalogQuery, 10) },
        { name: 'YummyAnime', promise: searchYummyAnimeDirect(catalogQuery, 8) },
        { name: 'Shikimori', promise: searchShikimoriDirect(catalogQuery, 6) },
        { name: 'AnimeGO', promise: searchAnimeGoDirect(catalogQuery, 5) },
      );
    }
  }

  const settled = await Promise.allSettled(tasks.map((t) => t.promise));
  const groups: Array<{ sourceName: string; items: ScoredCandidate[] }> = [];

  settled.forEach((outcome, index) => {
    if (outcome.status === 'fulfilled' && outcome.value.length > 0) {
      groups.push({
        sourceName: tasks[index].name,
        items: outcome.value,
      });
    }
  });

  const balanced = rankAndBalanceDirectResults(groups, analyzed, 42);
  return {
    ...balanced,
    correctedQuery,
  };
}

export interface RawDeepSearchBatch {
  candidates: VideoSearchResult[];
  sourcesUsed: string[];
}

/**
 * Broad, media-type-aware candidate collector specifically for GigaChat Deep Search.
 * Unlike heuristic direct search, this preserves raw candidates (including regular videos,
 * reviews, vlogs, and tutorials when mediaType is 'video' or 'music') so GigaChat can
 * inspect titles, channels, durations, and platforms semantically and decide what to keep.
 */
export async function collectRawCandidatesForDeepSearch(params: {
  query: string;
  scope: SearchScope;
  mediaType: import('../src/shared/types.ts').MediaContentType;
  depth?: number;
  onSourceDone?: (sourceName: string, foundCount: number) => void;
}): Promise<RawDeepSearchBatch> {
  const { query, scope, mediaType, onSourceDone } = params;
  const depth = Math.max(1, params.depth ?? 1);
  const vkOffset = depth > 1 ? (depth - 1) * 20 : 0;

  const analyzed = analyzeSearchQuery(query);
  const videoQuery = analyzed.videoQuery || query.trim();
  const catalogQuery = analyzed.catalogQuery || query.trim();

  const isMovie = mediaType === 'movie';
  const isAnime = mediaType === 'anime';
  const isCartoon = mediaType === 'cartoon';
  const isSeries = mediaType === 'series';
  const isEpisodic = isSeries || isAnime || isCartoon;
  const isRegularVideo = mediaType === 'video' || mediaType === 'music';

  const dmMinMinutes = isMovie ? 20 : isRegularVideo ? 0 : 5;
  const ptMinSeconds = isMovie ? 1200 : isRegularVideo ? 0 : 180;

  const tasks: Array<{ name: string; promise: Promise<ScoredCandidate[]> }> = [];

  if (scope === 'vk') {
    tasks.push({
      name: 'VK Видео',
      promise: searchVkVideoDirect(videoQuery, catalogQuery, {
        limit: 28,
        offset: vkOffset,
        rawQuery: query,
        includeEpisodeVariant: isEpisodic || Boolean(analyzed.seasonNumber),
        includeAllEpisodesVariant: isEpisodic || analyzed.wantsAllEpisodes,
        includeLongHdVariant: isMovie || isEpisodic,
        includeMovieVariant: isMovie && !analyzed.seasonNumber,
      }),
    });
  } else if (scope === 'rutube') {
    tasks.push({
      name: 'Rutube',
      promise: searchRutubeDirect(videoQuery, catalogQuery, 28, query, {
        includeMovieVariant: isMovie && !analyzed.seasonNumber,
        includeAllEpisodesVariant: isEpisodic || analyzed.wantsAllEpisodes,
        includeEpisodeVariant: isEpisodic || Boolean(analyzed.seasonNumber),
      }),
    });
  } else if (scope === 'anime' || (scope === 'priority' && isAnime)) {
    tasks.push(
      { name: 'AnimeVost', promise: searchAnimeVostDirect(catalogQuery, 12) },
      { name: 'AniLibria', promise: searchAnilibriaDirect(catalogQuery, 12) },
      { name: 'Anime365', promise: searchAnime365Direct(catalogQuery, 10) },
      { name: 'YummyAnime', promise: searchYummyAnimeDirect(catalogQuery, 10) },
      { name: 'AnimeGO', promise: searchAnimeGoDirect(catalogQuery, 6) },
      {
        name: 'VK Видео',
        promise: searchVkVideoDirect(videoQuery, catalogQuery, {
          limit: 20,
          offset: vkOffset,
          rawQuery: query,
          includeEpisodeVariant: true,
          includeAllEpisodesVariant: true,
        }),
      },
      {
        name: 'Rutube',
        promise: searchRutubeDirect(videoQuery, catalogQuery, 18, query, {
          includeAllEpisodesVariant: true,
          includeEpisodeVariant: true,
        }),
      },
    );
  } else if (isRegularVideo && scope !== 'movies') {
    // User explicitly wants regular videos, reviews, vlogs, tutorials, streams, or music clips
    tasks.push(
      {
        name: 'VK Видео',
        promise: searchVkVideoDirect(videoQuery, catalogQuery, {
          limit: 26,
          offset: vkOffset,
          rawQuery: query,
          includeEpisodeVariant: false,
          includeAllEpisodesVariant: false,
          includeLongHdVariant: false,
          includeMovieVariant: false,
        }),
      },
      { name: 'Rutube', promise: searchRutubeDirect(videoQuery, catalogQuery, 24, query, false) },
      { name: 'Dailymotion', promise: searchDailymotionDirect(videoQuery, 14, 0) },
      { name: 'PeerTube', promise: searchPeerTubeDirect(videoQuery, 12, 0) },
      { name: 'Archive.org', promise: searchArchiveOrgDirect(catalogQuery, 6) },
    );
  } else {
    // Movies, cartoons (incl. animated series like Phineas & Ferb!), TV series, or 'all' scope
    tasks.push(
      {
        name: 'VK Видео',
        promise: searchVkVideoDirect(videoQuery, catalogQuery, {
          limit: 28,
          offset: vkOffset,
          rawQuery: query,
          includeEpisodeVariant: isEpisodic || Boolean(analyzed.seasonNumber),
          includeAllEpisodesVariant: isEpisodic || analyzed.wantsAllEpisodes,
          includeLongHdVariant: isMovie || isEpisodic,
          includeMovieVariant: isMovie && !analyzed.seasonNumber,
        }),
      },
      {
        name: 'Rutube',
        promise: searchRutubeDirect(videoQuery, catalogQuery, 26, query, {
          includeMovieVariant: isMovie && !analyzed.seasonNumber,
          includeAllEpisodesVariant: isEpisodic || analyzed.wantsAllEpisodes,
          includeEpisodeVariant: isEpisodic || Boolean(analyzed.seasonNumber),
        }),
      },
      { name: 'Dailymotion', promise: searchDailymotionDirect(videoQuery, 10, dmMinMinutes) },
      { name: 'PeerTube', promise: searchPeerTubeDirect(catalogQuery, 8, ptMinSeconds) },
      { name: 'Archive.org', promise: searchArchiveOrgDirect(catalogQuery, 6) },
    );
    // Only include anime catalogs for cartoons (animated movies/shows often overlap with anime)
    if (isCartoon) {
      tasks.push(
        { name: 'Anime365', promise: searchAnime365Direct(catalogQuery, 6) },
        { name: 'YummyAnime', promise: searchYummyAnimeDirect(catalogQuery, 6) },
      );
    }
  }

  const perSourceBuckets: Array<{ sourceName: string; items: VideoSearchResult[] }> = [];

  await Promise.all(
    tasks.map(async (task) => {
      try {
        const found = await task.promise;
        const cleanItems = found.map((f) => f.result);
        if (cleanItems.length > 0) {
          perSourceBuckets.push({ sourceName: task.name, items: cleanItems });
          onSourceDone?.(task.name, cleanItems.length);
        }
      } catch {
        // Ignore single source timeout
      }
    }),
  );

  // Interleave candidates across sources so no single platform crowds out others before GigaChat inspects them
  const seenUrls = new Set<string>();
  const candidates: VideoSearchResult[] = [];
  const sourcesUsed = perSourceBuckets.map((b) => b.sourceName);
  const maxLen = perSourceBuckets.reduce((m, b) => Math.max(m, b.items.length), 0);

  for (let i = 0; i < maxLen; i += 1) {
    for (const bucket of perSourceBuckets) {
      const item = bucket.items[i];
      if (!item) continue;
      const key = item.url.toLowerCase();
      if (seenUrls.has(key)) continue;
      seenUrls.add(key);
      candidates.push(item);
      if (candidates.length >= 64) break;
    }
    if (candidates.length >= 64) break;
  }

  return { candidates, sourcesUsed };
}

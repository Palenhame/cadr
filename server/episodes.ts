import type { EpisodeItem, EpisodesResponse } from '../src/shared/types.ts';
import {
  extractAnilibriaSlug,
  extractAnime365Id,
  extractAnimeVostId,
  extractRutubePlaylistId,
  extractYummyAnimeSlug,
  formatDuration,
  isSafeHttpUrl,
} from '../src/shared/videoUtils.ts';
import { safeFetch } from './security.ts';
import { fetchAndSmartParsePage } from './smartWebParser.ts';

function parseEpisodeNumberFromLabel(label: string, fallback: number): number {
  const m = label.match(/(\d+)/);
  if (m?.[1]) {
    const n = Number(m[1]);
    if (Number.isFinite(n) && n > 0) return n;
  }
  return fallback;
}

async function fetchAnilibriaEpisodes(url: string, slug: string): Promise<EpisodesResponse> {
  const hosts = ['https://anilibria.top', 'https://aniliberty.top'];

  interface AnilibriaRelease {
    year?: number;
    average_duration_of_episode?: number | null;
    name?: { main?: string; english?: string };
    poster?: { preview?: string; src?: string };
    episodes?: Array<{
      ordinal?: number;
      name?: string | null;
      duration?: number;
      preview?: { preview?: string; src?: string } | null;
      hls_1080?: string | null;
      hls_720?: string | null;
      hls_480?: string | null;
    }>;
  }

  let data: AnilibriaRelease | null = null;
  let usedHost = hosts[0];

  for (const host of hosts) {
    try {
      const { response } = await safeFetch(
        `${host}/api/v1/anime/releases/${encodeURIComponent(slug)}`,
        { timeoutMs: 10000 },
      );
      if (!response.ok) continue;
      data = (await response.json()) as AnilibriaRelease;
      usedHost = host;
      if (data?.episodes?.length) break;
    } catch {
      // Try fallback mirror
    }
  }

  if (!data || !Array.isArray(data.episodes) || data.episodes.length === 0) {
    throw new Error('Список серий для этого релиза AniLibria не найден');
  }

  const title = data.name?.main?.trim() || data.name?.english?.trim() || 'Релиз AniLibria';
  const posterRel = data.poster?.preview || data.poster?.src;
  const poster = posterRel
    ? posterRel.startsWith('http')
      ? posterRel
      : `${usedHost}${posterRel}`
    : undefined;

  const sorted = [...data.episodes].sort(
    (a, b) => (a.ordinal ?? 9999) - (b.ordinal ?? 9999),
  );

  const episodes: EpisodeItem[] = sorted.map((ep, idx) => {
    const num = ep.ordinal ?? idx + 1;
    const epName = ep.name?.trim();
    const durationSeconds =
      typeof ep.duration === 'number' && ep.duration > 0 ? ep.duration : undefined;
    const rawPreview = ep.preview?.preview || ep.preview?.src;
    const thumb = rawPreview
      ? rawPreview.startsWith('http')
        ? rawPreview
        : `${usedHost}${rawPreview}`
      : poster;
    const hasStream = Boolean(ep.hls_1080 || ep.hls_720 || ep.hls_480);

    return {
      number: num,
      title: epName ? `Серия ${num} · ${epName}` : `Серия ${num}`,
      duration: formatDuration(durationSeconds),
      durationSeconds,
      thumbnail: thumb && isSafeHttpUrl(thumb) ? thumb : undefined,
      downloadUrl: `${usedHost}/anime/releases/release/${encodeURIComponent(slug)}?episode=${num}`,
      sourceUrl: `${usedHost}/anime/releases/release/${encodeURIComponent(slug)}`,
      dubbings: ['AniLibria'],
      downloadable: hasStream,
    };
  });

  const avgSec =
    typeof data.average_duration_of_episode === 'number' && data.average_duration_of_episode > 0
      ? data.average_duration_of_episode * 60
      : episodes.find((e) => e.durationSeconds)?.durationSeconds;

  return {
    title,
    platform: 'anilibria',
    sourceUrl: url,
    poster: poster && isSafeHttpUrl(poster) ? poster : undefined,
    year: data.year,
    totalEpisodes: episodes.length,
    averageDuration: avgSec ? formatDuration(avgSec) : undefined,
    episodes,
  };
}

async function fetchAnimeVostEpisodes(url: string, releaseId: string): Promise<EpisodesResponse> {
  const [infoRes, playlistRes] = await Promise.all([
    safeFetch('https://api.animetop.info/v1/info', {
      method: 'POST',
      timeoutMs: 9000,
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ id: releaseId }).toString(),
    }).catch(() => null),
    safeFetch('https://api.animetop.info/v1/playlist', {
      method: 'POST',
      timeoutMs: 10000,
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ id: releaseId }).toString(),
    }),
  ]);

  if (!playlistRes.response.ok) {
    throw new Error('Не удалось загрузить список серий AnimeVost');
  }

  const playlist = (await playlistRes.response.json()) as Array<{
    name?: string;
    hd?: string;
    std?: string;
    preview?: string;
  }>;

  if (!Array.isArray(playlist) || playlist.length === 0) {
    throw new Error('У этого релиза AnimeVost пока нет доступных серий');
  }

  let title = 'Аниме AnimeVost';
  let poster: string | undefined;
  let year: number | undefined;

  if (infoRes?.response.ok) {
    try {
      const infoJson = (await infoRes.response.json()) as {
        data?: Array<{ title?: string; urlImagePreview?: string; year?: string }>;
      };
      const item = infoJson.data?.[0];
      if (item?.title) {
        title = item.title.split('/')[0].replace(/\[[^\]]+\]/g, '').trim() || item.title.trim();
      }
      if (item?.urlImagePreview && isSafeHttpUrl(item.urlImagePreview)) {
        poster = item.urlImagePreview;
      }
      if (item?.year && /^\d{4}$/.test(item.year)) {
        year = Number(item.year);
      }
    } catch {
      // Optional metadata
    }
  }

  const episodes: EpisodeItem[] = playlist
    .map((ep, idx) => {
      const rawName = ep.name?.trim() || `${idx + 1} серия`;
      const num = parseEpisodeNumberFromLabel(rawName, idx + 1);
      const preview = ep.preview && isSafeHttpUrl(ep.preview) ? ep.preview : poster;
      return {
        number: num,
        title: rawName.startsWith('Серия') ? rawName : `Серия ${num}`,
        duration: '~24:00',
        durationSeconds: 1440,
        thumbnail: preview,
        downloadUrl: `https://animevost.org/release/${releaseId}?episode=${num}`,
        sourceUrl: url,
        dubbings: ['AnimeVost'],
        downloadable: Boolean(ep.hd || ep.std),
      };
    })
    .sort((a, b) => a.number - b.number);

  return {
    title,
    platform: 'animevost',
    sourceUrl: url,
    poster,
    year,
    totalEpisodes: episodes.length,
    averageDuration: '~24:00',
    episodes,
  };
}

async function fetchYummyAnimeEpisodes(url: string, slug: string): Promise<EpisodesResponse> {
  const { response: detailRes } = await safeFetch(
    `https://api.yani.tv/anime/${encodeURIComponent(slug)}`,
    { timeoutMs: 9000 },
  );
  if (!detailRes.ok) {
    throw new Error('Не удалось загрузить информацию об аниме на YummyAnime');
  }

  const detailJson = (await detailRes.json()) as {
    response?: {
      anime_id?: number;
      title?: string;
      year?: number;
      duration?: number;
      episodes?: { count?: number; aired?: number };
      poster?: { fullsize?: string; big?: string; medium?: string };
    };
  };
  const anime = detailJson.response;
  if (!anime?.anime_id) {
    throw new Error('Релиз на YummyAnime не найден');
  }

  const rawPoster = anime.poster?.fullsize || anime.poster?.big || anime.poster?.medium;
  const poster = rawPoster
    ? rawPoster.startsWith('//')
      ? `https:${rawPoster}`
      : rawPoster
    : undefined;

  const { response: videosRes } = await safeFetch(
    `https://api.yani.tv/anime/${anime.anime_id}/videos`,
    { timeoutMs: 10000 },
  );

  const videosJson = videosRes.ok
    ? ((await videosRes.json()) as {
        response?: Array<{
          number?: string;
          duration?: number;
          data?: { dubbing?: string; player?: string };
        }>;
      })
    : { response: [] };

  const grouped = new Map<number, { durationSeconds?: number; dubbings: Set<string> }>();
  for (const v of videosJson.response ?? []) {
    const num = Number(v.number);
    if (!Number.isFinite(num) || num <= 0 || !Number.isInteger(num)) continue;
    const entry = grouped.get(num) ?? { dubbings: new Set<string>() };
    if (typeof v.duration === 'number' && v.duration > 60 && !entry.durationSeconds) {
      entry.durationSeconds = v.duration;
    }
    const dub = v.data?.dubbing?.replace(/^Озвучка\s+/i, '').trim();
    if (dub) entry.dubbings.add(dub);
    grouped.set(num, entry);
  }

  const airedCount = anime.episodes?.aired || anime.episodes?.count || grouped.size;
  const realDurations = Array.from(grouped.values())
    .map((e) => e.durationSeconds)
    .filter((d): d is number => typeof d === 'number' && d > 60);
  const avgDurationSeconds =
    realDurations.length > 0
      ? Math.round(realDurations.reduce((acc, d) => acc + d, 0) / realDurations.length)
      : anime.duration && airedCount > 0
        ? Math.round(anime.duration / airedCount)
        : undefined;

  // If videos API returned empty but metadata knows episode count, populate 1..airedCount
  if (grouped.size === 0 && airedCount > 0 && airedCount <= 200) {
    for (let i = 1; i <= airedCount; i += 1) {
      grouped.set(i, {
        durationSeconds: avgDurationSeconds,
        dubbings: new Set<string>(),
      });
    }
  }

  const episodes: EpisodeItem[] = Array.from(grouped.entries())
    .sort((a, b) => a[0] - b[0])
    .map(([num, meta]) => {
      const durSec = meta.durationSeconds ?? avgDurationSeconds;
      return {
        number: num,
        title: `Серия ${num}`,
        duration: formatDuration(durSec),
        durationSeconds: durSec,
        thumbnail: poster && isSafeHttpUrl(poster) ? poster : undefined,
        downloadUrl: `https://yummy-anime.ru/catalog/item/${encodeURIComponent(slug)}?episode=${num}`,
        sourceUrl: `https://yummy-anime.ru/catalog/item/${encodeURIComponent(slug)}`,
        dubbings: Array.from(meta.dubbings).slice(0, 5),
        downloadable: true,
      };
    });

  return {
    title: anime.title?.trim() || 'Аниме',
    platform: 'anime',
    sourceUrl: url,
    poster: poster && isSafeHttpUrl(poster) ? poster : undefined,
    year: anime.year,
    totalEpisodes: episodes.length,
    averageDuration: avgDurationSeconds ? formatDuration(avgDurationSeconds) : undefined,
    episodes,
  };
}

async function fetchAnime365Episodes(url: string, seriesId: string): Promise<EpisodesResponse> {
  const { response } = await safeFetch(
    `https://smotret-anime.com/api/series/${encodeURIComponent(seriesId)}`,
    { timeoutMs: 9000 },
  );
  if (!response.ok) {
    throw new Error('Не удалось загрузить список серий Anime365');
  }

  const payload = (await response.json()) as {
    data?: {
      id?: number;
      titles?: { ru?: string; romaji?: string };
      year?: number;
      numberOfEpisodes?: number;
      posterUrl?: string;
      episodes?: Array<{
        episodeInt?: string | number;
        episodeTitle?: string;
        episodeType?: string;
      }>;
    };
  };

  const series = payload.data;
  if (!series) {
    throw new Error('Релиз на Anime365 не найден');
  }

  const title = series.titles?.ru?.trim() || series.titles?.romaji?.trim() || 'Аниме Anime365';
  const poster = series.posterUrl && isSafeHttpUrl(series.posterUrl) ? series.posterUrl : undefined;
  const baseSourceUrl = `https://smotret-anime.com/catalog/anime-${seriesId}`;

  const rawEps = (series.episodes ?? []).filter(
    (e) => !e.episodeType || e.episodeType === 'tv' || e.episodeType === 'ova' || e.episodeType === 'ona',
  );
  const seenNums = new Set<number>();
  const episodes: EpisodeItem[] = [];

  for (const ep of rawEps) {
    const num = Number(ep.episodeInt);
    if (!Number.isFinite(num) || num <= 0 || !Number.isInteger(num) || seenNums.has(num)) continue;
    seenNums.add(num);
    const epTitle = ep.episodeTitle?.trim();
    episodes.push({
      number: num,
      title: epTitle ? `Серия ${num} · ${epTitle}` : `Серия ${num}`,
      duration: '~24:00',
      durationSeconds: 1440,
      thumbnail: poster,
      downloadUrl: `${baseSourceUrl}?episode=${num}`,
      sourceUrl: baseSourceUrl,
      dubbings: ['Anime365 / автоподбор'],
      downloadable: true,
    });
  }

  if (episodes.length === 0 && series.numberOfEpisodes && series.numberOfEpisodes > 0) {
    const count = Math.min(200, series.numberOfEpisodes);
    for (let i = 1; i <= count; i += 1) {
      episodes.push({
        number: i,
        title: `Серия ${i}`,
        duration: '~24:00',
        durationSeconds: 1440,
        thumbnail: poster,
        downloadUrl: `${baseSourceUrl}?episode=${i}`,
        sourceUrl: baseSourceUrl,
        dubbings: ['Anime365 / автоподбор'],
        downloadable: true,
      });
    }
  }

  episodes.sort((a, b) => a.number - b.number);

  return {
    title,
    platform: 'anime365',
    sourceUrl: url,
    poster,
    year: series.year,
    totalEpisodes: episodes.length,
    averageDuration: '~24:00',
    episodes,
  };
}

async function fetchRutubePlaylistEpisodes(
  url: string,
  playlistId: string,
): Promise<EpisodesResponse> {
  const [metaRes, firstPageRes] = await Promise.all([
    safeFetch(`https://rutube.ru/api/playlist/custom/${encodeURIComponent(playlistId)}/?format=json`, {
      timeoutMs: 9000,
    }).catch(() => null),
    safeFetch(
      `https://rutube.ru/api/playlist/custom/${encodeURIComponent(playlistId)}/videos/?format=json&page=1`,
      { timeoutMs: 10000 },
    ),
  ]);

  if (!firstPageRes.response.ok) {
    throw new Error('Не удалось загрузить список серий из плейлиста Rutube');
  }

  let title = `Плейлист Rutube #${playlistId}`;
  let poster: string | undefined;
  let expectedVideosCount: number | undefined;

  if (metaRes?.response.ok) {
    try {
      const meta = (await metaRes.response.json()) as {
        title?: string;
        thumbnail_url?: string;
        videos_count?: number;
      };
      if (meta.title?.trim()) {
        title = meta.title.trim();
      }
      if (meta.thumbnail_url && isSafeHttpUrl(meta.thumbnail_url)) {
        poster = meta.thumbnail_url;
      }
      if (typeof meta.videos_count === 'number' && meta.videos_count > 0) {
        expectedVideosCount = meta.videos_count;
      }
    } catch {
      // Optional metadata
    }
  }

  interface RutubePlaylistVideo {
    id?: string;
    title?: string;
    duration?: number;
    video_url?: string;
    thumbnail_url?: string;
  }

  interface RutubePlaylistPage {
    results?: RutubePlaylistVideo[];
    has_next?: boolean;
    num_pages?: number;
    per_page?: number;
  }

  const firstPage = (await firstPageRes.response.json()) as RutubePlaylistPage;
  const allVideos: RutubePlaylistVideo[] = [...(firstPage.results ?? [])];

  // Rutube's API sets num_pages to a rolling lookahead (page + 1), NOT the true total page count!
  // Compute real target pages from meta.videos_count / per_page, and follow has_next if needed (up to 18 pages = 360 eps).
  const MAX_PAGES = 18;
  const perPage =
    typeof firstPage.per_page === 'number' && firstPage.per_page > 0
      ? firstPage.per_page
      : Math.max(10, firstPage.results?.length || 20);

  const fetchPlaylistPage = async (page: number): Promise<RutubePlaylistPage | null> => {
    try {
      const { response } = await safeFetch(
        `https://rutube.ru/api/playlist/custom/${encodeURIComponent(playlistId)}/videos/?format=json&page=${page}`,
        { timeoutMs: 9000 },
      );
      if (!response.ok) return null;
      return (await response.json()) as RutubePlaylistPage;
    } catch {
      return null;
    }
  };

  let lastPageFetched = 1;
  let lastHasNext = Boolean(firstPage.has_next);

  if (lastHasNext) {
    const estimatedPages = expectedVideosCount
      ? Math.min(MAX_PAGES, Math.max(2, Math.ceil(expectedVideosCount / perPage)))
      : 4;

    // Fetch pages 2..estimatedPages in parallel chunks of 6
    const pagesToFetch = Array.from({ length: estimatedPages - 1 }, (_, i) => i + 2);
    for (let offset = 0; offset < pagesToFetch.length; offset += 6) {
      const chunk = pagesToFetch.slice(offset, offset + 6);
      const pages = await Promise.all(chunk.map((p) => fetchPlaylistPage(p)));
      let stopEarly = false;
      for (let i = 0; i < pages.length; i += 1) {
        const pageData = pages[i];
        const pageNum = chunk[i];
        if (!pageData || !pageData.results || pageData.results.length === 0) {
          stopEarly = true;
          lastHasNext = false;
          break;
        }
        allVideos.push(...pageData.results);
        lastPageFetched = pageNum;
        lastHasNext = Boolean(pageData.has_next);
        if (!pageData.has_next) {
          stopEarly = true;
          break;
        }
      }
      if (stopEarly) break;
    }

    // If playlist still reports has_next beyond estimatedPages, keep following up to MAX_PAGES
    while (lastHasNext && lastPageFetched < MAX_PAGES) {
      const nextPage = lastPageFetched + 1;
      const pageData = await fetchPlaylistPage(nextPage);
      if (!pageData || !pageData.results || pageData.results.length === 0) {
        break;
      }
      allVideos.push(...pageData.results);
      lastPageFetched = nextPage;
      lastHasNext = Boolean(pageData.has_next);
    }
  }

  const seenIds = new Set<string>();
  const episodes: EpisodeItem[] = [];

  for (const vid of allVideos) {
    const rawId = vid.id?.trim();
    const videoUrl =
      vid.video_url && isSafeHttpUrl(vid.video_url)
        ? vid.video_url
        : rawId
          ? `https://rutube.ru/video/${rawId}/`
          : '';
    if (!videoUrl) continue;
    const dedupKey = (rawId || videoUrl).toLowerCase();
    if (seenIds.has(dedupKey)) continue;
    seenIds.add(dedupKey);

    const idx = episodes.length + 1;
    const durationSeconds =
      typeof vid.duration === 'number' && vid.duration > 0 ? vid.duration : undefined;
    const thumb =
      vid.thumbnail_url && isSafeHttpUrl(vid.thumbnail_url) ? vid.thumbnail_url : poster;

    // Try to extract episode number from title ("2 сезон 7 серия" / "Серия 7"), fallback to playlist order
    const epMatch = vid.title?.match(/(?:(\d{1,3})\s*(?:серия|выпуск|эпизод)|(?:серия|выпуск|эпизод)\s*(\d{1,3}))/i);
    const parsedNum = epMatch ? Number(epMatch[1] || epMatch[2]) : idx;
    const epNum = Number.isFinite(parsedNum) && parsedNum > 0 ? parsedNum : idx;

    episodes.push({
      number: epNum,
      title: vid.title?.trim() || `Серия ${idx}`,
      duration: formatDuration(durationSeconds),
      durationSeconds,
      thumbnail: thumb,
      downloadUrl: videoUrl,
      sourceUrl: videoUrl,
      dubbings: ['Rutube'],
      downloadable: true,
    });
  }

  if (episodes.length === 0) {
    throw new Error('В этом плейлисте Rutube пока нет доступных серий');
  }

  const durations = episodes
    .map((e) => e.durationSeconds)
    .filter((d): d is number => typeof d === 'number' && d > 0);
  const avgSec =
    durations.length > 0
      ? Math.round(durations.reduce((acc, d) => acc + d, 0) / durations.length)
      : undefined;

  return {
    title,
    platform: 'rutube',
    sourceUrl: url,
    poster: poster || episodes[0]?.thumbnail,
    totalEpisodes: episodes.length,
    averageDuration: avgSec ? formatDuration(avgSec) : undefined,
    episodes,
  };
}

async function fetchSmartWebEpisodes(rawUrl: string): Promise<EpisodesResponse> {
  const parsed = await fetchAndSmartParsePage(rawUrl, { timeoutMs: 8000 });
  if (!parsed) {
    throw new Error('Не удалось загрузить страницу сайта для разбора списка серий');
  }

  // If the page links directly to a Rutube playlist and has no native episodes, open that playlist!
  if (parsed.episodes.length === 0 && parsed.rutubePlaylists.length > 0) {
    const rtId = extractRutubePlaylistId(parsed.rutubePlaylists[0]);
    if (rtId) {
      return fetchRutubePlaylistEpisodes(parsed.rutubePlaylists[0], rtId);
    }
  }

  let collected = [...parsed.episodes];
  let poster = parsed.poster;

  // If landing page lists season pages ("1 сезон", "2 сезон") without direct episode links, follow up to 2 season pages safely
  if (collected.length < 2 && parsed.seasonLinks.length > 0) {
    const targetSeasons = parsed.seasonLinks.slice(0, 2);
    const seasonPages = await Promise.all(
      targetSeasons.map((s) => fetchAndSmartParsePage(s.url, { timeoutMs: 6500 })),
    );
    const seen = new Set<string>(collected.map((e) => `${e.season ?? 0}:${e.number}`));
    for (let i = 0; i < seasonPages.length; i += 1) {
      const sp = seasonPages[i];
      if (!sp) continue;
      if (!poster && sp.poster) poster = sp.poster;
      const fallbackSeason = targetSeasons[i].season;
      for (const ep of sp.episodes) {
        const season = ep.season ?? fallbackSeason;
        const key = `${season}:${ep.number}`;
        if (seen.has(key)) continue;
        seen.add(key);
        collected.push({ ...ep, season });
      }
    }
  }

  if (collected.length === 0) {
    throw new Error(
      parsed.isCloudflareProtected
        ? 'Сайт защищён проверкой браузера — откройте его напрямую кнопкой «Открыть сайт».'
        : 'На этой странице не найден структурированный список серий — откройте сайт напрямую.',
    );
  }

  collected.sort((a, b) => {
    const sa = a.season ?? 0;
    const sb = b.season ?? 0;
    if (sa !== sb) return sa - sb;
    return a.number - b.number;
  });

  const episodes: EpisodeItem[] = collected.slice(0, 200).map((ep, idx) => {
    const epNum = ep.season ? ep.number : ep.number || idx + 1;
    const label =
      ep.season && !/сезон/i.test(ep.title)
        ? `${ep.season} сезон · ${ep.title}`
        : ep.title;
    const downloadUrl = ep.directStreamUrl || ep.embedUrl || ep.url;
    const dubbings = ep.directStreamUrl
      ? ['Прямой поток']
      : ep.embedUrl?.includes('rutube.ru')
        ? ['Rutube-плеер']
        : ep.embedUrl?.includes('vk')
          ? ['VK-плеер']
          : [parsed.hostname];

    return {
      number: epNum,
      title: label,
      duration: '—',
      thumbnail: poster,
      downloadUrl,
      sourceUrl: ep.url,
      dubbings,
      downloadable: ep.downloadable,
    };
  });

  return {
    title: parsed.title || parsed.hostname,
    platform: 'web',
    sourceUrl: parsed.url,
    poster,
    totalEpisodes: episodes.length,
    episodes,
  };
}

export async function fetchReleaseEpisodes(rawUrl: string): Promise<EpisodesResponse> {
  const rtPlaylistId = extractRutubePlaylistId(rawUrl);
  if (rtPlaylistId) {
    return fetchRutubePlaylistEpisodes(rawUrl, rtPlaylistId);
  }

  const alSlug = extractAnilibriaSlug(rawUrl);
  if (alSlug) {
    return fetchAnilibriaEpisodes(rawUrl, alSlug);
  }

  const avId = extractAnimeVostId(rawUrl);
  if (avId) {
    return fetchAnimeVostEpisodes(rawUrl, avId);
  }

  const a365Id = extractAnime365Id(rawUrl);
  if (a365Id) {
    return fetchAnime365Episodes(rawUrl, a365Id);
  }

  const yummySlug = extractYummyAnimeSlug(rawUrl);
  if (yummySlug) {
    return fetchYummyAnimeEpisodes(rawUrl, yummySlug);
  }

  return fetchSmartWebEpisodes(rawUrl);
}

import type {
  FavoriteItem,
  FavoriteUpsertPayload,
  VideoSearchResult,
  WatchHistoryItem,
} from './types.ts';
import { normalizeWatchUrlKey } from './watchHistory.ts';

export const MAX_FAVORITE_ITEMS = 120;

/**
 * Deterministic, filesystem- & URL-safe ID for a FavoriteItem based on normalized media URL.
 */
export function buildFavoriteId(rawUrl: string): string {
  const key = normalizeWatchUrlKey(rawUrl);
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < key.length; i++) {
    const c = key.charCodeAt(i);
    h1 ^= c;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= c + i;
    h2 = Math.imul(h2, 0x85ebca6b);
  }
  const part1 = (h1 >>> 0).toString(16).padStart(8, '0');
  const part2 = (h2 >>> 0).toString(16).padStart(8, '0');
  return `fav_${part1}${part2}`;
}

export function findFavoriteByUrl(
  items: FavoriteItem[],
  rawUrl?: string,
): FavoriteItem | undefined {
  if (!rawUrl) return undefined;
  const targetKey = normalizeWatchUrlKey(rawUrl);
  if (!targetKey) return undefined;
  const targetId = buildFavoriteId(rawUrl);
  return items.find(
    (entry) => entry.id === targetId || normalizeWatchUrlKey(entry.url) === targetKey,
  );
}

export function isUrlFavorited(items: FavoriteItem[], rawUrl?: string): boolean {
  return Boolean(findFavoriteByUrl(items, rawUrl));
}

export function upsertFavoriteItem(
  items: FavoriteItem[],
  payload: FavoriteUpsertPayload,
  nowIso: string = new Date().toISOString(),
): { item: FavoriteItem; items: FavoriteItem[] } {
  const id = payload.id || buildFavoriteId(payload.url);
  const targetKey = normalizeWatchUrlKey(payload.url);
  const existing = items.find(
    (entry) => entry.id === id || normalizeWatchUrlKey(entry.url) === targetKey,
  );

  const nextItem: FavoriteItem = {
    id: existing?.id || id,
    title: payload.title.trim() || existing?.title || 'Видео',
    url: payload.url.trim(),
    platform: payload.platform || existing?.platform || 'web',
    channel: payload.channel?.trim() || existing?.channel || '',
    duration: payload.duration?.trim() || existing?.duration || '—',
    durationSeconds:
      typeof payload.durationSeconds === 'number' && payload.durationSeconds > 0
        ? Math.floor(payload.durationSeconds)
        : existing?.durationSeconds,
    thumbnail: payload.thumbnail || existing?.thumbnail,
    hasEpisodes:
      typeof payload.hasEpisodes === 'boolean'
        ? payload.hasEpisodes
        : existing?.hasEpisodes,
    episodesCount:
      typeof payload.episodesCount === 'number' && payload.episodesCount > 0
        ? Math.floor(payload.episodesCount)
        : existing?.episodesCount,
    addedAt: existing?.addedAt || nowIso,
  };

  const remaining = items.filter(
    (entry) => entry.id !== nextItem.id && normalizeWatchUrlKey(entry.url) !== targetKey,
  );
  const nextList = [nextItem, ...remaining].slice(0, MAX_FAVORITE_ITEMS);
  return { item: nextItem, items: nextList };
}

export function removeFavoriteItem(items: FavoriteItem[], idOrUrl: string): FavoriteItem[] {
  const trimmed = idOrUrl.trim();
  if (!trimmed) return items;
  const key = normalizeWatchUrlKey(trimmed);
  return items.filter(
    (entry) => entry.id !== trimmed && normalizeWatchUrlKey(entry.url) !== key,
  );
}

export function toggleFavoriteItem(
  items: FavoriteItem[],
  payload: FavoriteUpsertPayload,
  nowIso: string = new Date().toISOString(),
): { added: boolean; item: FavoriteItem; items: FavoriteItem[] } {
  const existing = findFavoriteByUrl(items, payload.url);
  if (existing) {
    return {
      added: false,
      item: existing,
      items: removeFavoriteItem(items, existing.id),
    };
  }
  const result = upsertFavoriteItem(items, payload, nowIso);
  return {
    added: true,
    item: result.item,
    items: result.items,
  };
}

export function favoriteFromSearchResult(video: VideoSearchResult): FavoriteUpsertPayload {
  return {
    title: video.title,
    url: video.url,
    platform: video.platform,
    channel: video.channel,
    duration: video.duration,
    durationSeconds: video.durationSeconds,
    thumbnail: video.thumbnail,
    hasEpisodes: video.hasEpisodes,
    episodesCount: video.episodesCount,
  };
}

export function favoriteFromWatchHistory(item: WatchHistoryItem): FavoriteUpsertPayload {
  const targetUrl = item.seriesUrl || item.activeUrl;
  const isSeries = item.kind === 'series' || Boolean(item.seriesUrl);
  return {
    title: item.title,
    url: targetUrl,
    platform: item.platform,
    channel: item.channel,
    duration: item.durationSeconds > 0 ? '' : '—',
    durationSeconds: item.durationSeconds > 0 ? item.durationSeconds : undefined,
    thumbnail: item.thumbnail,
    hasEpisodes: isSeries,
    episodesCount: item.totalEpisodes,
  };
}

export function searchResultFromFavorite(fav: FavoriteItem): VideoSearchResult {
  return {
    id: fav.id,
    title: fav.title,
    url: fav.url,
    platform: fav.platform,
    channel: fav.channel,
    duration: fav.duration || '—',
    durationSeconds: fav.durationSeconds,
    thumbnail: fav.thumbnail,
    hasEpisodes: fav.hasEpisodes,
    episodesCount: fav.episodesCount,
    downloadableHint: 'extractor',
  };
}

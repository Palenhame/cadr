import type {
  EpisodeItem,
  EpisodeProgressRecord,
  WatchHistoryItem,
  WatchHistoryUpsertPayload,
  WatchItemKind,
} from './types.ts';
import { formatDuration } from './videoUtils.ts';

export const MAX_WATCH_HISTORY_ITEMS = 60;

/**
 * Normalizes a media/series URL into a stable deduplication key.
 */
export function normalizeWatchUrlKey(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) return '';
  try {
    const parsed = new URL(trimmed);
    const host = parsed.hostname.toLowerCase().replace(/^www\./, '');
    const pathname = parsed.pathname.replace(/\/+$/, '') || '/';
    // Preserve meaningful query params (like v= or oid=/id=), drop hash
    const search = parsed.search;
    return `${host}${pathname}${search}`;
  } catch {
    return trimmed.toLowerCase().replace(/\/+$/, '');
  }
}

/**
 * Deterministic, filesystem- & URL-safe ID for a WatchHistoryItem (no Node crypto dependency so it works in browser & server).
 */
export function buildWatchHistoryId(params: {
  seriesUrl?: string;
  activeUrl: string;
}): string {
  const key = normalizeWatchUrlKey(params.seriesUrl || params.activeUrl);
  // 64-bit FNV-1a style dual 32-bit hash for low collision risk and safe [a-z0-9_-] IDs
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
  return `wh_${part1}${part2}`;
}

/**
 * Extracts an episode number from a Russian or English episode title when present.
 */
export function extractEpisodeNumberFromTitle(title: string): number | undefined {
  if (!title) return undefined;
  const clean = title.trim();
  // Skip multi-episode ranges like "1-12 серии" or "серии 14-20"
  if (
    /(?:\d{1,3}\s*[-–—]\s*\d{1,3}\s*сери|сери[ияй]\s*\d{1,3}\s*[-–—]\s*\d{1,3}|вс[её][кх]?\s+сери)/i.test(
      clean,
    )
  ) {
    return undefined;
  }
  const m =
    clean.match(/(?:^|[^\p{L}\p{N}])(\d{1,4})\s*(?:-?[яй]\s*)?сери(?:я|и|ю)(?![\p{L}\p{N}])/iu) ||
    clean.match(/(?:^|[^\p{L}\p{N}])сери(?:я|и)\s*(\d{1,4})(?![\p{L}\p{N}])/iu) ||
    clean.match(/\bS\d{1,2}E0*(\d{1,4})\b/i) ||
    clean.match(/\b(?:ep|episode)\.?\s*0*(\d{1,4})\b/i);
  if (!m?.[1]) return undefined;
  const n = Number(m[1]);
  return Number.isFinite(n) && n > 0 && n <= 5000 ? n : undefined;
}

/**
 * Classifies a watch item as 'series' (playlists, multi-episode releases, episodic titles) or 'movie'.
 */
export function detectWatchItemKind(params: {
  kind?: WatchItemKind;
  seriesUrl?: string;
  totalEpisodes?: number;
  activeEpisodeNumber?: number;
  title?: string;
  activeTitle?: string;
}): WatchItemKind {
  if (params.kind === 'series' || params.kind === 'movie') {
    return params.kind;
  }
  if (params.seriesUrl || (params.totalEpisodes && params.totalEpisodes > 1)) {
    return 'series';
  }
  if (typeof params.activeEpisodeNumber === 'number' && params.activeEpisodeNumber > 0) {
    return 'series';
  }
  const combined = `${params.title || ''} ${params.activeTitle || ''}`;
  if (
    /(?:сезон|сери[яий]|эпизод|\bS\d{1,2}E\d{1,3}\b|плейлист)/i.test(combined) &&
    !/мультфильм.*фильм\b/i.test(combined)
  ) {
    return 'series';
  }
  return 'movie';
}

/**
 * Determines whether a video or episode has been effectively finished.
 */
export function isWatchCompleted(watchedSeconds: number, durationSeconds: number): boolean {
  if (!Number.isFinite(watchedSeconds) || !Number.isFinite(durationSeconds)) return false;
  if (durationSeconds < 30) return false;
  const ratio = watchedSeconds / durationSeconds;
  const remaining = durationSeconds - watchedSeconds;
  return ratio >= 0.92 || (durationSeconds >= 600 && remaining <= 30);
}

/**
 * Computes clamped watch percentage (0..100).
 */
export function computeWatchPercent(watchedSeconds: number, durationSeconds: number): number {
  if (!Number.isFinite(watchedSeconds) || !Number.isFinite(durationSeconds) || durationSeconds <= 0) {
    return 0;
  }
  return Math.max(0, Math.min(100, Math.round((watchedSeconds / durationSeconds) * 100)));
}

/**
 * Formats a concise Russian remaining-time label for Continue Watching cards.
 */
export function formatRemainingWatchLabel(
  watchedSeconds: number,
  durationSeconds: number,
  completed?: boolean,
): string {
  if (completed || isWatchCompleted(watchedSeconds, durationSeconds)) {
    return 'Просмотрено';
  }
  if (!Number.isFinite(durationSeconds) || durationSeconds <= 0) {
    return watchedSeconds >= 5 ? `На ${formatDuration(watchedSeconds)}` : 'Закреплено';
  }
  if (watchedSeconds < 5) {
    return `Длительность ${formatDuration(durationSeconds)}`;
  }
  const remainingSec = Math.max(0, Math.floor(durationSeconds - watchedSeconds));
  if (remainingSec < 60) {
    return 'Осталось < 1 мин';
  }
  const totalMin = Math.round(remainingSec / 60);
  if (totalMin < 60) {
    return `Осталось ${totalMin} мин`;
  }
  const hours = Math.floor(totalMin / 60);
  const mins = totalMin % 60;
  return mins > 0 ? `Осталось ${hours} ч ${mins} мин` : `Осталось ${hours} ч`;
}

/**
 * Formats current playback position + total duration (e.g. "08:30 / 21:42").
 */
export function formatWatchPosition(watchedSeconds: number, durationSeconds: number): string {
  const safeWatched = Math.max(0, Math.floor(watchedSeconds || 0));
  const safeDuration = Math.max(0, Math.floor(durationSeconds || 0));
  if (safeDuration > 0) {
    const watchedLabel =
      safeWatched > 0 ? formatDuration(Math.min(safeWatched, safeDuration)) : '0:00';
    return `${watchedLabel} / ${formatDuration(safeDuration)}`;
  }
  return safeWatched > 0 ? formatDuration(safeWatched) : '0:00';
}

/**
 * Inserts or updates a watch history entry, preserving per-episode progress for series/playlists
 * and keeping the most recently watched title first.
 */
export function upsertWatchHistoryItem(
  existingList: WatchHistoryItem[],
  payload: WatchHistoryUpsertPayload,
  nowIso = new Date().toISOString(),
): { item: WatchHistoryItem; items: WatchHistoryItem[] } {
  const id =
    payload.id && /^[a-zA-Z0-9_-]{4,80}$/.test(payload.id)
      ? payload.id
      : buildWatchHistoryId({
          seriesUrl: payload.seriesUrl,
          activeUrl: payload.activeUrl,
        });

  const existing = existingList.find((entry) => entry.id === id);

  const safeWatched = Math.max(0, Math.floor(payload.watchedSeconds || 0));
  const incomingDuration =
    typeof payload.durationSeconds === 'number' &&
    Number.isFinite(payload.durationSeconds) &&
    payload.durationSeconds > 0
      ? Math.floor(payload.durationSeconds)
      : 0;

  const isSameActiveEpisode =
    existing &&
    normalizeWatchUrlKey(existing.activeUrl) === normalizeWatchUrlKey(payload.activeUrl);

  const resolvedDuration =
    incomingDuration > 0
      ? incomingDuration
      : isSameActiveEpisode
        ? existing.durationSeconds
        : 0;

  // Preserve saved progress if a new open or pre-resume buffering event fires at 0..4s
  // for the exact same episode/movie (unless the user explicitly clicked "Restart from 0:00").
  const epKey = normalizeWatchUrlKey(payload.activeUrl);
  const prevEpRecord = existing?.episodeProgress?.[epKey];
  const isAccidentalLowRead = !payload.allowReset && safeWatched <= 4;
  const resolvedWatched =
    isAccidentalLowRead && isSameActiveEpisode && existing && existing.watchedSeconds > 5 && !existing.completed
      ? existing.watchedSeconds
      : isAccidentalLowRead && prevEpRecord && prevEpRecord.watchedSeconds > 5 && !prevEpRecord.completed
        ? prevEpRecord.watchedSeconds
        : safeWatched;

  const completed = isWatchCompleted(resolvedWatched, resolvedDuration);
  const episodeNumber =
    payload.activeEpisodeNumber ??
    extractEpisodeNumberFromTitle(payload.activeEpisodeTitle || payload.activeTitle || '');

  const kind = detectWatchItemKind({
    kind: payload.kind ?? existing?.kind,
    seriesUrl: payload.seriesUrl ?? existing?.seriesUrl,
    totalEpisodes: payload.totalEpisodes ?? existing?.totalEpisodes,
    activeEpisodeNumber: episodeNumber,
    title: payload.title || existing?.title,
    activeTitle: payload.activeTitle || existing?.activeTitle,
  });

  const nextEpisodeProgress: Record<string, EpisodeProgressRecord> | undefined =
    kind === 'series' || existing?.episodeProgress
      ? { ...(existing?.episodeProgress ?? {}) }
      : undefined;

  if (nextEpisodeProgress && epKey) {
    const prevRec = nextEpisodeProgress[epKey];
    const bestDuration = resolvedDuration || prevRec?.durationSeconds || 0;
    const epCompleted = completed || (prevRec?.completed && resolvedWatched === 0 ? true : false);
    nextEpisodeProgress[epKey] = {
      episodeNumber: episodeNumber ?? prevRec?.episodeNumber ?? 1,
      episodeTitle: payload.activeEpisodeTitle ?? prevRec?.episodeTitle ?? payload.activeTitle,
      episodeUrl: payload.activeUrl,
      watchedSeconds: resolvedWatched,
      durationSeconds: bestDuration,
      completed: epCompleted,
      updatedAt: nowIso,
    };
  }

  const nextItem: WatchHistoryItem = {
    id,
    kind,
    title: (payload.title || existing?.title || 'Видео').trim(),
    platform: payload.platform || existing?.platform || 'web',
    channel: (payload.channel || existing?.channel || '').trim() || 'Кадр',
    thumbnail: payload.thumbnail || existing?.thumbnail,
    seriesUrl: payload.seriesUrl || existing?.seriesUrl,
    totalEpisodes:
      payload.totalEpisodes && payload.totalEpisodes > 0
        ? payload.totalEpisodes
        : existing?.totalEpisodes,
    activeUrl: payload.activeUrl,
    activeTitle: (payload.activeTitle || payload.title || existing?.activeTitle || 'Видео').trim(),
    activeEpisodeNumber: episodeNumber,
    activeEpisodeTitle: payload.activeEpisodeTitle ?? payload.activeTitle ?? existing?.activeEpisodeTitle,
    watchedSeconds: resolvedWatched,
    durationSeconds: resolvedDuration,
    completed,
    episodeProgress: nextEpisodeProgress,
    pinnedAt: existing?.pinnedAt ?? nowIso,
    updatedAt: nowIso,
  };

  const remaining = existingList.filter((entry) => entry.id !== id);
  const nextList = [nextItem, ...remaining].slice(0, MAX_WATCH_HISTORY_ITEMS);
  return { item: nextItem, items: nextList };
}

/**
 * Removes an item from watch history by ID.
 */
export function removeWatchHistoryItem(
  existingList: WatchHistoryItem[],
  id: string,
): WatchHistoryItem[] {
  return existingList.filter((entry) => entry.id !== id);
}

/**
 * Finds the current, previous, and next episodes in a release episode list.
 */
export function findEpisodeNeighbors(
  episodes: EpisodeItem[],
  currentEpisodeNumber?: number,
  currentEpisodeUrl?: string,
): {
  currentIndex: number;
  prev: EpisodeItem | null;
  current: EpisodeItem | null;
  next: EpisodeItem | null;
} {
  if (!episodes || episodes.length === 0) {
    return { currentIndex: -1, prev: null, current: null, next: null };
  }

  const normalizedUrl = currentEpisodeUrl ? normalizeWatchUrlKey(currentEpisodeUrl) : '';
  let idx = -1;

  if (normalizedUrl) {
    idx = episodes.findIndex(
      (ep) =>
        normalizeWatchUrlKey(ep.downloadUrl) === normalizedUrl ||
        normalizeWatchUrlKey(ep.sourceUrl) === normalizedUrl,
    );
  }
  if (idx === -1 && typeof currentEpisodeNumber === 'number') {
    idx = episodes.findIndex((ep) => ep.number === currentEpisodeNumber);
  }

  if (idx === -1) {
    return { currentIndex: -1, prev: null, current: null, next: null };
  }

  return {
    currentIndex: idx,
    prev: idx > 0 ? episodes[idx - 1] : null,
    current: episodes[idx],
    next: idx < episodes.length - 1 ? episodes[idx + 1] : null,
  };
}

/**
 * Looks up saved watch progress for a specific episode URL inside a WatchHistoryItem.
 */
export function getSavedEpisodeProgress(
  historyItem: WatchHistoryItem | undefined,
  episodeUrl: string,
  episodeNumber?: number,
): EpisodeProgressRecord | undefined {
  if (!historyItem) return undefined;
  const key = normalizeWatchUrlKey(episodeUrl);
  if (historyItem.episodeProgress?.[key]) {
    return historyItem.episodeProgress[key];
  }
  if (historyItem.episodeProgress && typeof episodeNumber === 'number') {
    const byNum = Object.values(historyItem.episodeProgress).find(
      (rec) => rec.episodeNumber === episodeNumber,
    );
    if (byNum) return byNum;
  }
  if (normalizeWatchUrlKey(historyItem.activeUrl) === key) {
    return {
      episodeNumber: historyItem.activeEpisodeNumber ?? episodeNumber ?? 1,
      episodeTitle: historyItem.activeEpisodeTitle,
      episodeUrl: historyItem.activeUrl,
      watchedSeconds: historyItem.watchedSeconds,
      durationSeconds: historyItem.durationSeconds,
      completed: historyItem.completed,
      updatedAt: historyItem.updatedAt,
    };
  }
  return undefined;
}

export interface LocalWatchBackupEntry {
  id: string;
  activeUrl: string;
  watchedSeconds: number;
  durationSeconds: number;
  updatedAt: string;
}

/**
 * Reconciles server watch history with a local browser backup (captured via localStorage
 * right before tab close/backgrounding), adopting any newer local timestamp so the user
 * never loses their stop point if a background network flush was cut short.
 */
export function reconcileWatchHistoryWithLocalBackup(
  serverItems: WatchHistoryItem[],
  backups: Record<string, LocalWatchBackupEntry>,
): WatchHistoryItem[] {
  if (!backups || Object.keys(backups).length === 0) return serverItems;
  return serverItems.map((item) => {
    const backup = backups[item.id];
    if (!backup) return item;
    if (normalizeWatchUrlKey(backup.activeUrl) !== normalizeWatchUrlKey(item.activeUrl)) {
      return item;
    }
    const serverTs = new Date(item.updatedAt).getTime() || 0;
    const backupTs = new Date(backup.updatedAt).getTime() || 0;
    const backupSec = Math.max(0, Math.floor(backup.watchedSeconds || 0));
    const bestDur =
      backup.durationSeconds > 0 && item.durationSeconds <= 0
        ? Math.floor(backup.durationSeconds)
        : item.durationSeconds;

    // Adopt backup if it is strictly newer, or if server is stuck at <= 4s while backup has real progress
    const shouldAdopt =
      (backupTs > serverTs && (backupSec > 4 || backupSec !== item.watchedSeconds)) ||
      (item.watchedSeconds <= 4 && backupSec > 5 && !item.completed);

    if (!shouldAdopt) return item;

    const epKey = normalizeWatchUrlKey(item.activeUrl);
    const nextEpProgress = item.episodeProgress
      ? {
          ...item.episodeProgress,
          ...(epKey && item.episodeProgress[epKey]
            ? {
                [epKey]: {
                  ...item.episodeProgress[epKey],
                  watchedSeconds: backupSec,
                  durationSeconds: bestDur || item.episodeProgress[epKey].durationSeconds,
                  completed: isWatchCompleted(backupSec, bestDur || item.episodeProgress[epKey].durationSeconds),
                  updatedAt: backup.updatedAt,
                },
              }
            : {}),
        }
      : undefined;

    return {
      ...item,
      watchedSeconds: backupSec,
      durationSeconds: bestDur,
      completed: isWatchCompleted(backupSec, bestDur),
      episodeProgress: nextEpProgress,
      updatedAt: backupTs > serverTs ? backup.updatedAt : item.updatedAt,
    };
  });
}

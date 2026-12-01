import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import type {
  FavoriteItem,
  FavoriteUpsertPayload,
  LibraryVideo,
  SearchHistoryEntry,
  SearchResponse,
  TokenStats,
  WatchHistoryItem,
  WatchHistoryUpsertPayload,
} from '../src/shared/types.ts';
import {
  removeFavoriteItem,
  upsertFavoriteItem,
} from '../src/shared/favorites.ts';
import {
  removeWatchHistoryItem,
  upsertWatchHistoryItem,
} from '../src/shared/watchHistory.ts';
import { resolveSafeVideoPath } from './security.ts';

export const DATA_DIR = path.resolve(process.env.KADR_DATA_DIR || 'data');
export const VIDEOS_DIR = path.join(DATA_DIR, 'videos');
const LIBRARY_FILE = path.join(DATA_DIR, 'library.json');
const WATCH_HISTORY_FILE = path.join(DATA_DIR, 'watch_history.json');
const FAVORITES_FILE = path.join(DATA_DIR, 'favorites.json');
const CACHE_FILE = path.join(DATA_DIR, 'cache.json');
const STATS_FILE = path.join(DATA_DIR, 'stats.json');

const CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_CACHE_ENTRIES = 200;
const MAX_HISTORY_ENTRIES = 40;

interface CacheEntry {
  key: string;
  storedAt: number;
  response: SearchResponse;
}

let writeQueue: Promise<void> = Promise.resolve();

function serializeWrite<T>(fn: () => Promise<T>): Promise<T> {
  const result = writeQueue.then(fn, fn);
  writeQueue = result.then(
    () => undefined,
    () => undefined,
  );
  return result;
}

export async function ensureStorageDirs(): Promise<void> {
  await fs.mkdir(VIDEOS_DIR, { recursive: true });
}

async function readJsonFile<T>(filePath: string, fallback: T): Promise<T> {
  try {
    const raw = await fs.readFile(filePath, 'utf8');
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

async function writeJsonFile(filePath: string, data: unknown): Promise<void> {
  await ensureStorageDirs();
  const tmpPath = `${filePath}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  await fs.writeFile(tmpPath, JSON.stringify(data, null, 2), 'utf8');
  await fs.rename(tmpPath, filePath);
}

// --- Library ---

export async function getLibraryVideos(): Promise<LibraryVideo[]> {
  await ensureStorageDirs();
  const videos = await readJsonFile<LibraryVideo[]>(LIBRARY_FILE, []);
  const verified: LibraryVideo[] = [];

  for (const video of videos) {
    const hasDriveCopy = Boolean(video.driveFileId);
    let hasLocalFile = false;
    try {
      const filePath = resolveSafeVideoPath(VIDEOS_DIR, video.fileName);
      await fs.access(filePath);
      hasLocalFile = true;
    } catch {
      hasLocalFile = false;
    }

    if (hasLocalFile) {
      verified.push({
        ...video,
        storageLocation: hasDriveCopy ? 'both' : 'local',
      });
    } else if (hasDriveCopy) {
      verified.push({
        ...video,
        storageLocation: 'drive',
      });
    }
  }

  return verified.sort(
    (a, b) => new Date(b.downloadedAt).getTime() - new Date(a.downloadedAt).getTime(),
  );
}

export async function getLibraryVideoById(id: string): Promise<LibraryVideo | null> {
  const videos = await getLibraryVideos();
  return videos.find((v) => v.id === id) ?? null;
}

export async function addLibraryVideo(video: LibraryVideo): Promise<LibraryVideo> {
  return serializeWrite(async () => {
    const videos = await readJsonFile<LibraryVideo[]>(LIBRARY_FILE, []);
    const filtered = videos.filter((v) => v.id !== video.id);
    filtered.unshift(video);
    await writeJsonFile(LIBRARY_FILE, filtered);
    return video;
  });
}

export async function updateLibraryVideoProgress(
  id: string,
  watchedSeconds: number,
): Promise<LibraryVideo | null> {
  return serializeWrite(async () => {
    const videos = await readJsonFile<LibraryVideo[]>(LIBRARY_FILE, []);
    const target = videos.find((v) => v.id === id);
    if (!target) return null;
    target.watchedSeconds = Math.max(0, Math.floor(watchedSeconds));
    await writeJsonFile(LIBRARY_FILE, videos);
    return target;
  });
}

export async function updateLibraryVideoDriveState(
  id: string,
  patch: Partial<
    Pick<
      LibraryVideo,
      'storageLocation' | 'driveFileId' | 'driveFileName' | 'driveWebViewLink' | 'uploadedToDriveAt'
    >
  >,
): Promise<LibraryVideo | null> {
  return serializeWrite(async () => {
    const videos = await readJsonFile<LibraryVideo[]>(LIBRARY_FILE, []);
    const target = videos.find((v) => v.id === id);
    if (!target) return null;
    Object.assign(target, patch);
    await writeJsonFile(LIBRARY_FILE, videos);
    return target;
  });
}

export async function deleteLibraryVideo(id: string): Promise<boolean> {
  return serializeWrite(async () => {
    const videos = await readJsonFile<LibraryVideo[]>(LIBRARY_FILE, []);
    const target = videos.find((v) => v.id === id);
    if (!target) return false;

    try {
      const filePath = resolveSafeVideoPath(VIDEOS_DIR, target.fileName);
      await fs.unlink(filePath);
    } catch {
      // Ignore if file already removed
    }

    const remaining = videos.filter((v) => v.id !== id);
    await writeJsonFile(LIBRARY_FILE, remaining);
    return true;
  });
}

// --- Continue Watching / Watch History ---

export async function getWatchHistory(): Promise<WatchHistoryItem[]> {
  await ensureStorageDirs();
  const items = await readJsonFile<WatchHistoryItem[]>(WATCH_HISTORY_FILE, []);
  if (!Array.isArray(items)) return [];
  return [...items].sort(
    (a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime(),
  );
}

export async function upsertWatchHistoryEntry(
  payload: WatchHistoryUpsertPayload,
): Promise<{ item: WatchHistoryItem; items: WatchHistoryItem[] }> {
  return serializeWrite(async () => {
    const existing = await readJsonFile<WatchHistoryItem[]>(WATCH_HISTORY_FILE, []);
    const safeList = Array.isArray(existing) ? existing : [];
    const result = upsertWatchHistoryItem(safeList, payload);
    await writeJsonFile(WATCH_HISTORY_FILE, result.items);
    return result;
  });
}

export async function deleteWatchHistoryEntry(id: string): Promise<boolean> {
  return serializeWrite(async () => {
    const existing = await readJsonFile<WatchHistoryItem[]>(WATCH_HISTORY_FILE, []);
    const safeList = Array.isArray(existing) ? existing : [];
    const next = removeWatchHistoryItem(safeList, id);
    if (next.length === safeList.length) return false;
    await writeJsonFile(WATCH_HISTORY_FILE, next);
    return true;
  });
}

// --- Favorites ---

export async function getFavorites(): Promise<FavoriteItem[]> {
  await ensureStorageDirs();
  const items = await readJsonFile<FavoriteItem[]>(FAVORITES_FILE, []);
  if (!Array.isArray(items)) return [];
  return [...items].sort(
    (a, b) => new Date(b.addedAt).getTime() - new Date(a.addedAt).getTime(),
  );
}

export async function upsertFavoriteEntry(
  payload: FavoriteUpsertPayload,
): Promise<{ item: FavoriteItem; items: FavoriteItem[] }> {
  return serializeWrite(async () => {
    const existing = await readJsonFile<FavoriteItem[]>(FAVORITES_FILE, []);
    const safeList = Array.isArray(existing) ? existing : [];
    const result = upsertFavoriteItem(safeList, payload);
    await writeJsonFile(FAVORITES_FILE, result.items);
    return result;
  });
}

export async function deleteFavoriteEntry(id: string): Promise<{ removed: boolean; items: FavoriteItem[] }> {
  return serializeWrite(async () => {
    const existing = await readJsonFile<FavoriteItem[]>(FAVORITES_FILE, []);
    const safeList = Array.isArray(existing) ? existing : [];
    const next = removeFavoriteItem(safeList, id);
    if (next.length === safeList.length) return { removed: false, items: safeList };
    await writeJsonFile(FAVORITES_FILE, next);
    return { removed: true, items: next };
  });
}

// --- Search Cache (0-token repeat queries) ---

export async function getCachedSearch(key: string): Promise<SearchResponse | null> {
  const entries = await readJsonFile<CacheEntry[]>(CACHE_FILE, []);
  const now = Date.now();
  const hit = entries.find((e) => e.key === key && now - e.storedAt < CACHE_TTL_MS);
  return hit ? hit.response : null;
}

export async function setCachedSearch(
  key: string,
  response: SearchResponse,
): Promise<void> {
  await serializeWrite(async () => {
    const entries = await readJsonFile<CacheEntry[]>(CACHE_FILE, []);
    const now = Date.now();
    const fresh = entries.filter(
      (e) => e.key !== key && now - e.storedAt < CACHE_TTL_MS,
    );
    fresh.unshift({ key, storedAt: now, response });
    await writeJsonFile(CACHE_FILE, fresh.slice(0, MAX_CACHE_ENTRIES));
  });
}

export async function clearSearchCache(): Promise<number> {
  return serializeWrite(async () => {
    const entries = await readJsonFile<CacheEntry[]>(CACHE_FILE, []);
    const count = entries.length;
    await writeJsonFile(CACHE_FILE, []);
    return count;
  });
}

export async function getCachedSearchCount(): Promise<number> {
  const entries = await readJsonFile<CacheEntry[]>(CACHE_FILE, []);
  const now = Date.now();
  return entries.filter((e) => now - e.storedAt < CACHE_TTL_MS).length;
}

// --- Token Usage & Savings Stats ---

const DEFAULT_STATS: Omit<TokenStats, 'cachedQueriesCount'> = {
  totalRequests: 0,
  apiCalls: 0,
  cacheHits: 0,
  promptTokens: 0,
  outputTokens: 0,
  totalTokens: 0,
  estimatedTokensSaved: 0,
  history: [],
};

export async function getTokenStats(): Promise<TokenStats> {
  const stored = await readJsonFile<Omit<TokenStats, 'cachedQueriesCount'>>(
    STATS_FILE,
    DEFAULT_STATS,
  );
  const cachedQueriesCount = await getCachedSearchCount();
  return {
    ...DEFAULT_STATS,
    ...stored,
    cachedQueriesCount,
  };
}

export async function recordSearchUsage(params: {
  query: string;
  scope: SearchHistoryEntry['scope'];
  model: string;
  promptTokens: number;
  outputTokens: number;
  totalTokens: number;
  cached: boolean;
  estimatedTokensSaved: number;
  resultCount: number;
}): Promise<void> {
  await serializeWrite(async () => {
    const stats = await readJsonFile<Omit<TokenStats, 'cachedQueriesCount'>>(
      STATS_FILE,
      DEFAULT_STATS,
    );

    stats.totalRequests += 1;
    if (params.cached) {
      stats.cacheHits += 1;
    } else {
      stats.apiCalls += 1;
    }
    stats.promptTokens += params.promptTokens;
    stats.outputTokens += params.outputTokens;
    stats.totalTokens += params.totalTokens;
    stats.estimatedTokensSaved += params.estimatedTokensSaved;

    const entry: SearchHistoryEntry = {
      id: crypto.randomUUID(),
      query: params.query,
      scope: params.scope,
      model: params.model,
      totalTokens: params.totalTokens,
      cached: params.cached,
      resultCount: params.resultCount,
      timestamp: new Date().toISOString(),
    };

    stats.history = [entry, ...(stats.history || [])].slice(0, MAX_HISTORY_ENTRIES);
    await writeJsonFile(STATS_FILE, stats);
  });
}

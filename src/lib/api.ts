import type {
  DiscoveryChatTurnRequest,
  DiscoveryChatTurnResponse,
  DownloadJob,
  EconomyMode,
  EpisodesResponse,
  FavoriteItem,
  FavoriteUpsertPayload,
  LibraryVideo,
  PreviewInfo,
  SearchClarificationTurn,
  SearchProgressEvent,
  SearchResponse,
  SearchScope,
  SelectedTitlePick,
  TokenStats,
  VideoQuality,
  WatchHistoryItem,
  WatchHistoryUpsertPayload,
} from '../shared/types';

async function handleJson<T>(res: Response): Promise<T> {
  const data = (await res.json().catch(() => ({}))) as { error?: string } & T;
  if (!res.ok) {
    throw new Error(data.error || `Ошибка сервера (${res.status})`);
  }
  return data;
}

export async function apiDiscoveryChatTurn(
  payload: DiscoveryChatTurnRequest,
  signal?: AbortSignal,
): Promise<DiscoveryChatTurnResponse> {
  const res = await fetch('/api/discovery/chat', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
    signal,
  });
  return handleJson<DiscoveryChatTurnResponse>(res);
}

export async function apiSearchVideos(params: {
  query: string;
  scope: SearchScope;
  economyMode: EconomyMode;
  forceRefresh?: boolean;
  depth?: number;
  excludeUrls?: string[];
  clarifications?: SearchClarificationTurn[];
  selectedTitle?: SelectedTitlePick;
}): Promise<SearchResponse> {
  const res = await fetch('/api/search', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(params),
  });
  return handleJson<SearchResponse>(res);
}

type SearchStreamFrame =
  | { type: 'progress'; event: SearchProgressEvent }
  | { type: 'result'; data: SearchResponse }
  | { type: 'error'; error: string };

export async function apiSearchVideosStream(
  params: {
    query: string;
    scope: SearchScope;
    economyMode: EconomyMode;
    forceRefresh?: boolean;
    depth?: number;
    excludeUrls?: string[];
    clarifications?: SearchClarificationTurn[];
    selectedTitle?: SelectedTitlePick;
  },
  onProgress?: (event: SearchProgressEvent) => void,
  signal?: AbortSignal,
): Promise<SearchResponse> {
  const res = await fetch('/api/search/stream', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/x-ndjson, application/json',
    },
    body: JSON.stringify(params),
    signal,
  });

  if (!res.ok) {
    return handleJson<SearchResponse>(res);
  }

  const contentType = (res.headers.get('content-type') || '').toLowerCase();
  if (!res.body || contentType.includes('application/json')) {
    return handleJson<SearchResponse>(res);
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let finalResult: SearchResponse | null = null;

  const processLine = (line: string) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let frame: SearchStreamFrame;
    try {
      frame = JSON.parse(trimmed) as SearchStreamFrame;
    } catch {
      return;
    }
    if (frame.type === 'progress' && frame.event) {
      onProgress?.(frame.event);
    } else if (frame.type === 'result' && frame.data) {
      finalResult = frame.data;
    } else if (frame.type === 'error') {
      throw new Error(frame.error || 'Не удалось выполнить поиск видео');
    }
  };

  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let newlineIndex = buffer.indexOf('\n');
    while (newlineIndex !== -1) {
      const line = buffer.slice(0, newlineIndex);
      buffer = buffer.slice(newlineIndex + 1);
      processLine(line);
      newlineIndex = buffer.indexOf('\n');
    }
  }

  buffer += decoder.decode();
  if (buffer.trim()) {
    processLine(buffer);
  }

  if (!finalResult) {
    throw new Error('Сервер завершил поиск без результата. Попробуйте повторить запрос.');
  }

  return finalResult;
}

export async function apiFetchEpisodes(url: string): Promise<EpisodesResponse> {
  const res = await fetch(`/api/episodes?url=${encodeURIComponent(url)}`);
  return handleJson<EpisodesResponse>(res);
}

const recentPrefetches = new Map<string, number>();

export function apiPrefetchPreview(
  url: string,
  quality: VideoQuality = 'best',
  hints?: { title?: string; durationSeconds?: number; startSeconds?: number },
): void {
  const trimmed = url.trim();
  if (!trimmed || !/^https?:\/\//i.test(trimmed)) return;
  const key = `${trimmed.toLowerCase()}|${quality}|${Math.floor((hints?.startSeconds ?? 0) / 30)}`;
  const now = Date.now();
  const prev = recentPrefetches.get(key);
  if (prev && now - prev < 60_000) return;
  recentPrefetches.set(key, now);
  if (recentPrefetches.size > 60) {
    const oldest = recentPrefetches.keys().next().value;
    if (oldest) recentPrefetches.delete(oldest);
  }

  const qs = new URLSearchParams({ url: trimmed, quality });
  if (hints?.title && hints.title.trim()) {
    qs.set('title', hints.title.trim().slice(0, 160));
  }
  if (typeof hints?.durationSeconds === 'number' && hints.durationSeconds > 0) {
    qs.set('duration', String(Math.round(hints.durationSeconds)));
  }
  if (typeof hints?.startSeconds === 'number' && hints.startSeconds >= 5) {
    qs.set('start', String(Math.floor(hints.startSeconds)));
  }
  void fetch(`/api/preview/prefetch?${qs.toString()}`, { priority: 'low' } as RequestInit).catch(
    () => {},
  );
}

export async function apiResolvePreview(
  url: string,
  signal?: AbortSignal,
  quality: VideoQuality = 'best',
  hints?: { title?: string; durationSeconds?: number; startSeconds?: number },
): Promise<PreviewInfo> {
  const qs = new URLSearchParams({ url, quality });
  if (hints?.title && hints.title.trim()) {
    qs.set('title', hints.title.trim());
  }
  if (typeof hints?.durationSeconds === 'number' && hints.durationSeconds > 0) {
    qs.set('duration', String(Math.round(hints.durationSeconds)));
  }
  if (typeof hints?.startSeconds === 'number' && hints.startSeconds >= 5) {
    qs.set('start', String(Math.floor(hints.startSeconds)));
  }
  const res = await fetch(`/api/preview/resolve?${qs.toString()}`, {
    signal,
  });
  return handleJson<PreviewInfo>(res);
}

export async function apiFetchDownloads(): Promise<DownloadJob[]> {
  const res = await fetch('/api/downloads');
  const data = await handleJson<{ jobs: DownloadJob[] }>(res);
  return data.jobs;
}

export async function apiStartDownload(params: {
  url: string;
  title?: string;
  channel?: string;
  thumbnail?: string;
  quality?: VideoQuality;
}): Promise<DownloadJob> {
  const res = await fetch('/api/downloads', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(params),
  });
  const data = await handleJson<{ job: DownloadJob }>(res);
  return data.job;
}

export async function apiCancelDownload(jobId: string): Promise<void> {
  const res = await fetch(`/api/downloads/${encodeURIComponent(jobId)}`, {
    method: 'DELETE',
  });
  await handleJson<{ ok: boolean }>(res);
}

export async function apiClearFinishedDownloads(): Promise<number> {
  const res = await fetch('/api/downloads/finished', { method: 'DELETE' });
  const data = await handleJson<{ removed: number }>(res);
  return data.removed;
}

export async function apiFetchLibrary(): Promise<LibraryVideo[]> {
  const res = await fetch('/api/library');
  const data = await handleJson<{ videos: LibraryVideo[] }>(res);
  return data.videos;
}

export async function apiUpdateWatchProgress(
  videoId: string,
  watchedSeconds: number,
  options?: { keepalive?: boolean },
): Promise<void> {
  await fetch(`/api/library/${encodeURIComponent(videoId)}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ watchedSeconds: Math.max(0, Math.floor(watchedSeconds)) }),
    keepalive: options?.keepalive,
  }).catch(() => {});
}

export function apiSendLibraryProgressBeacon(
  videoId: string,
  watchedSeconds: number,
): void {
  const url = `/api/library/${encodeURIComponent(videoId)}/progress`;
  const body = JSON.stringify({ watchedSeconds: Math.max(0, Math.floor(watchedSeconds)) });
  try {
    if (typeof navigator !== 'undefined' && typeof navigator.sendBeacon === 'function') {
      const ok = navigator.sendBeacon(
        url,
        new Blob([body], { type: 'application/json' }),
      );
      if (ok) return;
    }
  } catch {
    // Fall through to keepalive fetch
  }
  void apiUpdateWatchProgress(videoId, watchedSeconds, { keepalive: true });
}

export async function apiDeleteLibraryVideo(
  videoId: string,
  options?: { deleteFromDrive?: boolean; accessToken?: string | null },
): Promise<void> {
  const qs = options?.deleteFromDrive ? '?deleteFromDrive=1' : '';
  const headers: Record<string, string> = {};
  if (options?.accessToken) {
    headers.Authorization = `Bearer ${options.accessToken}`;
  }
  const res = await fetch(`/api/library/${encodeURIComponent(videoId)}${qs}`, {
    method: 'DELETE',
    headers,
  });
  await handleJson<{ ok: boolean }>(res);
}

export async function apiFetchWatchHistory(): Promise<WatchHistoryItem[]> {
  const res = await fetch('/api/watch-history');
  const data = await handleJson<{ items: WatchHistoryItem[] }>(res);
  return data.items;
}

export async function apiUpsertWatchHistory(
  payload: WatchHistoryUpsertPayload,
  options?: { keepalive?: boolean },
): Promise<{ item: WatchHistoryItem; items: WatchHistoryItem[] }> {
  const res = await fetch('/api/watch-history', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
    keepalive: options?.keepalive,
  });
  return handleJson<{ item: WatchHistoryItem; items: WatchHistoryItem[] }>(res);
}

export function apiSendWatchHistoryBeacon(payload: WatchHistoryUpsertPayload): void {
  const body = JSON.stringify(payload);
  try {
    if (typeof navigator !== 'undefined' && typeof navigator.sendBeacon === 'function') {
      const ok = navigator.sendBeacon(
        '/api/watch-history',
        new Blob([body], { type: 'application/json' }),
      );
      if (ok) return;
    }
  } catch {
    // Fall through to keepalive fetch
  }
  void fetch('/api/watch-history', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body,
    keepalive: true,
  }).catch(() => {});
}

export async function apiDeleteWatchHistory(id: string): Promise<void> {
  const res = await fetch(`/api/watch-history/${encodeURIComponent(id)}`, {
    method: 'DELETE',
  });
  await handleJson<{ ok: boolean }>(res);
}

export async function apiFetchFavorites(): Promise<FavoriteItem[]> {
  const res = await fetch('/api/favorites');
  const data = await handleJson<{ items: FavoriteItem[] }>(res);
  return data.items;
}

export async function apiAddFavorite(
  payload: FavoriteUpsertPayload,
): Promise<{ item: FavoriteItem; items: FavoriteItem[] }> {
  const res = await fetch('/api/favorites', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  return handleJson<{ item: FavoriteItem; items: FavoriteItem[] }>(res);
}

export async function apiRemoveFavorite(
  id: string,
): Promise<{ ok: boolean; items: FavoriteItem[] }> {
  const res = await fetch(`/api/favorites/${encodeURIComponent(id)}`, {
    method: 'DELETE',
  });
  return handleJson<{ ok: boolean; items: FavoriteItem[] }>(res);
}

export async function apiFetchDriveOffloads(): Promise<
  import('../shared/types').DriveOffloadJob[]
> {
  const res = await fetch('/api/drive/offloads');
  const data = await handleJson<{ jobs: import('../shared/types').DriveOffloadJob[] }>(res);
  return data.jobs;
}

export async function apiStartDriveOffload(params: {
  videoId: string;
  accessToken: string;
  deleteLocalAfterUpload: boolean;
}): Promise<import('../shared/types').DriveOffloadJob> {
  const res = await fetch(`/api/drive/offload/${encodeURIComponent(params.videoId)}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${params.accessToken}`,
    },
    body: JSON.stringify({
      deleteLocalAfterUpload: params.deleteLocalAfterUpload,
    }),
  });
  const data = await handleJson<{ job: import('../shared/types').DriveOffloadJob }>(res);
  return data.job;
}

export async function apiRestoreFromDrive(params: {
  videoId: string;
  accessToken: string;
}): Promise<LibraryVideo> {
  const res = await fetch(`/api/drive/restore/${encodeURIComponent(params.videoId)}`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${params.accessToken}`,
    },
  });
  const data = await handleJson<{ video: LibraryVideo }>(res);
  return data.video;
}

export async function apiCreateDriveStreamSession(params: {
  videoId: string;
  accessToken: string;
}): Promise<{ streamUrl: string; downloadUrl: string }> {
  const res = await fetch(`/api/drive/stream-session/${encodeURIComponent(params.videoId)}`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${params.accessToken}`,
    },
  });
  return handleJson<{ streamUrl: string; downloadUrl: string }>(res);
}

export async function apiRevokeDriveSessions(): Promise<void> {
  await fetch('/api/drive/revoke-sessions', { method: 'POST' }).catch(() => {});
}

export async function apiFetchTokenStats(): Promise<TokenStats> {
  const res = await fetch('/api/stats');
  return handleJson<TokenStats>(res);
}

export async function apiClearSearchCache(): Promise<number> {
  const res = await fetch('/api/cache', { method: 'DELETE' });
  const data = await handleJson<{ cleared: number }>(res);
  return data.cleared;
}

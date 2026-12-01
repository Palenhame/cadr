import { useEffect, useMemo, useState } from 'react';
import {
  Cloud,
  CloudDownload,
  CloudUpload,
  Download,
  ExternalLink,
  HardDrive,
  Heart,
  Link2,
  Loader2,
  LogOut,
  Play,
  Search,
  Trash2,
  X,
} from 'lucide-react';
import type {
  DownloadJob,
  DriveOffloadJob,
  FavoriteItem,
  FavoriteUpsertPayload,
  LibraryVideo,
  VideoQuality,
  VideoSearchResult,
  WatchHistoryItem,
} from '../shared/types';
import {
  formatBytes,
  formatSpeed,
  isSafeHttpUrl,
  MAX_TOTAL_MEDIA_BYTES,
  platformLabel,
} from '../shared/videoUtils';
import { favoriteFromWatchHistory, isUrlFavorited } from '../shared/favorites';
import { normalizeWatchUrlKey } from '../shared/watchHistory';
import { platformAccentClass } from '../lib/covers';
import { ContinueWatchingCard } from './ContinueWatchingCard';
import { FavoriteCard } from './FavoriteCard';
import { GoogleSignInButton } from './GoogleSignInButton';
import { VideoThumbnail } from './VideoThumbnail';

export type LibraryFilter =
  | 'all'
  | 'favorites'
  | 'continue'
  | 'series'
  | 'movies'
  | 'downloaded'
  | 'drive';

interface LibraryViewProps {
  videos: LibraryVideo[];
  watchHistory: WatchHistoryItem[];
  favorites: FavoriteItem[];
  downloads: DownloadJob[];
  quality: VideoQuality;
  initialFilter?: LibraryFilter;
  loadingNextWatchId: string | null;
  isLoading: boolean;
  googleUserEmail: string | null;
  isGoogleSigningIn: boolean;
  driveOffloads: DriveOffloadJob[];
  restoringVideoId: string | null;
  onGoogleSignIn: () => void;
  onGoogleLogout: () => void;
  onOffloadToDrive: (videoId: string, deleteLocalAfterUpload: boolean) => void;
  onRestoreFromDrive: (videoId: string) => void;
  onWatch: (video: LibraryVideo) => void;
  onPreviewVideo: (video: VideoSearchResult) => void;
  onDownloadVideo: (video: VideoSearchResult) => void;
  onOpenEpisodes: (video: VideoSearchResult) => void;
  onDelete: (videoId: string, deleteFromDrive: boolean) => void;
  onResumeWatch: (item: WatchHistoryItem) => void;
  onWatchNextEpisode: (item: WatchHistoryItem) => void;
  onOpenWatchEpisodes: (item: WatchHistoryItem) => void;
  onRemoveWatchHistory: (id: string) => void;
  onToggleFavorite: (payload: FavoriteUpsertPayload) => void;
  onGoToSearch: () => void;
  onOpenDirectUrl: () => void;
}

const FILTER_OPTIONS: Array<{ id: LibraryFilter; label: string }> = [
  { id: 'all', label: 'Все' },
  { id: 'favorites', label: 'Избранное' },
  { id: 'continue', label: 'Продолжить' },
  { id: 'series', label: 'Сериалы' },
  { id: 'movies', label: 'Фильмы' },
  { id: 'downloaded', label: 'Скачанные' },
  { id: 'drive', label: 'Google Диск' },
];

export function LibraryView({
  videos,
  watchHistory,
  favorites,
  downloads,
  quality,
  initialFilter = 'all',
  loadingNextWatchId,
  isLoading,
  googleUserEmail,
  isGoogleSigningIn,
  driveOffloads,
  restoringVideoId,
  onGoogleSignIn,
  onGoogleLogout,
  onOffloadToDrive,
  onRestoreFromDrive,
  onWatch,
  onPreviewVideo,
  onDownloadVideo,
  onOpenEpisodes,
  onDelete,
  onResumeWatch,
  onWatchNextEpisode,
  onOpenWatchEpisodes,
  onRemoveWatchHistory,
  onToggleFavorite,
  onGoToSearch,
  onOpenDirectUrl,
}: LibraryViewProps) {
  const [filterTab, setFilterTab] = useState<LibraryFilter>(initialFilter);
  const [filterText, setFilterText] = useState('');
  const [offloadModalVideo, setOffloadModalVideo] = useState<LibraryVideo | null>(null);
  const [deleteLocalChecked, setDeleteLocalChecked] = useState(true);
  const [deleteModalVideo, setDeleteModalVideo] = useState<LibraryVideo | null>(null);
  const [deleteFromDriveChecked, setDeleteFromDriveChecked] = useState(false);

  useEffect(() => {
    setFilterTab(initialFilter);
  }, [initialFilter]);

  const serverUsedBytes = useMemo(
    () =>
      videos
        .filter((item) => item.storageLocation !== 'drive')
        .reduce((acc, item) => acc + item.fileSizeBytes, 0),
    [videos],
  );
  const driveVideos = useMemo(
    () => videos.filter((item) => item.storageLocation === 'drive' || item.storageLocation === 'both'),
    [videos],
  );
  const driveTotalBytes = useMemo(
    () => driveVideos.reduce((acc, item) => acc + item.fileSizeBytes, 0),
    [driveVideos],
  );
  const quotaPercent = Math.min(100, Math.round((serverUsedBytes / MAX_TOTAL_MEDIA_BYTES) * 100));

  const offloadMap = useMemo(() => {
    const map = new Map<string, DriveOffloadJob>();
    for (const job of driveOffloads) {
      map.set(job.videoId, job);
    }
    return map;
  }, [driveOffloads]);

  const filteredFavorites = useMemo(() => {
    if (
      filterTab === 'continue' ||
      filterTab === 'downloaded' ||
      filterTab === 'drive'
    ) {
      return [];
    }
    const needle = filterText.trim().toLowerCase();
    return favorites.filter((item) => {
      const isSeries = Boolean(item.hasEpisodes || (item.episodesCount && item.episodesCount > 1));
      if (filterTab === 'series' && !isSeries) return false;
      if (filterTab === 'movies' && isSeries) return false;
      if (!needle) return true;
      return (
        item.title.toLowerCase().includes(needle) ||
        item.channel.toLowerCase().includes(needle)
      );
    });
  }, [favorites, filterTab, filterText]);

  const filteredWatchHistory = useMemo(() => {
    if (filterTab === 'favorites' || filterTab === 'downloaded' || filterTab === 'drive') return [];
    const needle = filterText.trim().toLowerCase();
    return watchHistory.filter((item) => {
      if (filterTab === 'series' && item.kind !== 'series') return false;
      if (filterTab === 'movies' && item.kind !== 'movie') return false;
      if (!needle) return true;
      return (
        item.title.toLowerCase().includes(needle) ||
        item.activeTitle.toLowerCase().includes(needle) ||
        item.channel.toLowerCase().includes(needle)
      );
    });
  }, [watchHistory, filterTab, filterText]);

  const filteredVideos = useMemo(() => {
    if (
      filterTab === 'favorites' ||
      filterTab === 'continue' ||
      filterTab === 'series' ||
      filterTab === 'movies'
    ) {
      return [];
    }
    const needle = filterText.trim().toLowerCase();
    return videos.filter((video) => {
      if (filterTab === 'drive') {
        if (video.storageLocation !== 'drive' && video.storageLocation !== 'both') return false;
      }
      if (!needle) return true;
      return (
        video.title.toLowerCase().includes(needle) ||
        video.channel.toLowerCase().includes(needle)
      );
    });
  }, [videos, filterTab, filterText]);

  const hasAnyMedia = watchHistory.length > 0 || favorites.length > 0 || videos.length > 0;
  const hasFilteredResults =
    filteredFavorites.length > 0 || filteredWatchHistory.length > 0 || filteredVideos.length > 0;

  const findInLibrary = (url: string) =>
    videos.find((v) => normalizeWatchUrlKey(v.sourceUrl) === normalizeWatchUrlKey(url));

  const findActiveJob = (url: string) =>
    downloads.find(
      (job) =>
        normalizeWatchUrlKey(job.url) === normalizeWatchUrlKey(url) &&
        (job.status === 'queued' ||
          job.status === 'extracting' ||
          job.status === 'downloading'),
    );

  const openOffloadConfirmation = (video: LibraryVideo) => {
    if (!googleUserEmail) {
      onGoogleSignIn();
      return;
    }
    setDeleteLocalChecked(true);
    setOffloadModalVideo(video);
  };

  const openDeleteConfirmation = (video: LibraryVideo) => {
    setDeleteFromDriveChecked(video.storageLocation === 'drive');
    setDeleteModalVideo(video);
  };

  return (
    <div className="space-y-8">
      <div className="flex flex-col justify-between gap-4 border-b border-slate-200 pb-6 sm:flex-row sm:items-end dark:border-slate-800">
        <div className="space-y-2">
          <h1 className="text-2xl font-bold tracking-tight text-slate-950 sm:text-3xl dark:text-white">
            Медиатека
          </h1>
          <div className="space-y-1.5">
            <p className="text-sm text-slate-500 dark:text-slate-400">
              <span className="font-mono font-medium text-slate-700 tabular-nums dark:text-slate-200">
                {favorites.length}
              </span>{' '}
              в избранном
              <span className="mx-1.5" aria-hidden="true">
                ·
              </span>
              <span className="font-mono font-medium text-slate-700 tabular-nums dark:text-slate-200">
                {watchHistory.length}
              </span>{' '}
              в просмотре
              <span className="mx-1.5" aria-hidden="true">
                ·
              </span>
              <span className="font-mono tabular-nums">{videos.length}</span> скачано
              <span className="mx-1.5" aria-hidden="true">
                ·
              </span>
              На сервере:{' '}
              <span
                className="font-mono font-medium text-slate-700 tabular-nums dark:text-slate-200"
                data-testid="library-storage-usage"
              >
                {formatBytes(serverUsedBytes)} / {formatBytes(MAX_TOTAL_MEDIA_BYTES)}
              </span>
              {driveVideos.length > 0 && (
                <>
                  <span className="mx-1.5" aria-hidden="true">
                    ·
                  </span>
                  <span className="font-medium text-emerald-700 dark:text-emerald-400">
                    Google Диск: {formatBytes(driveTotalBytes)} ({driveVideos.length})
                  </span>
                </>
              )}
            </p>
            {videos.length > 0 && (
              <div className="flex max-w-xs items-center gap-2.5">
                <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-slate-200/80 dark:bg-slate-800">
                  <div
                    className={`h-full rounded-full transition-all duration-300 ${
                      quotaPercent >= 90
                        ? 'bg-rose-500'
                        : quotaPercent >= 70
                          ? 'bg-amber-500'
                          : 'bg-[#2563EB] dark:bg-blue-500'
                    }`}
                    style={{ width: `${Math.max(serverUsedBytes > 0 ? 2 : 0, quotaPercent)}%` }}
                  />
                </div>
                <span className="font-mono text-[11px] text-slate-400 tabular-nums dark:text-slate-500">
                  {quotaPercent}%
                </span>
              </div>
            )}
          </div>
        </div>

        {hasAnyMedia && (
          <div className="flex w-full flex-col gap-2.5 sm:w-auto sm:flex-row sm:flex-wrap sm:items-center sm:gap-3">
            <div className="relative w-full sm:w-56">
              <Search
                className="pointer-events-none absolute top-1/2 left-3 h-4 w-4 -translate-y-1/2 text-slate-400 dark:text-slate-500"
                aria-hidden="true"
              />
              <label htmlFor="library-filter-input" className="sr-only">
                Поиск по медиатеке
              </label>
              <input
                id="library-filter-input"
                type="search"
                value={filterText}
                onChange={(e) => setFilterText(e.target.value)}
                placeholder="Поиск в медиатеке..."
                className="min-h-[38px] w-full rounded-lg border border-slate-200 bg-white py-1.5 pr-3 pl-9 text-sm text-slate-900 placeholder:text-slate-400 focus:border-[#2563EB] focus:outline-none dark:border-slate-700/90 dark:bg-[#111827] dark:text-slate-100 dark:placeholder:text-slate-500"
              />
            </div>

            <div
              role="group"
              aria-label="Разделы медиатеки"
              className="flex flex-wrap items-center gap-1 rounded-lg bg-slate-200/70 p-1 dark:bg-slate-800/80"
            >
              {FILTER_OPTIONS.map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  onClick={() => setFilterTab(opt.id)}
                  aria-pressed={filterTab === opt.id}
                  className={`min-h-[32px] flex-1 shrink-0 whitespace-nowrap rounded-md px-2.5 py-1 text-xs font-semibold transition-colors sm:flex-none ${
                    filterTab === opt.id
                      ? 'bg-white text-slate-950 shadow-xs dark:bg-[#1E293B] dark:text-white'
                      : 'text-slate-600 hover:text-slate-950 dark:text-slate-400 dark:hover:text-slate-100'
                  }`}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          </div>
        )}
      </div>

      {/* Google Drive cloud offload strip */}
      <section
        aria-label="Хранение на Google Диске"
        className="flex flex-col justify-between gap-4 rounded-xl border border-slate-200 bg-white p-4 sm:flex-row sm:items-center sm:px-5 dark:border-slate-800 dark:bg-[#111827]"
      >
        <div className="flex min-w-0 items-start gap-3">
          <div className="mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-blue-50 text-[#2563EB] dark:bg-blue-950/60 dark:text-blue-400">
            <Cloud className="h-5 w-5" aria-hidden="true" />
          </div>
          <div className="min-w-0 space-y-0.5">
            <h2 className="text-sm font-bold text-slate-950 dark:text-white">
              {googleUserEmail
                ? 'Google Диск подключён'
                : 'Выгрузка на Google Диск для экономии места'}
            </h2>
            <p className="text-xs leading-relaxed text-slate-600 dark:text-slate-400">
              {googleUserEmail ? (
                <>
                  Аккаунт <span className="font-medium text-slate-900 dark:text-slate-200">{googleUserEmail}</span>
                  <span className="mx-1.5" aria-hidden="true">·</span>
                  Папка «Кадр — Медиатека» · перенесённые видео освобождают сервер и доступны к просмотру прямо здесь
                </>
              ) : (
                'Переносите скачанные видео в папку «Кадр — Медиатека» на свой Google Диск, чтобы освобождать место на сервере и смотреть их без рекламы.'
              )}
            </p>
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-2">
          {googleUserEmail ? (
            <button
              type="button"
              onClick={onGoogleLogout}
              className="inline-flex min-h-[38px] items-center gap-1.5 whitespace-nowrap rounded-lg border border-slate-200 bg-white px-3.5 py-1.5 text-xs font-semibold text-slate-700 transition-colors hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-900/70 dark:text-slate-200 dark:hover:bg-slate-800"
            >
              <LogOut className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Отключить Google Диск</span>
            </button>
          ) : (
            <GoogleSignInButton
              onClick={onGoogleSignIn}
              disabled={isGoogleSigningIn}
              label={isGoogleSigningIn ? 'Подключение…' : 'Войти через Google'}
            />
          )}
        </div>
      </section>

      {isLoading ? (
        <div className="grid grid-cols-1 gap-6 md:grid-cols-2 lg:grid-cols-3">
          {Array.from({ length: 3 }).map((_, idx) => (
            <div
              key={idx}
              className="overflow-hidden rounded-xl border border-slate-200 bg-white dark:border-slate-800 dark:bg-[#111827]"
            >
              <div className="aspect-video w-full animate-pulse bg-slate-200 dark:bg-slate-800" />
              <div className="space-y-2.5 p-4">
                <div className="h-4 w-28 animate-pulse rounded bg-slate-200 dark:bg-slate-800" />
                <div className="h-5 w-4/5 animate-pulse rounded bg-slate-200 dark:bg-slate-800" />
              </div>
            </div>
          ))}
        </div>
      ) : !hasAnyMedia ? (
        <section className="rounded-2xl border border-slate-200 bg-white px-6 py-14 text-center dark:border-slate-800 dark:bg-[#111827]">
          <h2 className="text-lg font-bold text-slate-950 dark:text-white">Медиатека пока пуста</h2>
          <p className="mx-auto mt-2 max-w-lg text-sm leading-relaxed text-slate-500 dark:text-slate-400">
            Начните смотреть любой фильм, сериал или серию мультфильма через поиск — он автоматически
            закрепится здесь с точным моментом остановки и быстрым переключением серий. Также сюда попадают
            все скачанные файлы для офлайн-просмотра.
          </p>
          <div className="mt-6 flex flex-wrap items-center justify-center gap-3">
            <button
              type="button"
              onClick={onGoToSearch}
              className="inline-flex min-h-[42px] items-center gap-2 rounded-lg bg-slate-950 px-5 py-2 text-sm font-semibold text-white transition-colors hover:bg-slate-800 dark:bg-slate-100 dark:text-slate-950 dark:hover:bg-white"
            >
              <Search className="h-4 w-4" aria-hidden="true" />
              <span>Найти видео</span>
            </button>
            <button
              type="button"
              onClick={onOpenDirectUrl}
              className="inline-flex min-h-[42px] items-center gap-2 rounded-lg border border-slate-200 bg-white px-5 py-2 text-sm font-semibold text-slate-800 transition-colors hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-900/70 dark:text-slate-200 dark:hover:bg-slate-800"
            >
              <Link2 className="h-4 w-4" aria-hidden="true" />
              <span>Скачать по ссылке</span>
            </button>
          </div>
        </section>
      ) : !hasFilteredResults ? (
        <div className="rounded-xl border border-slate-200 bg-white px-6 py-10 text-center dark:border-slate-800 dark:bg-[#111827]">
          <p className="text-sm font-medium text-slate-700 dark:text-slate-300">
            По выбранному фильтру ничего не найдено.
          </p>
          <button
            type="button"
            onClick={() => {
              setFilterTab('all');
              setFilterText('');
            }}
            className="mt-3 text-sm font-semibold text-[#2563EB] hover:underline dark:text-blue-400"
          >
            Сбросить фильтры
          </button>
        </div>
      ) : (
        <div className="space-y-10">
          {/* Primary Section: Continue Watching (pinned series & movies) */}
          {filteredWatchHistory.length > 0 && (
            <section aria-label="Продолжить просмотр" className="space-y-4">
              <div className="flex flex-wrap items-baseline justify-between gap-2">
                <div className="space-y-0.5">
                  <h2 className="text-lg font-bold tracking-tight text-slate-950 dark:text-white">
                    Продолжить просмотр
                    <span className="ml-2 font-mono text-sm font-normal text-slate-400 tabular-nums dark:text-slate-500">
                      {filteredWatchHistory.length}
                    </span>
                  </h2>
                  <p className="text-xs text-slate-500 dark:text-slate-400">
                    Прогресс и активная серия сохраняются автоматически — продолжите с того же места или переключите серию
                  </p>
                </div>
              </div>

              <div
                className="grid grid-cols-1 gap-6 md:grid-cols-2 lg:grid-cols-3"
                data-testid="continue-watching-grid"
              >
                {filteredWatchHistory.map((item) => (
                  <ContinueWatchingCard
                    key={item.id}
                    item={item}
                    isLoadingNext={loadingNextWatchId === item.id}
                    isFavorite={isUrlFavorited(favorites, item.seriesUrl || item.activeUrl)}
                    onToggleFavorite={(target) => onToggleFavorite(favoriteFromWatchHistory(target))}
                    onResume={onResumeWatch}
                    onWatchNext={onWatchNextEpisode}
                    onOpenEpisodes={onOpenWatchEpisodes}
                    onRemove={onRemoveWatchHistory}
                  />
                ))}
              </div>
            </section>
          )}

          {/* Favorites Section */}
          {filteredFavorites.length > 0 && (
            <section
              aria-label="Избранное"
              className={`space-y-4 ${
                filteredWatchHistory.length > 0
                  ? 'border-t border-slate-200 pt-8 dark:border-slate-800'
                  : ''
              }`}
            >
              <div className="space-y-0.5">
                <h2 className="text-lg font-bold tracking-tight text-slate-950 dark:text-white">
                  Избранное
                  <span className="ml-2 font-mono text-sm font-normal text-slate-400 tabular-nums dark:text-slate-500">
                    {filteredFavorites.length}
                  </span>
                </h2>
                <p className="text-xs text-slate-500 dark:text-slate-400">
                  Отмеченные сердечком фильмы, сериалы и аниме — всегда под рукой
                </p>
              </div>

              <div
                className="grid grid-cols-1 gap-6 md:grid-cols-2 lg:grid-cols-3"
                data-testid="favorites-grid"
              >
                {filteredFavorites.map((fav) => {
                  const favKey = normalizeWatchUrlKey(fav.url);
                  const matchedWatch = watchHistory.find(
                    (w) =>
                      normalizeWatchUrlKey(w.seriesUrl || w.activeUrl) === favKey ||
                      normalizeWatchUrlKey(w.activeUrl) === favKey,
                  );
                  return (
                    <FavoriteCard
                      key={fav.id}
                      item={fav}
                      quality={quality}
                      savedVideo={findInLibrary(fav.url)}
                      activeJob={findActiveJob(fav.url)}
                      watchEntry={matchedWatch}
                      onWatch={onPreviewVideo}
                      onWatchOffline={onWatch}
                      onResumeWatch={onResumeWatch}
                      onOpenEpisodes={onOpenEpisodes}
                      onDownload={onDownloadVideo}
                      onRemoveFavorite={(target) => onToggleFavorite(target)}
                    />
                  );
                })}
              </div>
            </section>
          )}

          {/* Offline Downloaded Files Section */}
          {filteredVideos.length > 0 && (
            <section
              aria-label="Скачанные файлы"
              className={`space-y-4 ${
                filteredWatchHistory.length > 0 || filteredFavorites.length > 0
                  ? 'border-t border-slate-200 pt-8 dark:border-slate-800'
                  : ''
              }`}
            >
              <div className="space-y-0.5">
                <h2 className="text-lg font-bold tracking-tight text-slate-950 dark:text-white">
                  Скачанные файлы (офлайн)
                  <span className="ml-2 font-mono text-sm font-normal text-slate-400 tabular-nums dark:text-slate-500">
                    {filteredVideos.length}
                  </span>
                </h2>
                <p className="text-xs text-slate-500 dark:text-slate-400">
                  Локальные MP4-файлы на сервере и в Google Диске для просмотра без интернета
                </p>
              </div>

              <div
                className="grid grid-cols-1 gap-6 md:grid-cols-2 lg:grid-cols-3"
                data-testid="library-grid"
              >
                {filteredVideos.map((video) => {
            const watchedRatio =
              video.durationSeconds > 0
                ? video.watchedSeconds / video.durationSeconds
                : 0;
            const offloadJob = offloadMap.get(video.id);
            const isUploading = offloadJob?.status === 'uploading';
            const isRestoring = restoringVideoId === video.id;
            const isDriveOnly = video.storageLocation === 'drive';
            const isInDrive = video.storageLocation === 'drive' || video.storageLocation === 'both';
            const favorited = isUrlFavorited(favorites, video.sourceUrl);

            return (
              <article
                key={video.id}
                className="group flex flex-col overflow-hidden rounded-xl border border-slate-200 bg-white transition-colors hover:border-slate-300 dark:border-slate-800 dark:bg-[#111827] dark:hover:border-slate-700"
              >
                <div className="relative">
                  <button
                    type="button"
                    onClick={() => onWatch(video)}
                    aria-label={`Воспроизвести «${video.title}»`}
                    className="relative block w-full text-left focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-[#2563EB]"
                  >
                    <VideoThumbnail
                      thumbnail={video.thumbnail}
                      platform={video.platform}
                      title={video.title}
                      duration={video.durationLabel}
                      watchedRatio={watchedRatio}
                    />
                    <div className="pointer-events-none absolute inset-0 flex items-center justify-center bg-black/0 transition-colors duration-200 group-hover:bg-black/25">
                      <span className="flex h-12 w-12 scale-95 items-center justify-center rounded-full bg-white/95 text-slate-950 opacity-0 shadow-md transition-all duration-200 group-hover:scale-100 group-hover:opacity-100">
                        <Play className="ml-0.5 h-5 w-5 fill-current" aria-hidden="true" />
                      </span>
                    </div>
                  </button>

                  {isSafeHttpUrl(video.sourceUrl) && (
                    <button
                      type="button"
                      onClick={() =>
                        onToggleFavorite({
                          title: video.title,
                          url: video.sourceUrl,
                          platform: video.platform,
                          channel: video.channel,
                          duration: video.durationLabel,
                          durationSeconds: video.durationSeconds,
                          thumbnail: video.thumbnail,
                        })
                      }
                      aria-pressed={favorited}
                      aria-label={
                        favorited
                          ? `Убрать «${video.title}» из избранного`
                          : `Добавить «${video.title}» в избранное`
                      }
                      title={favorited ? 'В избранном' : 'В избранное'}
                      className={`absolute top-2 right-2 inline-flex h-8 w-8 items-center justify-center rounded-lg shadow-sm backdrop-blur-xs transition-all duration-150 ${
                        favorited
                          ? 'bg-rose-600/95 text-white hover:bg-rose-700'
                          : 'bg-black/55 text-white/90 opacity-0 hover:bg-black/80 hover:text-white focus-visible:opacity-100 group-hover:opacity-100'
                      }`}
                    >
                      <Heart
                        className={`h-4 w-4 ${favorited ? 'fill-current' : ''}`}
                        aria-hidden="true"
                      />
                    </button>
                  )}
                </div>

                <div className="flex flex-1 flex-col justify-between gap-4 p-4">
                  <div className="space-y-1.5">
                    <div className="flex min-w-0 items-center gap-1.5 text-xs font-medium text-slate-500 dark:text-slate-400">
                      <span
                        className={`shrink-0 whitespace-nowrap ${platformAccentClass(video.platform)}`}
                      >
                        {platformLabel(video.platform)}
                      </span>
                      <span className="shrink-0" aria-hidden="true">
                        ·
                      </span>
                      <span className="shrink-0 font-mono whitespace-nowrap tabular-nums">
                        {formatBytes(video.fileSizeBytes)}
                      </span>
                      <span className="shrink-0" aria-hidden="true">
                        ·
                      </span>
                      <span
                        className={`inline-flex shrink-0 items-center gap-1 whitespace-nowrap ${
                          isInDrive
                            ? 'text-emerald-700 dark:text-emerald-400'
                            : 'text-slate-500 dark:text-slate-400'
                        }`}
                      >
                        {isInDrive ? (
                          <Cloud className="h-3.5 w-3.5" aria-hidden="true" />
                        ) : (
                          <HardDrive className="h-3.5 w-3.5" aria-hidden="true" />
                        )}
                        <span>
                          {isDriveOnly
                            ? 'Google Диск'
                            : video.storageLocation === 'both'
                              ? 'Сервер + Диск'
                              : 'Сервер'}
                        </span>
                      </span>
                    </div>
                    <h2 className="line-clamp-2 text-[15px] leading-snug font-semibold text-slate-950 dark:text-slate-50">
                      {video.title}
                    </h2>
                  </div>

                  {isUploading && offloadJob && (
                    <div className="space-y-1.5 rounded-lg border border-blue-200/80 bg-blue-50/50 p-2.5 dark:border-blue-900/60 dark:bg-blue-950/30">
                      <div className="flex items-center justify-between gap-2 text-xs text-slate-700 dark:text-slate-200">
                        <span className="flex min-w-0 items-center gap-1.5 truncate">
                          <Loader2
                            className="h-3.5 w-3.5 shrink-0 animate-spin text-[#2563EB] dark:text-blue-400"
                            aria-hidden="true"
                          />
                          <span className="truncate">
                            Выгрузка на Диск
                            {offloadJob.speedBytesPerSec
                              ? ` · ${formatSpeed(offloadJob.speedBytesPerSec)}`
                              : ''}
                          </span>
                        </span>
                        <span className="shrink-0 font-mono font-semibold tabular-nums">
                          {offloadJob.progress}%
                        </span>
                      </div>
                      <div className="h-1.5 w-full overflow-hidden rounded-full bg-slate-200 dark:bg-slate-800">
                        <div
                          className="h-full rounded-full bg-[#2563EB] transition-all duration-300 dark:bg-blue-500"
                          style={{ width: `${Math.max(4, offloadJob.progress)}%` }}
                        />
                      </div>
                    </div>
                  )}

                  {offloadJob?.status === 'error' && (
                    <p className="text-xs font-medium text-rose-600 dark:text-rose-400">
                      {offloadJob.errorMessage || offloadJob.statusDetail}
                    </p>
                  )}

                  <div className="flex items-center gap-2 pt-1">
                    <button
                      type="button"
                      onClick={() => onWatch(video)}
                      aria-label={`Смотреть «${video.title}»`}
                      className="inline-flex min-h-[40px] flex-1 items-center justify-center gap-2 whitespace-nowrap rounded-lg bg-[#2563EB] px-3.5 py-2 text-xs font-semibold text-white transition-colors hover:bg-[#1D4ED8]"
                    >
                      <Play className="h-3.5 w-3.5 fill-current" aria-hidden="true" />
                      <span>{video.watchedSeconds > 5 ? 'Продолжить' : 'Смотреть'}</span>
                    </button>

                    {!isDriveOnly && (
                      <button
                        type="button"
                        disabled={isUploading}
                        onClick={() => openOffloadConfirmation(video)}
                        aria-label={`Сгрузить «${video.title}» на Google Диск`}
                        title="Перенести на Google Диск и освободить место на сервере"
                        className="inline-flex h-[40px] w-[40px] shrink-0 items-center justify-center rounded-lg border border-slate-200 text-slate-600 transition-colors hover:border-blue-300 hover:bg-blue-50 hover:text-[#2563EB] disabled:opacity-50 dark:border-slate-700 dark:text-slate-300 dark:hover:border-blue-700 dark:hover:bg-blue-950/50 dark:hover:text-blue-400"
                      >
                        <CloudUpload className="h-4 w-4" aria-hidden="true" />
                      </button>
                    )}

                    {isDriveOnly && (
                      <button
                        type="button"
                        disabled={isRestoring}
                        onClick={() => onRestoreFromDrive(video.id)}
                        aria-label={`Вернуть «${video.title}» на сервер`}
                        title="Вернуть копию на сервер"
                        className="inline-flex h-[40px] w-[40px] shrink-0 items-center justify-center rounded-lg border border-slate-200 text-slate-600 transition-colors hover:border-slate-300 hover:bg-slate-50 hover:text-slate-950 disabled:opacity-50 dark:border-slate-700 dark:text-slate-300 dark:hover:border-slate-600 dark:hover:bg-slate-800 dark:hover:text-white"
                      >
                        {isRestoring ? (
                          <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
                        ) : (
                          <CloudDownload className="h-4 w-4" aria-hidden="true" />
                        )}
                      </button>
                    )}

                    {video.driveWebViewLink && isSafeHttpUrl(video.driveWebViewLink) ? (
                      <a
                        href={video.driveWebViewLink}
                        target="_blank"
                        rel="noopener noreferrer"
                        aria-label={`Открыть «${video.title}» на Google Диске`}
                        title="Открыть на Google Диске"
                        className="inline-flex h-[40px] w-[40px] shrink-0 items-center justify-center rounded-lg border border-slate-200 text-slate-600 transition-colors hover:border-slate-300 hover:bg-slate-50 hover:text-slate-950 dark:border-slate-700 dark:text-slate-300 dark:hover:border-slate-600 dark:hover:bg-slate-800 dark:hover:text-white"
                      >
                        <ExternalLink className="h-4 w-4" aria-hidden="true" />
                      </a>
                    ) : (
                      <a
                        href={`/api/library/${encodeURIComponent(video.id)}/file`}
                        download
                        aria-label={`Сохранить MP4 «${video.title}»`}
                        title="Сохранить MP4 на устройство"
                        className="inline-flex h-[40px] w-[40px] shrink-0 items-center justify-center rounded-lg border border-slate-200 text-slate-600 transition-colors hover:border-slate-300 hover:bg-slate-50 hover:text-slate-950 dark:border-slate-700 dark:text-slate-300 dark:hover:border-slate-600 dark:hover:bg-slate-800 dark:hover:text-white"
                      >
                        <Download className="h-4 w-4" aria-hidden="true" />
                      </a>
                    )}

                    <button
                      type="button"
                      onClick={() => openDeleteConfirmation(video)}
                      aria-label={`Удалить «${video.title}»`}
                      title="Удалить видео"
                      className="inline-flex h-[40px] w-[40px] shrink-0 items-center justify-center rounded-lg border border-slate-200 text-slate-500 transition-colors hover:border-rose-200 hover:bg-rose-50 hover:text-rose-600 dark:border-slate-700 dark:text-slate-400 dark:hover:border-rose-800 dark:hover:bg-rose-950/60 dark:hover:text-rose-400"
                    >
                      <Trash2 className="h-4 w-4" aria-hidden="true" />
                    </button>
                  </div>
                </div>
              </article>
            );
          })}
              </div>
            </section>
          )}
        </div>
      )}

      {/* Explicit Confirmation Modal: Offload to Google Drive */}
      {offloadModalVideo && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Подтверждение выгрузки на Google Диск"
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/60 p-4 backdrop-blur-xs"
          onClick={(e) => {
            if (e.target === e.currentTarget) setOffloadModalVideo(null);
          }}
        >
          <div className="w-full max-w-md rounded-2xl border border-slate-200 bg-white p-6 shadow-xl dark:border-slate-800 dark:bg-[#111827]">
            <div className="flex items-start justify-between gap-3">
              <div className="space-y-1">
                <h2 className="text-lg font-bold text-slate-950 dark:text-white">
                  Выгрузить на Google Диск?
                </h2>
                <p className="text-xs text-slate-500 dark:text-slate-400">
                  Файл будет сохранён в папку «Кадр — Медиатека» ({formatBytes(offloadModalVideo.fileSizeBytes)})
                </p>
              </div>
              <button
                type="button"
                onClick={() => setOffloadModalVideo(null)}
                aria-label="Закрыть окно"
                className="rounded-lg p-1.5 text-slate-400 hover:bg-slate-100 hover:text-slate-700 dark:hover:bg-slate-800 dark:hover:text-slate-200"
              >
                <X className="h-4 w-4" aria-hidden="true" />
              </button>
            </div>

            <p className="mt-3 rounded-lg bg-slate-50 px-3.5 py-2.5 text-sm font-medium text-slate-900 dark:bg-slate-900/70 dark:text-slate-100">
              {offloadModalVideo.title}
            </p>

            <label className="mt-4 flex cursor-pointer items-start gap-2.5 text-xs leading-relaxed text-slate-700 dark:text-slate-300">
              <input
                type="checkbox"
                checked={deleteLocalChecked}
                onChange={(e) => setDeleteLocalChecked(e.target.checked)}
                className="mt-0.5 h-4 w-4 rounded border-slate-300 accent-[#2563EB]"
              />
              <span>
                Удалить локальную копию с сервера после успешной выгрузки (освободит{' '}
                <strong className="font-mono">{formatBytes(offloadModalVideo.fileSizeBytes)}</strong>{' '}
                из лимита {formatBytes(MAX_TOTAL_MEDIA_BYTES)})
              </span>
            </label>

            <div className="mt-6 flex items-center justify-end gap-2.5">
              <button
                type="button"
                onClick={() => setOffloadModalVideo(null)}
                className="min-h-[40px] rounded-lg border border-slate-200 px-4 py-2 text-xs font-semibold text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-200 dark:hover:bg-slate-800"
              >
                Отмена
              </button>
              <button
                type="button"
                onClick={() => {
                  const target = offloadModalVideo;
                  const removeLocal = deleteLocalChecked;
                  setOffloadModalVideo(null);
                  onOffloadToDrive(target.id, removeLocal);
                }}
                className="inline-flex min-h-[40px] items-center gap-2 rounded-lg bg-[#2563EB] px-4 py-2 text-xs font-semibold text-white hover:bg-[#1D4ED8]"
              >
                <CloudUpload className="h-3.5 w-3.5" aria-hidden="true" />
                <span>Выгрузить на Диск</span>
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Explicit Confirmation Modal: Delete video (with explicit Google Drive option) */}
      {deleteModalVideo && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Подтверждение удаления видео"
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/60 p-4 backdrop-blur-xs"
          onClick={(e) => {
            if (e.target === e.currentTarget) setDeleteModalVideo(null);
          }}
        >
          <div className="w-full max-w-md rounded-2xl border border-slate-200 bg-white p-6 shadow-xl dark:border-slate-800 dark:bg-[#111827]">
            <div className="flex items-start justify-between gap-3">
              <h2 className="text-lg font-bold text-slate-950 dark:text-white">
                Удалить видео?
              </h2>
              <button
                type="button"
                onClick={() => setDeleteModalVideo(null)}
                aria-label="Закрыть окно"
                className="rounded-lg p-1.5 text-slate-400 hover:bg-slate-100 hover:text-slate-700 dark:hover:bg-slate-800 dark:hover:text-slate-200"
              >
                <X className="h-4 w-4" aria-hidden="true" />
              </button>
            </div>

            <p className="mt-3 rounded-lg bg-slate-50 px-3.5 py-2.5 text-sm font-medium text-slate-900 dark:bg-slate-900/70 dark:text-slate-100">
              {deleteModalVideo.title}
            </p>

            {deleteModalVideo.driveFileId ? (
              <label className="mt-4 flex cursor-pointer items-start gap-2.5 text-xs leading-relaxed text-slate-700 dark:text-slate-300">
                <input
                  type="checkbox"
                  checked={deleteFromDriveChecked}
                  onChange={(e) => setDeleteFromDriveChecked(e.target.checked)}
                  className="mt-0.5 h-4 w-4 rounded border-slate-300 accent-rose-600"
                />
                <span>
                  Также безвозвратно удалить файл из папки «Кадр — Медиатека» на вашем Google Диске
                </span>
              </label>
            ) : (
              <p className="mt-3 text-xs text-slate-600 dark:text-slate-400">
                Локальный файл ({formatBytes(deleteModalVideo.fileSizeBytes)}) будет удалён с сервера.
              </p>
            )}

            <div className="mt-6 flex items-center justify-end gap-2.5">
              <button
                type="button"
                onClick={() => setDeleteModalVideo(null)}
                className="min-h-[40px] rounded-lg border border-slate-200 px-4 py-2 text-xs font-semibold text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-200 dark:hover:bg-slate-800"
              >
                Отмена
              </button>
              <button
                type="button"
                onClick={() => {
                  const target = deleteModalVideo;
                  const removeDrive = Boolean(target.driveFileId && deleteFromDriveChecked);
                  setDeleteModalVideo(null);
                  onDelete(target.id, removeDrive);
                }}
                className="inline-flex min-h-[40px] items-center gap-2 rounded-lg bg-rose-600 px-4 py-2 text-xs font-semibold text-white hover:bg-rose-700"
              >
                <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                <span>
                  {deleteModalVideo.driveFileId && deleteFromDriveChecked
                    ? 'Удалить и с Google Диска'
                    : 'Удалить из медиатеки'}
                </span>
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

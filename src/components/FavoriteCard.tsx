import { Download, ExternalLink, Heart, ListVideo, Loader2, Play } from 'lucide-react';
import type {
  DownloadJob,
  FavoriteItem,
  LibraryVideo,
  VideoQuality,
  VideoSearchResult,
  WatchHistoryItem,
} from '../shared/types';
import {
  extractHostnameLabel,
  formatEstimatedSize,
  isSafeHttpUrl,
  platformLabel,
} from '../shared/videoUtils';
import { searchResultFromFavorite } from '../shared/favorites';
import { apiPrefetchPreview } from '../lib/api';
import { platformAccentClass } from '../lib/covers';
import { VideoThumbnail } from './VideoThumbnail';

interface FavoriteCardProps {
  item: FavoriteItem;
  quality: VideoQuality;
  savedVideo?: LibraryVideo;
  activeJob?: DownloadJob;
  watchEntry?: WatchHistoryItem;
  onWatch: (video: VideoSearchResult) => void;
  onWatchOffline: (video: LibraryVideo) => void;
  onResumeWatch?: (entry: WatchHistoryItem) => void;
  onOpenEpisodes: (video: VideoSearchResult) => void;
  onDownload: (video: VideoSearchResult) => void;
  onRemoveFavorite: (item: FavoriteItem) => void;
}

export function FavoriteCard({
  item,
  quality,
  savedVideo,
  activeJob,
  watchEntry,
  onWatch,
  onWatchOffline,
  onResumeWatch,
  onOpenEpisodes,
  onDownload,
  onRemoveFavorite,
}: FavoriteCardProps) {
  const asSearchResult = searchResultFromFavorite(item);
  const safeHref = isSafeHttpUrl(item.url) ? item.url : '#';
  const displayPlatform =
    item.platform === 'web' ? extractHostnameLabel(item.url) : platformLabel(item.platform);
  const estimatedSize = formatEstimatedSize(item.durationSeconds, item.duration, quality);
  const isSeries = Boolean(item.hasEpisodes || (item.episodesCount && item.episodesCount > 1));

  const watchedRatio =
    watchEntry && watchEntry.durationSeconds > 0
      ? Math.min(1, watchEntry.watchedSeconds / watchEntry.durationSeconds)
      : savedVideo && savedVideo.durationSeconds > 0
        ? Math.min(1, savedVideo.watchedSeconds / savedVideo.durationSeconds)
        : 0;

  const handlePrimaryWatch = () => {
    if (savedVideo && !isSeries) {
      onWatchOffline(savedVideo);
      return;
    }
    if (watchEntry && onResumeWatch) {
      onResumeWatch(watchEntry);
      return;
    }
    if (isSeries) {
      onOpenEpisodes(asSearchResult);
      return;
    }
    onWatch(asSearchResult);
  };

  const primaryLabel = (() => {
    if (savedVideo && !isSeries) return 'Смотреть';
    if (watchEntry) {
      if (isSeries && typeof watchEntry.activeEpisodeNumber === 'number') {
        return watchEntry.watchedSeconds > 5
          ? `Продолжить · ${watchEntry.activeEpisodeNumber} сер.`
          : `Смотреть · ${watchEntry.activeEpisodeNumber} сер.`;
      }
      return watchEntry.watchedSeconds > 5 ? 'Продолжить' : 'Смотреть';
    }
    if (isSeries) {
      return item.episodesCount && item.episodesCount > 0
        ? `Смотреть · ${item.episodesCount} сер.`
        : 'Смотреть серии';
    }
    return 'Смотреть';
  })();

  const triggerPrefetch = () => {
    if (savedVideo && !isSeries) return;
    if (watchEntry) {
      apiPrefetchPreview(watchEntry.activeUrl, quality, {
        title: watchEntry.activeTitle || watchEntry.title,
        durationSeconds: watchEntry.durationSeconds,
        startSeconds: watchEntry.watchedSeconds > 5 ? watchEntry.watchedSeconds : undefined,
      });
      return;
    }
    if (!isSeries) {
      apiPrefetchPreview(item.url, quality, {
        title: item.title,
        durationSeconds: item.durationSeconds,
      });
    }
  };

  return (
    <article
      data-testid={`favorite-card-${item.id}`}
      onPointerEnter={triggerPrefetch}
      className="group flex flex-col overflow-hidden rounded-xl border border-slate-200 bg-white transition-colors hover:border-slate-300 dark:border-slate-800 dark:bg-[#111827] dark:hover:border-slate-700"
    >
      <div className="relative">
        <button
          type="button"
          onClick={handlePrimaryWatch}
          onFocus={triggerPrefetch}
          aria-label={`${primaryLabel} «${item.title}»`}
          className="relative block w-full text-left focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-[#2563EB]"
        >
          <VideoThumbnail
            thumbnail={item.thumbnail}
            platform={item.platform}
            title={item.title}
            duration={
              isSeries && item.episodesCount && item.episodesCount > 0
                ? `${item.episodesCount} сер.`
                : item.duration && item.duration !== '—'
                  ? item.duration
                  : undefined
            }
            watchedRatio={watchedRatio}
          />
          <div className="pointer-events-none absolute inset-0 flex items-center justify-center bg-black/0 transition-colors duration-200 group-hover:bg-black/25">
            <span className="flex h-12 w-12 scale-95 items-center justify-center rounded-full bg-white/95 text-slate-950 opacity-0 shadow-md transition-all duration-200 group-hover:scale-100 group-hover:opacity-100">
              <Play className="ml-0.5 h-5 w-5 fill-current" aria-hidden="true" />
            </span>
          </div>
        </button>

        <button
          type="button"
          onClick={() => onRemoveFavorite(item)}
          aria-pressed="true"
          aria-label={`Убрать «${item.title}» из избранного`}
          title="Убрать из избранного"
          className="absolute top-2 right-2 inline-flex h-8 w-8 items-center justify-center rounded-lg bg-rose-600/95 text-white shadow-sm backdrop-blur-xs transition-colors hover:bg-rose-700"
        >
          <Heart className="h-4 w-4 fill-current" aria-hidden="true" />
        </button>
      </div>

      <div className="flex flex-1 flex-col justify-between gap-3.5 p-4">
        <div className="space-y-1.5">
          <div className="flex min-w-0 items-center gap-1.5 text-xs font-medium text-slate-500 dark:text-slate-400">
            <span className={`shrink-0 whitespace-nowrap ${platformAccentClass(item.platform)}`}>
              {displayPlatform}
            </span>
            {item.channel &&
              item.channel !== displayPlatform &&
              item.channel !== platformLabel(item.platform) && (
                <>
                  <span className="shrink-0" aria-hidden="true">
                    ·
                  </span>
                  <span className="min-w-0 truncate">{item.channel}</span>
                </>
              )}
            {isSeries && item.episodesCount && item.episodesCount > 0 && (
              <>
                <span className="shrink-0" aria-hidden="true">
                  ·
                </span>
                <span className="shrink-0 font-mono whitespace-nowrap tabular-nums">
                  {item.episodesCount} сер.
                </span>
              </>
            )}
          </div>

          <h3 className="line-clamp-2 text-[15px] leading-snug font-semibold text-slate-950 dark:text-slate-50">
            {item.title}
          </h3>
        </div>

        {/* Big Watch button + Small Download / Episodes icon button */}
        <div className="flex items-center gap-2 pt-0.5">
          <button
            type="button"
            onClick={handlePrimaryWatch}
            className={`inline-flex min-h-[40px] flex-1 items-center justify-center gap-1.5 whitespace-nowrap rounded-lg px-3.5 py-2 text-xs font-semibold text-white transition-colors ${
              savedVideo && !isSeries
                ? 'bg-emerald-600 hover:bg-emerald-700'
                : 'bg-[#2563EB] hover:bg-[#1D4ED8]'
            }`}
          >
            <Play className="h-3.5 w-3.5 fill-current" aria-hidden="true" />
            <span className="truncate">{primaryLabel}</span>
          </button>

          {isSeries ? (
            <button
              type="button"
              onClick={() => onOpenEpisodes(asSearchResult)}
              aria-label={`Выбрать серию «${item.title}»`}
              title="Выбрать серию"
              className="inline-flex h-[40px] w-[40px] shrink-0 items-center justify-center rounded-lg border border-slate-200 bg-white text-slate-600 transition-colors hover:border-[#2563EB]/40 hover:bg-blue-50/50 hover:text-[#2563EB] dark:border-slate-700 dark:bg-slate-900/70 dark:text-slate-300 dark:hover:border-blue-500/60 dark:hover:bg-blue-950/50 dark:hover:text-blue-400"
            >
              <ListVideo className="h-4 w-4" aria-hidden="true" />
            </button>
          ) : activeJob ? (
            <div
              title={`Загрузка ${activeJob.progress}%`}
              aria-label={`Загрузка «${item.title}» ${activeJob.progress}%`}
              className="inline-flex h-[40px] min-w-[40px] shrink-0 items-center justify-center gap-1 rounded-lg border border-slate-200 bg-slate-50 px-2 font-mono text-[11px] font-semibold text-slate-700 tabular-nums dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200"
            >
              <Loader2 className="h-3.5 w-3.5 animate-spin text-[#2563EB] dark:text-blue-400" aria-hidden="true" />
              <span>{activeJob.progress}%</span>
            </div>
          ) : !savedVideo ? (
            <button
              type="button"
              onClick={() => onDownload(asSearchResult)}
              aria-label={`Скачать «${item.title}»${estimatedSize ? ` (${estimatedSize})` : ''}`}
              title={estimatedSize ? `Скачать (${estimatedSize})` : 'Скачать в медиатеку'}
              className="inline-flex h-[40px] w-[40px] shrink-0 items-center justify-center rounded-lg border border-slate-200 bg-white text-slate-600 transition-colors hover:border-[#2563EB]/40 hover:bg-blue-50/50 hover:text-[#2563EB] dark:border-slate-700 dark:bg-slate-900/70 dark:text-slate-300 dark:hover:border-blue-500/60 dark:hover:bg-blue-950/50 dark:hover:text-blue-400"
            >
              <Download className="h-4 w-4" aria-hidden="true" />
            </button>
          ) : null}

          <a
            href={safeHref}
            target="_blank"
            rel="noopener noreferrer"
            aria-label={`Открыть источник «${item.title}»`}
            title="Открыть на оригинальной площадке"
            className="inline-flex h-[40px] w-[40px] shrink-0 items-center justify-center rounded-lg border border-slate-200 text-slate-500 transition-colors hover:border-slate-300 hover:bg-slate-50 hover:text-slate-900 dark:border-slate-700 dark:text-slate-400 dark:hover:border-slate-600 dark:hover:bg-slate-800 dark:hover:text-slate-100"
          >
            <ExternalLink className="h-4 w-4" aria-hidden="true" />
          </a>
        </div>
      </div>
    </article>
  );
}

import { CheckCircle2, Heart, ListVideo, Loader2, Play, SkipForward, X } from 'lucide-react';
import type { WatchHistoryItem } from '../shared/types';
import { formatDuration, platformLabel } from '../shared/videoUtils';
import {
  computeWatchPercent,
  formatRemainingWatchLabel,
  formatWatchPosition,
  isWatchCompleted,
} from '../shared/watchHistory';
import { apiPrefetchPreview } from '../lib/api';
import { platformAccentClass } from '../lib/covers';
import { VideoThumbnail } from './VideoThumbnail';

interface ContinueWatchingCardProps {
  item: WatchHistoryItem;
  isLoadingNext?: boolean;
  isFavorite?: boolean;
  onToggleFavorite?: (item: WatchHistoryItem) => void;
  onResume: (item: WatchHistoryItem) => void;
  onWatchNext?: (item: WatchHistoryItem) => void;
  onOpenEpisodes?: (item: WatchHistoryItem) => void;
  onRemove: (id: string) => void;
}

export function ContinueWatchingCard({
  item,
  isLoadingNext = false,
  isFavorite = false,
  onToggleFavorite,
  onResume,
  onWatchNext,
  onOpenEpisodes,
  onRemove,
}: ContinueWatchingCardProps) {
  const percent = computeWatchPercent(item.watchedSeconds, item.durationSeconds);
  const completed = Boolean(
    item.completed || isWatchCompleted(item.watchedSeconds, item.durationSeconds),
  );
  const watchedRatio =
    item.durationSeconds > 0
      ? Math.min(1, item.watchedSeconds / item.durationSeconds)
      : item.watchedSeconds > 0
        ? 0.06
        : 0;

  const isSeries = item.kind === 'series';
  const hasSeriesPicker = Boolean(item.seriesUrl);
  const currentEpNum = item.activeEpisodeNumber;
  const canGoNext =
    hasSeriesPicker &&
    typeof currentEpNum === 'number' &&
    (!item.totalEpisodes || currentEpNum < item.totalEpisodes);
  const nextEpNum = canGoNext && typeof currentEpNum === 'number' ? currentEpNum + 1 : undefined;

  const remainingLabel = formatRemainingWatchLabel(
    item.watchedSeconds,
    item.durationSeconds,
    completed,
  );
  const positionLabel =
    item.durationSeconds > 0
      ? formatWatchPosition(item.watchedSeconds, item.durationSeconds)
      : item.watchedSeconds > 5
        ? formatDuration(item.watchedSeconds)
        : undefined;

  const durationOverlay =
    isSeries && typeof currentEpNum === 'number'
      ? item.durationSeconds > 0
        ? `${currentEpNum} сер. · ${formatDuration(item.durationSeconds)}`
        : `Серия ${currentEpNum}`
      : item.durationSeconds > 0
        ? formatDuration(item.durationSeconds)
        : undefined;

  const episodeSubline = (() => {
    if (!isSeries) return null;
    if (
      item.activeEpisodeTitle &&
      item.activeEpisodeTitle.trim().toLowerCase() !== item.title.trim().toLowerCase()
    ) {
      const cleaned = item.activeEpisodeTitle.trim();
      if (typeof currentEpNum === 'number' && !/сери|эпизод|\bs\d+e\d+/i.test(cleaned)) {
        return `Серия ${currentEpNum} · ${cleaned}`;
      }
      return cleaned;
    }
    if (typeof currentEpNum === 'number') {
      return `Серия ${currentEpNum}`;
    }
    return null;
  })();

  const primaryCtaLabel = (() => {
    if (isSeries && typeof currentEpNum === 'number') {
      if (completed && nextEpNum) return `Серия ${nextEpNum}`;
      return item.watchedSeconds > 5
        ? `Продолжить · ${currentEpNum} сер.`
        : `Смотреть · ${currentEpNum} сер.`;
    }
    if (completed) return 'Смотреть снова';
    return item.watchedSeconds > 5 ? 'Продолжить' : 'Смотреть';
  })();

  const handlePrimaryClick = () => {
    if (isSeries && completed && nextEpNum && onWatchNext) {
      onWatchNext(item);
      return;
    }
    onResume(item);
  };

  const triggerPrefetch = () => {
    apiPrefetchPreview(item.activeUrl, 'best', {
      title: item.activeTitle || item.title,
      durationSeconds: item.durationSeconds,
      startSeconds: item.watchedSeconds > 5 && !completed ? item.watchedSeconds : undefined,
    });
  };

  return (
    <article
      data-testid={`continue-card-${item.id}`}
      onPointerEnter={triggerPrefetch}
      className="group flex flex-col overflow-hidden rounded-xl border border-slate-200 bg-white transition-colors hover:border-slate-300 dark:border-slate-800 dark:bg-[#111827] dark:hover:border-slate-700"
    >
      <div className="relative">
        <button
          type="button"
          onClick={handlePrimaryClick}
          onFocus={triggerPrefetch}
          aria-label={`${primaryCtaLabel} «${item.title}»`}
          className="relative block w-full text-left focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-[#2563EB]"
        >
          <VideoThumbnail
            thumbnail={item.thumbnail}
            platform={item.platform}
            title={item.title}
            duration={durationOverlay}
            watchedRatio={watchedRatio}
          />
          <div className="pointer-events-none absolute inset-0 flex items-center justify-center bg-black/0 transition-colors duration-200 group-hover:bg-black/25">
            <span className="flex h-12 w-12 scale-95 items-center justify-center rounded-full bg-white/95 text-slate-950 opacity-0 shadow-md transition-all duration-200 group-hover:scale-100 group-hover:opacity-100">
              <Play className="ml-0.5 h-5 w-5 fill-current" aria-hidden="true" />
            </span>
          </div>
        </button>

        <div className="absolute top-2 right-2 flex items-center gap-1.5">
          {onToggleFavorite && (
            <button
              type="button"
              onClick={() => onToggleFavorite(item)}
              aria-pressed={isFavorite}
              aria-label={
                isFavorite
                  ? `Убрать «${item.title}» из избранного`
                  : `Добавить «${item.title}» в избранное`
              }
              title={isFavorite ? 'В избранном' : 'В избранное'}
              className={`inline-flex h-7 w-7 items-center justify-center rounded-md backdrop-blur-xs transition-all duration-150 ${
                isFavorite
                  ? 'bg-rose-600/95 text-white opacity-100 hover:bg-rose-700'
                  : 'bg-black/65 text-white/85 opacity-0 hover:bg-black/85 hover:text-white focus-visible:opacity-100 group-hover:opacity-100'
              }`}
            >
              <Heart className={`h-3.5 w-3.5 ${isFavorite ? 'fill-current' : ''}`} aria-hidden="true" />
            </button>
          )}
          <button
            type="button"
            onClick={() => onRemove(item.id)}
            aria-label={`Убрать «${item.title}» из продолжения просмотра`}
            title="Убрать из продолжения просмотра"
            className="inline-flex h-7 w-7 items-center justify-center rounded-md bg-black/65 text-white/85 opacity-0 backdrop-blur-xs transition-all duration-150 hover:bg-black/85 hover:text-white focus-visible:opacity-100 group-hover:opacity-100"
          >
            <X className="h-3.5 w-3.5" aria-hidden="true" />
          </button>
        </div>
      </div>

      <div className="flex flex-1 flex-col justify-between gap-3.5 p-4">
        <div className="space-y-1.5">
          {/* Unboxed clean metadata line (zero-pill discipline) */}
          <div className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5 text-xs font-medium text-slate-500 dark:text-slate-400">
            <span className={`shrink-0 whitespace-nowrap ${platformAccentClass(item.platform)}`}>
              {platformLabel(item.platform)}
            </span>
            <span aria-hidden="true">·</span>
            {isSeries ? (
              <span className="shrink-0 whitespace-nowrap font-semibold tabular-nums text-slate-700 dark:text-slate-200">
                {typeof currentEpNum === 'number'
                  ? item.totalEpisodes
                    ? `Серия ${currentEpNum} из ${item.totalEpisodes}`
                    : `Серия ${currentEpNum}`
                  : item.totalEpisodes
                    ? `Сериал · ${item.totalEpisodes} сер.`
                    : 'Сериал'}
              </span>
            ) : (
              <span className="shrink-0 whitespace-nowrap text-slate-600 dark:text-slate-300">
                Фильм / Видео
              </span>
            )}
            <span aria-hidden="true">·</span>
            <span
              className={`inline-flex shrink-0 items-center gap-1 whitespace-nowrap tabular-nums ${
                completed
                  ? 'text-emerald-700 dark:text-emerald-400'
                  : 'text-slate-500 dark:text-slate-400'
              }`}
            >
              {completed && <CheckCircle2 className="h-3.5 w-3.5" aria-hidden="true" />}
              <span>{remainingLabel}</span>
            </span>
          </div>

          <h3 className="line-clamp-1 text-[15px] leading-snug font-semibold text-slate-950 dark:text-slate-50">
            {item.title}
          </h3>

          {episodeSubline && (
            <p className="line-clamp-1 text-xs text-slate-600 dark:text-slate-400">
              {episodeSubline}
            </p>
          )}

          {/* Crisp numeric progress row */}
          {positionLabel && (
            <div className="flex items-center justify-between gap-2 pt-0.5 text-[11px] font-mono text-slate-400 tabular-nums dark:text-slate-500">
              <span>{positionLabel}</span>
              {item.durationSeconds > 0 && <span>{percent}%</span>}
            </div>
          )}
        </div>

        {/* Action row: Primary Continue + Next Episode + Episode Picker */}
        <div className="flex items-center gap-2 pt-0.5">
          <button
            type="button"
            onClick={handlePrimaryClick}
            disabled={isLoadingNext}
            className="inline-flex min-h-[40px] flex-1 items-center justify-center gap-1.5 whitespace-nowrap rounded-lg bg-[#2563EB] px-3 py-2 text-xs font-semibold text-white transition-colors hover:bg-[#1D4ED8] disabled:opacity-60"
          >
            {isLoadingNext ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
            ) : (
              <Play className="h-3.5 w-3.5 fill-current" aria-hidden="true" />
            )}
            <span className="truncate">{primaryCtaLabel}</span>
          </button>

          {canGoNext && nextEpNum && onWatchNext && !(isSeries && completed) && (
            <button
              type="button"
              disabled={isLoadingNext}
              onClick={() => onWatchNext(item)}
              aria-label={`Включить следующую серию (${nextEpNum}) «${item.title}»`}
              title={`Включить ${nextEpNum} серию`}
              className="inline-flex min-h-[40px] shrink-0 items-center justify-center gap-1 whitespace-nowrap rounded-lg border border-slate-200 bg-white px-2.5 py-2 text-xs font-semibold text-slate-700 transition-colors hover:border-[#2563EB]/40 hover:bg-blue-50/60 hover:text-[#2563EB] disabled:opacity-50 dark:border-slate-700 dark:bg-slate-900/70 dark:text-slate-200 dark:hover:border-blue-500/60 dark:hover:bg-blue-950/50 dark:hover:text-blue-400"
            >
              <SkipForward className="h-3.5 w-3.5" aria-hidden="true" />
              <span className="tabular-nums">{nextEpNum} сер.</span>
            </button>
          )}

          {hasSeriesPicker && onOpenEpisodes && (
            <button
              type="button"
              onClick={() => onOpenEpisodes(item)}
              aria-label={`Выбрать серию «${item.title}»`}
              title="Открыть список всех серий"
              className="inline-flex h-[40px] w-[40px] shrink-0 items-center justify-center rounded-lg border border-slate-200 bg-white text-slate-600 transition-colors hover:border-slate-300 hover:bg-slate-50 hover:text-slate-950 dark:border-slate-700 dark:bg-slate-900/70 dark:text-slate-300 dark:hover:border-slate-600 dark:hover:bg-slate-800 dark:hover:text-white"
            >
              <ListVideo className="h-4 w-4" aria-hidden="true" />
            </button>
          )}
        </div>
      </div>
    </article>
  );
}

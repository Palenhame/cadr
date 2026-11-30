import { useEffect, useMemo, useState } from 'react';
import {
  AlertCircle,
  Clock,
  Download,
  ExternalLink,
  Eye,
  Film,
  Loader2,
  Play,
  Search,
  X,
} from 'lucide-react';
import type {
  DownloadJob,
  EpisodeItem,
  EpisodesResponse,
  LibraryVideo,
  VideoQuality,
  VideoSearchResult,
} from '../shared/types';
import {
  extractHostnameLabel,
  formatEstimatedSize,
  isSafeHttpUrl,
  platformLabel,
} from '../shared/videoUtils';
import { apiFetchEpisodes } from '../lib/api';
import { getThumbnailSrc, platformAccentClass } from '../lib/covers';

interface EpisodePickerModalProps {
  video: VideoSearchResult | null;
  quality: VideoQuality;
  onQualityChange: (q: VideoQuality) => void;
  library: LibraryVideo[];
  downloads: DownloadJob[];
  onClose: () => void;
  onDownloadEpisode: (video: VideoSearchResult) => void;
  onPreviewEpisode: (video: VideoSearchResult) => void;
  onWatchVideo: (video: LibraryVideo) => void;
}

export function EpisodePickerModal({
  video,
  quality,
  onQualityChange,
  library,
  downloads,
  onClose,
  onDownloadEpisode,
  onPreviewEpisode,
  onWatchVideo,
}: EpisodePickerModalProps) {
  const [data, setData] = useState<EpisodesResponse | null>(null);
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [reloadNonce, setReloadNonce] = useState(0);
  const [selectedSeason, setSelectedSeason] = useState<number | 'all'>('all');
  const [episodeFilter, setEpisodeFilter] = useState('');

  useEffect(() => {
    setSelectedSeason('all');
    setEpisodeFilter('');
    if (!video) {
      setData(null);
      setError(null);
      return;
    }

    let cancelled = false;
    setIsLoading(true);
    setError(null);
    setData(null);

    apiFetchEpisodes(video.url)
      .then((res) => {
        if (!cancelled) {
          setData(res);
        }
      })
      .catch((err) => {
        if (!cancelled) {
          setError(
            err instanceof Error
              ? err.message
              : 'Не удалось загрузить список серий',
          );
        }
      })
      .finally(() => {
        if (!cancelled) {
          setIsLoading(false);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [video, reloadNonce]);

  useEffect(() => {
    if (!video) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [video, onClose]);

  const extractSeasonFromEpisodeTitle = (title: string): number | null => {
    const m =
      title.match(/(\d{1,2})\s*(?:сезон|сез\b|season)/i) ||
      title.match(/(?:сезон|season)\s*(\d{1,2})/i) ||
      title.match(/\bS0?(\d{1,2})E\d+/i);
    if (!m?.[1]) return null;
    const n = Number(m[1]);
    return Number.isFinite(n) && n > 0 && n <= 40 ? n : null;
  };

  const detectedSeasons = useMemo(() => {
    if (!data?.episodes?.length) return [] as Array<{ season: number; count: number }>;
    const counts = new Map<number, number>();
    for (const ep of data.episodes) {
      const s = extractSeasonFromEpisodeTitle(ep.title);
      if (s !== null) {
        counts.set(s, (counts.get(s) ?? 0) + 1);
      }
    }
    return Array.from(counts.entries())
      .map(([season, count]) => ({ season, count }))
      .sort((a, b) => a.season - b.season);
  }, [data]);

  const filteredEpisodes = useMemo(() => {
    if (!data?.episodes?.length) return [] as EpisodeItem[];
    const q = episodeFilter.trim().toLowerCase();
    return data.episodes.filter((ep) => {
      if (selectedSeason !== 'all') {
        const s = extractSeasonFromEpisodeTitle(ep.title);
        if (s !== selectedSeason) return false;
      }
      if (q) {
        const hay = `${ep.number} ${ep.title}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [data, selectedSeason, episodeFilter]);

  if (!video) return null;

  const findInLibrary = (url: string) =>
    library.find((item) => item.sourceUrl === url);

  const findActiveJob = (url: string) =>
    downloads.find(
      (job) =>
        job.url === url &&
        (job.status === 'queued' ||
          job.status === 'extracting' ||
          job.status === 'downloading'),
    );

  const buildEpisodeSearchItem = (ep: EpisodeItem): VideoSearchResult => {
    const releaseTitle = data?.title || video.title;
    const epLabel =
      ep.title && ep.title !== `Серия ${ep.number}`
        ? `${releaseTitle} — Серия ${ep.number} (${ep.title})`
        : `${releaseTitle} — Серия ${ep.number}`;

    return {
      ...video,
      id: `${video.id}_ep${ep.number}`,
      title: epLabel,
      url: ep.downloadUrl,
      duration: ep.duration,
      durationSeconds: ep.durationSeconds,
      thumbnail: ep.thumbnail || data?.poster || video.thumbnail,
      hasEpisodes: false,
    };
  };

  const handleDownloadClick = (ep: EpisodeItem) => {
    onDownloadEpisode(buildEpisodeSearchItem(ep));
  };

  const handlePreviewClick = (ep: EpisodeItem) => {
    onPreviewEpisode(buildEpisodeSearchItem(ep));
  };

  const posterSrc = getThumbnailSrc(data?.poster || video.thumbnail, video.platform);
  const safeSourceHref = isSafeHttpUrl(video.url) ? video.url : '#';

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="episode-picker-title"
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/60 p-2 backdrop-blur-xs sm:p-4 md:p-6"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="flex max-h-[92dvh] w-full max-w-3xl flex-col overflow-hidden rounded-xl border border-slate-200 bg-white shadow-2xl sm:rounded-2xl dark:border-slate-800 dark:bg-[#111827]">
        {/* Header with poster and release metadata */}
        <div className="flex shrink-0 items-start justify-between gap-3 border-b border-slate-200 p-4 sm:gap-4 sm:p-5 dark:border-slate-800">
          <div className="flex min-w-0 items-start gap-4">
            <img
              src={posterSrc}
              alt=""
              referrerPolicy="no-referrer"
              className="hidden h-20 w-14 shrink-0 rounded-lg border border-slate-200 object-cover sm:block dark:border-slate-700"
            />
            <div className="min-w-0 space-y-1.5">
              <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-slate-500 dark:text-slate-400">
                <span className={`shrink-0 whitespace-nowrap ${platformAccentClass(video.platform)}`}>
                  {video.platform === 'web'
                    ? extractHostnameLabel(video.url)
                    : platformLabel(video.platform)}
                </span>
                {data?.year && (
                  <>
                    <span aria-hidden="true">·</span>
                    <span className="font-mono tabular-nums">{data.year}</span>
                  </>
                )}
                {(data?.totalEpisodes ?? video.episodesCount) ? (
                  <>
                    <span aria-hidden="true">·</span>
                    <span className="font-mono tabular-nums">
                      {data?.totalEpisodes ?? video.episodesCount} сер.
                    </span>
                  </>
                ) : null}
                {(data?.averageDuration || (video.duration && video.duration !== '—')) && (
                  <>
                    <span aria-hidden="true">·</span>
                    <span className="inline-flex items-center gap-1 font-mono tabular-nums">
                      <Clock className="h-3 w-3 text-slate-400 dark:text-slate-500" aria-hidden="true" />
                      {data?.averageDuration || video.duration}
                    </span>
                  </>
                )}
              </div>

              <h2
                id="episode-picker-title"
                className="line-clamp-2 text-lg font-bold tracking-tight text-slate-950 dark:text-white"
              >
                {data?.title || video.title}
              </h2>

              <div className="flex flex-wrap items-center gap-3 pt-0.5 text-xs text-slate-600 dark:text-slate-400">
                <div className="flex items-center gap-1.5">
                  <label htmlFor="episode-quality-select" className="font-medium text-slate-500 dark:text-slate-400">
                    Качество:
                  </label>
                  <select
                    id="episode-quality-select"
                    value={quality}
                    onChange={(e) => onQualityChange(e.target.value as VideoQuality)}
                    className="rounded-md border border-slate-200 bg-white px-2 py-1 text-xs font-semibold text-slate-800 focus:border-[#2563EB] focus:outline-none dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100"
                  >
                    <option value="best">Максимальное</option>
                    <option value="720p">720p HD</option>
                    <option value="480p">480p Эконом</option>
                  </select>
                </div>

                <a
                  href={safeSourceHref}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1 font-medium text-slate-500 transition-colors hover:text-[#2563EB] dark:text-slate-400 dark:hover:text-blue-400"
                >
                  <span>Открыть релиз</span>
                  <ExternalLink className="h-3.5 w-3.5" aria-hidden="true" />
                </a>
              </div>
            </div>
          </div>

          <button
            type="button"
            onClick={onClose}
            aria-label="Закрыть выбор серий"
            className="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-lg text-slate-400 transition-colors hover:bg-slate-100 hover:text-slate-900 dark:hover:bg-slate-800 dark:hover:text-slate-100"
          >
            <X className="h-4 w-4" aria-hidden="true" />
          </button>
        </div>

        {/* Episode list body */}
        <div className="flex-1 overflow-y-auto p-5" data-testid="episode-list-body">
          {isLoading ? (
            <div className="flex flex-col items-center justify-center gap-3 py-14 text-slate-500 dark:text-slate-400">
              <Loader2 className="h-6 w-6 animate-spin text-[#2563EB] dark:text-blue-400" aria-hidden="true" />
              <p className="text-sm font-medium">Загружаем список серий и длительность…</p>
            </div>
          ) : error ? (
            <div className="space-y-4 rounded-xl border border-rose-200 bg-rose-50/70 p-5 text-center dark:border-rose-900/60 dark:bg-rose-950/50">
              <div className="flex items-center justify-center gap-2 text-sm font-semibold text-rose-800 dark:text-rose-200">
                <AlertCircle className="h-4 w-4 shrink-0" aria-hidden="true" />
                <span>{error}</span>
              </div>
              <div className="flex flex-wrap items-center justify-center gap-2.5">
                <button
                  type="button"
                  onClick={() => setReloadNonce((n) => n + 1)}
                  className="min-h-[38px] rounded-lg border border-rose-300 bg-white px-4 py-1.5 text-xs font-semibold text-rose-800 hover:bg-rose-50 dark:border-rose-800 dark:bg-rose-950/70 dark:text-rose-200 dark:hover:bg-rose-900/60"
                >
                  Повторить
                </button>
                <button
                  type="button"
                  onClick={() => onDownloadEpisode(video)}
                  className="min-h-[38px] rounded-lg bg-slate-950 px-4 py-1.5 text-xs font-semibold text-white hover:bg-slate-800 dark:bg-slate-100 dark:text-slate-950 dark:hover:bg-white"
                >
                  Скачать 1 серию напрямую
                </button>
              </div>
            </div>
          ) : !data || data.episodes.length === 0 ? (
            <div className="space-y-4 rounded-xl border border-slate-200 bg-slate-50/60 p-8 text-center dark:border-slate-800 dark:bg-slate-900/50">
              <Film className="mx-auto h-7 w-7 text-slate-400 dark:text-slate-500" aria-hidden="true" />
              <div className="space-y-1">
                <p className="text-sm font-semibold text-slate-900 dark:text-white">
                  Список серий для этого релиза пока не опубликован
                </p>
                <p className="text-xs text-slate-500 dark:text-slate-400">
                  Попробуйте запустить автоматический поиск видеопотока для 1 серии.
                </p>
              </div>
              <button
                type="button"
                onClick={() => onDownloadEpisode(video)}
                className="inline-flex min-h-[38px] items-center gap-2 rounded-lg bg-slate-950 px-4 py-1.5 text-xs font-semibold text-white hover:bg-[#2563EB] dark:bg-slate-100 dark:text-slate-950 dark:hover:bg-[#2563EB] dark:hover:text-white"
              >
                <Download className="h-3.5 w-3.5" aria-hidden="true" />
                <span>Найти и скачать 1 серию</span>
              </button>
            </div>
          ) : (
            <div className="space-y-3">
              {(detectedSeasons.length >= 2 || data.episodes.length > 15) && (
                <div className="flex flex-col gap-2.5 sm:flex-row sm:items-center sm:justify-between">
                  {detectedSeasons.length >= 2 ? (
                    <div
                      role="group"
                      aria-label="Фильтр по сезонам"
                      className="flex flex-wrap items-center gap-1.5"
                    >
                      <button
                        type="button"
                        onClick={() => setSelectedSeason('all')}
                        className={`rounded-lg px-2.5 py-1 text-xs font-semibold transition-colors ${
                          selectedSeason === 'all'
                            ? 'bg-[#2563EB] text-white'
                            : 'border border-slate-200 bg-white text-slate-600 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-300 dark:hover:bg-slate-800'
                        }`}
                      >
                        Все ({data.episodes.length})
                      </button>
                      {detectedSeasons.map((item) => (
                        <button
                          key={item.season}
                          type="button"
                          onClick={() => setSelectedSeason(item.season)}
                          className={`rounded-lg px-2.5 py-1 text-xs font-semibold transition-colors ${
                            selectedSeason === item.season
                              ? 'bg-[#2563EB] text-white'
                              : 'border border-slate-200 bg-white text-slate-600 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-300 dark:hover:bg-slate-800'
                          }`}
                        >
                          {item.season} сезон ({item.count})
                        </button>
                      ))}
                    </div>
                  ) : (
                    <div />
                  )}

                  {data.episodes.length > 15 && (
                    <div className="relative w-full sm:w-56">
                      <Search
                        className="pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2 text-slate-400"
                        aria-hidden="true"
                      />
                      <input
                        type="search"
                        value={episodeFilter}
                        onChange={(e) => setEpisodeFilter(e.target.value)}
                        placeholder="Поиск серии…"
                        aria-label="Поиск серии в списке"
                        className="w-full rounded-lg border border-slate-200 bg-white py-1.5 pr-3 pl-8 text-xs text-slate-900 placeholder:text-slate-400 focus:border-[#2563EB] focus:outline-none dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100 dark:placeholder:text-slate-500"
                      />
                    </div>
                  )}
                </div>
              )}

              {filteredEpisodes.length === 0 ? (
                <div className="rounded-xl border border-slate-200 bg-slate-50/60 p-6 text-center text-xs text-slate-500 dark:border-slate-800 dark:bg-slate-900/50 dark:text-slate-400">
                  По этому фильтру серии не найдены.
                </div>
              ) : (
                <ul className="divide-y divide-slate-100 rounded-xl border border-slate-200 bg-white dark:divide-slate-800 dark:border-slate-800 dark:bg-[#0F172A]">
                  {filteredEpisodes.map((ep, idx) => {
                    const saved = findInLibrary(ep.downloadUrl);
                    const activeJob = findActiveJob(ep.downloadUrl);
                    const dubbingText =
                      ep.dubbings && ep.dubbings.length > 0
                        ? ep.dubbings.slice(0, 3).join(', ')
                        : null;
                    const displayDuration =
                      ep.duration && ep.duration !== '—'
                        ? ep.duration
                        : video.platform === 'web'
                          ? ''
                          : '~24:00';
                    const estimatedSize = displayDuration
                      ? formatEstimatedSize(ep.durationSeconds, displayDuration, quality)
                      : null;
                    const safeEpHref = isSafeHttpUrl(ep.sourceUrl) ? ep.sourceUrl : null;
                    const isWebEpisode = video.platform === 'web' && !ep.downloadable;
                    const alreadyMentionsEpisode =
                      /серия|эпизод|выпуск|\bS\d+E\d+/i.test(ep.title);

                    return (
                      <li
                        key={`${ep.number}-${idx}`}
                        className="flex flex-col gap-3 px-4 py-3 transition-colors hover:bg-slate-50/70 sm:flex-row sm:items-center sm:justify-between dark:hover:bg-slate-800/50"
                      >
                        <div className="flex min-w-0 items-center gap-3.5">
                          <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-slate-100 font-mono text-xs font-bold text-slate-700 tabular-nums dark:bg-slate-800 dark:text-slate-200">
                            {ep.number}
                          </span>

                          <div className="min-w-0 space-y-0.5">
                            <p className="truncate text-sm font-semibold text-slate-950 dark:text-slate-50">
                              {alreadyMentionsEpisode
                                ? ep.title
                                : `Серия ${ep.number} · ${ep.title}`}
                            </p>
                        <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-slate-500 dark:text-slate-400">
                          {displayDuration && (
                            <span className="font-mono tabular-nums">{displayDuration}</span>
                          )}
                          {estimatedSize && (
                            <>
                              {displayDuration && <span aria-hidden="true">·</span>}
                              <span className="font-mono font-medium text-slate-600 tabular-nums dark:text-slate-300">
                                {estimatedSize}
                              </span>
                            </>
                          )}
                          {dubbingText && (
                            <>
                              {(displayDuration || estimatedSize) && (
                                <span aria-hidden="true">·</span>
                              )}
                              <span className="truncate">{dubbingText}</span>
                            </>
                          )}
                        </div>
                      </div>
                    </div>

                    <div className="flex shrink-0 items-center gap-2 sm:pl-4">
                      {!isWebEpisode && (
                        <button
                          type="button"
                          onClick={() => handlePreviewClick(ep)}
                          aria-label={`Предпросмотр серии ${ep.number}`}
                          title="Предпросмотр серии без рекламы"
                          className="inline-flex min-h-[38px] flex-1 items-center justify-center gap-1.5 whitespace-nowrap rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-semibold text-slate-700 transition-colors hover:border-[#2563EB]/40 hover:bg-blue-50/50 hover:text-[#2563EB] sm:min-h-[36px] sm:flex-none dark:border-slate-700 dark:bg-slate-900/70 dark:text-slate-200 dark:hover:border-blue-500/60 dark:hover:bg-blue-950/50 dark:hover:text-blue-400"
                        >
                          <Eye className="h-3.5 w-3.5" aria-hidden="true" />
                          <span>Предпросмотр</span>
                        </button>
                      )}

                      {saved ? (
                        <button
                          type="button"
                          onClick={() => {
                            onClose();
                            onWatchVideo(saved);
                          }}
                          aria-label={`Смотреть серию ${ep.number} без рекламы`}
                          className="inline-flex min-h-[38px] flex-1 items-center justify-center gap-1.5 whitespace-nowrap rounded-lg bg-emerald-600 px-3.5 py-1.5 text-xs font-semibold text-white transition-colors hover:bg-emerald-700 sm:min-h-[36px] sm:flex-none"
                        >
                          <Play className="h-3.5 w-3.5 fill-current" aria-hidden="true" />
                          <span>Смотреть</span>
                        </button>
                      ) : activeJob ? (
                        <div className="inline-flex min-h-[38px] flex-1 items-center justify-center gap-1.5 rounded-lg border border-slate-200 bg-slate-50 px-3.5 py-1.5 text-xs font-semibold text-slate-700 sm:min-h-[36px] sm:flex-none dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200">
                          <Loader2
                            className="h-3.5 w-3.5 animate-spin text-[#2563EB] dark:text-blue-400"
                            aria-hidden="true"
                          />
                          <span className="font-mono tabular-nums">
                            {activeJob.progress}%
                          </span>
                        </div>
                      ) : isWebEpisode && safeEpHref ? (
                        <>
                          <a
                            href={safeEpHref}
                            target="_blank"
                            rel="noopener noreferrer"
                            aria-label={`Открыть серию ${ep.number} на сайте`}
                            className="inline-flex min-h-[38px] flex-1 items-center justify-center gap-1.5 whitespace-nowrap rounded-lg bg-slate-950 px-3.5 py-1.5 text-xs font-semibold text-white transition-colors hover:bg-[#2563EB] sm:min-h-[36px] sm:flex-none dark:bg-slate-100 dark:text-slate-950 dark:hover:bg-[#2563EB] dark:hover:text-white"
                          >
                            <ExternalLink className="h-3.5 w-3.5" aria-hidden="true" />
                            <span>Открыть серию</span>
                          </a>
                          <button
                            type="button"
                            onClick={() => handleDownloadClick(ep)}
                            aria-label={`Попробовать скачать серию ${ep.number}`}
                            title="Попробовать извлечь видеопоток со страницы серии"
                            className="inline-flex h-[36px] w-[36px] shrink-0 items-center justify-center rounded-lg border border-slate-200 text-slate-600 transition-colors hover:border-[#2563EB]/40 hover:bg-blue-50/50 hover:text-[#2563EB] dark:border-slate-700 dark:text-slate-300 dark:hover:border-blue-500/60 dark:hover:bg-blue-950/50 dark:hover:text-blue-400"
                          >
                            <Download className="h-3.5 w-3.5" aria-hidden="true" />
                          </button>
                        </>
                      ) : (
                        <button
                          type="button"
                          onClick={() => handleDownloadClick(ep)}
                          aria-label={`Скачать серию ${ep.number}`}
                          className="inline-flex min-h-[38px] flex-1 items-center justify-center gap-1.5 whitespace-nowrap rounded-lg bg-slate-950 px-3.5 py-1.5 text-xs font-semibold text-white transition-colors hover:bg-[#2563EB] sm:min-h-[36px] sm:flex-none dark:bg-slate-100 dark:text-slate-950 dark:hover:bg-[#2563EB] dark:hover:text-white"
                        >
                          <Download className="h-3.5 w-3.5" aria-hidden="true" />
                          <span>Скачать</span>
                        </button>
                      )}
                    </div>
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

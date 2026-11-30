import {
  AlertCircle,
  CheckCircle2,
  ExternalLink,
  Link2,
  Loader2,
  Play,
  RotateCcw,
  Search,
  Trash2,
  X,
} from 'lucide-react';
import type { DownloadJob, LibraryVideo } from '../shared/types';
import {
  formatBytes,
  formatEta,
  formatSpeed,
  isSafeHttpUrl,
  platformLabel,
} from '../shared/videoUtils';

interface DownloadsViewProps {
  jobs: DownloadJob[];
  library: LibraryVideo[];
  onCancel: (jobId: string) => void;
  onDelete: (jobId: string) => void;
  onRetry: (job: DownloadJob) => void;
  onSearchByTitle?: (title: string) => void;
  onClearFinished: () => void;
  onWatch: (video: LibraryVideo) => void;
  onOpenDirectUrl: () => void;
}

export function DownloadsView({
  jobs,
  library,
  onCancel,
  onDelete,
  onRetry,
  onSearchByTitle,
  onClearFinished,
  onWatch,
  onOpenDirectUrl,
}: DownloadsViewProps) {
  const activeCount = jobs.filter(
    (j) => j.status === 'queued' || j.status === 'extracting' || j.status === 'downloading',
  ).length;
  const finishedCount = jobs.length - activeCount;

  return (
    <div className="space-y-8">
      <div className="flex flex-col justify-between gap-4 border-b border-slate-200 pb-6 sm:flex-row sm:items-end dark:border-slate-800">
        <div className="space-y-1">
          <h1 className="text-2xl font-bold tracking-tight text-slate-950 sm:text-3xl dark:text-white">
            Очередь загрузок
          </h1>
          <p className="text-sm text-slate-500 dark:text-slate-400">
            Активных: <span className="font-mono tabular-nums">{activeCount}</span>
            <span className="mx-1.5" aria-hidden="true">
              ·
            </span>
            Всего в списке: <span className="font-mono tabular-nums">{jobs.length}</span>
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-3">
          {finishedCount > 0 && (
            <button
              type="button"
              onClick={onClearFinished}
              className="inline-flex min-h-[38px] items-center gap-1.5 whitespace-nowrap rounded-lg border border-slate-200 bg-white px-3.5 py-1.5 text-xs font-semibold text-slate-700 transition-colors hover:bg-slate-50 dark:border-slate-700 dark:bg-[#111827] dark:text-slate-200 dark:hover:bg-slate-800"
            >
              <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Очистить завершённые</span>
            </button>
          )}
          <button
            type="button"
            onClick={onOpenDirectUrl}
            className="inline-flex min-h-[38px] items-center gap-1.5 whitespace-nowrap rounded-lg bg-slate-950 px-4 py-1.5 text-xs font-semibold text-white transition-colors hover:bg-slate-800 dark:bg-slate-100 dark:text-slate-950 dark:hover:bg-white"
          >
            <Link2 className="h-3.5 w-3.5" aria-hidden="true" />
            <span>Добавить ссылку</span>
          </button>
        </div>
      </div>

      {jobs.length === 0 ? (
        <section className="rounded-2xl border border-slate-200 bg-white px-6 py-14 text-center dark:border-slate-800 dark:bg-[#111827]">
          <h2 className="text-lg font-bold text-slate-950 dark:text-white">Активных загрузок нет</h2>
          <p className="mx-auto mt-2 max-w-md text-sm text-slate-500 dark:text-slate-400">
            Нажмите «Скачать» на любом найденном видео или добавьте прямую ссылку с VK Видео,
            Rutube или медиасервера.
          </p>
          <button
            type="button"
            onClick={onOpenDirectUrl}
            className="mt-6 inline-flex min-h-[42px] items-center gap-2 rounded-lg bg-[#2563EB] px-5 py-2 text-sm font-semibold text-white transition-colors hover:bg-[#1D4ED8]"
          >
            <Link2 className="h-4 w-4" aria-hidden="true" />
            <span>Скачать по ссылке (0 токенов)</span>
          </button>
        </section>
      ) : (
        <div
          className="divide-y divide-slate-200 overflow-hidden rounded-xl border border-slate-200 bg-white dark:divide-slate-800 dark:border-slate-800 dark:bg-[#111827]"
          data-testid="downloads-list"
        >
          {jobs.map((job) => {
            const isActive =
              job.status === 'queued' ||
              job.status === 'extracting' ||
              job.status === 'downloading';
            const linkedVideo = job.libraryVideoId
              ? library.find((v) => v.id === job.libraryVideoId)
              : undefined;
            const safeHref = isSafeHttpUrl(job.url) ? job.url : '#';
            const canSearchTitle =
              job.status === 'error' &&
              job.platform === 'youtube' &&
              Boolean(onSearchByTitle) &&
              job.title &&
              job.title !== 'Определение названия видео…';

            return (
              <div
                key={job.id}
                className="flex flex-col gap-4 p-4 sm:flex-row sm:items-center sm:justify-between sm:px-5"
              >
                <div className="min-w-0 flex-1 space-y-2">
                  <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-slate-500 dark:text-slate-400">
                    <span className="font-semibold text-slate-800 dark:text-slate-200">
                      {platformLabel(job.platform)}
                    </span>
                    <span aria-hidden="true">·</span>
                    <span className="font-mono uppercase">{job.quality}</span>
                    {job.downloadedBytes > 0 ? (
                      <>
                        <span aria-hidden="true">·</span>
                        <span className="font-mono tabular-nums">
                          {formatBytes(job.downloadedBytes)}
                          {job.totalBytes ? ` / ${formatBytes(job.totalBytes)}` : ''}
                        </span>
                      </>
                    ) : job.totalBytes && job.totalBytes > 0 ? (
                      <>
                        <span aria-hidden="true">·</span>
                        <span className="font-mono tabular-nums">
                          ~{formatBytes(job.totalBytes)}
                        </span>
                      </>
                    ) : null}
                    {isActive && job.speedBytesPerSec && job.speedBytesPerSec > 0 && (
                      <>
                        <span aria-hidden="true">·</span>
                        <span className="font-mono font-semibold text-emerald-700 tabular-nums dark:text-emerald-400">
                          {formatSpeed(job.speedBytesPerSec)}
                        </span>
                      </>
                    )}
                    {isActive && job.etaSeconds && job.etaSeconds > 0 && (
                      <>
                        <span aria-hidden="true">·</span>
                        <span className="font-mono text-slate-600 tabular-nums dark:text-slate-300">
                          {formatEta(job.etaSeconds)}
                        </span>
                      </>
                    )}
                  </div>

                  <p className="truncate text-sm font-semibold text-slate-950 dark:text-slate-50">
                    {job.title}
                  </p>

                  {isActive && (
                    <div className="space-y-1.5">
                      <div className="flex items-center justify-between text-xs text-slate-600 dark:text-slate-300">
                        <span className="flex items-center gap-1.5">
                          <Loader2
                            className="h-3.5 w-3.5 animate-spin text-[#2563EB] dark:text-blue-400"
                            aria-hidden="true"
                          />
                          <span>{job.statusDetail}</span>
                        </span>
                        <span className="font-mono font-semibold text-slate-900 tabular-nums dark:text-slate-100">
                          {job.progress}%
                        </span>
                      </div>
                      <div className="h-1.5 w-full overflow-hidden rounded-full bg-slate-100 dark:bg-slate-800">
                        <div
                          className="h-full rounded-full bg-[#2563EB] transition-all duration-300 dark:bg-blue-500"
                          style={{ width: `${Math.max(4, job.progress)}%` }}
                        />
                      </div>
                    </div>
                  )}

                  {job.status === 'completed' && (
                    <p className="flex items-center gap-1.5 text-xs font-medium text-emerald-700 dark:text-emerald-400">
                      <CheckCircle2 className="h-4 w-4 shrink-0" aria-hidden="true" />
                      <span>Сохранено в медиатеку · готово к просмотру без рекламы</span>
                    </p>
                  )}

                  {job.status === 'error' && (
                    <p className="flex items-start gap-1.5 text-xs font-medium text-rose-700 dark:text-rose-400">
                      <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
                      <span>{job.errorMessage || job.statusDetail}</span>
                    </p>
                  )}

                  {job.status === 'cancelled' && (
                    <p className="text-xs font-medium text-slate-500 dark:text-slate-400">
                      Загрузка отменена
                    </p>
                  )}
                </div>

                <div className="flex shrink-0 flex-wrap items-center gap-2">
                  {isActive && (
                    <button
                      type="button"
                      onClick={() => onCancel(job.id)}
                      aria-label={`Отменить загрузку «${job.title}»`}
                      className="inline-flex min-h-[38px] items-center gap-1.5 whitespace-nowrap rounded-lg border border-slate-200 px-3 py-1.5 text-xs font-semibold text-slate-700 transition-colors hover:border-rose-200 hover:bg-rose-50 hover:text-rose-700 dark:border-slate-700 dark:text-slate-200 dark:hover:border-rose-800 dark:hover:bg-rose-950/60 dark:hover:text-rose-300"
                    >
                      <X className="h-3.5 w-3.5" aria-hidden="true" />
                      <span>Отменить</span>
                    </button>
                  )}

                  {job.status === 'completed' && (
                    <>
                      {linkedVideo && (
                        <button
                          type="button"
                          onClick={() => onWatch(linkedVideo)}
                          aria-label={`Смотреть «${linkedVideo.title}»`}
                          className="inline-flex min-h-[38px] items-center gap-1.5 whitespace-nowrap rounded-lg bg-[#2563EB] px-3.5 py-1.5 text-xs font-semibold text-white transition-colors hover:bg-[#1D4ED8]"
                        >
                          <Play className="h-3.5 w-3.5 fill-current" aria-hidden="true" />
                          <span>Смотреть</span>
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={() => onDelete(job.id)}
                        aria-label={`Удалить из списка «${job.title}»`}
                        title="Убрать из списка загрузок"
                        className="inline-flex h-[38px] w-[38px] items-center justify-center rounded-lg border border-slate-200 text-slate-500 transition-colors hover:border-rose-200 hover:bg-rose-50 hover:text-rose-600 dark:border-slate-700 dark:text-slate-400 dark:hover:border-rose-800 dark:hover:bg-rose-950/60 dark:hover:text-rose-400"
                      >
                        <Trash2 className="h-4 w-4" aria-hidden="true" />
                      </button>
                    </>
                  )}

                  {(job.status === 'error' || job.status === 'cancelled') && (
                    <>
                      {canSearchTitle && (
                        <button
                          type="button"
                          onClick={() => onSearchByTitle?.(job.title)}
                          aria-label={`Найти «${job.title}» на VK и Rutube`}
                          className="inline-flex min-h-[38px] items-center gap-1.5 whitespace-nowrap rounded-lg bg-[#2563EB] px-3 py-1.5 text-xs font-semibold text-white transition-colors hover:bg-[#1D4ED8]"
                        >
                          <Search className="h-3.5 w-3.5" aria-hidden="true" />
                          <span>Найти на VK/Rutube</span>
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={() => onRetry(job)}
                        aria-label={`Повторить загрузку «${job.title}»`}
                        className="inline-flex min-h-[38px] items-center gap-1.5 whitespace-nowrap rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-semibold text-slate-800 transition-colors hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-900/70 dark:text-slate-200 dark:hover:bg-slate-800"
                      >
                        <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
                        <span>Повторить</span>
                      </button>
                      <a
                        href={safeHref}
                        target="_blank"
                        rel="noopener noreferrer"
                        aria-label={`Открыть источник «${job.title}»`}
                        className="inline-flex h-[38px] w-[38px] items-center justify-center rounded-lg border border-slate-200 text-slate-500 transition-colors hover:bg-slate-50 hover:text-slate-900 dark:border-slate-700 dark:text-slate-400 dark:hover:bg-slate-800 dark:hover:text-slate-100"
                      >
                        <ExternalLink className="h-4 w-4" aria-hidden="true" />
                      </a>
                      <button
                        type="button"
                        onClick={() => onDelete(job.id)}
                        aria-label={`Удалить загрузку «${job.title}»`}
                        title="Удалить из списка"
                        className="inline-flex h-[38px] w-[38px] items-center justify-center rounded-lg border border-slate-200 text-slate-500 transition-colors hover:border-rose-200 hover:bg-rose-50 hover:text-rose-600 dark:border-slate-700 dark:text-slate-400 dark:hover:border-rose-800 dark:hover:bg-rose-950/60 dark:hover:text-rose-400"
                      >
                        <Trash2 className="h-4 w-4" aria-hidden="true" />
                      </button>
                    </>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

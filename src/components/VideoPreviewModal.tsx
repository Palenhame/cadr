import { useEffect, useRef, useState } from 'react';
import Hls from 'hls.js';
import {
  AlertCircle,
  Download,
  ExternalLink,
  FastForward,
  ListVideo,
  Loader2,
  Play,
  RotateCcw,
  X,
} from 'lucide-react';
import type {
  DownloadJob,
  LibraryVideo,
  PreviewInfo,
  VideoQuality,
  VideoSearchResult,
} from '../shared/types';
import {
  formatDuration,
  formatEstimatedSize,
  isSafeHttpUrl,
  platformLabel,
} from '../shared/videoUtils';
import { apiResolvePreview } from '../lib/api';

interface VideoPreviewModalProps {
  video: VideoSearchResult | null;
  quality: VideoQuality;
  library: LibraryVideo[];
  downloads: DownloadJob[];
  onClose: () => void;
  onDownload: (video: VideoSearchResult) => void;
  onWatchLibraryVideo: (video: LibraryVideo) => void;
  onOpenEpisodes?: (video: VideoSearchResult) => void;
}

export function VideoPreviewModal({
  video,
  quality,
  library,
  downloads,
  onClose,
  onDownload,
  onWatchLibraryVideo,
  onOpenEpisodes,
}: VideoPreviewModalProps) {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const hlsRef = useRef<Hls | null>(null);

  const [preview, setPreview] = useState<PreviewInfo | null>(null);
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [useEmbedFallback, setUseEmbedFallback] = useState(false);
  const [retryNonce, setRetryNonce] = useState(0);
  const [durationSec, setDurationSec] = useState<number>(0);

  const formatUiError = (err: unknown): string => {
    if (err instanceof Error) {
      const msg = err.message?.trim();
      if (msg && msg !== '[object Object]') return msg;
    }
    if (typeof err === 'string' && err.trim() && err.trim() !== '[object Object]') {
      return err.trim();
    }
    return 'Не удалось запустить предпросмотр для этого видео';
  };

  // Resolve clean stream URL (or embedded player fallback) on open
  useEffect(() => {
    if (!video) {
      setPreview(null);
      setError(null);
      setUseEmbedFallback(false);
      setIsLoading(false);
      return;
    }

    const controller = new AbortController();
    setIsLoading(true);
    setError(null);
    setUseEmbedFallback(false);
    setPreview(null);
    setDurationSec(video.durationSeconds || 0);

    apiResolvePreview(video.url, controller.signal)
      .then((info) => {
        if (!controller.signal.aborted) {
          setPreview(info);
          if (info.kind === 'embed') {
            setUseEmbedFallback(true);
          }
          if (info.durationSeconds) {
            setDurationSec(info.durationSeconds);
          }
        }
      })
      .catch((err) => {
        if (!controller.signal.aborted) {
          setError(formatUiError(err));
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) {
          setIsLoading(false);
        }
      });

    return () => controller.abort();
  }, [video, retryNonce]);

  const activeEmbedUrl =
    preview && (preview.kind === 'embed' || useEmbedFallback)
      ? preview.embedUrl || preview.fallbackEmbedUrl
      : undefined;
  const isEmbedMode = Boolean(activeEmbedUrl && isSafeHttpUrl(activeEmbedUrl));

  // Attach MP4 or HLS.js stream to <video> when using direct stream mode
  useEffect(() => {
    const el = videoRef.current;
    if (!el || !preview || preview.kind === 'embed' || useEmbedFallback) return;

    if (hlsRef.current) {
      hlsRef.current.destroy();
      hlsRef.current = null;
    }

    const triggerFallbackOrError = (message: string) => {
      if (preview.fallbackEmbedUrl && isSafeHttpUrl(preview.fallbackEmbedUrl)) {
        setUseEmbedFallback(true);
        setError(null);
      } else {
        setError(message);
      }
    };

    if (preview.kind === 'hls') {
      if (Hls.isSupported()) {
        const hls = new Hls({
          enableWorker: true,
          lowLatencyMode: false,
          maxBufferLength: 20,
        });
        hlsRef.current = hls;
        hls.loadSource(preview.mediaUrl);
        hls.attachMedia(el);
        hls.on(Hls.Events.MANIFEST_PARSED, () => {
          void el.play().catch(() => {});
        });
        hls.on(Hls.Events.ERROR, (_event, data) => {
          if (data.fatal) {
            hls.destroy();
            triggerFallbackOrError('Не удалось воспроизвести HLS-поток в предпросмотре');
          }
        });
      } else if (el.canPlayType('application/vnd.apple.mpegurl')) {
        el.src = preview.mediaUrl;
        void el.play().catch(() => {});
      } else {
        triggerFallbackOrError('Ваш браузер не поддерживает воспроизведение HLS');
      }
    } else {
      el.src = preview.mediaUrl;
      void el.play().catch(() => {});
    }

    return () => {
      if (hlsRef.current) {
        hlsRef.current.destroy();
        hlsRef.current = null;
      }
      el.pause();
      el.removeAttribute('src');
      el.load();
    };
  }, [preview, useEmbedFallback]);

  // Close on Escape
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

  if (!video) return null;

  const savedVideo = library.find((item) => item.sourceUrl === video.url);
  const activeJob = downloads.find(
    (job) =>
      job.url === video.url &&
      (job.status === 'queued' ||
        job.status === 'extracting' ||
        job.status === 'downloading'),
  );
  const safeHref = isSafeHttpUrl(video.url) ? video.url : '#';

  const jumpBy = (seconds: number) => {
    const el = videoRef.current;
    if (!el) return;
    const max = Number.isFinite(el.duration) && el.duration > 0 ? el.duration : durationSec || 0;
    const next = Math.max(0, max > 0 ? Math.min(max - 1, el.currentTime + seconds) : el.currentTime + seconds);
    el.currentTime = next;
  };

  const qualityText =
    quality === 'best' ? 'Макс.' : quality === '720p' ? '720p' : '480p';
  const estimatedSize = formatEstimatedSize(
    durationSec || video.durationSeconds,
    video.duration,
    quality,
  );

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="preview-modal-title"
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/85 p-2 backdrop-blur-xs sm:p-4 md:p-6"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="flex max-h-[94dvh] w-full max-w-4xl flex-col overflow-hidden rounded-xl border border-zinc-800 bg-[#09090B] text-zinc-100 shadow-2xl sm:rounded-2xl">
        {/* Top bar */}
        <div className="flex shrink-0 items-start justify-between gap-3 border-b border-zinc-800/90 px-3.5 py-3 sm:gap-4 sm:px-5 sm:py-3.5">
          <div className="min-w-0 space-y-0.5">
            <p className="truncate text-[11px] font-medium text-zinc-400 sm:text-xs">
              {isEmbedMode ? 'Встроенный плеер площадки' : 'Предпросмотр без рекламы'}
              <span className="mx-1.5" aria-hidden="true">
                ·
              </span>
              {platformLabel(video.platform)}
              {video.channel && video.channel !== platformLabel(video.platform) && (
                <>
                  <span className="mx-1.5" aria-hidden="true">
                    ·
                  </span>
                  {video.channel}
                </>
              )}
              {(durationSec > 0 || (video.duration && video.duration !== '—')) && (
                <>
                  <span className="mx-1.5" aria-hidden="true">
                    ·
                  </span>
                  <span className="font-mono tabular-nums">
                    {durationSec > 0 ? formatDuration(durationSec) : video.duration}
                  </span>
                </>
              )}
            </p>
            <h2
              id="preview-modal-title"
              className="truncate text-sm font-semibold text-white sm:text-base"
            >
              {video.title}
            </h2>
          </div>

          <button
            type="button"
            onClick={onClose}
            aria-label="Закрыть предпросмотр"
            className="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-zinc-700 bg-zinc-900 text-zinc-300 transition-colors hover:bg-zinc-800 hover:text-white"
          >
            <X className="h-4 w-4" aria-hidden="true" />
          </button>
        </div>

        {/* Video stage */}
        <div
          className="relative flex aspect-video min-h-0 w-full flex-1 items-center justify-center overflow-hidden bg-black max-h-[54dvh] sm:max-h-[65dvh]"
          data-testid="preview-video-stage"
        >
          {isLoading ? (
            <div className="flex h-full flex-col items-center justify-center gap-3 px-6 text-center text-zinc-300">
              <Loader2 className="h-7 w-7 animate-spin text-[#2563EB]" aria-hidden="true" />
              <div className="space-y-1">
                <p className="text-sm font-semibold text-white">
                  Подключаем быстрый предпросмотр…
                </p>
                <p className="text-xs text-zinc-400">
                  Извлекаем чистый видеопоток без рекламы — можно перемотать и проверить озвучку
                </p>
              </div>
            </div>
          ) : isEmbedMode && activeEmbedUrl ? (
            <iframe
              src={activeEmbedUrl}
              title={`Предпросмотр: ${video.title}`}
              allow="autoplay; fullscreen; encrypted-media; picture-in-picture; clipboard-write"
              allowFullScreen
              referrerPolicy="no-referrer-when-downgrade"
              className="h-full w-full border-0 bg-black"
            />
          ) : error ? (
            <div className="flex h-full flex-col items-center justify-center gap-4 px-6 text-center">
              <div className="flex max-w-md items-start gap-2 text-sm font-medium text-rose-400">
                <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
                <span>{error}</span>
              </div>
              <div className="flex flex-wrap items-center justify-center gap-2.5">
                <button
                  type="button"
                  onClick={() => setRetryNonce((n) => n + 1)}
                  className="inline-flex min-h-[38px] items-center gap-1.5 rounded-lg border border-zinc-700 bg-zinc-900 px-4 py-1.5 text-xs font-semibold text-white hover:bg-zinc-800"
                >
                  <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>Повторить</span>
                </button>
                <a
                  href={safeHref}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex min-h-[38px] items-center gap-1.5 rounded-lg bg-zinc-800 px-4 py-1.5 text-xs font-semibold text-zinc-100 hover:bg-zinc-700"
                >
                  <span>Открыть на источнике</span>
                  <ExternalLink className="h-3.5 w-3.5" aria-hidden="true" />
                </a>
              </div>
            </div>
          ) : (
            <video
              ref={videoRef}
              controls
              playsInline
              preload="auto"
              onLoadedMetadata={(e) => {
                const d = e.currentTarget.duration;
                if (Number.isFinite(d) && d > 0) setDurationSec(Math.round(d));
              }}
              onError={() => {
                if (preview) {
                  if (preview.fallbackEmbedUrl && isSafeHttpUrl(preview.fallbackEmbedUrl)) {
                    setUseEmbedFallback(true);
                    setError(null);
                  } else {
                    setError('Не удалось воспроизвести поток в предпросмотре.');
                  }
                }
              }}
              className="h-full w-full object-contain"
            />
          )}
        </div>

        {/* Footer: Quick seek verification shortcuts + Download CTA */}
        <div className="flex shrink-0 flex-wrap items-center justify-between gap-2.5 border-t border-zinc-800/90 bg-zinc-950 px-3.5 py-3 sm:gap-3 sm:px-5 sm:py-3.5">
          {isEmbedMode ? (
            <div className="flex min-w-0 items-center gap-2 text-xs text-zinc-400">
              <span className="truncate">
                Воспроизведение через встроенный плеер (обход ограничений сервера)
              </span>
              <button
                type="button"
                onClick={() => setRetryNonce((n) => n + 1)}
                className="inline-flex shrink-0 items-center gap-1 rounded-md border border-zinc-800 bg-zinc-900 px-2 py-1 text-[11px] font-medium text-zinc-300 transition-colors hover:bg-zinc-800 hover:text-white"
              >
                <RotateCcw className="h-3 w-3" aria-hidden="true" />
                <span>Прямой поток</span>
              </button>
            </div>
          ) : (
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="mr-0.5 hidden text-xs text-zinc-400 sm:inline">Перемотка:</span>
              <button
                type="button"
                onClick={() => jumpBy(-15)}
                disabled={!preview}
                className="rounded-md border border-zinc-800 bg-zinc-900 px-2.5 py-1.5 font-mono text-xs text-zinc-300 transition-colors hover:bg-zinc-800 hover:text-white disabled:opacity-40"
              >
                −15с
              </button>
              <button
                type="button"
                onClick={() => jumpBy(30)}
                disabled={!preview}
                className="rounded-md border border-zinc-800 bg-zinc-900 px-2.5 py-1.5 font-mono text-xs text-zinc-300 transition-colors hover:bg-zinc-800 hover:text-white disabled:opacity-40"
              >
                +30с
              </button>
              <button
                type="button"
                onClick={() => jumpBy(180)}
                disabled={!preview}
                className="inline-flex items-center gap-1 rounded-md border border-zinc-800 bg-zinc-900 px-2.5 py-1.5 font-mono text-xs text-zinc-300 transition-colors hover:bg-zinc-800 hover:text-white disabled:opacity-40"
              >
                <FastForward className="h-3 w-3" aria-hidden="true" />
                <span>+3 мин</span>
              </button>
            </div>
          )}

          <div className="flex flex-wrap items-center gap-2">
            {video.hasEpisodes && onOpenEpisodes && (
              <button
                type="button"
                onClick={() => {
                  onClose();
                  onOpenEpisodes(video);
                }}
                className="inline-flex min-h-[38px] items-center gap-1.5 whitespace-nowrap rounded-lg border border-zinc-700 bg-zinc-900 px-3.5 py-1.5 text-xs font-semibold text-zinc-100 transition-colors hover:bg-zinc-800"
              >
                <ListVideo className="h-3.5 w-3.5" aria-hidden="true" />
                <span>Все серии</span>
              </button>
            )}

            {savedVideo ? (
              <button
                type="button"
                onClick={() => {
                  onClose();
                  onWatchLibraryVideo(savedVideo);
                }}
                className="inline-flex min-h-[38px] items-center gap-1.5 whitespace-nowrap rounded-lg bg-emerald-600 px-4 py-1.5 text-xs font-semibold text-white transition-colors hover:bg-emerald-700"
              >
                <Play className="h-3.5 w-3.5 fill-current" aria-hidden="true" />
                <span>Смотреть в медиатеке</span>
              </button>
            ) : activeJob ? (
              <span className="inline-flex min-h-[38px] items-center gap-1.5 rounded-lg border border-zinc-700 bg-zinc-900 px-3.5 py-1.5 font-mono text-xs font-semibold text-zinc-200 tabular-nums">
                <Loader2 className="h-3.5 w-3.5 animate-spin text-[#2563EB]" aria-hidden="true" />
                <span>Загрузка {activeJob.progress}%</span>
              </span>
            ) : (
              <button
                type="button"
                onClick={() => onDownload(video)}
                className="inline-flex min-h-[38px] items-center gap-1.5 whitespace-nowrap rounded-lg bg-[#2563EB] px-4 py-1.5 text-xs font-semibold text-white transition-colors hover:bg-[#1D4ED8]"
              >
                <Download className="h-3.5 w-3.5" aria-hidden="true" />
                <span>
                  Скачать ({qualityText}
                  {estimatedSize ? ` · ${estimatedSize}` : ''})
                </span>
              </button>
            )}

            <a
              href={safeHref}
              target="_blank"
              rel="noopener noreferrer"
              aria-label={`Открыть источник «${video.title}»`}
              title="Открыть на оригинальной площадке"
              className="inline-flex h-[38px] w-[38px] items-center justify-center rounded-lg border border-zinc-700 bg-zinc-900 text-zinc-300 transition-colors hover:bg-zinc-800 hover:text-white"
            >
              <ExternalLink className="h-4 w-4" aria-hidden="true" />
            </a>
          </div>
        </div>
      </div>
    </div>
  );
}

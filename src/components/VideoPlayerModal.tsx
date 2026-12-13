import { useCallback, useEffect, useRef, useState } from 'react';
import { Download, RotateCcw, X } from 'lucide-react';
import type { LibraryVideo } from '../shared/types';
import { formatBytes, platformLabel } from '../shared/videoUtils';
import { apiSendLibraryProgressBeacon } from '../lib/api';
import { CinemaVideoPlayer, PlayerErrorBoundary } from './CinemaVideoPlayer';

interface VideoPlayerModalProps {
  video: LibraryVideo | null;
  customStreamUrl?: string | null;
  customDownloadUrl?: string | null;
  onClose: () => void;
  onSaveProgress: (videoId: string, seconds: number, options?: { keepalive?: boolean }) => void;
}

export function VideoPlayerModal({
  video,
  customStreamUrl,
  customDownloadUrl,
  onClose,
  onSaveProgress,
}: VideoPlayerModalProps) {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const hasAppliedResumeRef = useRef<boolean>(false);
  const initialWatchedRef = useRef<number>(0);
  const lastSavedAtRef = useRef<number>(0);
  const latestSecondsRef = useRef<number>(0);
  const flushLatestRef = useRef<(beacon?: boolean) => void>(() => {});

  const [playbackRate, setPlaybackRate] = useState(1);
  const [mediaError, setMediaError] = useState<string | null>(null);
  const [isBuffering, setIsBuffering] = useState(true);
  const [retryKey, setRetryKey] = useState(0);

  const persistLibrarySeconds = useCallback(
    (seconds: number, options?: { force?: boolean; beacon?: boolean; allowReset?: boolean }) => {
      if (!video || !Number.isFinite(seconds)) return;
      let targetSec = Math.max(0, Math.floor(seconds));
      if (
        !options?.allowReset &&
        !hasAppliedResumeRef.current &&
        initialWatchedRef.current >= 5 &&
        targetSec < 5
      ) {
        targetSec = initialWatchedRef.current;
      }

      const now = Date.now();
      if (!options?.force && now - lastSavedAtRef.current < 2400) {
        latestSecondsRef.current = targetSec;
        return;
      }

      lastSavedAtRef.current = now;
      latestSecondsRef.current = targetSec;
      if (options?.beacon) {
        apiSendLibraryProgressBeacon(video.id, targetSec);
      }
      onSaveProgress(video.id, targetSec, { keepalive: Boolean(options?.beacon) });
    },
    [video, onSaveProgress],
  );

  flushLatestRef.current = (beacon = false) => {
    if (!video) return;
    const el = videoRef.current;
    const hasElRealTime =
      el != null &&
      el.readyState >= 1 &&
      Number.isFinite(el.currentTime) &&
      (el.currentTime >= 1 || hasAppliedResumeRef.current);
    const sec = hasElRealTime ? el.currentTime : latestSecondsRef.current;
    if (sec >= 1 || hasAppliedResumeRef.current) {
      persistLibrarySeconds(sec, { force: true, beacon });
    }
  };

  const handleCloseAndSave = useCallback(() => {
    if (!video) return;
    if (document.fullscreenElement) {
      void document.exitFullscreen().catch(() => {});
    }
    flushLatestRef.current(false);
    onClose();
  }, [video, onClose]);

  // Reset player state ONLY when switching to a different library video ID
  useEffect(() => {
    if (!video) return;
    hasAppliedResumeRef.current = false;
    initialWatchedRef.current = video.watchedSeconds || 0;
    latestSecondsRef.current = video.watchedSeconds || 0;
    lastSavedAtRef.current = 0;
    setMediaError(null);
    setIsBuffering(true);
    setPlaybackRate(1);

    return () => {
      flushLatestRef.current(false);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [video?.id]);

  // Escape key & reliable background/close flush
  useEffect(() => {
    if (!video) return;

    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA')) {
        return;
      }
      if (e.key === 'Escape') {
        if (document.fullscreenElement) {
          return;
        }
        e.preventDefault();
        handleCloseAndSave();
      }
    };

    const flushOnExit = () => {
      flushLatestRef.current(true);
    };
    const handleVisibilityChange = () => {
      if (document.visibilityState === 'hidden') {
        flushOnExit();
      }
    };

    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('pagehide', flushOnExit);
    window.addEventListener('beforeunload', flushOnExit);
    document.addEventListener('visibilitychange', handleVisibilityChange);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('pagehide', flushOnExit);
      window.removeEventListener('beforeunload', flushOnExit);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
    };
  }, [video, handleCloseAndSave]);

  if (!video) return null;

  const streamUrl = customStreamUrl || `/api/library/${encodeURIComponent(video.id)}/stream`;
  const downloadFileUrl =
    customDownloadUrl || `/api/library/${encodeURIComponent(video.id)}/file`;

  const subtitle = `${platformLabel(video.platform)} · ${video.channel} · ${formatBytes(video.fileSizeBytes)}`;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={`Плеер без рекламы: ${video.title}`}
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/90 p-2 backdrop-blur-xs sm:p-4 md:p-6"
      onClick={(e) => {
        if (e.target === e.currentTarget) handleCloseAndSave();
      }}
    >
      <div
        ref={containerRef}
        data-testid="video-player-container"
        className="flex max-h-[94dvh] w-full max-w-5xl flex-col overflow-hidden rounded-xl border border-zinc-800 bg-[#09090B] text-zinc-100 shadow-2xl sm:rounded-2xl"
      >
        {/* Top bar inside theater modal */}
        <div className="flex shrink-0 items-center justify-between gap-3 border-b border-zinc-800/90 px-3.5 py-2.5 sm:gap-4 sm:px-5 sm:py-3">
          <div className="min-w-0">
            <p className="truncate text-sm font-semibold text-white">{video.title}</p>
            <p className="mt-0.5 truncate text-[11px] text-zinc-400 sm:text-xs">
              {platformLabel(video.platform)}
              <span className="mx-1.5" aria-hidden="true">
                ·
              </span>
              {video.channel}
              <span className="mx-1.5" aria-hidden="true">
                ·
              </span>
              <span className="font-mono tabular-nums">{formatBytes(video.fileSizeBytes)}</span>
              <span className="hidden sm:inline">
                <span className="mx-1.5" aria-hidden="true">
                  ·
                </span>
                {video.storageLocation === 'drive'
                  ? 'Google Диск · без рекламы'
                  : 'Просмотр без рекламы'}
              </span>
            </p>
          </div>

          <div className="flex shrink-0 items-center gap-2">
            <a
              href={downloadFileUrl}
              download
              aria-label="Сохранить MP4"
              className="inline-flex min-h-[36px] items-center gap-1.5 whitespace-nowrap rounded-lg border border-zinc-700 bg-zinc-900 px-2.5 py-1.5 text-xs font-semibold text-zinc-200 transition-colors hover:border-zinc-600 hover:bg-zinc-800 sm:px-3"
            >
              <Download className="h-3.5 w-3.5" aria-hidden="true" />
              <span className="hidden sm:inline">Сохранить MP4</span>
            </a>

            <button
              type="button"
              onClick={handleCloseAndSave}
              aria-label="Закрыть плеер"
              className="inline-flex h-9 w-9 items-center justify-center rounded-lg border border-zinc-700 bg-zinc-900 text-zinc-300 transition-colors hover:bg-zinc-800 hover:text-white"
            >
              <X className="h-4 w-4" aria-hidden="true" />
            </button>
          </div>
        </div>

        {/* Sleek Cinema Video Stage */}
        <div className="relative flex aspect-video min-h-0 w-full flex-1 items-center justify-center overflow-hidden bg-black max-h-[76dvh]">
          {mediaError ? (
            <div className="flex h-full flex-col items-center justify-center px-6 text-center">
              <p className="text-sm font-semibold text-rose-400">{mediaError}</p>
              <div className="mt-4 flex flex-wrap items-center justify-center gap-2.5">
                <button
                  type="button"
                  onClick={() => {
                    setMediaError(null);
                    setIsBuffering(true);
                    setRetryKey((k) => k + 1);
                  }}
                  className="inline-flex min-h-[40px] items-center gap-2 rounded-lg border border-zinc-700 bg-zinc-900 px-4 py-2 text-xs font-semibold text-zinc-100 hover:bg-zinc-800"
                >
                  <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>Попробовать снова</span>
                </button>
                <a
                  href={downloadFileUrl}
                  download
                  className="inline-flex min-h-[40px] items-center gap-2 rounded-lg bg-zinc-800 px-4 py-2 text-xs font-semibold text-white hover:bg-zinc-700"
                >
                  <Download className="h-4 w-4" aria-hidden="true" />
                  <span>Скачать MP4 для внешнего плеера</span>
                </a>
              </div>
            </div>
          ) : (
            <PlayerErrorBoundary
              resetKey={`${video.id}|${retryKey}`}
              onRetry={() => {
                setMediaError(null);
                setIsBuffering(true);
                setRetryKey((k) => k + 1);
              }}
            >
              <CinemaVideoPlayer
                videoRef={videoRef}
                src={streamUrl}
                previewMediaUrl={streamUrl}
                previewMediaKind="mp4"
                autoPlay
                poster={video.thumbnail || undefined}
                title={video.title}
                subtitle={subtitle}
                mediaArtist={video.channel || platformLabel(video.platform)}
                isEpisodic={/серия\s*\d+/i.test(video.title)}
                durationHint={video.durationSeconds || 0}
                playbackSpeed={playbackRate}
                onPlaybackSpeedChange={setPlaybackRate}
                qualityLabel={video.quality === 'best' ? 'Макс.' : video.quality}
                isBuffering={isBuffering}
                bufferingLabel="Подготавливаем воспроизведение…"
                resumedFromSec={initialWatchedRef.current}
                onRestartFromBeginning={() => {
                  const el = videoRef.current;
                  if (!el) return;
                  try {
                    el.currentTime = 0;
                  } catch {
                    // Ignore seek failure
                  }
                  hasAppliedResumeRef.current = true;
                  initialWatchedRef.current = 0;
                  persistLibrarySeconds(0, { force: true, allowReset: true });
                  void el.play().catch(() => {});
                }}
                onVideoLoadedData={() => setIsBuffering(false)}
                onVideoCanPlay={() => setIsBuffering(false)}
                onVideoPlaying={() => setIsBuffering(false)}
                onVideoWaiting={() => setIsBuffering(true)}
                onVideoLoadedMetadata={(el) => {
                  const targetResume = initialWatchedRef.current;
                  if (
                    !hasAppliedResumeRef.current &&
                    targetResume > 5 &&
                    (!Number.isFinite(el.duration) || el.duration <= 0 || targetResume < el.duration - 5)
                  ) {
                    try {
                      el.currentTime = targetResume;
                    } catch {
                      // Ignore seek failure
                    }
                  }
                  hasAppliedResumeRef.current = true;
                  void el.play().catch(() => {});
                }}
                onVideoTimeUpdate={(el) => {
                  if (Number.isFinite(el.currentTime)) {
                    persistLibrarySeconds(el.currentTime);
                  }
                }}
                onVideoPause={(el) => {
                  if (Number.isFinite(el.currentTime)) {
                    persistLibrarySeconds(el.currentTime, { force: true });
                  }
                }}
                onVideoSeeked={(el) => {
                  hasAppliedResumeRef.current = true;
                  if (Number.isFinite(el.currentTime)) {
                    persistLibrarySeconds(el.currentTime, {
                      force: true,
                      allowReset: el.currentTime < 5,
                    });
                  }
                }}
                onVideoEnded={(el) => {
                  hasAppliedResumeRef.current = true;
                  const endSec = Number.isFinite(el.duration) && el.duration > 0 ? el.duration : el.currentTime;
                  persistLibrarySeconds(endSec, { force: true });
                }}
                onSeekAction={(newSeconds) => {
                  hasAppliedResumeRef.current = true;
                  persistLibrarySeconds(newSeconds, {
                    force: true,
                    allowReset: newSeconds < 5,
                  });
                }}
                onVideoError={() => {
                  setIsBuffering(false);
                  setMediaError(
                    'Не удалось загрузить видеопоток в плеере. Попробуйте обновить или скачать файл MP4.',
                  );
                }}
              />
            </PlayerErrorBoundary>
          )}
        </div>
      </div>
    </div>
  );
}

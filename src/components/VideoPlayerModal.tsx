import { useEffect, useRef, useState } from 'react';
import {
  Download,
  Loader2,
  Maximize,
  Minimize,
  Pause,
  Play,
  RotateCcw,
  RotateCw,
  Volume2,
  VolumeX,
  X,
} from 'lucide-react';
import type { LibraryVideo } from '../shared/types';
import { formatBytes, formatDuration, platformLabel } from '../shared/videoUtils';

interface VideoPlayerModalProps {
  video: LibraryVideo | null;
  customStreamUrl?: string | null;
  customDownloadUrl?: string | null;
  onClose: () => void;
  onSaveProgress: (videoId: string, seconds: number) => void;
}

const SPEED_OPTIONS = [0.75, 1, 1.25, 1.5, 2];

export function VideoPlayerModal({
  video,
  customStreamUrl,
  customDownloadUrl,
  onClose,
  onSaveProgress,
}: VideoPlayerModalProps) {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const containerRef = useRef<HTMLDivElement | null>(null);

  const [isPlaying, setIsPlaying] = useState(false);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [playbackRate, setPlaybackRate] = useState(1);
  const [isMuted, setIsMuted] = useState(false);
  const [volume, setVolume] = useState(1);
  const [mediaError, setMediaError] = useState<string | null>(null);
  const [isBuffering, setIsBuffering] = useState(true);

  useEffect(() => {
    const syncFullscreen = () => {
      const fsEl =
        document.fullscreenElement ??
        (document as Document & { webkitFullscreenElement?: Element | null })
          .webkitFullscreenElement ??
        null;
      setIsFullscreen(Boolean(fsEl));
    };

    document.addEventListener('fullscreenchange', syncFullscreen);
    document.addEventListener('webkitfullscreenchange', syncFullscreen);
    return () => {
      document.removeEventListener('fullscreenchange', syncFullscreen);
      document.removeEventListener('webkitfullscreenchange', syncFullscreen);
    };
  }, []);

  useEffect(() => {
    if (!video) return;
    setMediaError(null);
    setIsBuffering(true);
    setPlaybackRate(1);
    setCurrentTime(video.watchedSeconds || 0);
    setDuration(video.durationSeconds || 0);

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
        onClose();
      } else if (e.key === ' ') {
        e.preventDefault();
        togglePlay();
      } else if (e.key === 'ArrowRight') {
        e.preventDefault();
        seekBy(10);
      } else if (e.key === 'ArrowLeft') {
        e.preventDefault();
        seekBy(-10);
      } else if (e.key.toLowerCase() === 'm') {
        toggleMute();
      } else if (e.key.toLowerCase() === 'f') {
        void toggleFullscreen();
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [video]);

  if (!video) return null;

  const streamUrl = customStreamUrl || `/api/library/${encodeURIComponent(video.id)}/stream`;
  const downloadFileUrl =
    customDownloadUrl || `/api/library/${encodeURIComponent(video.id)}/file`;

  const togglePlay = () => {
    const el = videoRef.current;
    if (!el) return;
    if (el.paused) {
      void el.play().catch(() => {});
    } else {
      el.pause();
    }
  };

  const seekBy = (delta: number) => {
    const el = videoRef.current;
    if (!el) return;
    const maxTime = el.duration || duration || 0;
    const next = Math.max(0, Math.min(maxTime, el.currentTime + delta));
    el.currentTime = next;
    setCurrentTime(next);
  };

  const handleSeekInput = (value: number) => {
    const el = videoRef.current;
    if (!el) return;
    el.currentTime = value;
    setCurrentTime(value);
  };

  const handleSpeedChange = (rate: number) => {
    setPlaybackRate(rate);
    if (videoRef.current) {
      videoRef.current.playbackRate = rate;
    }
  };

  const toggleMute = () => {
    const el = videoRef.current;
    if (!el) return;
    el.muted = !el.muted;
    setIsMuted(el.muted);
  };

  const handleVolumeChange = (val: number) => {
    setVolume(val);
    if (videoRef.current) {
      videoRef.current.volume = val;
      videoRef.current.muted = val === 0;
      setIsMuted(val === 0);
    }
  };

  const toggleFullscreen = async () => {
    const el = containerRef.current;
    const videoEl = videoRef.current as
      | (HTMLVideoElement & { webkitEnterFullscreen?: () => void })
      | null;
    if (!el) return;
    if (document.fullscreenElement) {
      await document.exitFullscreen().catch(() => {});
      return;
    }
    if (typeof el.requestFullscreen === 'function') {
      try {
        await el.requestFullscreen();
        return;
      } catch {
        // Fall back to native iOS/mobile video fullscreen if container fullscreen is rejected
      }
    }
    if (typeof videoEl?.webkitEnterFullscreen === 'function') {
      videoEl.webkitEnterFullscreen();
    }
  };

  const handleCloseAndSave = () => {
    if (document.fullscreenElement) {
      void document.exitFullscreen().catch(() => {});
    }
    const el = videoRef.current;
    if (el && el.currentTime > 1) {
      onSaveProgress(video.id, el.currentTime);
    }
    onClose();
  };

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
        data-fullscreen={isFullscreen ? 'true' : 'false'}
        className={
          isFullscreen
            ? 'flex h-dvh w-screen max-w-none flex-col overflow-hidden rounded-none border-0 bg-[#09090B] text-zinc-100'
            : 'flex max-h-[94dvh] w-full max-w-5xl flex-col overflow-hidden rounded-xl border border-zinc-800 bg-[#09090B] text-zinc-100 shadow-2xl sm:rounded-2xl'
        }
      >
        {/* Top bar inside theater modal (shrink-0 keeps header compact and never clips controls) */}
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

        {/* Video Stage: flex-1 min-h-0 ensures video scales to fit between header & controls in EVERY viewport and fullscreen */}
        <div
          className={
            isFullscreen
              ? 'relative flex min-h-0 w-full flex-1 items-center justify-center overflow-hidden bg-black'
              : 'relative flex aspect-video min-h-0 w-full flex-1 items-center justify-center overflow-hidden bg-black max-h-[58dvh] sm:max-h-[66dvh]'
          }
        >
          {mediaError ? (
            <div className="flex h-full flex-col items-center justify-center px-6 text-center">
              <p className="text-sm font-semibold text-rose-400">{mediaError}</p>
              <div className="mt-4 flex flex-wrap items-center justify-center gap-2.5">
                <button
                  type="button"
                  onClick={() => setMediaError(null)}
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
            <>
              <video
                ref={videoRef}
                src={streamUrl}
                preload="auto"
                autoPlay
                playsInline
                poster={video.thumbnail || undefined}
                onClick={togglePlay}
                onDoubleClick={() => void toggleFullscreen()}
                onLoadedData={() => setIsBuffering(false)}
                onCanPlay={() => setIsBuffering(false)}
                onWaiting={() => setIsBuffering(true)}
                onLoadedMetadata={(e) => {
                  const el = e.currentTarget;
                  setDuration(el.duration || video.durationSeconds || 0);
                  if (
                    video.watchedSeconds > 5 &&
                    video.watchedSeconds < (el.duration || 0) - 5
                  ) {
                    el.currentTime = video.watchedSeconds;
                  }
                  void el.play().catch(() => {});
                }}
                onTimeUpdate={(e) => setCurrentTime(e.currentTarget.currentTime)}
                onPlay={() => {
                  setIsPlaying(true);
                  setIsBuffering(false);
                }}
                onPause={(e) => {
                  setIsPlaying(false);
                  if (e.currentTarget.currentTime > 1) {
                    onSaveProgress(video.id, e.currentTarget.currentTime);
                  }
                }}
                onError={() => {
                  setIsBuffering(false);
                  setMediaError(
                    'Не удалось загрузить видеопоток в плеере. Попробуйте обновить или скачать файл MP4.',
                  );
                }}
                className="h-full max-h-full w-full max-w-full cursor-pointer object-contain"
              />
              {isBuffering && (
                <div
                  aria-hidden="true"
                  className="pointer-events-none absolute inset-0 flex items-center justify-center bg-black/35"
                >
                  <div className="flex items-center gap-2 rounded-full bg-zinc-950/85 px-3.5 py-2 text-xs font-medium text-zinc-200 shadow-lg backdrop-blur-xs">
                    <Loader2 className="h-4 w-4 animate-spin text-[#2563EB]" />
                    <span>Подготавливаем воспроизведение…</span>
                  </div>
                </div>
              )}
            </>
          )}
        </div>

        {/* Custom Ad-Free Control Strip (shrink-0 guarantees bottom bar stays pinned inside fullscreen & mobile viewports) */}
        <div
          data-testid="video-player-controls"
          className="shrink-0 space-y-2.5 border-t border-zinc-800/90 bg-zinc-950 px-3.5 py-3 sm:space-y-3 sm:px-5 sm:py-3.5"
        >
          {/* Seek bar */}
          <div className="flex items-center gap-2.5 sm:gap-3">
            <span className="w-11 shrink-0 font-mono text-[11px] text-zinc-400 tabular-nums sm:w-12 sm:text-xs">
              {formatDuration(currentTime)}
            </span>
            <label htmlFor="player-seek" className="sr-only">
              Позиция воспроизведения
            </label>
            <input
              id="player-seek"
              type="range"
              min={0}
              max={duration || 100}
              step={0.5}
              value={Math.min(currentTime, duration || 100)}
              onChange={(e) => handleSeekInput(Number(e.target.value))}
              className="h-2 flex-1 cursor-pointer accent-[#2563EB] sm:h-1.5"
            />
            <span className="w-11 shrink-0 text-right font-mono text-[11px] text-zinc-400 tabular-nums sm:w-12 sm:text-xs">
              {formatDuration(duration)}
            </span>
          </div>

          {/* Buttons row */}
          <div className="flex flex-wrap items-center justify-between gap-2 sm:gap-3">
            <div className="flex items-center gap-1.5 sm:gap-2">
              <button
                type="button"
                onClick={togglePlay}
                aria-label={isPlaying ? 'Пауза' : 'Воспроизвести'}
                className="inline-flex h-9 w-9 items-center justify-center rounded-lg bg-white text-zinc-950 transition-colors hover:bg-zinc-200 sm:h-10 sm:w-10"
              >
                {isPlaying ? (
                  <Pause className="h-4 w-4 fill-current" aria-hidden="true" />
                ) : (
                  <Play className="ml-0.5 h-4 w-4 fill-current" aria-hidden="true" />
                )}
              </button>

              <button
                type="button"
                onClick={() => seekBy(-10)}
                aria-label="Назад на 10 секунд"
                className="inline-flex h-9 items-center gap-1 rounded-lg border border-zinc-800 px-2 text-xs font-medium text-zinc-300 hover:bg-zinc-900 hover:text-white sm:px-2.5"
              >
                <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
                <span className="font-mono tabular-nums">10с</span>
              </button>

              <button
                type="button"
                onClick={() => seekBy(10)}
                aria-label="Вперёд на 10 секунд"
                className="inline-flex h-9 items-center gap-1 rounded-lg border border-zinc-800 px-2 text-xs font-medium text-zinc-300 hover:bg-zinc-900 hover:text-white sm:px-2.5"
              >
                <span className="font-mono tabular-nums">10с</span>
                <RotateCw className="h-3.5 w-3.5" aria-hidden="true" />
              </button>

              <div className="ml-1 hidden items-center gap-2 md:flex">
                <button
                  type="button"
                  onClick={toggleMute}
                  aria-label={isMuted ? 'Включить звук' : 'Выключить звук'}
                  className="inline-flex h-9 w-9 items-center justify-center rounded-lg text-zinc-400 hover:bg-zinc-900 hover:text-white"
                >
                  {isMuted || volume === 0 ? (
                    <VolumeX className="h-4 w-4" aria-hidden="true" />
                  ) : (
                    <Volume2 className="h-4 w-4" aria-hidden="true" />
                  )}
                </button>
                <label htmlFor="player-volume" className="sr-only">
                  Громкость
                </label>
                <input
                  id="player-volume"
                  type="range"
                  min={0}
                  max={1}
                  step={0.05}
                  value={isMuted ? 0 : volume}
                  onChange={(e) => handleVolumeChange(Number(e.target.value))}
                  className="h-1 w-20 cursor-pointer accent-white"
                />
              </div>
            </div>

            <div className="flex items-center gap-1.5 sm:gap-2">
              <div
                role="group"
                aria-label="Скорость воспроизведения"
                className="inline-flex items-center gap-0.5 rounded-lg bg-zinc-900 p-0.5 sm:p-1"
              >
                {SPEED_OPTIONS.map((rate) => (
                  <button
                    key={rate}
                    type="button"
                    onClick={() => handleSpeedChange(rate)}
                    className={`rounded px-1.5 py-1 font-mono text-[11px] transition-colors tabular-nums sm:px-2 sm:text-xs ${
                      playbackRate === rate
                        ? 'bg-zinc-700 font-semibold text-white'
                        : 'text-zinc-400 hover:text-white'
                    }`}
                  >
                    {rate}×
                  </button>
                ))}
              </div>

              <button
                type="button"
                onClick={() => void toggleFullscreen()}
                aria-label={isFullscreen ? 'Выйти из полноэкранного режима' : 'На весь экран'}
                className="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-zinc-800 text-zinc-300 hover:bg-zinc-900 hover:text-white"
              >
                {isFullscreen ? (
                  <Minimize className="h-4 w-4" aria-hidden="true" />
                ) : (
                  <Maximize className="h-4 w-4" aria-hidden="true" />
                )}
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

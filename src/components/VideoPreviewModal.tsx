import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Hls from 'hls.js';
import {
  AlertCircle,
  BookmarkCheck,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Download,
  ExternalLink,
  FastForward,
  Heart,
  ListVideo,
  Loader2,
  MonitorPlay,
  Play,
  RotateCcw,
  Search,
  X,
} from 'lucide-react';
import type {
  DownloadJob,
  EpisodeItem,
  FavoriteUpsertPayload,
  LibraryVideo,
  PreviewInfo,
  VideoQuality,
  VideoSearchResult,
  WatchHistoryItem,
  WatchHistoryUpsertPayload,
  WatchPlaybackContext,
} from '../shared/types';
import {
  formatDuration,
  formatEstimatedSize,
  isSafeHttpUrl,
  platformLabel,
} from '../shared/videoUtils';
import {
  buildWatchHistoryId,
  computeWatchPercent,
  extractEpisodeNumberFromTitle,
  findEpisodeNeighbors,
  getSavedEpisodeProgress,
  isWatchCompleted,
  normalizeWatchUrlKey,
} from '../shared/watchHistory';
import {
  formatResolutionHeight,
  heightToVideoQualityPreset,
} from '../shared/streamQuality';
import {
  buildFastStartHlsConfig,
  estimateInitialBandwidthBps,
  pickFastStartLevel,
  type NetworkConnectionLike,
} from '../shared/hlsFastStart';
import {
  apiFetchEpisodes,
  apiPrefetchPreview,
  apiResolvePreview,
  apiSendWatchHistoryBeacon,
} from '../lib/api';
import { CinemaVideoPlayer, PlayerErrorBoundary } from './CinemaVideoPlayer';

const PLAYBACK_SPEEDS = [0.75, 1, 1.25, 1.5, 2] as const;

interface VideoPreviewModalProps {
  context: WatchPlaybackContext | null;
  quality: VideoQuality;
  onQualityChange?: (next: VideoQuality) => void;
  library: LibraryVideo[];
  downloads: DownloadJob[];
  watchHistory: WatchHistoryItem[];
  isFavorite?: boolean;
  onToggleFavorite?: (payload: FavoriteUpsertPayload) => void;
  onClose: () => void;
  onDownload: (video: VideoSearchResult) => void;
  onWatchLibraryVideo: (video: LibraryVideo) => void;
  onOpenEpisodes?: (video: VideoSearchResult) => void;
  onSelectContext: (next: WatchPlaybackContext) => void;
  onSaveWatchHistory: (
    payload: WatchHistoryUpsertPayload,
    options?: { keepalive?: boolean },
  ) => void;
}

export function VideoPreviewModal({
  context,
  quality,
  onQualityChange,
  library,
  downloads,
  watchHistory,
  isFavorite = false,
  onToggleFavorite,
  onClose,
  onDownload,
  onWatchLibraryVideo,
  onOpenEpisodes,
  onSelectContext,
  onSaveWatchHistory,
}: VideoPreviewModalProps) {
  const video = context?.video ?? null;
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const hlsRef = useRef<Hls | null>(null);
  const hasAppliedResumeRef = useRef<boolean>(false);
  const initialResumeTargetRef = useRef<number>(0);
  const pendingQualitySwitchRef = useRef<{ time: number; wasPlaying: boolean } | null>(null);
  const lastSavedAtRef = useRef<number>(0);
  const latestProgressRef = useRef<{ watchedSeconds: number; durationSeconds: number }>({
    watchedSeconds: 0,
    durationSeconds: 0,
  });
  const persistLatestRef = useRef<(opts?: { beacon?: boolean; force?: boolean }) => void>(() => {});
  const isTearingDownRef = useRef<boolean>(false);
  const mediaRetryCountRef = useRef<number>(0);
  const failedQualityIdsRef = useRef<Set<string>>(new Set());

  const [preview, setPreview] = useState<PreviewInfo | null>(null);
  const [selectedQualityId, setSelectedQualityId] = useState<string | undefined>(undefined);
  const [actualResolution, setActualResolution] = useState<{
    width: number;
    height: number;
  } | null>(null);
  const [isLoading, setIsLoading] = useState(false);
  const [isVideoBuffering, setIsVideoBuffering] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [useEmbedFallback, setUseEmbedFallback] = useState(false);
  const [retryNonce, setRetryNonce] = useState(0);
  const [durationSec, setDurationSec] = useState<number>(0);
  const [currentTimeSec, setCurrentTimeSec] = useState<number>(0);
  const [playbackSpeed, setPlaybackSpeed] = useState<number>(1);
  const [showNextPrompt, setShowNextPrompt] = useState(false);
  const [resumedFromSec, setResumedFromSec] = useState<number>(0);

  // In-player episode list state (either passed in context or fetched lazily by seriesUrl)
  const [loadedEpisodes, setLoadedEpisodes] = useState<EpisodeItem[]>([]);
  const [loadedSeriesTitle, setLoadedSeriesTitle] = useState<string | undefined>(undefined);
  const [loadedSeriesPoster, setLoadedSeriesPoster] = useState<string | undefined>(undefined);
  const [isLoadingEpisodes, setIsLoadingEpisodes] = useState(false);
  const [isEpisodeDrawerOpen, setIsEpisodeDrawerOpen] = useState(false);
  const [drawerSeason, setDrawerSeason] = useState<number | 'all'>('all');
  const [drawerSearch, setDrawerSearch] = useState('');

  const seriesUrl = context?.seriesUrl;
  const episodes = useMemo(() => {
    if (context?.episodes && context.episodes.length > 0) return context.episodes;
    return loadedEpisodes;
  }, [context?.episodes, loadedEpisodes]);

  const historyEntry = useMemo(() => {
    if (!video) return undefined;
    const expectedId = buildWatchHistoryId({
      seriesUrl,
      activeUrl: video.url,
    });
    return watchHistory.find((entry) => entry.id === expectedId);
  }, [video, seriesUrl, watchHistory]);

  const effectiveEpisodeNumber =
    context?.episodeNumber ?? extractEpisodeNumberFromTitle(video?.title || '');

  const resumeTargetSeconds = useMemo(() => {
    if (!video) return 0;
    if (typeof context?.initialWatchedSeconds === 'number' && context.initialWatchedSeconds > 5) {
      return context.initialWatchedSeconds;
    }
    const savedEp = getSavedEpisodeProgress(historyEntry, video.url, effectiveEpisodeNumber);
    if (savedEp && savedEp.watchedSeconds > 5 && !savedEp.completed) {
      return savedEp.watchedSeconds;
    }
    if (
      historyEntry &&
      normalizeWatchUrlKey(historyEntry.activeUrl) === normalizeWatchUrlKey(video.url) &&
      historyEntry.watchedSeconds > 5 &&
      !historyEntry.completed
    ) {
      return historyEntry.watchedSeconds;
    }
    return 0;
  }, [video, context?.initialWatchedSeconds, historyEntry, effectiveEpisodeNumber]);

  const neighbors = useMemo(
    () => findEpisodeNeighbors(episodes, effectiveEpisodeNumber, video?.url),
    [episodes, effectiveEpisodeNumber, video?.url],
  );

  // Lazily fetch episodes whenever seriesUrl is present without a preloaded episode list
  useEffect(() => {
    if (!seriesUrl || (context?.episodes && context.episodes.length > 0)) {
      setIsLoadingEpisodes(false);
      return;
    }
    let cancelled = false;
    setIsLoadingEpisodes(true);
    apiFetchEpisodes(seriesUrl)
      .then((res) => {
        if (!cancelled) {
          setLoadedEpisodes(res.episodes || []);
          setLoadedSeriesTitle(res.title);
          setLoadedSeriesPoster(res.poster);
        }
      })
      .catch(() => {
        // Non-blocking: player still plays the active episode
      })
      .finally(() => {
        if (!cancelled) setIsLoadingEpisodes(false);
      });
    return () => {
      cancelled = true;
    };
  }, [seriesUrl, context?.episodes]);

  // Reset loaded episodes when switching to a different series
  useEffect(() => {
    setLoadedEpisodes([]);
    setLoadedSeriesTitle(undefined);
    setLoadedSeriesPoster(undefined);
    setDrawerSeason('all');
    setDrawerSearch('');
    setIsEpisodeDrawerOpen(false);
  }, [seriesUrl]);

  const buildHistoryPayload = useCallback(
    (
      watchedSeconds: number,
      knownDuration?: number,
      allowReset = false,
    ): WatchHistoryUpsertPayload | null => {
      if (!video) return null;
      const effectiveDuration =
        knownDuration && knownDuration > 0
          ? knownDuration
          : durationSec || video.durationSeconds || 0;
      const showTitle =
        context?.seriesTitle || loadedSeriesTitle || video.title;
      const totalEps =
        episodes.length > 0
          ? episodes.length
          : context?.totalEpisodes || video.episodesCount;
      const resolvedActiveUrl =
        preview?.sourceUrl && isSafeHttpUrl(preview.sourceUrl)
          ? preview.sourceUrl
          : video.url;
      const resolvedEpNumber =
        effectiveEpisodeNumber ??
        (seriesUrl && normalizeWatchUrlKey(seriesUrl) === normalizeWatchUrlKey(video.url)
          ? 1
          : undefined);

      // Always keep a single stable ID anchored to the originally opened video/series URL
      // so post-resolve redirects or mirrors never split watch progress into a second orphan record.
      const canonicalId = buildWatchHistoryId({
        seriesUrl,
        activeUrl: preview?.replacedFromUrl || video.url,
      });

      return {
        id: canonicalId,
        title: showTitle,
        platform: preview?.platform ?? video.platform,
        channel: preview?.channel || video.channel,
        thumbnail: context?.seriesPoster || loadedSeriesPoster || preview?.thumbnail || video.thumbnail,
        seriesUrl,
        totalEpisodes: totalEps,
        activeUrl: resolvedActiveUrl,
        activeTitle: preview?.title && preview.title !== 'Предпросмотр видео' ? preview.title : video.title,
        activeEpisodeNumber: resolvedEpNumber,
        activeEpisodeTitle: context?.episodeTitle || neighbors.current?.title || video.title,
        watchedSeconds: Math.max(0, Math.floor(watchedSeconds)),
        durationSeconds: effectiveDuration > 0 ? Math.floor(effectiveDuration) : undefined,
        ...(allowReset ? { allowReset: true } : {}),
      };
    },
    [
      video,
      preview?.sourceUrl,
      preview?.replacedFromUrl,
      preview?.platform,
      preview?.channel,
      preview?.thumbnail,
      preview?.title,
      durationSec,
      context?.seriesTitle,
      context?.seriesPoster,
      context?.totalEpisodes,
      context?.episodeTitle,
      loadedSeriesTitle,
      loadedSeriesPoster,
      seriesUrl,
      episodes.length,
      effectiveEpisodeNumber,
      neighbors.current?.title,
    ],
  );

  const persistProgress = useCallback(
    (
      watchedSeconds: number,
      knownDuration?: number,
      options?: { force?: boolean; keepalive?: boolean; beacon?: boolean; allowReset?: boolean },
    ) => {
      if (!Number.isFinite(watchedSeconds)) return;
      // Never overwrite a valid saved resume position with 0..4s while the stream is still initializing
      if (
        !options?.allowReset &&
        !hasAppliedResumeRef.current &&
        initialResumeTargetRef.current >= 5 &&
        watchedSeconds < 5
      ) {
        watchedSeconds = initialResumeTargetRef.current;
      }

      const payload = buildHistoryPayload(
        watchedSeconds,
        knownDuration,
        Boolean(options?.allowReset),
      );
      if (!payload) return;

      const now = Date.now();
      if (!options?.force && now - lastSavedAtRef.current < 2400) {
        latestProgressRef.current = {
          watchedSeconds: payload.watchedSeconds,
          durationSeconds: payload.durationSeconds ?? latestProgressRef.current.durationSeconds,
        };
        return;
      }
      lastSavedAtRef.current = now;
      latestProgressRef.current = {
        watchedSeconds: payload.watchedSeconds,
        durationSeconds: payload.durationSeconds ?? latestProgressRef.current.durationSeconds,
      };
      if (options?.beacon) {
        apiSendWatchHistoryBeacon(payload);
      }
      onSaveWatchHistory(payload, { keepalive: options?.keepalive || options?.beacon });
    },
    [buildHistoryPayload, onSaveWatchHistory],
  );

  // Keep a ref-backed flush helper so close / unmount / visibilitychange / pagehide
  // ALWAYS capture the latest real playback timestamp (never stale closures).
  persistLatestRef.current = (opts?: { beacon?: boolean; force?: boolean }) => {
    const el = videoRef.current;
    const rawElTime = el && Number.isFinite(el.currentTime) ? el.currentTime : 0;
    const hasElRealTime =
      el != null &&
      el.readyState >= 1 &&
      Number.isFinite(el.currentTime) &&
      (el.currentTime >= 1 || hasAppliedResumeRef.current);

    let sec = hasElRealTime ? rawElTime : latestProgressRef.current.watchedSeconds;
    if (
      !hasAppliedResumeRef.current &&
      initialResumeTargetRef.current >= 5 &&
      sec < 5
    ) {
      sec = initialResumeTargetRef.current;
    } else if (sec < 1 && latestProgressRef.current.watchedSeconds >= 5) {
      sec = latestProgressRef.current.watchedSeconds;
    }

    const dur =
      el && Number.isFinite(el.duration) && el.duration > 0
        ? el.duration
        : latestProgressRef.current.durationSeconds || durationSec;
    persistProgress(sec, dur, {
      force: opts?.force ?? true,
      keepalive: true,
      beacon: opts?.beacon,
    });
  };

  // Immediately pin to Media Library ("Продолжить просмотр") when opening any video or episode
  useEffect(() => {
    if (!video) return;
    hasAppliedResumeRef.current = false;
    failedQualityIdsRef.current.clear();
    initialResumeTargetRef.current = resumeTargetSeconds;
    setShowNextPrompt(false);
    setResumedFromSec(resumeTargetSeconds >= 5 ? resumeTargetSeconds : 0);
    setCurrentTimeSec(resumeTargetSeconds);
    latestProgressRef.current = {
      watchedSeconds: resumeTargetSeconds,
      durationSeconds: video.durationSeconds || 0,
    };
    persistProgress(resumeTargetSeconds, video.durationSeconds, { force: true });

    return () => {
      // Flush latest progress whenever video changes or modal unmounts
      persistLatestRef.current({ force: true, beacon: false });
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [video?.url, seriesUrl]);

  // Save progress reliably on page hide, tab close, or mobile app switch (visibilitychange)
  useEffect(() => {
    if (!video) return;
    const flushOnExit = () => {
      persistLatestRef.current({ force: true, beacon: true });
    };
    const handleVisibilityChange = () => {
      if (document.visibilityState === 'hidden') {
        flushOnExit();
      }
    };
    window.addEventListener('pagehide', flushOnExit);
    window.addEventListener('beforeunload', flushOnExit);
    document.addEventListener('visibilitychange', handleVisibilityChange);
    return () => {
      window.removeEventListener('pagehide', flushOnExit);
      window.removeEventListener('beforeunload', flushOnExit);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
    };
  }, [video]);

  const formatUiError = (err: unknown): string => {
    if (err instanceof Error) {
      const msg = err.message?.trim();
      if (msg && msg !== '[object Object]') return msg;
    }
    if (typeof err === 'string' && err.trim() && err.trim() !== '[object Object]') {
      return err.trim();
    }
    return 'Не удалось запустить просмотр для этого видео';
  };

  // Resolve clean stream URL (or embedded player fallback) on open
  useEffect(() => {
    if (!video) {
      setPreview(null);
      setSelectedQualityId(undefined);
      setActualResolution(null);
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
    setSelectedQualityId(undefined);
    setActualResolution(null);
    pendingQualitySwitchRef.current = null;
    setDurationSec(video.durationSeconds || 0);

    apiResolvePreview(video.url, controller.signal, quality, {
      title: video.title,
      durationSeconds: video.durationSeconds,
      startSeconds: resumeTargetSeconds >= 5 ? resumeTargetSeconds : undefined,
    })
      .then((info) => {
        if (!controller.signal.aborted) {
          setPreview(info);
          setSelectedQualityId(info.activeQualityId ?? info.qualities?.[0]?.id);
          if (info.kind === 'embed') {
            setUseEmbedFallback(true);
          }
          if (info.durationSeconds) {
            setDurationSec(info.durationSeconds);
          }
          setIsLoading(false);
        }
      })
      .catch((err) => {
        if (!controller.signal.aborted) {
          setError(formatUiError(err));
          setIsLoading(false);
        }
      });

    return () => controller.abort();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [video?.url, retryNonce]);

  const activeQualityOption = useMemo(() => {
    if (!preview?.qualities || preview.qualities.length === 0) return undefined;
    if (selectedQualityId) {
      const exact = preview.qualities.find((opt) => opt.id === selectedQualityId);
      if (exact) return exact;
    }
    return preview.qualities[0];
  }, [preview?.qualities, selectedQualityId]);

  const activeMediaUrl = activeQualityOption?.mediaUrl ?? preview?.mediaUrl;
  const activeMediaKind = activeQualityOption?.kind ?? (preview?.kind === 'hls' ? 'hls' : 'mp4');

  const activeEmbedUrl =
    preview && (preview.kind === 'embed' || useEmbedFallback)
      ? preview.embedUrl || preview.fallbackEmbedUrl
      : undefined;
  const isEmbedMode = Boolean(activeEmbedUrl && isSafeHttpUrl(activeEmbedUrl));

  // Apply playback speed whenever it changes
  useEffect(() => {
    if (videoRef.current) {
      try {
        videoRef.current.playbackRate = playbackSpeed;
      } catch {
        // Ignore unsupported playbackRate on unready media
      }
    }
  }, [playbackSpeed, preview, selectedQualityId]);

  // Attach MP4 or HLS.js stream to <video> when using direct stream mode
  useEffect(() => {
    if (isLoading || error) return;
    const el = videoRef.current;
    if (!el || !preview || !activeMediaUrl || preview.kind === 'embed' || useEmbedFallback) return;

    let isCancelled = false;
    isTearingDownRef.current = false;
    mediaRetryCountRef.current = 0;

    const destroyHlsSafely = () => {
      const existing = hlsRef.current;
      hlsRef.current = null;
      if (existing) {
        try {
          existing.destroy();
        } catch {
          // Ignore teardown race errors in HLS.js
        }
      }
    };

    destroyHlsSafely();
    setActualResolution(null);
    setIsVideoBuffering(true);

    const triggerFallbackOrError = (message: string) => {
      if (isCancelled) return;
      setIsVideoBuffering(false);
      if (preview.fallbackEmbedUrl && isSafeHttpUrl(preview.fallbackEmbedUrl)) {
        setUseEmbedFallback(true);
        setError(null);
      } else {
        setError(message);
      }
    };

    const pendingSwitch = pendingQualitySwitchRef.current;
    const knownDur = preview.durationSeconds || durationSec || video?.durationSeconds || 0;
    const targetResume = initialResumeTargetRef.current;
    const initialResumeStart =
      pendingSwitch && pendingSwitch.time > 0.5
        ? pendingSwitch.time
        : !hasAppliedResumeRef.current &&
            targetResume >= 5 &&
            (!knownDur || targetResume < knownDur - 12)
          ? targetResume
          : 0;

    const seekAndPlay = (hlsHandledStart = false) => {
      if (isCancelled) return;
      try {
        el.playbackRate = playbackSpeed;
      } catch {
        // Ignore unsupported playbackRate
      }
      const activePendingSwitch = pendingQualitySwitchRef.current;
      if (activePendingSwitch) {
        if (!hlsHandledStart && activePendingSwitch.time > 0.5) {
          try {
            el.currentTime = activePendingSwitch.time;
          } catch {
            // Will retry on loadedmetadata
          }
        }
        if (activePendingSwitch.wasPlaying) {
          void el.play().catch(() => {});
        }
        return;
      }

      if (!hasAppliedResumeRef.current && targetResume >= 5) {
        const dur = Number.isFinite(el.duration) && el.duration > 0 ? el.duration : durationSec;
        if (!dur || targetResume < dur - 12) {
          if (hlsHandledStart) {
            setResumedFromSec(targetResume);
            hasAppliedResumeRef.current = true;
          } else if (el.readyState >= 1) {
            try {
              el.currentTime = targetResume;
              setResumedFromSec(targetResume);
              hasAppliedResumeRef.current = true;
            } catch {
              // Seek will retry on loadedmetadata
            }
          }
        }
      }
      void el.play().catch(() => {});
    };

    let recoveryTimer: number | null = null;

    if (activeMediaKind === 'hls') {
      if (Hls.isSupported()) {
        try {
          const navConn = (navigator as Navigator & { connection?: NetworkConnectionLike })
            .connection;
          const estimatedBps = estimateInitialBandwidthBps(navConn);
          const hlsConfig = buildFastStartHlsConfig(initialResumeStart, estimatedBps);
          const hls = new Hls(hlsConfig);
          hlsRef.current = hls;
          hls.loadSource(activeMediaUrl);
          hls.attachMedia(el);
          hls.on(Hls.Events.MANIFEST_PARSED, (_event, data) => {
            if (isCancelled || hlsRef.current !== hls) return;
            try {
              if (data.levels && data.levels.length > 1) {
                const plan = pickFastStartLevel(data.levels, estimatedBps);
                hls.startLevel = plan.initialLevel;
                hls.currentLevel = -1;
                hls.nextLevel = -1;
                const startLvl = data.levels[plan.initialLevel];
                if (startLvl?.width && startLvl?.height) {
                  setActualResolution({ width: startLvl.width, height: startLvl.height });
                }
              }
            } catch {
              // Non-fatal level selection fallback
            }
            try {
              hls.startLoad(hlsConfig.startPosition);
            } catch {
              hls.startLoad();
            }
            seekAndPlay(hlsConfig.startPosition > 0);
          });
          hls.on(Hls.Events.LEVEL_SWITCHED, (_event, data) => {
            if (isCancelled || hlsRef.current !== hls) return;
            const lvl = hls.levels?.[data.level];
            if (lvl?.width && lvl?.height) {
              setActualResolution({ width: lvl.width, height: lvl.height });
            }
          });
          let networkRecoveryAttempts = 0;
          let mediaRecoveryAttempts = 0;
          hls.on(Hls.Events.FRAG_LOADED, () => {
            networkRecoveryAttempts = 0;
            mediaRecoveryAttempts = 0;
          });
          hls.on(Hls.Events.ERROR, (_event, data) => {
            if (isCancelled || hlsRef.current !== hls || !data.fatal) return;
            const resumeAt =
              Number.isFinite(el.currentTime) && el.currentTime > 0 ? el.currentTime : -1;

            if (data.type === Hls.ErrorTypes.NETWORK_ERROR && networkRecoveryAttempts < 4) {
              networkRecoveryAttempts += 1;
              const backoffMs = Math.min(2000, 350 * networkRecoveryAttempts);
              if (recoveryTimer !== null) window.clearTimeout(recoveryTimer);
              recoveryTimer = window.setTimeout(() => {
                if (isCancelled || hlsRef.current !== hls) return;
                try {
                  hls.startLoad(resumeAt);
                } catch {
                  // Ignore retry error
                }
              }, backoffMs);
              return;
            }
            if (data.type === Hls.ErrorTypes.MEDIA_ERROR && mediaRecoveryAttempts < 3) {
              mediaRecoveryAttempts += 1;
              try {
                if (mediaRecoveryAttempts === 2) {
                  hls.swapAudioCodec();
                }
                hls.recoverMediaError();
                if (resumeAt > 0 && Number.isFinite(el.duration) && resumeAt + 0.35 < el.duration) {
                  el.currentTime = resumeAt + 0.25;
                }
                return;
              } catch {
                // Fall through to graceful quality step-down / fallback
              }
            }

            // Before giving up on a fatal HLS error (e.g., locked 2160p on a slow seek),
            // gracefully switch to another available quality at the exact current timestamp.
            if (preview?.qualities && preview.qualities.length > 1) {
              const failedId = activeQualityOption?.id || selectedQualityId;
              if (failedId) {
                failedQualityIdsRef.current.add(failedId);
              }
              const nextQuality = preview.qualities.find(
                (q) => q.id !== failedId && !failedQualityIdsRef.current.has(q.id),
              );
              if (nextQuality) {
                pendingQualitySwitchRef.current = {
                  time: resumeAt > 0 ? resumeAt : currentTimeSec,
                  wasPlaying: true,
                };
                destroyHlsSafely();
                setIsVideoBuffering(true);
                setError(null);
                setSelectedQualityId(nextQuality.id);
                return;
              }
            }

            destroyHlsSafely();
            triggerFallbackOrError('Не удалось воспроизвести HLS-поток');
          });
        } catch {
          destroyHlsSafely();
          triggerFallbackOrError('Не удалось инициализировать HLS-плеер');
        }
      } else if (el.canPlayType('application/vnd.apple.mpegurl')) {
        el.src = activeMediaUrl;
        seekAndPlay(false);
      } else {
        triggerFallbackOrError('Ваш браузер не поддерживает воспроизведение HLS');
      }
    } else {
      el.src = activeMediaUrl;
      seekAndPlay(false);
    }

    return () => {
      isCancelled = true;
      isTearingDownRef.current = true;
      if (recoveryTimer !== null) {
        window.clearTimeout(recoveryTimer);
        recoveryTimer = null;
      }
      destroyHlsSafely();
      setIsVideoBuffering(false);
      try {
        el.pause();
        if (activeMediaKind !== 'hls') {
          el.removeAttribute('src');
          el.load();
        }
      } catch {
        // Ignore media teardown errors
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [preview, activeMediaUrl, activeMediaKind, useEmbedFallback, isLoading, error, retryNonce]);

  const handleCloseWithSave = useCallback(() => {
    persistLatestRef.current({ force: true, beacon: false });
    onClose();
  }, [onClose]);

  // Close on Escape
  useEffect(() => {
    if (!video) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        handleCloseWithSave();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [video, handleCloseWithSave]);

  const switchToEpisode = useCallback(
    (ep: EpisodeItem) => {
      if (!video) return;
      // Flush current episode progress before switching
      const el = videoRef.current;
      if (el && Number.isFinite(el.currentTime) && el.currentTime > 1) {
        const dur = Number.isFinite(el.duration) && el.duration > 0 ? el.duration : durationSec;
        persistProgress(el.currentTime, dur, { force: true });
      }

      const showTitle = context?.seriesTitle || loadedSeriesTitle || video.title;
      const epLabel =
        ep.title && ep.title !== `Серия ${ep.number}`
          ? `${showTitle} — Серия ${ep.number} (${ep.title})`
          : `${showTitle} — Серия ${ep.number}`;

      const savedEp = getSavedEpisodeProgress(historyEntry, ep.downloadUrl, ep.number);
      const savedStart =
        savedEp && savedEp.watchedSeconds > 5 && !savedEp.completed
          ? savedEp.watchedSeconds
          : 0;

      setShowNextPrompt(false);
      onSelectContext({
        video: {
          ...video,
          id: `${seriesUrl || video.id}_ep${ep.number}`,
          title: epLabel,
          url: ep.downloadUrl,
          duration: ep.duration,
          durationSeconds: ep.durationSeconds,
          thumbnail: ep.thumbnail || context?.seriesPoster || loadedSeriesPoster || video.thumbnail,
          hasEpisodes: false,
        },
        seriesUrl,
        seriesTitle: showTitle,
        seriesPoster: context?.seriesPoster || loadedSeriesPoster || video.thumbnail,
        totalEpisodes: episodes.length || context?.totalEpisodes,
        episodes: episodes.length > 0 ? episodes : undefined,
        episodeNumber: ep.number,
        episodeTitle: ep.title,
        initialWatchedSeconds: savedStart,
      });
    },
    [
      video,
      durationSec,
      persistProgress,
      context?.seriesTitle,
      context?.seriesPoster,
      context?.totalEpisodes,
      loadedSeriesTitle,
      loadedSeriesPoster,
      historyEntry,
      onSelectContext,
      seriesUrl,
      episodes,
    ],
  );

  // Season detection for in-player episode drawer
  const extractSeasonNum = (title: string): number | null => {
    const m =
      title.match(/(\d{1,2})\s*(?:сезон|сез\b|season)/i) ||
      title.match(/(?:сезон|season)\s*(\d{1,2})/i) ||
      title.match(/\bS0?(\d{1,2})E\d+/i);
    if (!m?.[1]) return null;
    const n = Number(m[1]);
    return Number.isFinite(n) && n > 0 && n <= 40 ? n : null;
  };

  const drawerSeasons = useMemo(() => {
    const counts = new Map<number, number>();
    for (const ep of episodes) {
      const s = extractSeasonNum(ep.title);
      if (s !== null) counts.set(s, (counts.get(s) ?? 0) + 1);
    }
    return Array.from(counts.entries())
      .map(([season, count]) => ({ season, count }))
      .sort((a, b) => a.season - b.season);
  }, [episodes]);

  const filteredDrawerEpisodes = useMemo(() => {
    const q = drawerSearch.trim().toLowerCase();
    return episodes.filter((ep) => {
      if (drawerSeason !== 'all' && extractSeasonNum(ep.title) !== drawerSeason) {
        return false;
      }
      if (q && !`${ep.number} ${ep.title}`.toLowerCase().includes(q)) {
        return false;
      }
      return true;
    });
  }, [episodes, drawerSeason, drawerSearch]);

  if (!video) return null;

  const effectiveSourceUrl =
    preview?.sourceUrl && isSafeHttpUrl(preview.sourceUrl) ? preview.sourceUrl : video.url;
  const effectivePlatform = preview?.platform ?? video.platform;
  const effectiveVideoForDownload: VideoSearchResult = preview?.replacedFromUrl
    ? {
        ...video,
        url: effectiveSourceUrl,
        platform: effectivePlatform,
        channel: preview.channel || video.channel,
        durationSeconds: preview.durationSeconds ?? video.durationSeconds,
      }
    : video;

  const savedVideo = library.find(
    (item) => item.sourceUrl === effectiveSourceUrl || item.sourceUrl === video.url,
  );
  const activeJob = downloads.find(
    (job) =>
      (job.url === effectiveSourceUrl || job.url === video.url) &&
      (job.status === 'queued' ||
        job.status === 'extracting' ||
        job.status === 'downloading'),
  );
  const safeHref = isSafeHttpUrl(effectiveSourceUrl) ? effectiveSourceUrl : '#';

  const jumpBy = (seconds: number) => {
    const el = videoRef.current;
    if (!el) return;
    const max = Number.isFinite(el.duration) && el.duration > 0 ? el.duration : durationSec || 0;
    const next = Math.max(
      0,
      max > 0 ? Math.min(max - 1, el.currentTime + seconds) : el.currentTime + seconds,
    );
    try {
      el.currentTime = next;
    } catch {
      // Ignore seek before metadata
    }
    setCurrentTimeSec(Math.floor(next));
    persistProgress(next, max || durationSec, { force: true });
  };

  const restartFromBeginning = () => {
    const el = videoRef.current;
    if (!el) return;
    try {
      el.currentTime = 0;
    } catch {
      // Ignore before metadata
    }
    hasAppliedResumeRef.current = true;
    initialResumeTargetRef.current = 0;
    setCurrentTimeSec(0);
    setResumedFromSec(0);
    persistProgress(0, durationSec, { force: true, allowReset: true });
    void el.play().catch(() => {});
  };

  const handleSelectPlayerQuality = (nextQualityId: string) => {
    if (!preview?.qualities || nextQualityId === selectedQualityId) return;
    const el = videoRef.current;
    if (el) {
      pendingQualitySwitchRef.current = {
        time: Number.isFinite(el.currentTime) ? el.currentTime : currentTimeSec,
        wasPlaying: !el.paused,
      };
    }
    setSelectedQualityId(nextQualityId);
    const chosenOpt = preview.qualities.find((opt) => opt.id === nextQualityId);
    if (chosenOpt?.height && onQualityChange) {
      onQualityChange(heightToVideoQualityPreset(chosenOpt.height));
    }
  };

  const measuredHeight = actualResolution
    ? Math.min(actualResolution.width, actualResolution.height)
    : undefined;
  const realQualityLabel = measuredHeight
    ? formatResolutionHeight(measuredHeight)
    : activeQualityOption?.label ||
      (preview?.activeQualityHeight ? formatResolutionHeight(preview.activeQualityHeight) : undefined);
  const realQualityTooltip = actualResolution
    ? `Реальное разрешение потока: ${actualResolution.width}×${actualResolution.height}`
    : realQualityLabel
      ? `Качество источника: ${realQualityLabel}`
      : undefined;

  const qualityText = quality === 'best' ? 'Макс.' : quality === '720p' ? '720p' : '480p';
  const estimatedSize = formatEstimatedSize(
    durationSec || video.durationSeconds,
    video.duration,
    quality,
  );
  const hasSeriesControls = Boolean(seriesUrl && (episodes.length > 1 || isLoadingEpisodes));
  const totalEpCount = episodes.length || context?.totalEpisodes || video.episodesCount;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="preview-modal-title"
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/85 p-2 backdrop-blur-xs sm:p-4 md:p-6"
      onClick={(e) => {
        if (e.target === e.currentTarget) handleCloseWithSave();
      }}
    >
      <div className="flex max-h-[94dvh] w-full max-w-5xl flex-col overflow-hidden rounded-xl border border-zinc-800 bg-[#09090B] text-zinc-100 shadow-2xl sm:rounded-2xl">
        {/* Top bar */}
        <div className="flex shrink-0 items-start justify-between gap-3 border-b border-zinc-800/90 px-3.5 py-3 sm:gap-4 sm:px-5 sm:py-3.5">
          <div className="min-w-0 space-y-0.5">
            <div className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-[11px] font-medium text-zinc-400 sm:text-xs">
              <span>
                {isEmbedMode ? 'Встроенный плеер площадки' : 'Просмотр без рекламы'}
              </span>
              <span aria-hidden="true">·</span>
              <span>{platformLabel(effectivePlatform)}</span>
              {preview?.replacedFromUrl && (
                <>
                  <span aria-hidden="true">·</span>
                  <span
                    data-testid="preview-mirror-replaced-badge"
                    title={preview.replacedReason}
                    className="font-medium text-emerald-400"
                  >
                    Бесплатный источник (автозамена)
                  </span>
                </>
              )}
              {!isEmbedMode && realQualityLabel && (
                <>
                  <span aria-hidden="true">·</span>
                  <span
                    data-testid="player-real-resolution"
                    title={realQualityTooltip}
                    className="font-mono font-semibold text-blue-400 tabular-nums"
                  >
                    {realQualityLabel}
                  </span>
                </>
              )}
              {typeof effectiveEpisodeNumber === 'number' && (
                <>
                  <span aria-hidden="true">·</span>
                  <span className="font-semibold text-zinc-200 tabular-nums">
                    {totalEpCount
                      ? `Серия ${effectiveEpisodeNumber} из ${totalEpCount}`
                      : `Серия ${effectiveEpisodeNumber}`}
                  </span>
                </>
              )}
              {(durationSec > 0 || (video.duration && video.duration !== '—')) && (
                <>
                  <span aria-hidden="true">·</span>
                  <span className="font-mono tabular-nums">
                    {durationSec > 0 ? formatDuration(durationSec) : video.duration}
                  </span>
                </>
              )}
              <span aria-hidden="true">·</span>
              <span className="inline-flex items-center gap-1 text-emerald-400">
                <BookmarkCheck className="h-3.5 w-3.5" aria-hidden="true" />
                <span>В медиатеке</span>
              </span>
            </div>

            <h2
              id="preview-modal-title"
              className="truncate text-sm font-semibold text-white sm:text-base"
            >
              {video.title}
            </h2>
          </div>

          <div className="flex shrink-0 items-center gap-2">
            {onToggleFavorite && (
              <button
                type="button"
                onClick={() =>
                  onToggleFavorite({
                    title: context?.seriesTitle || loadedSeriesTitle || video.title,
                    url: seriesUrl || video.url,
                    platform: video.platform,
                    channel: video.channel,
                    duration: durationSec > 0 ? formatDuration(durationSec) : video.duration,
                    durationSeconds: durationSec > 0 ? durationSec : video.durationSeconds,
                    thumbnail: context?.seriesPoster || loadedSeriesPoster || preview?.thumbnail || video.thumbnail,
                    hasEpisodes: Boolean(seriesUrl || video.hasEpisodes || (totalEpCount && totalEpCount > 1)),
                    episodesCount: totalEpCount,
                  })
                }
                aria-pressed={isFavorite}
                aria-label={isFavorite ? 'Убрать из избранного' : 'Добавить в избранное'}
                title={isFavorite ? 'В избранном' : 'Добавить в избранное'}
                data-testid="player-favorite-btn"
                className={`inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border transition-colors ${
                  isFavorite
                    ? 'border-rose-500/70 bg-rose-600/20 text-rose-400 hover:bg-rose-600/30'
                    : 'border-zinc-700 bg-zinc-900 text-zinc-300 hover:bg-zinc-800 hover:text-white'
                }`}
              >
                <Heart className={`h-4 w-4 ${isFavorite ? 'fill-current' : ''}`} aria-hidden="true" />
              </button>
            )}

            {hasSeriesControls && (
              <button
                type="button"
                onClick={() => setIsEpisodeDrawerOpen((v) => !v)}
                aria-expanded={isEpisodeDrawerOpen}
                aria-label="Переключить список серий в плеере"
                className={`inline-flex h-9 items-center gap-1.5 whitespace-nowrap rounded-lg border px-3 text-xs font-semibold transition-colors ${
                  isEpisodeDrawerOpen
                    ? 'border-[#2563EB] bg-[#2563EB] text-white'
                    : 'border-zinc-700 bg-zinc-900 text-zinc-200 hover:bg-zinc-800 hover:text-white'
                }`}
              >
                <ListVideo className="h-3.5 w-3.5" aria-hidden="true" />
                <span>
                  Серии{totalEpCount ? ` (${totalEpCount})` : ''}
                </span>
              </button>
            )}

            <button
              type="button"
              onClick={handleCloseWithSave}
              aria-label="Закрыть просмотр"
              className="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-zinc-700 bg-zinc-900 text-zinc-300 transition-colors hover:bg-zinc-800 hover:text-white"
            >
              <X className="h-4 w-4" aria-hidden="true" />
            </button>
          </div>
        </div>

        {/* Main body: Video stage + optional inline Episode Drawer */}
        <div className="flex min-h-0 flex-1 flex-col lg:flex-row">
          {/* Video stage */}
          <div
            className="relative flex aspect-video min-h-0 w-full flex-1 items-center justify-center overflow-hidden bg-black max-h-[54dvh] sm:max-h-[64dvh] lg:max-h-[70dvh]"
            data-testid="preview-video-stage"
          >
            {isLoading ? (
              <div className="flex h-full flex-col items-center justify-center gap-3 px-6 text-center text-zinc-300">
                <Loader2 className="h-7 w-7 animate-spin text-[#2563EB]" aria-hidden="true" />
                <div className="space-y-1">
                  <p className="text-sm font-semibold text-white">
                    Подключаем быстрый просмотр…
                  </p>
                  <p className="text-xs text-zinc-400">
                    Прогресс автоматически сохраняется в медиатеке — можно остановить и продолжить позже
                  </p>
                </div>
              </div>
            ) : isEmbedMode && activeEmbedUrl ? (
              <iframe
                src={activeEmbedUrl}
                title={`Просмотр: ${video.title}`}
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
              <PlayerErrorBoundary
                resetKey={`${video.url}|${activeMediaUrl || ''}|${retryNonce}`}
                fallbackEmbedLabel={
                  effectivePlatform === 'vk'
                    ? 'Плеер VK Видео'
                    : effectivePlatform === 'rutube'
                      ? 'Плеер Rutube'
                      : 'Плеер площадки'
                }
                onSwitchToEmbed={
                  preview?.fallbackEmbedUrl && isSafeHttpUrl(preview.fallbackEmbedUrl)
                    ? () => setUseEmbedFallback(true)
                    : undefined
                }
                onRetry={() => setRetryNonce((n) => n + 1)}
              >
                <CinemaVideoPlayer
                  videoRef={videoRef}
                  previewMediaUrl={activeMediaUrl}
                  previewMediaKind={activeMediaKind}
                  poster={preview?.thumbnail || video.thumbnail || undefined}
                  title={video.title}
                  subtitle={`${platformLabel(effectivePlatform)}${realQualityLabel ? ` · ${realQualityLabel}` : ''}`}
                  mediaArtist={
                    context?.seriesTitle ||
                    loadedSeriesTitle ||
                    preview?.channel ||
                    video.channel ||
                    platformLabel(effectivePlatform)
                  }
                  durationHint={durationSec || video.durationSeconds || 0}
                  skipSegments={preview?.skipSegments}
                  isEpisodic={Boolean(
                    seriesUrl ||
                      episodes.length > 1 ||
                      effectiveEpisodeNumber ||
                      /серия\s*\d+/i.test(video.title),
                  )}
                  playbackSpeed={playbackSpeed}
                  onPlaybackSpeedChange={setPlaybackSpeed}
                  qualities={preview?.qualities}
                  activeQualityId={activeQualityOption?.id}
                  qualityLabel={realQualityLabel}
                  onSelectQuality={handleSelectPlayerQuality}
                  fallbackEmbedLabel={
                    effectivePlatform === 'vk'
                      ? 'Плеер VK Видео'
                      : effectivePlatform === 'rutube'
                        ? 'Плеер Rutube'
                        : 'Плеер площадки'
                  }
                  onSwitchToEmbed={
                    preview?.fallbackEmbedUrl && isSafeHttpUrl(preview.fallbackEmbedUrl)
                      ? () => setUseEmbedFallback(true)
                      : undefined
                  }
                  isBuffering={isVideoBuffering}
                  resumedFromSec={resumedFromSec}
                  onRestartFromBeginning={restartFromBeginning}
                  hasPrevEpisode={Boolean(neighbors.prev)}
                  hasNextEpisode={Boolean(neighbors.next)}
                  prevEpisodeLabel={
                    neighbors.prev ? `Предыдущая серия (${neighbors.prev.number})` : undefined
                  }
                  nextEpisodeLabel={
                    neighbors.next ? `Следующая серия (${neighbors.next.number})` : undefined
                  }
                  onPrevEpisode={neighbors.prev ? () => switchToEpisode(neighbors.prev!) : undefined}
                  onNextEpisode={neighbors.next ? () => switchToEpisode(neighbors.next!) : undefined}
                  nextEpisodePrompt={
                    showNextPrompt && neighbors.next
                      ? {
                          number: neighbors.next.number,
                          title: neighbors.next.title,
                          onPlay: () => switchToEpisode(neighbors.next!),
                          onPrefetch: () =>
                            neighbors.next &&
                            apiPrefetchPreview(neighbors.next.downloadUrl, quality, {
                              title: neighbors.next.title,
                              durationSeconds: neighbors.next.durationSeconds,
                            }),
                        }
                      : null
                  }
                  onVideoLoadedData={() => setIsVideoBuffering(false)}
                  onVideoCanPlay={() => setIsVideoBuffering(false)}
                  onVideoPlaying={() => setIsVideoBuffering(false)}
                  onVideoWaiting={() => setIsVideoBuffering(true)}
                  onVideoLoadedMetadata={(el) => {
                    if (el.videoWidth > 0 && el.videoHeight > 0) {
                      setActualResolution({ width: el.videoWidth, height: el.videoHeight });
                    }
                    const d = el.duration;
                    const pendingSwitch = pendingQualitySwitchRef.current;
                    const targetResume = initialResumeTargetRef.current;
                    if (pendingSwitch) {
                      pendingQualitySwitchRef.current = null;
                      if (pendingSwitch.time > 0.5 && (!Number.isFinite(d) || pendingSwitch.time < d - 2)) {
                        try {
                          el.currentTime = pendingSwitch.time;
                        } catch {
                          // Ignore seek failure
                        }
                      }
                      if (pendingSwitch.wasPlaying) {
                        void el.play().catch(() => {});
                      }
                    } else if (Number.isFinite(d) && d > 0) {
                      const rounded = Math.round(d);
                      setDurationSec(rounded);
                      if (
                        !hasAppliedResumeRef.current &&
                        targetResume >= 5 &&
                        targetResume < rounded - 12
                      ) {
                        try {
                          el.currentTime = targetResume;
                        } catch {
                          // Ignore seek failure
                        }
                        setResumedFromSec(targetResume);
                        hasAppliedResumeRef.current = true;
                        persistProgress(targetResume, rounded, { force: true });
                      } else {
                        hasAppliedResumeRef.current = true;
                        persistProgress(el.currentTime || targetResume, rounded, { force: true });
                      }
                    }
                    if (Number.isFinite(d) && d > 0) {
                      setDurationSec(Math.round(d));
                    }
                    try {
                      el.playbackRate = playbackSpeed;
                    } catch {
                      // Ignore unsupported playbackRate
                    }
                  }}
                  onVideoResize={(el) => {
                    if (el.videoWidth > 0 && el.videoHeight > 0) {
                      setActualResolution({ width: el.videoWidth, height: el.videoHeight });
                    }
                  }}
                  onVideoTimeUpdate={(el) => {
                    const cur = el.currentTime;
                    const dur = Number.isFinite(el.duration) && el.duration > 0 ? el.duration : durationSec;
                    if (!Number.isFinite(cur)) return;
                    setCurrentTimeSec(Math.floor(cur));
                    persistProgress(cur, dur);
                    if (neighbors.next && dur >= 60 && dur - cur <= 25) {
                      if (!showNextPrompt) {
                        apiPrefetchPreview(neighbors.next.downloadUrl, quality, {
                          title: neighbors.next.title,
                          durationSeconds: neighbors.next.durationSeconds,
                        });
                      }
                      setShowNextPrompt(true);
                    } else if (showNextPrompt && dur - cur > 30) {
                      setShowNextPrompt(false);
                    }
                  }}
                  onVideoPause={(el) => {
                    const dur = Number.isFinite(el.duration) && el.duration > 0 ? el.duration : durationSec;
                    persistProgress(el.currentTime, dur, { force: true });
                  }}
                  onVideoSeeked={(el) => {
                    const dur = Number.isFinite(el.duration) && el.duration > 0 ? el.duration : durationSec;
                    hasAppliedResumeRef.current = true;
                    setCurrentTimeSec(Math.floor(el.currentTime));
                    persistProgress(el.currentTime, dur, { force: true });
                  }}
                  onVideoEnded={(el) => {
                    const dur = Number.isFinite(el.duration) && el.duration > 0 ? el.duration : durationSec;
                    hasAppliedResumeRef.current = true;
                    persistProgress(dur || el.currentTime, dur, { force: true });
                    if (neighbors.next) {
                      setShowNextPrompt(true);
                    }
                  }}
                  onSeekAction={(newSeconds, dur) => {
                    hasAppliedResumeRef.current = true;
                    setCurrentTimeSec(Math.floor(newSeconds));
                    persistProgress(newSeconds, dur || durationSec, { force: true, allowReset: newSeconds < 5 });
                  }}
                  onVideoError={(el) => {
                    // Ignore spurious errors emitted during intentional teardown / source switch
                    if (isTearingDownRef.current || (!el.getAttribute('src') && !hlsRef.current)) {
                      return;
                    }
                    // When hls.js is active, let its own fatal error recovery handle network/media glitches
                    if (hlsRef.current && activeMediaKind === 'hls') {
                      return;
                    }
                    // Transient MP4 chunk/network glitch: retry once cleanly from the current timestamp
                    if (activeMediaKind === 'mp4' && activeMediaUrl && mediaRetryCountRef.current < 1) {
                      mediaRetryCountRef.current += 1;
                      const resumeAt = Number.isFinite(el.currentTime) ? el.currentTime : currentTimeSec;
                      pendingQualitySwitchRef.current = {
                        time: resumeAt,
                        wasPlaying: !el.paused || resumeAt === 0,
                      };
                      setIsVideoBuffering(true);
                      try {
                        const bustSep = activeMediaUrl.includes('?') ? '&' : '?';
                        el.src = `${activeMediaUrl}${bustSep}_r=${mediaRetryCountRef.current}`;
                        el.load();
                        void el.play().catch(() => {});
                        return;
                      } catch {
                        // Fall through to fallback
                      }
                    }
                    // If another quality variant exists (e.g. 480p when 720p is missing on CDN), switch automatically
                    if (preview?.qualities && preview.qualities.length > 1) {
                      const failedId = activeQualityOption?.id || selectedQualityId;
                      if (failedId) {
                        failedQualityIdsRef.current.add(failedId);
                      }
                      const nextQuality = preview.qualities.find(
                        (q) => q.id !== failedId && !failedQualityIdsRef.current.has(q.id),
                      );
                      if (nextQuality) {
                        mediaRetryCountRef.current = 0;
                        const resumeAt = Number.isFinite(el.currentTime) ? el.currentTime : currentTimeSec;
                        pendingQualitySwitchRef.current = {
                          time: resumeAt,
                          wasPlaying: !el.paused || resumeAt === 0,
                        };
                        setIsVideoBuffering(true);
                        setError(null);
                        setSelectedQualityId(nextQuality.id);
                        return;
                      }
                    }
                    setIsVideoBuffering(false);
                    if (preview) {
                      if (preview.fallbackEmbedUrl && isSafeHttpUrl(preview.fallbackEmbedUrl)) {
                        setUseEmbedFallback(true);
                        setError(null);
                      } else {
                        setError('Не удалось воспроизвести поток.');
                      }
                    }
                  }}
                />
              </PlayerErrorBoundary>
            )}
          </div>

          {/* Inline Episode Switcher Drawer */}
          {isEpisodeDrawerOpen && hasSeriesControls && (
            <aside
              aria-label="Список серий в плеере"
              data-testid="player-episode-drawer"
              className="flex max-h-[36dvh] w-full shrink-0 flex-col border-t border-zinc-800 bg-[#0D0E12] lg:max-h-[70dvh] lg:w-80 lg:border-t-0 lg:border-l"
            >
              <div className="space-y-2 border-b border-zinc-800/90 p-3">
                <div className="flex items-center justify-between gap-2">
                  <p className="text-xs font-semibold text-zinc-200">
                    Выбор серии ({episodes.length})
                  </p>
                  <button
                    type="button"
                    onClick={() => setIsEpisodeDrawerOpen(false)}
                    aria-label="Скрыть список серий"
                    className="rounded p-1 text-zinc-400 hover:bg-zinc-800 hover:text-white"
                  >
                    <X className="h-3.5 w-3.5" aria-hidden="true" />
                  </button>
                </div>

                {drawerSeasons.length >= 2 && (
                  <div className="flex flex-wrap gap-1">
                    <button
                      type="button"
                      onClick={() => setDrawerSeason('all')}
                      className={`rounded-md px-2 py-1 text-[11px] font-semibold transition-colors ${
                        drawerSeason === 'all'
                          ? 'bg-[#2563EB] text-white'
                          : 'bg-zinc-900 text-zinc-400 hover:bg-zinc-800 hover:text-zinc-200'
                      }`}
                    >
                      Все
                    </button>
                    {drawerSeasons.map((s) => (
                      <button
                        key={s.season}
                        type="button"
                        onClick={() => setDrawerSeason(s.season)}
                        className={`rounded-md px-2 py-1 text-[11px] font-semibold transition-colors ${
                          drawerSeason === s.season
                            ? 'bg-[#2563EB] text-white'
                            : 'bg-zinc-900 text-zinc-400 hover:bg-zinc-800 hover:text-zinc-200'
                        }`}
                      >
                        {s.season} сез.
                      </button>
                    ))}
                  </div>
                )}

                {episodes.length > 10 && (
                  <div className="relative">
                    <Search
                      className="pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2 text-zinc-500"
                      aria-hidden="true"
                    />
                    <input
                      type="search"
                      value={drawerSearch}
                      onChange={(e) => setDrawerSearch(e.target.value)}
                      placeholder="Номер или название серии…"
                      aria-label="Поиск серии в плеере"
                      className="w-full rounded-lg border border-zinc-800 bg-zinc-950 py-1.5 pr-2.5 pl-8 text-xs text-zinc-100 placeholder:text-zinc-500 focus:border-[#2563EB] focus:outline-none"
                    />
                  </div>
                )}
              </div>

              <div className="flex-1 overflow-y-auto p-2">
                {isLoadingEpisodes ? (
                  <div className="flex items-center justify-center gap-2 py-8 text-xs text-zinc-400">
                    <Loader2 className="h-4 w-4 animate-spin text-[#2563EB]" aria-hidden="true" />
                    <span>Загружаем серии…</span>
                  </div>
                ) : (
                  <ul className="space-y-1">
                    {filteredDrawerEpisodes.map((ep, idx) => {
                      const isCurrent =
                        normalizeWatchUrlKey(ep.downloadUrl) === normalizeWatchUrlKey(video.url) ||
                        (typeof effectiveEpisodeNumber === 'number' &&
                          ep.number === effectiveEpisodeNumber);
                      const epProgress = getSavedEpisodeProgress(
                        historyEntry,
                        ep.downloadUrl,
                        ep.number,
                      );
                      const epPercent = epProgress
                        ? computeWatchPercent(
                            epProgress.watchedSeconds,
                            epProgress.durationSeconds || ep.durationSeconds || 0,
                          )
                        : 0;
                      const epDone = Boolean(
                        epProgress?.completed ||
                          (epProgress &&
                            isWatchCompleted(
                              epProgress.watchedSeconds,
                              epProgress.durationSeconds || ep.durationSeconds || 0,
                            )),
                      );

                      return (
                        <li key={`${ep.number}-${idx}`}>
                          <button
                            type="button"
                            onClick={() => switchToEpisode(ep)}
                            aria-current={isCurrent ? 'true' : undefined}
                            className={`flex w-full flex-col gap-1.5 rounded-lg px-2.5 py-2 text-left transition-colors ${
                              isCurrent
                                ? 'bg-[#2563EB]/20 text-white ring-1 ring-[#2563EB]/50'
                                : 'text-zinc-300 hover:bg-zinc-800/80 hover:text-white'
                            }`}
                          >
                            <div className="flex items-center justify-between gap-2">
                              <span className="flex min-w-0 items-center gap-2">
                                <span
                                  className={`flex h-6 w-6 shrink-0 items-center justify-center rounded font-mono text-[11px] font-bold tabular-nums ${
                                    isCurrent
                                      ? 'bg-[#2563EB] text-white'
                                      : 'bg-zinc-800 text-zinc-300'
                                  }`}
                                >
                                  {ep.number}
                                </span>
                                <span className="truncate text-xs font-medium">
                                  {/серия|эпизод|\bs\d+e\d+/i.test(ep.title)
                                    ? ep.title
                                    : `Серия ${ep.number} · ${ep.title}`}
                                </span>
                              </span>
                              {epDone ? (
                                <CheckCircle2
                                  className="h-3.5 w-3.5 shrink-0 text-emerald-400"
                                  aria-label="Просмотрено"
                                />
                              ) : ep.duration && ep.duration !== '—' ? (
                                <span className="shrink-0 font-mono text-[11px] text-zinc-500 tabular-nums">
                                  {ep.duration}
                                </span>
                              ) : null}
                            </div>

                            {epPercent > 0 && !epDone && (
                              <div className="h-1 w-full overflow-hidden rounded-full bg-zinc-800">
                                <div
                                  className="h-full rounded-full bg-[#2563EB]"
                                  style={{ width: `${Math.max(4, epPercent)}%` }}
                                />
                              </div>
                            )}
                          </button>
                        </li>
                      );
                    })}
                  </ul>
                )}
              </div>
            </aside>
          )}
        </div>

        {/* Footer: Episode Prev/Next + Seek/Speed + Download CTA */}
        <div className="flex shrink-0 flex-wrap items-center justify-between gap-2.5 border-t border-zinc-800/90 bg-zinc-950 px-3.5 py-3 sm:gap-3 sm:px-5 sm:py-3.5">
          <div className="flex flex-wrap items-center gap-2">
            {/* Series Previous / Next quick controls */}
            {neighbors.prev && (
              <button
                type="button"
                onClick={() => switchToEpisode(neighbors.prev!)}
                aria-label={`Предыдущая серия (${neighbors.prev.number})`}
                className="inline-flex min-h-[34px] items-center gap-1 whitespace-nowrap rounded-md border border-zinc-800 bg-zinc-900 px-2.5 py-1 text-xs font-semibold text-zinc-200 transition-colors hover:bg-zinc-800 hover:text-white"
              >
                <ChevronLeft className="h-3.5 w-3.5" aria-hidden="true" />
                <span className="font-mono tabular-nums">{neighbors.prev.number} сер.</span>
              </button>
            )}

            {neighbors.next && (
              <button
                type="button"
                onClick={() => switchToEpisode(neighbors.next!)}
                aria-label={`Следующая серия (${neighbors.next.number})`}
                className="inline-flex min-h-[34px] items-center gap-1 whitespace-nowrap rounded-md border border-[#2563EB]/60 bg-[#2563EB]/15 px-2.5 py-1 text-xs font-semibold text-blue-300 transition-colors hover:bg-[#2563EB] hover:text-white"
              >
                <span className="font-mono tabular-nums">{neighbors.next.number} сер.</span>
                <ChevronRight className="h-3.5 w-3.5" aria-hidden="true" />
              </button>
            )}

            {isEmbedMode ? (
              <div className="flex min-w-0 items-center gap-2 text-xs text-zinc-400">
                <span className="hidden truncate sm:inline">
                  Встроенный плеер площадки
                </span>
                <button
                  type="button"
                  onClick={() => {
                    if (preview && preview.kind !== 'embed' && activeMediaUrl) {
                      setUseEmbedFallback(false);
                    } else {
                      setRetryNonce((n) => n + 1);
                    }
                  }}
                  className="inline-flex shrink-0 items-center gap-1 rounded-md border border-zinc-800 bg-zinc-900 px-2.5 py-1.5 text-xs font-medium text-zinc-200 transition-colors hover:bg-zinc-800 hover:text-white"
                >
                  <RotateCcw className="h-3 w-3" aria-hidden="true" />
                  <span>Плеер Кадра</span>
                </button>
              </div>
            ) : (
              <>
                <div className="flex flex-wrap items-center gap-1">
                  <button
                    type="button"
                    onClick={() => jumpBy(-15)}
                    disabled={!preview}
                    className="rounded-md border border-zinc-800 bg-zinc-900 px-2 py-1.5 font-mono text-xs text-zinc-300 transition-colors hover:bg-zinc-800 hover:text-white disabled:opacity-40"
                  >
                    −15с
                  </button>
                  <button
                    type="button"
                    onClick={() => jumpBy(30)}
                    disabled={!preview}
                    className="rounded-md border border-zinc-800 bg-zinc-900 px-2 py-1.5 font-mono text-xs text-zinc-300 transition-colors hover:bg-zinc-800 hover:text-white disabled:opacity-40"
                  >
                    +30с
                  </button>
                  <button
                    type="button"
                    onClick={() => jumpBy(180)}
                    disabled={!preview}
                    className="inline-flex items-center gap-1 rounded-md border border-zinc-800 bg-zinc-900 px-2 py-1.5 font-mono text-xs text-zinc-300 transition-colors hover:bg-zinc-800 hover:text-white disabled:opacity-40"
                  >
                    <FastForward className="h-3 w-3" aria-hidden="true" />
                    <span>+3м</span>
                  </button>
                </div>

                {/* Speed control */}
                <label className="sr-only" htmlFor="preview-speed-select">
                  Скорость воспроизведения
                </label>
                <select
                  id="preview-speed-select"
                  value={playbackSpeed}
                  onChange={(e) => setPlaybackSpeed(Number(e.target.value))}
                  className="rounded-md border border-zinc-800 bg-zinc-900 px-2 py-1.5 font-mono text-xs text-zinc-200 tabular-nums focus:border-[#2563EB] focus:outline-none"
                >
                  {PLAYBACK_SPEEDS.map((spd) => (
                    <option key={spd} value={spd}>
                      {spd}×
                    </option>
                  ))}
                </select>

                {/* In-player quality selector */}
                {preview?.qualities && preview.qualities.length >= 2 ? (
                  <>
                    <label className="sr-only" htmlFor="preview-quality-select">
                      Качество видео в плеере
                    </label>
                    <select
                      id="preview-quality-select"
                      data-testid="player-quality-select"
                      value={activeQualityOption?.id ?? preview.qualities[0].id}
                      onChange={(e) => handleSelectPlayerQuality(e.target.value)}
                      title={realQualityTooltip || 'Выбрать качество воспроизведения'}
                      className="rounded-md border border-zinc-800 bg-zinc-900 px-2 py-1.5 font-mono text-xs font-semibold text-zinc-100 tabular-nums focus:border-[#2563EB] focus:outline-none"
                    >
                      {preview.qualities.map((opt, idx) => {
                        const firstFixedIdx = preview.qualities!.findIndex((q) => q.id !== 'auto');
                        const displayLabel =
                          opt.id === 'auto'
                            ? opt.label
                            : idx === firstFixedIdx
                              ? `${opt.label} (макс.)`
                              : opt.label;
                        return (
                          <option key={opt.id} value={opt.id}>
                            {displayLabel}
                          </option>
                        );
                      })}
                    </select>
                  </>
                ) : realQualityLabel ? (
                  <span
                    data-testid="player-quality-single"
                    title={realQualityTooltip || 'Единственное качество, доступное у источника'}
                    className="inline-flex items-center rounded-md border border-zinc-800 bg-zinc-900/70 px-2 py-1.5 font-mono text-xs font-semibold text-zinc-300 tabular-nums"
                  >
                    {realQualityLabel}
                  </span>
                ) : null}

                {(resumedFromSec >= 5 || currentTimeSec >= 15) && (
                  <button
                    type="button"
                    onClick={restartFromBeginning}
                    title="Начать просмотр с 0:00"
                    className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-[11px] font-medium text-zinc-400 transition-colors hover:bg-zinc-800 hover:text-white"
                  >
                    <RotateCcw className="h-3 w-3" aria-hidden="true" />
                    <span>С начала</span>
                  </button>
                )}

                {preview?.fallbackEmbedUrl && isSafeHttpUrl(preview.fallbackEmbedUrl) && (
                  <button
                    type="button"
                    onClick={() => setUseEmbedFallback(true)}
                    data-testid="preview-switch-embed-btn"
                    title="Переключиться на официальный встроенный плеер площадки"
                    className="inline-flex items-center gap-1 rounded-md border border-zinc-800 bg-zinc-900 px-2.5 py-1.5 text-[11px] font-medium text-zinc-300 transition-colors hover:border-zinc-700 hover:bg-zinc-800 hover:text-white"
                  >
                    <MonitorPlay className="h-3.5 w-3.5 text-blue-400" aria-hidden="true" />
                    <span>
                      {effectivePlatform === 'vk'
                        ? 'Плеер VK'
                        : effectivePlatform === 'rutube'
                          ? 'Плеер Rutube'
                          : 'Плеер площадки'}
                    </span>
                  </button>
                )}
              </>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {video.hasEpisodes && onOpenEpisodes && !hasSeriesControls && (
              <button
                type="button"
                onClick={() => {
                  handleCloseWithSave();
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
                  handleCloseWithSave();
                  onWatchLibraryVideo(savedVideo);
                }}
                className="inline-flex min-h-[38px] items-center gap-1.5 whitespace-nowrap rounded-lg bg-emerald-600 px-4 py-1.5 text-xs font-semibold text-white transition-colors hover:bg-emerald-700"
              >
                <Play className="h-3.5 w-3.5 fill-current" aria-hidden="true" />
                <span>Офлайн-копия</span>
              </button>
            ) : activeJob ? (
              <span className="inline-flex min-h-[38px] items-center gap-1.5 rounded-lg border border-zinc-700 bg-zinc-900 px-3.5 py-1.5 font-mono text-xs font-semibold text-zinc-200 tabular-nums">
                <Loader2 className="h-3.5 w-3.5 animate-spin text-[#2563EB]" aria-hidden="true" />
                <span>Загрузка {activeJob.progress}%</span>
              </span>
            ) : (
              <button
                type="button"
                onClick={() => onDownload(effectiveVideoForDownload)}
                aria-label={`Скачать (${qualityText}${estimatedSize ? ` · ${estimatedSize}` : ''})`}
                title={`Скачать (${qualityText}${estimatedSize ? ` · ${estimatedSize}` : ''})`}
                className="inline-flex min-h-[38px] items-center gap-1.5 whitespace-nowrap rounded-lg border border-zinc-700 bg-zinc-900 px-3 py-1.5 text-xs font-semibold text-zinc-100 transition-colors hover:border-[#2563EB] hover:bg-[#2563EB] hover:text-white"
              >
                <Download className="h-3.5 w-3.5" aria-hidden="true" />
                <span>Скачать</span>
                {estimatedSize && (
                  <span className="font-mono text-[11px] opacity-75 tabular-nums">
                    · {estimatedSize}
                  </span>
                )}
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

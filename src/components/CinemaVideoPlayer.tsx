import {
  Component,
  type ErrorInfo,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  type RefObject,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  Check,
  ChevronLeft,
  ChevronRight,
  FastForward,
  Loader2,
  Maximize,
  Minimize,
  MonitorPlay,
  Pause,
  PictureInPicture2,
  Play,
  RotateCcw,
  RotateCw,
  Settings,
  SkipForward,
  Volume1,
  Volume2,
  VolumeX,
} from 'lucide-react';
import type { PreviewQualityOption } from '../shared/types';
import {
  advanceTapSeek,
  CINEMA_PLAYBACK_SPEEDS,
  clampPlaybackTime,
  classifyTapZone,
  computeBufferedPercent,
  computeScrubPosition,
  CONTROLS_AUTO_HIDE_MS,
  DOUBLE_TAP_SEEK_SECONDS,
  DOUBLE_TAP_WINDOW_MS,
  formatPlayerTime,
  LONG_PRESS_BOOST_MS,
  LONG_PRESS_SPEED,
  mapPlayerKeyboardEvent,
  type PlayerFitMode,
  stepPlaybackSpeed,
  type TapSeekState,
} from '../shared/cinemaPlayer';

export interface NextEpisodePromptConfig {
  number: number;
  title?: string;
  onPlay: () => void;
  onPrefetch?: () => void;
}

export interface CinemaVideoPlayerProps {
  videoRef: RefObject<HTMLVideoElement | null>;
  fullscreenTargetRef?: RefObject<HTMLDivElement | null>;
  src?: string;
  poster?: string;
  autoPlay?: boolean;
  title: string;
  subtitle?: string;
  durationHint?: number;
  playbackSpeed: number;
  onPlaybackSpeedChange: (speed: number) => void;
  qualities?: PreviewQualityOption[];
  activeQualityId?: string;
  qualityLabel?: string;
  onSelectQuality?: (id: string) => void;
  fallbackEmbedLabel?: string;
  onSwitchToEmbed?: () => void;
  isBuffering?: boolean;
  bufferingLabel?: string;
  resumedFromSec?: number;
  onRestartFromBeginning?: () => void;
  hasPrevEpisode?: boolean;
  hasNextEpisode?: boolean;
  prevEpisodeLabel?: string;
  nextEpisodeLabel?: string;
  onPrevEpisode?: () => void;
  onNextEpisode?: () => void;
  nextEpisodePrompt?: NextEpisodePromptConfig | null;
  topRightOverlay?: ReactNode;
  onVideoLoadedData?: () => void;
  onVideoCanPlay?: () => void;
  onVideoPlaying?: () => void;
  onVideoWaiting?: () => void;
  onVideoLoadedMetadata?: (el: HTMLVideoElement) => void;
  onVideoResize?: (el: HTMLVideoElement) => void;
  onVideoTimeUpdate?: (el: HTMLVideoElement) => void;
  onVideoPlay?: (el: HTMLVideoElement) => void;
  onVideoPause?: (el: HTMLVideoElement) => void;
  onVideoSeeked?: (el: HTMLVideoElement) => void;
  onVideoEnded?: (el: HTMLVideoElement) => void;
  onVideoError?: (el: HTMLVideoElement) => void;
  onSeekAction?: (newSeconds: number, durationSeconds: number) => void;
}

type SettingsTab = 'main' | 'speed' | 'quality';

interface CenterFeedback {
  id: number;
  kind: 'play' | 'pause' | 'volume' | 'speed';
  label: string;
}

interface RippleFeedback {
  id: number;
  side: 'left' | 'right';
  seconds: number;
}

export function CinemaVideoPlayer({
  videoRef,
  fullscreenTargetRef,
  src,
  poster,
  autoPlay = false,
  title,
  subtitle,
  durationHint = 0,
  playbackSpeed,
  onPlaybackSpeedChange,
  qualities,
  activeQualityId,
  qualityLabel,
  onSelectQuality,
  fallbackEmbedLabel,
  onSwitchToEmbed,
  isBuffering = false,
  bufferingLabel = 'Загружаем первые кадры…',
  resumedFromSec = 0,
  onRestartFromBeginning,
  hasPrevEpisode = false,
  hasNextEpisode = false,
  prevEpisodeLabel,
  nextEpisodeLabel,
  onPrevEpisode,
  onNextEpisode,
  nextEpisodePrompt,
  topRightOverlay,
  onVideoLoadedData,
  onVideoCanPlay,
  onVideoPlaying,
  onVideoWaiting,
  onVideoLoadedMetadata,
  onVideoResize,
  onVideoTimeUpdate,
  onVideoPlay,
  onVideoPause,
  onVideoSeeked,
  onVideoEnded,
  onVideoError,
  onSeekAction,
}: CinemaVideoPlayerProps) {
  const internalStageRef = useRef<HTMLDivElement | null>(null);
  const trackRef = useRef<HTMLDivElement | null>(null);
  const hideControlsTimerRef = useRef<number | null>(null);
  const singleTapTimerRef = useRef<number | null>(null);
  const longPressTimerRef = useRef<number | null>(null);
  const rippleTimerRef = useRef<number | null>(null);
  const centerFeedbackTimerRef = useRef<number | null>(null);
  const tapSeekStateRef = useRef<TapSeekState>({
    side: null,
    accumulatedSeconds: 0,
    lastTapAt: 0,
  });
  const pointerDownInfoRef = useRef<{
    x: number;
    y: number;
    pointerType: string;
    boosted: boolean;
    savedSpeed: number;
  } | null>(null);
  const feedbackSeqRef = useRef(0);

  const [isPlaying, setIsPlaying] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(durationHint);
  const [bufferedPercent, setBufferedPercent] = useState(0);
  const [volume, setVolume] = useState(1);
  const [isMuted, setIsMuted] = useState(false);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [isPipSupported, setIsPipSupported] = useState(false);
  const [isPipActive, setIsPipActive] = useState(false);
  const [fitMode, setFitMode] = useState<PlayerFitMode>('contain');

  const [controlsVisible, setControlsVisible] = useState(true);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsTab, setSettingsTab] = useState<SettingsTab>('main');
  const [isScrubbing, setIsScrubbing] = useState(false);
  const [scrubTime, setScrubTime] = useState<number | null>(null);
  const [hoverScrub, setHoverScrub] = useState<{ ratio: number; time: number } | null>(null);
  const [isSpeedBoosted, setIsSpeedBoosted] = useState(false);
  const [ripple, setRipple] = useState<RippleFeedback | null>(null);
  const [centerFeedback, setCenterFeedback] = useState<CenterFeedback | null>(null);

  useEffect(() => {
    if (durationHint > 0 && duration === 0) {
      setDuration(durationHint);
    }
  }, [durationHint, duration]);

  // Reset transient playback UI whenever source changes so stale state never leaks
  useEffect(() => {
    setBufferedPercent(0);
    setIsScrubbing(false);
    setScrubTime(null);
    setIsSpeedBoosted(false);
    setRipple(null);
    setSettingsOpen(false);
    setSettingsTab('main');
  }, [src]);

  useEffect(() => {
    setIsPipSupported(
      typeof document !== 'undefined' &&
        'pictureInPictureEnabled' in document &&
        Boolean(document.pictureInPictureEnabled),
    );
  }, []);

  // Sync fullscreen state across standard & WebKit browsers
  useEffect(() => {
    const syncFs = () => {
      const doc = document as Document & { webkitFullscreenElement?: Element | null };
      setIsFullscreen(Boolean(document.fullscreenElement || doc.webkitFullscreenElement));
    };
    document.addEventListener('fullscreenchange', syncFs);
    document.addEventListener('webkitfullscreenchange', syncFs);
    return () => {
      document.removeEventListener('fullscreenchange', syncFs);
      document.removeEventListener('webkitfullscreenchange', syncFs);
    };
  }, []);

  // Cleanup timers on unmount
  useEffect(() => {
    return () => {
      if (hideControlsTimerRef.current) window.clearTimeout(hideControlsTimerRef.current);
      if (singleTapTimerRef.current) window.clearTimeout(singleTapTimerRef.current);
      if (longPressTimerRef.current) window.clearTimeout(longPressTimerRef.current);
      if (rippleTimerRef.current) window.clearTimeout(rippleTimerRef.current);
      if (centerFeedbackTimerRef.current) window.clearTimeout(centerFeedbackTimerRef.current);
    };
  }, []);

  const flashCenterFeedback = useCallback((kind: CenterFeedback['kind'], label: string) => {
    feedbackSeqRef.current += 1;
    setCenterFeedback({ id: feedbackSeqRef.current, kind, label });
    if (centerFeedbackTimerRef.current) {
      window.clearTimeout(centerFeedbackTimerRef.current);
    }
    centerFeedbackTimerRef.current = window.setTimeout(() => {
      setCenterFeedback(null);
    }, 680);
  }, []);

  const flashSeekRipple = useCallback((side: 'left' | 'right', seconds: number) => {
    feedbackSeqRef.current += 1;
    setRipple({ id: feedbackSeqRef.current, side, seconds });
    if (rippleTimerRef.current) {
      window.clearTimeout(rippleTimerRef.current);
    }
    rippleTimerRef.current = window.setTimeout(() => {
      setRipple(null);
      tapSeekStateRef.current = { side: null, accumulatedSeconds: 0, lastTapAt: 0 };
    }, 760);
  }, []);

  const scheduleAutoHide = useCallback(() => {
    if (hideControlsTimerRef.current) {
      window.clearTimeout(hideControlsTimerRef.current);
      hideControlsTimerRef.current = null;
    }
    if (!isPlaying || isScrubbing || settingsOpen || isBuffering) {
      setControlsVisible(true);
      return;
    }
    hideControlsTimerRef.current = window.setTimeout(() => {
      setControlsVisible(false);
    }, CONTROLS_AUTO_HIDE_MS);
  }, [isPlaying, isScrubbing, settingsOpen, isBuffering]);

  const wakeControls = useCallback(() => {
    setControlsVisible(true);
    scheduleAutoHide();
  }, [scheduleAutoHide]);

  useEffect(() => {
    scheduleAutoHide();
  }, [scheduleAutoHide]);

  const effectiveDuration = useMemo(() => {
    const el = videoRef.current;
    if (el && Number.isFinite(el.duration) && el.duration > 0) return el.duration;
    return duration || durationHint || 0;
  }, [duration, durationHint, videoRef]);

  const updateBuffered = useCallback(() => {
    const el = videoRef.current;
    if (!el) return;
    try {
      const buffered = el.buffered;
      if (!buffered || buffered.length === 0) return;
      const dur = Number.isFinite(el.duration) && el.duration > 0 ? el.duration : effectiveDuration;
      if (!dur || !Number.isFinite(dur)) return;
      const ranges: Array<{ start: number; end: number }> = [];
      for (let i = 0; i < buffered.length; i += 1) {
        ranges.push({ start: buffered.start(i), end: buffered.end(i) });
      }
      setBufferedPercent(computeBufferedPercent(ranges, el.currentTime || 0, dur));
    } catch {
      // Ignore transient IndexSizeError when HLS evicts buffer ranges mid-read
    }
  }, [effectiveDuration, videoRef]);

  const togglePlay = useCallback(
    (showHud = true) => {
      const el = videoRef.current;
      if (!el) return;
      if (el.paused) {
        void el.play().catch(() => {});
        if (showHud) flashCenterFeedback('play', 'Воспроизведение');
      } else {
        el.pause();
        if (showHud) flashCenterFeedback('pause', 'Пауза');
      }
      wakeControls();
    },
    [videoRef, flashCenterFeedback, wakeControls],
  );

  const seekTo = useCallback(
    (targetSeconds: number) => {
      const el = videoRef.current;
      if (!el) return;
      const dur = Number.isFinite(el.duration) && el.duration > 0 ? el.duration : effectiveDuration;
      const clamped = clampPlaybackTime(targetSeconds, dur);
      try {
        el.currentTime = clamped;
      } catch {
        // Ignore seek failure before metadata
      }
      setCurrentTime(clamped);
      onSeekAction?.(clamped, dur);
    },
    [videoRef, effectiveDuration, onSeekAction],
  );

  const seekBy = useCallback(
    (deltaSeconds: number, showRipple = true) => {
      const el = videoRef.current;
      if (!el) return;
      const base = Number.isFinite(el.currentTime) ? el.currentTime : currentTime;
      seekTo(base + deltaSeconds);
      if (showRipple) {
        flashSeekRipple(deltaSeconds >= 0 ? 'right' : 'left', Math.abs(Math.round(deltaSeconds)));
      }
    },
    [videoRef, currentTime, seekTo, flashSeekRipple],
  );

  const applyVolume = useCallback(
    (nextVol: number, showHud = false) => {
      const clamped = Math.max(0, Math.min(1, Number((Number.isFinite(nextVol) ? nextVol : 1).toFixed(2))));
      const el = videoRef.current;
      setVolume(clamped);
      const muted = clamped === 0;
      setIsMuted(muted);
      if (el) {
        try {
          el.volume = clamped;
          el.muted = muted;
        } catch {
          // Ignore mobile browsers that lock programmatic volume
        }
      }
      if (showHud) {
        flashCenterFeedback('volume', muted ? 'Без звука' : `Звук ${Math.round(clamped * 100)}%`);
      }
    },
    [videoRef, flashCenterFeedback],
  );

  const toggleMute = useCallback(() => {
    const el = videoRef.current;
    if (!el) return;
    if (el.muted || el.volume === 0) {
      const restored = volume > 0.05 ? volume : 0.8;
      el.muted = false;
      el.volume = restored;
      setIsMuted(false);
      setVolume(restored);
      flashCenterFeedback('volume', `Звук ${Math.round(restored * 100)}%`);
    } else {
      el.muted = true;
      setIsMuted(true);
      flashCenterFeedback('volume', 'Без звука');
    }
    wakeControls();
  }, [videoRef, volume, flashCenterFeedback, wakeControls]);

  const toggleFullscreen = useCallback(async () => {
    const target = fullscreenTargetRef?.current || internalStageRef.current;
    const videoEl = videoRef.current as
      | (HTMLVideoElement & { webkitEnterFullscreen?: () => void })
      | null;
    if (!target) return;

    const doc = document as Document & {
      webkitFullscreenElement?: Element | null;
      webkitExitFullscreen?: () => Promise<void> | void;
    };

    if (document.fullscreenElement || doc.webkitFullscreenElement) {
      if (typeof document.exitFullscreen === 'function') {
        await document.exitFullscreen().catch(() => {});
      } else if (typeof doc.webkitExitFullscreen === 'function') {
        await Promise.resolve(doc.webkitExitFullscreen()).catch(() => {});
      }
      return;
    }

    if (typeof target.requestFullscreen === 'function') {
      try {
        await target.requestFullscreen();
        return;
      } catch {
        // Fall through to native mobile fullscreen
      }
    }
    if (typeof videoEl?.webkitEnterFullscreen === 'function') {
      try {
        videoEl.webkitEnterFullscreen();
      } catch {
        // Ignore iOS Safari fullscreen restrictions
      }
    }
  }, [fullscreenTargetRef, videoRef]);

  const togglePiP = useCallback(async () => {
    const el = videoRef.current as
      | (HTMLVideoElement & { requestPictureInPicture?: () => Promise<PictureInPictureWindow> })
      | null;
    if (!el) return;
    try {
      if (document.pictureInPictureElement) {
        await document.exitPictureInPicture();
        setIsPipActive(false);
      } else if (typeof el.requestPictureInPicture === 'function') {
        await el.requestPictureInPicture();
        setIsPipActive(true);
      }
    } catch {
      // Browser declined PiP
    }
  }, [videoRef]);

  // Global keyboard shortcuts while player is mounted
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable)
      ) {
        return;
      }
      const action = mapPlayerKeyboardEvent({
        key: e.key,
        shiftKey: e.shiftKey,
        ctrlKey: e.ctrlKey,
        metaKey: e.metaKey,
        altKey: e.altKey,
      });
      if (!action) return;
      e.preventDefault();

      switch (action.type) {
        case 'toggle_play':
          togglePlay(true);
          break;
        case 'seek_delta':
          seekBy(action.delta, true);
          wakeControls();
          break;
        case 'seek_fraction':
          if (effectiveDuration > 0) {
            seekTo(effectiveDuration * action.fraction);
            wakeControls();
          }
          break;
        case 'volume_delta':
          applyVolume((isMuted ? 0 : volume) + action.delta, true);
          wakeControls();
          break;
        case 'toggle_mute':
          toggleMute();
          break;
        case 'toggle_fullscreen':
          void toggleFullscreen();
          break;
        case 'speed_step': {
          const nextSpeed = stepPlaybackSpeed(playbackSpeed, action.direction);
          onPlaybackSpeedChange(nextSpeed);
          if (videoRef.current) videoRef.current.playbackRate = nextSpeed;
          flashCenterFeedback('speed', `${nextSpeed}×`);
          wakeControls();
          break;
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    togglePlay,
    seekBy,
    seekTo,
    effectiveDuration,
    applyVolume,
    isMuted,
    volume,
    toggleMute,
    toggleFullscreen,
    playbackSpeed,
    onPlaybackSpeedChange,
    videoRef,
    flashCenterFeedback,
    wakeControls,
  ]);

  // --- Stage pointer gesture handling (double-tap left/right seek, center play/toggle HUD, hold 2x boost) ---
  const clearLongPress = useCallback(() => {
    if (longPressTimerRef.current) {
      window.clearTimeout(longPressTimerRef.current);
      longPressTimerRef.current = null;
    }
    const info = pointerDownInfoRef.current;
    if (info?.boosted) {
      info.boosted = false;
      setIsSpeedBoosted(false);
      if (videoRef.current) {
        videoRef.current.playbackRate = info.savedSpeed;
      }
    }
  }, [videoRef]);

  const handleStagePointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 && e.pointerType === 'mouse') return;
    if (settingsOpen) {
      setSettingsOpen(false);
      setSettingsTab('main');
      return;
    }

    pointerDownInfoRef.current = {
      x: e.clientX,
      y: e.clientY,
      pointerType: e.pointerType,
      boosted: false,
      savedSpeed: playbackSpeed,
    };

    if (longPressTimerRef.current) {
      window.clearTimeout(longPressTimerRef.current);
    }

    // Long-press anywhere on the stage activates smooth 2x speed boost while playing
    if (videoRef.current && !videoRef.current.paused) {
      longPressTimerRef.current = window.setTimeout(() => {
        const info = pointerDownInfoRef.current;
        const el = videoRef.current;
        if (!info || !el || el.paused) return;
        info.boosted = true;
        setIsSpeedBoosted(true);
        el.playbackRate = LONG_PRESS_SPEED;
      }, LONG_PRESS_BOOST_MS);
    }
  };

  const handleStagePointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.pointerType === 'mouse') {
      wakeControls();
    }
    const info = pointerDownInfoRef.current;
    if (info && !info.boosted) {
      const dist = Math.hypot(e.clientX - info.x, e.clientY - info.y);
      if (dist > 14 && longPressTimerRef.current) {
        window.clearTimeout(longPressTimerRef.current);
        longPressTimerRef.current = null;
      }
    }
  };

  const handleStagePointerUp = (e: ReactPointerEvent<HTMLDivElement>) => {
    const info = pointerDownInfoRef.current;
    const wasBoosted = Boolean(info?.boosted);
    clearLongPress();
    pointerDownInfoRef.current = null;

    if (wasBoosted) {
      return;
    }

    // Ignore drags
    if (info && Math.hypot(e.clientX - info.x, e.clientY - info.y) > 16) {
      return;
    }

    const stage = internalStageRef.current;
    if (!stage) return;
    const rect = stage.getBoundingClientRect();
    const zone = classifyTapZone(e.clientX, rect.left, rect.width);
    const now = Date.now();

    if (zone === 'left' || zone === 'right') {
      const res = advanceTapSeek(tapSeekStateRef.current, zone, now, {
        stepSeconds: DOUBLE_TAP_SEEK_SECONDS,
        windowMs: DOUBLE_TAP_WINDOW_MS,
      });
      tapSeekStateRef.current = res.nextState;

      if (res.triggered) {
        if (singleTapTimerRef.current) {
          window.clearTimeout(singleTapTimerRef.current);
          singleTapTimerRef.current = null;
        }
        seekBy(res.deltaSeconds, false);
        flashSeekRipple(zone, res.nextState.accumulatedSeconds);
        return;
      }
    } else {
      // Center zone double-tap/click on desktop toggles fullscreen
      const prevCenter = tapSeekStateRef.current;
      const isCenterDouble =
        prevCenter.side === null &&
        prevCenter.lastTapAt > 0 &&
        now - prevCenter.lastTapAt <= DOUBLE_TAP_WINDOW_MS;
      tapSeekStateRef.current = { side: null, accumulatedSeconds: 0, lastTapAt: now };

      if (isCenterDouble && e.pointerType !== 'touch') {
        if (singleTapTimerRef.current) {
          window.clearTimeout(singleTapTimerRef.current);
          singleTapTimerRef.current = null;
        }
        tapSeekStateRef.current = { side: null, accumulatedSeconds: 0, lastTapAt: 0 };
        void toggleFullscreen();
        return;
      }
    }

    // Single tap/click disambiguation (wait briefly to see if user is double-tapping to seek)
    if (singleTapTimerRef.current) {
      window.clearTimeout(singleTapTimerRef.current);
    }
    const isTouch = e.pointerType === 'touch';
    singleTapTimerRef.current = window.setTimeout(() => {
      singleTapTimerRef.current = null;
      if (isTouch) {
        setControlsVisible((vis) => {
          const next = !vis;
          if (next) scheduleAutoHide();
          return next;
        });
      } else {
        togglePlay(true);
      }
    }, 220);
  };

  // --- Timeline scrubber pointer handlers ---
  const resolveScrubFromClientX = useCallback(
    (clientX: number) => {
      const track = trackRef.current;
      if (!track) return { ratio: 0, timeSeconds: 0 };
      const rect = track.getBoundingClientRect();
      return computeScrubPosition(clientX, rect.left, rect.width, effectiveDuration);
    },
    [effectiveDuration],
  );

  const handleScrubPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    e.stopPropagation();
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // Synthetic or touch pointer events may not support capture
    }
    const { ratio, timeSeconds } = resolveScrubFromClientX(e.clientX);
    setIsScrubbing(true);
    setScrubTime(timeSeconds);
    setHoverScrub({ ratio, time: timeSeconds });
    setControlsVisible(true);
  };

  const handleScrubPointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    e.stopPropagation();
    const { ratio, timeSeconds } = resolveScrubFromClientX(e.clientX);
    setHoverScrub({ ratio, time: timeSeconds });
    if (isScrubbing) {
      setScrubTime(timeSeconds);
    }
  };

  const handleScrubPointerUp = (e: ReactPointerEvent<HTMLDivElement>) => {
    e.stopPropagation();
    try {
      if (e.currentTarget.hasPointerCapture?.(e.pointerId)) {
        e.currentTarget.releasePointerCapture(e.pointerId);
      }
    } catch {
      // Ignore already released pointer capture
    }
    if (!isScrubbing) return;
    const { timeSeconds } = resolveScrubFromClientX(e.clientX);
    setIsScrubbing(false);
    setScrubTime(null);
    seekTo(timeSeconds);
    scheduleAutoHide();
  };

  const handleScrubKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (e.key === 'ArrowLeft') {
      e.preventDefault();
      e.stopPropagation();
      seekBy(-5, false);
    } else if (e.key === 'ArrowRight') {
      e.preventDefault();
      e.stopPropagation();
      seekBy(5, false);
    } else if (e.key === 'Home') {
      e.preventDefault();
      e.stopPropagation();
      seekTo(0);
    } else if (e.key === 'End' && effectiveDuration > 0) {
      e.preventDefault();
      e.stopPropagation();
      seekTo(effectiveDuration);
    }
  };

  const displayedTime = isScrubbing && scrubTime !== null ? scrubTime : currentTime;
  const playedPercent =
    effectiveDuration > 0
      ? Math.max(0, Math.min(100, (displayedTime / effectiveDuration) * 100))
      : 0;

  const activeQuality = useMemo(() => {
    if (!qualities || qualities.length === 0) return undefined;
    return qualities.find((q) => q.id === activeQualityId) ?? qualities[0];
  }, [qualities, activeQualityId]);

  const showOverlay = controlsVisible || !isPlaying || settingsOpen || isScrubbing;

  return (
    <div
      ref={internalStageRef}
      data-testid="cinema-video-player"
      data-controls-visible={showOverlay ? 'true' : 'false'}
      data-playing={isPlaying ? 'true' : 'false'}
      data-fit-mode={fitMode}
      onMouseLeave={() => {
        setHoverScrub(null);
        if (isPlaying && !settingsOpen && !isScrubbing) {
          setControlsVisible(false);
        }
      }}
      className={`group/player relative flex h-full w-full select-none items-center justify-center overflow-hidden bg-black ${
        !showOverlay && isPlaying ? 'cursor-none' : 'cursor-default'
      }`}
    >
      {/* Underlying HTML5 Video Element (no ugly native browser chrome) */}
      <video
        ref={videoRef}
        src={src}
        autoPlay={autoPlay}
        playsInline
        preload="auto"
        poster={poster}
        onLoadedData={() => {
          updateBuffered();
          onVideoLoadedData?.();
        }}
        onCanPlay={() => {
          updateBuffered();
          onVideoCanPlay?.();
        }}
        onPlaying={() => {
          setIsPlaying(true);
          onVideoPlaying?.();
        }}
        onWaiting={() => {
          onVideoWaiting?.();
        }}
        onProgress={updateBuffered}
        onLoadedMetadata={(e) => {
          const el = e.currentTarget;
          if (Number.isFinite(el.duration) && el.duration > 0) {
            setDuration(el.duration);
          }
          setVolume(Number.isFinite(el.volume) ? el.volume : 1);
          setIsMuted(Boolean(el.muted));
          try {
            el.playbackRate = playbackSpeed;
          } catch {
            // Ignore unsupported playbackRate
          }
          updateBuffered();
          onVideoLoadedMetadata?.(el);
        }}
        onResize={(e) => onVideoResize?.(e.currentTarget)}
        onTimeUpdate={(e) => {
          const el = e.currentTarget;
          if (Number.isFinite(el.currentTime) && !isScrubbing) {
            setCurrentTime(el.currentTime);
          }
          if (Number.isFinite(el.duration) && el.duration > 0) {
            setDuration(el.duration);
          }
          updateBuffered();
          onVideoTimeUpdate?.(el);
        }}
        onPlay={(e) => {
          setIsPlaying(true);
          onVideoPlay?.(e.currentTarget);
        }}
        onPause={(e) => {
          setIsPlaying(false);
          setControlsVisible(true);
          onVideoPause?.(e.currentTarget);
        }}
        onSeeked={(e) => {
          setCurrentTime(e.currentTarget.currentTime);
          updateBuffered();
          onVideoSeeked?.(e.currentTarget);
        }}
        onEnded={(e) => {
          setIsPlaying(false);
          setControlsVisible(true);
          onVideoEnded?.(e.currentTarget);
        }}
        onVolumeChange={(e) => {
          setVolume(e.currentTarget.volume);
          setIsMuted(e.currentTarget.muted);
        }}
        onError={(e) => onVideoError?.(e.currentTarget)}
        className={`h-full w-full transition-transform duration-200 ${
          fitMode === 'cover' ? 'object-cover' : 'object-contain'
        }`}
      />

      {/* Interactive gesture surface (covers video area above the bottom controls) */}
      <div
        data-testid="cinema-gesture-surface"
        onPointerDown={handleStagePointerDown}
        onPointerMove={handleStagePointerMove}
        onPointerUp={handleStagePointerUp}
        onPointerCancel={clearLongPress}
        className="absolute inset-0 z-10 touch-manipulation"
      />

      {/* Top Gradient Scrim (visible in fullscreen or when controls visible) */}
      <div
        className={`pointer-events-none absolute inset-x-0 top-0 z-20 flex items-start justify-between gap-3 bg-gradient-to-b from-black/80 via-black/35 to-transparent px-4 pt-3 pb-10 transition-opacity duration-200 ${
          showOverlay ? 'opacity-100' : 'opacity-0'
        }`}
      >
        <div className="min-w-0">
          {isFullscreen && (
            <>
              <p className="truncate text-sm font-semibold text-white drop-shadow-xs sm:text-base">
                {title}
              </p>
              {subtitle && (
                <p className="truncate text-xs text-zinc-300 drop-shadow-xs">{subtitle}</p>
              )}
            </>
          )}
        </div>
        {topRightOverlay && (
          <div className="pointer-events-auto flex shrink-0 items-center gap-2">
            {topRightOverlay}
          </div>
        )}
      </div>

      {/* Hold-for-2x Speed Boost Pill */}
      {isSpeedBoosted && (
        <div
          data-testid="cinema-speed-boost-indicator"
          className="pointer-events-none absolute top-4 left-1/2 z-30 flex -translate-x-1/2 items-center gap-1.5 rounded-full bg-zinc-950/85 px-3.5 py-1.5 text-xs font-semibold text-white shadow-lg ring-1 ring-white/15 backdrop-blur-md"
        >
          <FastForward className="h-3.5 w-3.5 text-blue-400" aria-hidden="true" />
          <span className="font-mono tabular-nums">{LONG_PRESS_SPEED}×</span>
          <span>ускорение</span>
        </div>
      )}

      {/* Double-Tap / Double-Click Seek Ripple Overlay (Left or Right Half) */}
      {ripple && (
        <div
          key={ripple.id}
          data-testid={`cinema-seek-ripple-${ripple.side}`}
          aria-live="polite"
          className={`pointer-events-none absolute inset-y-0 z-20 flex w-[42%] items-center justify-center transition-opacity duration-150 ${
            ripple.side === 'left'
              ? 'left-0 rounded-r-full bg-gradient-to-r from-white/18 via-white/10 to-transparent'
              : 'right-0 rounded-l-full bg-gradient-to-l from-white/18 via-white/10 to-transparent'
          }`}
        >
          <div className="flex flex-col items-center gap-1.5 rounded-2xl bg-black/55 px-4 py-3 text-white shadow-lg backdrop-blur-xs">
            {ripple.side === 'left' ? (
              <RotateCcw className="h-6 w-6 text-white" aria-hidden="true" />
            ) : (
              <RotateCw className="h-6 w-6 text-white" aria-hidden="true" />
            )}
            <span className="font-mono text-xs font-bold tracking-tight tabular-nums sm:text-sm">
              {ripple.side === 'left' ? `−${ripple.seconds} сек` : `+${ripple.seconds} сек`}
            </span>
          </div>
        </div>
      )}

      {/* Brief Center Feedback Badge (Play / Pause / Volume / Speed shortcut) */}
      {centerFeedback && !ripple && !isBuffering && (
        <div
          key={centerFeedback.id}
          data-testid="cinema-center-feedback"
          className="pointer-events-none absolute top-1/2 left-1/2 z-25 flex -translate-x-1/2 -translate-y-1/2 flex-col items-center gap-1.5 rounded-2xl bg-black/65 px-4 py-3 text-white shadow-xl backdrop-blur-md"
        >
          {centerFeedback.kind === 'play' && (
            <Play className="ml-0.5 h-6 w-6 fill-current" aria-hidden="true" />
          )}
          {centerFeedback.kind === 'pause' && (
            <Pause className="h-6 w-6 fill-current" aria-hidden="true" />
          )}
          {centerFeedback.kind === 'volume' && (
            <Volume2 className="h-6 w-6" aria-hidden="true" />
          )}
          {centerFeedback.kind === 'speed' && (
            <FastForward className="h-6 w-6 text-blue-400" aria-hidden="true" />
          )}
          <span className="font-mono text-xs font-semibold tabular-nums">
            {centerFeedback.label}
          </span>
        </div>
      )}

      {/* Center Touch / Pause Quick Overlay (big tactile Play + -10s / +10s buttons) */}
      {!isBuffering && !ripple && showOverlay && (
        <div
          className={`pointer-events-none absolute inset-0 z-20 flex items-center justify-center gap-6 transition-opacity duration-200 sm:gap-10 ${
            !isPlaying ? 'opacity-100' : 'opacity-100 sm:opacity-0 sm:group-hover/player:opacity-100'
          }`}
        >
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              seekBy(-DOUBLE_TAP_SEEK_SECONDS, true);
              wakeControls();
            }}
            aria-label="Перемотать назад на 10 секунд"
            data-testid="cinema-center-rewind"
            className="pointer-events-auto inline-flex h-12 w-12 items-center justify-center rounded-full bg-black/55 text-white shadow-lg ring-1 ring-white/15 backdrop-blur-xs transition-transform duration-150 hover:scale-105 hover:bg-black/75 active:scale-95 sm:hidden"
          >
            <RotateCcw className="h-5 w-5" aria-hidden="true" />
          </button>

          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              togglePlay(false);
            }}
            aria-label={isPlaying ? 'Пауза' : 'Воспроизвести'}
            data-testid="cinema-center-play"
            className={`pointer-events-auto inline-flex h-14 w-14 items-center justify-center rounded-full bg-black/65 text-white shadow-2xl ring-1 ring-white/20 backdrop-blur-md transition-transform duration-150 hover:scale-105 hover:bg-[#2563EB] active:scale-95 sm:h-16 sm:w-16 ${
              isPlaying ? 'sm:hidden' : ''
            }`}
          >
            {isPlaying ? (
              <Pause className="h-6 w-6 fill-current sm:h-7 sm:w-7" aria-hidden="true" />
            ) : (
              <Play className="ml-1 h-6 w-6 fill-current sm:h-7 sm:w-7" aria-hidden="true" />
            )}
          </button>

          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              seekBy(DOUBLE_TAP_SEEK_SECONDS, true);
              wakeControls();
            }}
            aria-label="Перемотать вперёд на 10 секунд"
            data-testid="cinema-center-forward"
            className="pointer-events-auto inline-flex h-12 w-12 items-center justify-center rounded-full bg-black/55 text-white shadow-lg ring-1 ring-white/15 backdrop-blur-xs transition-transform duration-150 hover:scale-105 hover:bg-black/75 active:scale-95 sm:hidden"
          >
            <RotateCw className="h-5 w-5" aria-hidden="true" />
          </button>
        </div>
      )}

      {/* Buffering Spinner */}
      {isBuffering && (
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-0 z-25 flex items-center justify-center bg-black/35"
        >
          <div className="flex items-center gap-2.5 rounded-full bg-zinc-950/85 px-4 py-2 text-xs font-medium text-zinc-100 shadow-lg ring-1 ring-white/10 backdrop-blur-md">
            <Loader2 className="h-4 w-4 animate-spin text-[#2563EB]" />
            <span>{bufferingLabel}</span>
          </div>
        </div>
      )}

      {/* Next Episode Floating Action Prompt */}
      {nextEpisodePrompt && (
        <div className="absolute right-4 bottom-20 z-30 flex items-center gap-3 rounded-xl border border-zinc-700/90 bg-zinc-950/92 px-3.5 py-2.5 shadow-xl backdrop-blur-md">
          <div className="min-w-0">
            <p className="text-[11px] font-medium text-zinc-400">Следующая серия</p>
            <p className="max-w-[200px] truncate text-xs font-semibold text-white">
              Серия {nextEpisodePrompt.number}
              {nextEpisodePrompt.title && !/серия/i.test(nextEpisodePrompt.title)
                ? ` · ${nextEpisodePrompt.title}`
                : ''}
            </p>
          </div>
          <button
            type="button"
            onPointerEnter={nextEpisodePrompt.onPrefetch}
            onClick={(e) => {
              e.stopPropagation();
              nextEpisodePrompt.onPlay();
            }}
            className="inline-flex min-h-[34px] shrink-0 items-center gap-1.5 whitespace-nowrap rounded-lg bg-[#2563EB] px-3 py-1.5 text-xs font-semibold text-white transition-colors hover:bg-[#1D4ED8]"
          >
            <SkipForward className="h-3.5 w-3.5" aria-hidden="true" />
            <span>Включить</span>
          </button>
        </div>
      )}

      {/* Settings Popover (Speed, Quality, Frame Fit, Platform Embed Switch) */}
      {settingsOpen && (
        <div
          role="dialog"
          aria-label="Настройки плеера"
          data-testid="cinema-settings-menu"
          onClick={(e) => e.stopPropagation()}
          className="absolute right-3 bottom-16 z-40 w-64 overflow-hidden rounded-xl border border-white/15 bg-zinc-950/95 text-xs text-zinc-100 shadow-2xl backdrop-blur-xl sm:right-4"
        >
          {settingsTab === 'main' && (
            <div className="divide-y divide-white/10 py-1">
              <button
                type="button"
                onClick={() => setSettingsTab('speed')}
                className="flex min-h-[40px] w-full items-center justify-between px-3.5 py-2 text-left transition-colors hover:bg-white/10"
              >
                <span className="font-medium text-zinc-200">Скорость</span>
                <span className="inline-flex items-center gap-1 font-mono text-zinc-400 tabular-nums">
                  {playbackSpeed === 1 ? 'Обычная' : `${playbackSpeed}×`}
                  <ChevronRight className="h-3.5 w-3.5" aria-hidden="true" />
                </span>
              </button>

              {qualities && qualities.length >= 2 && onSelectQuality && (
                <button
                  type="button"
                  onClick={() => setSettingsTab('quality')}
                  className="flex min-h-[40px] w-full items-center justify-between px-3.5 py-2 text-left transition-colors hover:bg-white/10"
                >
                  <span className="font-medium text-zinc-200">Качество</span>
                  <span className="inline-flex items-center gap-1 font-mono text-blue-400 tabular-nums">
                    {activeQuality?.label || qualityLabel || 'Авто'}
                    <ChevronRight className="h-3.5 w-3.5" aria-hidden="true" />
                  </span>
                </button>
              )}

              <button
                type="button"
                onClick={() => setFitMode((m) => (m === 'contain' ? 'cover' : 'contain'))}
                className="flex min-h-[40px] w-full items-center justify-between px-3.5 py-2 text-left transition-colors hover:bg-white/10"
              >
                <span className="font-medium text-zinc-200">Масштаб кадра</span>
                <span className="text-zinc-400">
                  {fitMode === 'cover' ? 'Заполнить' : 'По размеру'}
                </span>
              </button>

              {onRestartFromBeginning && (resumedFromSec >= 5 || currentTime >= 15) && (
                <button
                  type="button"
                  onClick={() => {
                    onRestartFromBeginning();
                    setSettingsOpen(false);
                  }}
                  className="flex min-h-[40px] w-full items-center justify-between px-3.5 py-2 text-left transition-colors hover:bg-white/10"
                >
                  <span className="font-medium text-zinc-200">Смотреть с начала</span>
                  <RotateCcw className="h-3.5 w-3.5 text-zinc-400" aria-hidden="true" />
                </button>
              )}

              {onSwitchToEmbed && (
                <button
                  type="button"
                  data-testid="cinema-switch-embed-btn"
                  onClick={() => {
                    setSettingsOpen(false);
                    onSwitchToEmbed();
                  }}
                  className="flex min-h-[40px] w-full items-center justify-between px-3.5 py-2 text-left transition-colors hover:bg-white/10"
                >
                  <span className="font-medium text-blue-300">
                    {fallbackEmbedLabel || 'Плеер площадки'}
                  </span>
                  <MonitorPlay className="h-3.5 w-3.5 text-blue-400" aria-hidden="true" />
                </button>
              )}
            </div>
          )}

          {settingsTab === 'speed' && (
            <div className="py-1">
              <button
                type="button"
                onClick={() => setSettingsTab('main')}
                className="flex min-h-[38px] w-full items-center gap-1.5 border-b border-white/10 px-3 py-2 text-left font-semibold text-zinc-200 hover:bg-white/10"
              >
                <ChevronLeft className="h-3.5 w-3.5" aria-hidden="true" />
                <span>Скорость воспроизведения</span>
              </button>
              <div className="max-h-56 overflow-y-auto py-1">
                {CINEMA_PLAYBACK_SPEEDS.map((spd) => (
                  <button
                    key={spd}
                    type="button"
                    onClick={() => {
                      onPlaybackSpeedChange(spd);
                      if (videoRef.current) videoRef.current.playbackRate = spd;
                      setSettingsOpen(false);
                      setSettingsTab('main');
                    }}
                    className="flex min-h-[36px] w-full items-center justify-between px-3.5 py-1.5 text-left font-mono tabular-nums transition-colors hover:bg-white/10"
                  >
                    <span className={playbackSpeed === spd ? 'font-semibold text-white' : 'text-zinc-300'}>
                      {spd === 1 ? '1× (Обычная)' : `${spd}×`}
                    </span>
                    {playbackSpeed === spd && (
                      <Check className="h-3.5 w-3.5 text-blue-400" aria-hidden="true" />
                    )}
                  </button>
                ))}
              </div>
            </div>
          )}

          {settingsTab === 'quality' && qualities && onSelectQuality && (
            <div className="py-1">
              <button
                type="button"
                onClick={() => setSettingsTab('main')}
                className="flex min-h-[38px] w-full items-center gap-1.5 border-b border-white/10 px-3 py-2 text-left font-semibold text-zinc-200 hover:bg-white/10"
              >
                <ChevronLeft className="h-3.5 w-3.5" aria-hidden="true" />
                <span>Качество видео</span>
              </button>
              <div className="max-h-56 overflow-y-auto py-1">
                {qualities.map((opt, idx) => {
                  const selected = activeQuality?.id === opt.id;
                  return (
                    <button
                      key={opt.id}
                      type="button"
                      onClick={() => {
                        onSelectQuality(opt.id);
                        setSettingsOpen(false);
                        setSettingsTab('main');
                      }}
                      className="flex min-h-[36px] w-full items-center justify-between px-3.5 py-1.5 text-left font-mono tabular-nums transition-colors hover:bg-white/10"
                    >
                      <span className={selected ? 'font-semibold text-white' : 'text-zinc-300'}>
                        {idx === 0 ? `${opt.label} (макс.)` : opt.label}
                      </span>
                      {selected && (
                        <Check className="h-3.5 w-3.5 text-blue-400" aria-hidden="true" />
                      )}
                    </button>
                  );
                })}
              </div>
            </div>
          )}
        </div>
      )}

      {/* Sleek Bottom Control Bar (over measured dark gradient scrim) */}
      <div
        data-testid="cinema-controls-bar"
        onClick={(e) => e.stopPropagation()}
        onPointerMove={() => wakeControls()}
        className={`absolute inset-x-0 bottom-0 z-30 bg-gradient-to-t from-black/92 via-black/60 to-transparent px-3 pt-10 pb-2.5 transition-opacity duration-200 sm:px-4 sm:pb-3 ${
          showOverlay ? 'pointer-events-auto opacity-100' : 'pointer-events-none opacity-0'
        }`}
      >
        {/* Interactive Timeline Scrubber */}
        <div
          ref={trackRef}
          role="slider"
          tabIndex={0}
          aria-label="Позиция воспроизведения"
          aria-valuemin={0}
          aria-valuemax={Math.round(effectiveDuration)}
          aria-valuenow={Math.round(displayedTime)}
          aria-valuetext={`${formatPlayerTime(displayedTime)} из ${formatPlayerTime(effectiveDuration)}`}
          data-testid="cinema-scrubber"
          onPointerDown={handleScrubPointerDown}
          onPointerMove={handleScrubPointerMove}
          onPointerUp={handleScrubPointerUp}
          onPointerLeave={() => {
            if (!isScrubbing) setHoverScrub(null);
          }}
          onKeyDown={handleScrubKeyDown}
          className="group/scrub relative flex h-6 w-full cursor-pointer touch-none items-center focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-400"
        >
          {/* Floating hover / drag timestamp tooltip */}
          {hoverScrub && effectiveDuration > 0 && (
            <div
              data-testid="cinema-scrub-tooltip"
              style={{
                left: `${Math.max(5, Math.min(95, hoverScrub.ratio * 100))}%`,
              }}
              className="pointer-events-none absolute -top-7 -translate-x-1/2 rounded-md bg-zinc-950/92 px-2 py-0.5 font-mono text-[11px] font-semibold text-white tabular-nums shadow-md ring-1 ring-white/15"
            >
              {formatPlayerTime(hoverScrub.time)}
            </div>
          )}

          {/* Track Rail */}
          <div className="relative h-1 w-full overflow-hidden rounded-full bg-white/25 transition-all duration-150 group-hover/scrub:h-1.5">
            {/* Buffered Track */}
            <div
              className="absolute inset-y-0 left-0 rounded-full bg-white/35"
              style={{ width: `${bufferedPercent}%` }}
            />
            {/* Hover Preview Track */}
            {hoverScrub && (
              <div
                className="absolute inset-y-0 left-0 rounded-full bg-white/25"
                style={{ width: `${hoverScrub.ratio * 100}%` }}
              />
            )}
            {/* Played Progress Track */}
            <div
              className="absolute inset-y-0 left-0 rounded-full bg-[#2563EB]"
              style={{ width: `${playedPercent}%` }}
            />
          </div>

          {/* Scrub Thumb */}
          <div
            style={{ left: `${playedPercent}%` }}
            className={`pointer-events-none absolute top-1/2 h-3.5 w-3.5 -translate-x-1/2 -translate-y-1/2 rounded-full bg-white shadow-md ring-2 ring-[#2563EB] transition-transform duration-150 ${
              isScrubbing
                ? 'scale-125 opacity-100'
                : 'scale-90 opacity-0 group-hover/scrub:scale-100 group-hover/scrub:opacity-100'
            }`}
          />
        </div>

        {/* Bottom Buttons Row */}
        <div className="mt-1 flex items-center justify-between gap-2">
          {/* Left Controls */}
          <div className="flex min-w-0 items-center gap-1 sm:gap-1.5">
            <button
              type="button"
              onClick={() => togglePlay(false)}
              aria-label={isPlaying ? 'Пауза' : 'Воспроизвести'}
              data-testid="cinema-play-btn"
              className="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-lg text-white transition-colors hover:bg-white/15 focus-visible:outline-2 focus-visible:outline-blue-400"
            >
              {isPlaying ? (
                <Pause className="h-4 w-4 fill-current" aria-hidden="true" />
              ) : (
                <Play className="ml-0.5 h-4 w-4 fill-current" aria-hidden="true" />
              )}
            </button>

            <button
              type="button"
              onClick={() => seekBy(-DOUBLE_TAP_SEEK_SECONDS, true)}
              aria-label="Назад на 10 секунд"
              data-testid="cinema-rewind-btn"
              title="Назад 10 сек (← / двойной тап слева)"
              className="hidden h-9 items-center gap-1 rounded-lg px-2 text-xs font-medium text-zinc-200 transition-colors hover:bg-white/15 hover:text-white sm:inline-flex"
            >
              <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
              <span className="font-mono text-[11px] tabular-nums">10</span>
            </button>

            <button
              type="button"
              onClick={() => seekBy(DOUBLE_TAP_SEEK_SECONDS, true)}
              aria-label="Вперёд на 10 секунд"
              data-testid="cinema-forward-btn"
              title="Вперёд 10 сек (→ / двойной тап справа)"
              className="hidden h-9 items-center gap-1 rounded-lg px-2 text-xs font-medium text-zinc-200 transition-colors hover:bg-white/15 hover:text-white sm:inline-flex"
            >
              <span className="font-mono text-[11px] tabular-nums">10</span>
              <RotateCw className="h-3.5 w-3.5" aria-hidden="true" />
            </button>

            {hasPrevEpisode && onPrevEpisode && (
              <button
                type="button"
                onClick={onPrevEpisode}
                aria-label={prevEpisodeLabel || 'Предыдущая серия'}
                title={prevEpisodeLabel || 'Предыдущая серия'}
                className="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-lg text-zinc-200 transition-colors hover:bg-white/15 hover:text-white"
              >
                <ChevronLeft className="h-4 w-4" aria-hidden="true" />
              </button>
            )}

            {hasNextEpisode && onNextEpisode && (
              <button
                type="button"
                onClick={onNextEpisode}
                aria-label={nextEpisodeLabel || 'Следующая серия'}
                title={nextEpisodeLabel || 'Следующая серия'}
                className="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-lg text-zinc-200 transition-colors hover:bg-white/15 hover:text-white"
              >
                <SkipForward className="h-4 w-4" aria-hidden="true" />
              </button>
            )}

            {/* Volume Cluster (Desktop) */}
            <div className="group/vol hidden items-center gap-1.5 md:flex">
              <button
                type="button"
                onClick={toggleMute}
                aria-label={isMuted || volume === 0 ? 'Включить звук' : 'Выключить звук'}
                data-testid="cinema-mute-btn"
                className="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-lg text-zinc-200 transition-colors hover:bg-white/15 hover:text-white"
              >
                {isMuted || volume === 0 ? (
                  <VolumeX className="h-4 w-4" aria-hidden="true" />
                ) : volume < 0.5 ? (
                  <Volume1 className="h-4 w-4" aria-hidden="true" />
                ) : (
                  <Volume2 className="h-4 w-4" aria-hidden="true" />
                )}
              </button>
              <label htmlFor="cinema-volume-slider" className="sr-only">
                Громкость
              </label>
              <input
                id="cinema-volume-slider"
                type="range"
                min={0}
                max={1}
                step={0.05}
                value={isMuted ? 0 : volume}
                onChange={(e) => applyVolume(Number(e.target.value), false)}
                className="h-1 w-16 cursor-pointer accent-white opacity-85 transition-opacity hover:opacity-100"
              />
            </div>

            {/* Timestamp */}
            <div
              data-testid="cinema-time-display"
              className="ml-1 flex shrink-0 items-center gap-1 font-mono text-[11px] font-medium text-zinc-200 tabular-nums sm:text-xs"
            >
              <span>{formatPlayerTime(displayedTime)}</span>
              <span className="text-zinc-500">/</span>
              <span className="text-zinc-400">{formatPlayerTime(effectiveDuration)}</span>
            </div>
          </div>

          {/* Right Controls */}
          <div className="flex shrink-0 items-center gap-1 sm:gap-1.5">
            {playbackSpeed !== 1 && (
              <button
                type="button"
                onClick={() => {
                  setSettingsOpen(true);
                  setSettingsTab('speed');
                }}
                aria-label={`Скорость ${playbackSpeed}×`}
                className="inline-flex h-8 items-center rounded-md bg-white/12 px-2 font-mono text-[11px] font-semibold text-white tabular-nums transition-colors hover:bg-white/20"
              >
                {playbackSpeed}×
              </button>
            )}

            {qualityLabel && (
              <button
                type="button"
                onClick={() => {
                  if (qualities && qualities.length >= 2) {
                    setSettingsOpen(true);
                    setSettingsTab('quality');
                  } else {
                    setSettingsOpen((v) => !v);
                    setSettingsTab('main');
                  }
                }}
                aria-label={`Качество ${qualityLabel}`}
                className="hidden h-8 items-center rounded-md bg-white/10 px-2 font-mono text-[11px] font-semibold text-blue-300 tabular-nums transition-colors hover:bg-white/20 sm:inline-flex"
              >
                {qualityLabel}
              </button>
            )}

            <button
              type="button"
              onClick={() => {
                setSettingsOpen((v) => !v);
                setSettingsTab('main');
              }}
              aria-expanded={settingsOpen}
              aria-label="Настройки плеера"
              data-testid="cinema-settings-btn"
              title="Настройки (скорость, качество, масштаб)"
              className={`inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-lg transition-colors focus-visible:outline-2 focus-visible:outline-blue-400 ${
                settingsOpen
                  ? 'bg-white/20 text-white'
                  : 'text-zinc-200 hover:bg-white/15 hover:text-white'
              }`}
            >
              <Settings className="h-4 w-4" aria-hidden="true" />
            </button>

            {isPipSupported && (
              <button
                type="button"
                onClick={() => void togglePiP()}
                aria-pressed={isPipActive}
                aria-label={isPipActive ? 'Выйти из мини-окна' : 'Картинка в картинке'}
                title="Картинка в картинке"
                className="hidden h-9 w-9 shrink-0 items-center justify-center rounded-lg text-zinc-200 transition-colors hover:bg-white/15 hover:text-white sm:inline-flex"
              >
                <PictureInPicture2 className="h-4 w-4" aria-hidden="true" />
              </button>
            )}

            <button
              type="button"
              onClick={() => void toggleFullscreen()}
              aria-label={isFullscreen ? 'Выйти из полноэкранного режима' : 'На весь экран'}
              data-testid="cinema-fullscreen-btn"
              title={isFullscreen ? 'Выйти из полного экрана (F)' : 'На весь экран (F)'}
              className="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-lg text-zinc-200 transition-colors hover:bg-white/15 hover:text-white focus-visible:outline-2 focus-visible:outline-blue-400"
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
  );
}

interface PlayerErrorBoundaryProps {
  children: ReactNode;
  resetKey?: string | number;
  fallbackEmbedLabel?: string;
  onSwitchToEmbed?: () => void;
  onRetry?: () => void;
}

interface PlayerErrorBoundaryState {
  hasError: boolean;
}

/**
 * Prevents any unexpected player/media runtime error from crashing the surrounding modal or app.
 */
export class PlayerErrorBoundary extends Component<
  PlayerErrorBoundaryProps,
  PlayerErrorBoundaryState
> {
  state: PlayerErrorBoundaryState = { hasError: false };

  static getDerivedStateFromError(): PlayerErrorBoundaryState {
    return { hasError: true };
  }

  componentDidCatch(_error: Error, _info: ErrorInfo): void {
    // Handled gracefully by recovery UI
  }

  componentDidUpdate(prevProps: PlayerErrorBoundaryProps): void {
    if (this.state.hasError && prevProps.resetKey !== this.props.resetKey) {
      this.setState({ hasError: false });
    }
  }

  render(): ReactNode {
    if (!this.state.hasError) {
      return this.props.children;
    }

    return (
      <div
        role="alert"
        data-testid="player-error-boundary"
        className="flex h-full w-full flex-col items-center justify-center gap-3 bg-black px-6 text-center text-zinc-200"
      >
        <p className="text-sm font-semibold text-white">
          Плеер столкнулся со сбоем воспроизведения
        </p>
        <p className="max-w-sm text-xs text-zinc-400">
          Позиция просмотра сохранена — можно перезапустить плеер или открыть встроенный плеер
          площадки.
        </p>
        <div className="flex flex-wrap items-center justify-center gap-2 pt-1">
          <button
            type="button"
            onClick={() => {
              this.setState({ hasError: false });
              this.props.onRetry?.();
            }}
            className="inline-flex min-h-[36px] items-center gap-1.5 rounded-lg bg-[#2563EB] px-4 py-1.5 text-xs font-semibold text-white hover:bg-[#1D4ED8]"
          >
            <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
            <span>Перезапустить плеер</span>
          </button>
          {this.props.onSwitchToEmbed && (
            <button
              type="button"
              onClick={() => {
                this.setState({ hasError: false });
                this.props.onSwitchToEmbed?.();
              }}
              className="inline-flex min-h-[36px] items-center gap-1.5 rounded-lg border border-zinc-700 bg-zinc-900 px-3.5 py-1.5 text-xs font-semibold text-zinc-100 hover:bg-zinc-800"
            >
              <MonitorPlay className="h-3.5 w-3.5 text-blue-400" aria-hidden="true" />
              <span>{this.props.fallbackEmbedLabel || 'Плеер площадки'}</span>
            </button>
          )}
        </div>
      </div>
    );
  }
}

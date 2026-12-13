import {
  Component,
  type ChangeEvent,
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
  ChevronLeft,
  FastForward,
  Loader2,
  Lock,
  Maximize,
  Minimize,
  MonitorPlay,
  Moon,
  Pause,
  PictureInPicture2,
  Play,
  RotateCcw,
  RotateCw,
  Settings,
  SkipForward,
  Subtitles,
  Unlock,
  Volume1,
  Volume2,
  VolumeX,
  X,
} from 'lucide-react';
import type { PreviewQualityOption, PreviewSkipSegments } from '../shared/types';
import {
  advanceTapSeek,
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
import {
  AUTOPLAY_NEXT_COUNTDOWN_SECONDS,
  AUTOPLAY_NEXT_STORAGE_KEY,
  clampPreviewCardPercent,
  computeSleepFadeMultiplier,
  decodeSubtitleBuffer,
  findActiveSubtitleCues,
  findSkipMarkerAtTime,
  formatSleepCountdown,
  getSkipTimelineMarkers,
  parseAutoPlayPreference,
  parseSubtitleText,
  resolveActiveSkipAction,
  resolvePiPMode,
  selectLightweightPreviewSource,
  shouldRestoreFullscreenAfterPiP,
  shouldStartAutoNextCountdown,
  type PiPModeStrategy,
  type SleepTimerPreset,
  type SubtitleCue,
  type SubtitleFontSize,
} from '../shared/playerEnhancements';
import { TimelineThumbnailExtractor } from '../lib/timelineThumbnails';
import { PlayerSettingsPopover, type PlayerSettingsTab } from './PlayerSettingsPopover';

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
  previewMediaUrl?: string;
  previewMediaKind?: 'mp4' | 'hls';
  poster?: string;
  autoPlay?: boolean;
  title: string;
  subtitle?: string;
  mediaArtist?: string;
  durationHint?: number;
  skipSegments?: PreviewSkipSegments;
  isEpisodic?: boolean;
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

interface CenterFeedback {
  id: number;
  kind: 'play' | 'pause' | 'volume' | 'speed' | 'info';
  label: string;
}

interface RippleFeedback {
  id: number;
  side: 'left' | 'right';
  seconds: number;
}

interface WebKitVideoElement extends HTMLVideoElement {
  webkitEnterFullscreen?: () => void;
  webkitSupportsPresentationMode?: (mode: 'inline' | 'fullscreen' | 'picture-in-picture') => boolean;
  webkitSetPresentationMode?: (mode: 'inline' | 'fullscreen' | 'picture-in-picture') => void;
  webkitPresentationMode?: 'inline' | 'fullscreen' | 'picture-in-picture';
  autoPictureInPicture?: boolean;
}

export function CinemaVideoPlayer({
  videoRef,
  fullscreenTargetRef,
  src,
  previewMediaUrl,
  previewMediaKind = 'mp4',
  poster,
  autoPlay = false,
  title,
  subtitle,
  mediaArtist,
  durationHint = 0,
  skipSegments,
  isEpisodic = false,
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
  const subtitleInputRef = useRef<HTMLInputElement | null>(null);
  const thumbnailExtractorRef = useRef<TimelineThumbnailExtractor | null>(null);
  const hideControlsTimerRef = useRef<number | null>(null);
  const lockHintTimerRef = useRef<number | null>(null);
  const singleTapTimerRef = useRef<number | null>(null);
  const longPressTimerRef = useRef<number | null>(null);
  const rippleTimerRef = useRef<number | null>(null);
  const centerFeedbackTimerRef = useRef<number | null>(null);
  const sleepSavedVolumeRef = useRef<number | null>(null);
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
  const [isExpandedFullscreen, setIsExpandedFullscreen] = useState(false);
  const [pipStrategy, setPipStrategy] = useState<PiPModeStrategy>('unsupported');
  const [isPipActive, setIsPipActive] = useState(false);
  const [fitMode, setFitMode] = useState<PlayerFitMode>('contain');

  const isAndroidDevice = useMemo(
    () => typeof navigator !== 'undefined' && /Android/i.test(navigator.userAgent || ''),
    [],
  );
  const wasFullscreenRef = useRef(false);
  const lastUnexpectedFsExitAtRef = useRef(0);
  const lastExplicitExitFsAtRef = useRef(0);
  const isPipActiveRef = useRef(false);
  const wasBackgroundedInPiPRef = useRef(false);
  const shouldRestoreFullscreenOnReturnRef = useRef(false);
  const pendingNativeFsUpgradeRef = useRef(false);
  const effectiveFullscreen = isFullscreen || isExpandedFullscreen;

  const [controlsVisible, setControlsVisible] = useState(true);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsTab, setSettingsTab] = useState<PlayerSettingsTab>('main');
  const [isScrubbing, setIsScrubbing] = useState(false);
  const [scrubTime, setScrubTime] = useState<number | null>(null);
  const [hoverScrub, setHoverScrub] = useState<{ ratio: number; time: number } | null>(null);
  const [scrubPreviewFrame, setScrubPreviewFrame] = useState<{
    bucketIndex: number;
    dataUrl: string | null;
    isApproximate: boolean;
  } | null>(null);
  const [trackWidthPx, setTrackWidthPx] = useState(0);
  const [isSpeedBoosted, setIsSpeedBoosted] = useState(false);
  const [ripple, setRipple] = useState<RippleFeedback | null>(null);
  const [centerFeedback, setCenterFeedback] = useState<CenterFeedback | null>(null);

  // Screen lock state
  const [isLocked, setIsLocked] = useState(false);
  const [lockButtonVisible, setLockButtonVisible] = useState(false);

  // Skip opening dismissal (for non-exact +85s quick button)
  const [quickSkipDismissed, setQuickSkipDismissed] = useState(false);

  // Sleep timer state
  const [sleepPreset, setSleepPreset] = useState<SleepTimerPreset>('off');
  const [sleepRemainingSec, setSleepRemainingSec] = useState<number | null>(null);
  const [sleepTriggeredBanner, setSleepTriggeredBanner] = useState(false);

  // Auto-play next episode with 5-second countdown
  const [autoPlayNext, setAutoPlayNext] = useState<boolean>(() => {
    try {
      return parseAutoPlayPreference(window.localStorage.getItem(AUTOPLAY_NEXT_STORAGE_KEY));
    } catch {
      return true;
    }
  });
  const [autoNextCountdownSec, setAutoNextCountdownSec] = useState<number | null>(null);
  const autoNextActionRef = useRef<(() => void) | undefined>(undefined);
  autoNextActionRef.current = nextEpisodePrompt?.onPlay ?? onNextEpisode;

  // External subtitles state (.srt / .vtt)
  const [subtitleCues, setSubtitleCues] = useState<SubtitleCue[]>([]);
  const [subtitleFileName, setSubtitleFileName] = useState<string | null>(null);
  const [subtitlesEnabled, setSubtitlesEnabled] = useState(true);
  const [subtitleOffsetSec, setSubtitleOffsetSec] = useState(0);
  const [subtitleFontSize, setSubtitleFontSize] = useState<SubtitleFontSize>('md');
  const [subtitleError, setSubtitleError] = useState<string | null>(null);

  const isPipSupported = pipStrategy !== 'unsupported';

  useEffect(() => {
    if (durationHint > 0 && duration === 0) {
      setDuration(durationHint);
    }
  }, [durationHint, duration]);

  // Reset transient playback UI whenever source changes so stale state never leaks
  const sourceIdentity = previewMediaUrl || src || '';
  useEffect(() => {
    setBufferedPercent(0);
    setIsScrubbing(false);
    setScrubTime(null);
    setHoverScrub(null);
    setScrubPreviewFrame(null);
    setIsSpeedBoosted(false);
    setRipple(null);
    setSettingsOpen(false);
    setSettingsTab('main');
    setQuickSkipDismissed(false);
    setSleepTriggeredBanner(false);
    setAutoNextCountdownSec(null);
  }, [sourceIdentity]);

  // Configure iOS/Android PiP attributes & detect best cross-platform PiP capability
  useEffect(() => {
    const el = videoRef.current as WebKitVideoElement | null;
    if (el) {
      el.disablePictureInPicture = false;
      el.setAttribute('playsinline', '');
      el.setAttribute('webkit-playsinline', 'true');
      el.setAttribute('x-webkit-airplay', 'allow');
      el.setAttribute('autopictureinpicture', '');
      try {
        el.autoPictureInPicture = true;
      } catch {
        // Ignore read-only autoPictureInPicture in older browsers
      }
    }

    const ua = typeof navigator !== 'undefined' ? navigator.userAgent || '' : '';
    const isIOS =
      /iPad|iPhone|iPod/i.test(ua) ||
      (typeof navigator !== 'undefined' &&
        navigator.platform === 'MacIntel' &&
        navigator.maxTouchPoints > 1);

    const hasStandardPiP = Boolean(
      typeof document !== 'undefined' &&
        'pictureInPictureEnabled' in document &&
        document.pictureInPictureEnabled &&
        typeof el?.requestPictureInPicture === 'function',
    );
    const hasWebkitPiP = Boolean(
      typeof el?.webkitSupportsPresentationMode === 'function' &&
        el.webkitSupportsPresentationMode('picture-in-picture') &&
        typeof el?.webkitSetPresentationMode === 'function',
    );
    const hasWebkitFullscreen = Boolean(typeof el?.webkitEnterFullscreen === 'function');

    setPipStrategy(
      resolvePiPMode({
        hasStandardPiP,
        hasWebkitPiP,
        hasWebkitFullscreen,
        isIOS,
      }),
    );

    if (!el) return;
    const onEnterPiP = () => {
      setIsPipActive(true);
      isPipActiveRef.current = true;
      if (document.visibilityState === 'hidden') {
        wasBackgroundedInPiPRef.current = true;
      }
      const now = Date.now();
      if (
        shouldRestoreFullscreenAfterPiP({
          isFullscreenNow: wasFullscreenRef.current,
          lastUnexpectedFullscreenExitAt: lastUnexpectedFsExitAtRef.current,
          lastExplicitExitFullscreenAt: lastExplicitExitFsAtRef.current,
          nowMs: now,
          wasBackgroundedInPiP: wasBackgroundedInPiPRef.current,
          isAndroid: isAndroidDevice,
        })
      ) {
        shouldRestoreFullscreenOnReturnRef.current = true;
      }
    };
    const onLeavePiP = () => {
      setIsPipActive(false);
      isPipActiveRef.current = false;
      const now = Date.now();
      const wantsRestore =
        shouldRestoreFullscreenOnReturnRef.current ||
        shouldRestoreFullscreenAfterPiP({
          isFullscreenNow: wasFullscreenRef.current,
          lastUnexpectedFullscreenExitAt: lastUnexpectedFsExitAtRef.current,
          lastExplicitExitFullscreenAt: lastExplicitExitFsAtRef.current,
          nowMs: now,
          wasBackgroundedInPiP: wasBackgroundedInPiPRef.current,
          isAndroid: isAndroidDevice,
        });

      if (wantsRestore) {
        if (document.visibilityState === 'visible') {
          shouldRestoreFullscreenOnReturnRef.current = false;
          wasBackgroundedInPiPRef.current = false;
          void restoreFullscreenRef.current();
        } else {
          // Tab is still transitioning to foreground; visibilitychange will restore immediately
          shouldRestoreFullscreenOnReturnRef.current = true;
        }
      } else {
        wasBackgroundedInPiPRef.current = false;
      }
    };
    const onWebkitModeChange = () => {
      const active = el.webkitPresentationMode === 'picture-in-picture';
      setIsPipActive(active);
      isPipActiveRef.current = active;
    };
    el.addEventListener('enterpictureinpicture', onEnterPiP);
    el.addEventListener('leavepictureinpicture', onLeavePiP);
    el.addEventListener('webkitpresentationmodechanged', onWebkitModeChange);
    return () => {
      el.removeEventListener('enterpictureinpicture', onEnterPiP);
      el.removeEventListener('leavepictureinpicture', onLeavePiP);
      el.removeEventListener('webkitpresentationmodechanged', onWebkitModeChange);
    };
  }, [videoRef, sourceIdentity, isAndroidDevice]);

  // Lightweight timeline frame thumbnail extractor (lazy-initialized only when scrubbing!)
  const previewSource = useMemo(
    () => selectLightweightPreviewSource(qualities, previewMediaUrl || src, previewMediaKind),
    [qualities, previewMediaUrl, src, previewMediaKind],
  );

  useEffect(() => {
    thumbnailExtractorRef.current?.destroy();
    thumbnailExtractorRef.current = null;
    setScrubPreviewFrame(null);

    if (!previewSource) return;
    const extractor = new TimelineThumbnailExtractor(previewSource.url, previewSource.kind);
    thumbnailExtractorRef.current = extractor;

    const unsubscribe = extractor.subscribe((bucketIndex, dataUrl) => {
      setScrubPreviewFrame((prev) => {
        if (!prev || prev.bucketIndex === bucketIndex || prev.isApproximate) {
          return { bucketIndex, dataUrl, isApproximate: false };
        }
        return prev;
      });
    });

    return () => {
      unsubscribe();
      extractor.destroy();
      if (thumbnailExtractorRef.current === extractor) {
        thumbnailExtractorRef.current = null;
      }
    };
  }, [previewSource]);

  // Sync fullscreen state across standard & WebKit browsers + track background/PiP transitions
  useEffect(() => {
    const syncFs = () => {
      const doc = document as Document & { webkitFullscreenElement?: Element | null };
      const nowFs = Boolean(document.fullscreenElement || doc.webkitFullscreenElement);
      if (wasFullscreenRef.current && !nowFs) {
        const now = Date.now();
        if (now - lastExplicitExitFsAtRef.current >= 1500) {
          lastUnexpectedFsExitAtRef.current = now;
        }
      }
      if (nowFs) {
        setIsExpandedFullscreen(false);
        pendingNativeFsUpgradeRef.current = false;
      }
      wasFullscreenRef.current = nowFs;
      setIsFullscreen(nowFs);
    };
    const onVisibilityChange = () => {
      const now = Date.now();
      if (document.visibilityState === 'hidden') {
        if (isPipActiveRef.current || Boolean(document.pictureInPictureElement)) {
          wasBackgroundedInPiPRef.current = true;
        }
        if (
          shouldRestoreFullscreenAfterPiP({
            isFullscreenNow: wasFullscreenRef.current || isExpandedFullscreen,
            lastUnexpectedFullscreenExitAt: lastUnexpectedFsExitAtRef.current,
            lastExplicitExitFullscreenAt: lastExplicitExitFsAtRef.current,
            nowMs: now,
            wasBackgroundedInPiP: wasBackgroundedInPiPRef.current,
            isAndroid: isAndroidDevice,
          })
        ) {
          shouldRestoreFullscreenOnReturnRef.current = true;
        }
      } else if (document.visibilityState === 'visible') {
        const stillInPiP = Boolean(document.pictureInPictureElement) || isPipActiveRef.current;
        if (shouldRestoreFullscreenOnReturnRef.current && !stillInPiP) {
          shouldRestoreFullscreenOnReturnRef.current = false;
          wasBackgroundedInPiPRef.current = false;
          void restoreFullscreenRef.current();
        }
      }
    };
    document.addEventListener('fullscreenchange', syncFs);
    document.addEventListener('webkitfullscreenchange', syncFs);
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      document.removeEventListener('fullscreenchange', syncFs);
      document.removeEventListener('webkitfullscreenchange', syncFs);
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, [isAndroidDevice, isExpandedFullscreen]);

  // Cleanup timers on unmount & clear speed boost if window loses focus mid-press
  useEffect(() => {
    const onBlur = () => {
      if (longPressTimerRef.current) {
        window.clearTimeout(longPressTimerRef.current);
        longPressTimerRef.current = null;
      }
      const info = pointerDownInfoRef.current;
      if (info?.boosted) {
        info.boosted = false;
        setIsSpeedBoosted(false);
        if (videoRef.current) {
          try {
            videoRef.current.playbackRate = info.savedSpeed;
          } catch {
            // Ignore playbackRate errors on detached/unready media
          }
        }
      }
    };
    window.addEventListener('blur', onBlur);
    return () => {
      window.removeEventListener('blur', onBlur);
      if (hideControlsTimerRef.current) window.clearTimeout(hideControlsTimerRef.current);
      if (lockHintTimerRef.current) window.clearTimeout(lockHintTimerRef.current);
      if (singleTapTimerRef.current) window.clearTimeout(singleTapTimerRef.current);
      if (longPressTimerRef.current) window.clearTimeout(longPressTimerRef.current);
      if (rippleTimerRef.current) window.clearTimeout(rippleTimerRef.current);
      if (centerFeedbackTimerRef.current) window.clearTimeout(centerFeedbackTimerRef.current);
    };
  }, [videoRef]);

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

  const requestFullscreenWithFallback = useCallback(
    async (allowExpandedFallback: boolean) => {
      const target = fullscreenTargetRef?.current || internalStageRef.current;
      const videoEl = videoRef.current as
        | (HTMLVideoElement & { webkitEnterFullscreen?: () => void })
        | null;
      if (!target) return;

      const doc = document as Document & { webkitFullscreenElement?: Element | null };
      if (document.fullscreenElement || doc.webkitFullscreenElement) {
        setIsExpandedFullscreen(false);
        pendingNativeFsUpgradeRef.current = false;
        return;
      }

      if (typeof target.requestFullscreen === 'function') {
        try {
          await target.requestFullscreen({ navigationUI: 'hide' });
          setIsExpandedFullscreen(false);
          pendingNativeFsUpgradeRef.current = false;
          return;
        } catch {
          try {
            await target.requestFullscreen();
            setIsExpandedFullscreen(false);
            pendingNativeFsUpgradeRef.current = false;
            return;
          } catch {
            // Android Chrome often blocks requestFullscreen() when returning from OS PiP
            // without an in-page user gesture; fall back immediately to edge-to-edge viewport
            // fullscreen and silently promote to native fullscreen on the very first tap.
            if (allowExpandedFallback) {
              setIsExpandedFullscreen(true);
              pendingNativeFsUpgradeRef.current = true;
              return;
            }
          }
        }
      }

      if (allowExpandedFallback) {
        setIsExpandedFullscreen(true);
        pendingNativeFsUpgradeRef.current = true;
        return;
      }

      if (typeof videoEl?.webkitEnterFullscreen === 'function') {
        try {
          videoEl.webkitEnterFullscreen();
        } catch {
          // Ignore iOS Safari fullscreen restrictions
        }
      }
    },
    [fullscreenTargetRef, videoRef],
  );

  const restoreFullscreenRef = useRef<() => Promise<void>>(async () => {});
  useEffect(() => {
    restoreFullscreenRef.current = () => requestFullscreenWithFallback(true);
  }, [requestFullscreenWithFallback]);

  const promoteExpandedFullscreenToNative = useCallback(() => {
    if (!pendingNativeFsUpgradeRef.current || !isExpandedFullscreen || isFullscreen) return;
    pendingNativeFsUpgradeRef.current = false;
    const target = fullscreenTargetRef?.current || internalStageRef.current;
    if (target && typeof target.requestFullscreen === 'function') {
      void target
        .requestFullscreen({ navigationUI: 'hide' })
        .then(() => {
          setIsExpandedFullscreen(false);
        })
        .catch(() => {
          void target
            .requestFullscreen()
            .then(() => setIsExpandedFullscreen(false))
            .catch(() => {
              // Stay cleanly in edge-to-edge expanded fullscreen if OS declines
            });
        });
    }
  }, [fullscreenTargetRef, isExpandedFullscreen, isFullscreen]);

  const toggleFullscreen = useCallback(async () => {
    const doc = document as Document & {
      webkitFullscreenElement?: Element | null;
      webkitExitFullscreen?: () => Promise<void> | void;
    };
    const isNativeFs = Boolean(document.fullscreenElement || doc.webkitFullscreenElement);

    if (isNativeFs || isExpandedFullscreen) {
      lastExplicitExitFsAtRef.current = Date.now();
      shouldRestoreFullscreenOnReturnRef.current = false;
      pendingNativeFsUpgradeRef.current = false;
      setIsExpandedFullscreen(false);
      if (document.fullscreenElement && typeof document.exitFullscreen === 'function') {
        await document.exitFullscreen().catch(() => {});
      } else if (doc.webkitFullscreenElement && typeof doc.webkitExitFullscreen === 'function') {
        await Promise.resolve(doc.webkitExitFullscreen()).catch(() => {});
      }
      return;
    }

    await requestFullscreenWithFallback(false);
  }, [isExpandedFullscreen, requestFullscreenWithFallback]);

  const enterPiP = useCallback(async () => {
    const el = videoRef.current as WebKitVideoElement | null;
    if (!el) return;
    try {
      if (pipStrategy === 'webkit_pip' && typeof el.webkitSetPresentationMode === 'function') {
        el.webkitSetPresentationMode('picture-in-picture');
        setIsPipActive(true);
        return;
      }
      if (pipStrategy === 'standard' && typeof el.requestPictureInPicture === 'function') {
        if (!document.pictureInPictureElement) {
          await el.requestPictureInPicture();
          setIsPipActive(true);
        }
        return;
      }
      if (pipStrategy === 'webkit_fullscreen_pip' && typeof el.webkitEnterFullscreen === 'function') {
        el.webkitEnterFullscreen();
        flashCenterFeedback('info', 'Сверните браузер — откроется мини-окно');
      }
    } catch {
      // Browser declined PiP (e.g. missing user gesture or unsupported codec)
    }
  }, [videoRef, pipStrategy, flashCenterFeedback]);

  const togglePiP = useCallback(async () => {
    const el = videoRef.current as WebKitVideoElement | null;
    if (!el) return;
    try {
      if (pipStrategy === 'webkit_pip' && typeof el.webkitSetPresentationMode === 'function') {
        if (el.webkitPresentationMode === 'picture-in-picture') {
          el.webkitSetPresentationMode('inline');
          setIsPipActive(false);
        } else {
          el.webkitSetPresentationMode('picture-in-picture');
          setIsPipActive(true);
        }
        return;
      }
      if (document.pictureInPictureElement) {
        await document.exitPictureInPicture();
        setIsPipActive(false);
        return;
      }
      await enterPiP();
    } catch {
      // Browser declined PiP
    }
  }, [videoRef, pipStrategy, enterPiP]);

  // Media Session API: lock-screen controls (iOS & Android) + Auto-PiP on browser minimize (Chrome Android/Desktop)
  useEffect(() => {
    if (typeof navigator === 'undefined' || !('mediaSession' in navigator)) return;
    const ms = navigator.mediaSession;
    try {
      if (typeof MediaMetadata !== 'undefined') {
        ms.metadata = new MediaMetadata({
          title: title || 'Кадр',
          artist: mediaArtist || subtitle || 'Кадр',
          album: 'Кадр · Просмотр без рекламы',
          artwork: poster
            ? [
                { src: poster, sizes: '512x512', type: 'image/jpeg' },
                { src: poster, sizes: '256x256', type: 'image/jpeg' },
              ]
            : undefined,
        });
      }
    } catch {
      // Ignore unsupported MediaMetadata in partial implementations
    }

    const safeSetHandler = (
      action: MediaSessionAction,
      handler: MediaSessionActionHandler | null,
    ) => {
      try {
        ms.setActionHandler(action, handler);
      } catch {
        // Some browsers don't support every MediaSession action
      }
    };

    safeSetHandler('play', () => {
      const el = videoRef.current;
      if (el) void el.play().catch(() => {});
    });
    safeSetHandler('pause', () => {
      videoRef.current?.pause();
    });
    safeSetHandler('seekbackward', (details) => {
      seekBy(-(details?.seekOffset || DOUBLE_TAP_SEEK_SECONDS), false);
    });
    safeSetHandler('seekforward', (details) => {
      seekBy(details?.seekOffset || DOUBLE_TAP_SEEK_SECONDS, false);
    });
    safeSetHandler('seekto', (details) => {
      if (typeof details?.seekTime === 'number' && Number.isFinite(details.seekTime)) {
        seekTo(details.seekTime);
      }
    });
    safeSetHandler('previoustrack', hasPrevEpisode && onPrevEpisode ? () => onPrevEpisode() : null);
    safeSetHandler('nexttrack', hasNextEpisode && onNextEpisode ? () => onNextEpisode() : null);
    // Chrome Android & Desktop Auto-PiP when user switches tabs or minimizes browser
    safeSetHandler('enterpictureinpicture' as MediaSessionAction, () => {
      void enterPiP();
    });

    return () => {
      const actions: MediaSessionAction[] = [
        'play',
        'pause',
        'seekbackward',
        'seekforward',
        'seekto',
        'previoustrack',
        'nexttrack',
        'enterpictureinpicture' as MediaSessionAction,
      ];
      for (const action of actions) {
        safeSetHandler(action, null);
      }
    };
  }, [
    title,
    subtitle,
    mediaArtist,
    poster,
    videoRef,
    seekBy,
    seekTo,
    hasPrevEpisode,
    hasNextEpisode,
    onPrevEpisode,
    onNextEpisode,
    enterPiP,
  ]);

  // Keep Media Session playback state & position synced for lock screen scrubber
  useEffect(() => {
    if (typeof navigator === 'undefined' || !('mediaSession' in navigator)) return;
    const ms = navigator.mediaSession;
    try {
      ms.playbackState = isPlaying ? 'playing' : 'paused';
      if (typeof ms.setPositionState === 'function' && effectiveDuration > 0) {
        ms.setPositionState({
          duration: effectiveDuration,
          playbackRate: playbackSpeed || 1,
          position: Math.max(0, Math.min(effectiveDuration, currentTime)),
        });
      }
    } catch {
      // Ignore InvalidStateError on live or transitioning streams
    }
  }, [isPlaying, effectiveDuration, playbackSpeed, currentTime]);

  // Sleep Timer countdown & 3-second gentle volume fade-out
  const handleSelectSleepPreset = useCallback(
    (preset: SleepTimerPreset) => {
      setSleepTriggeredBanner(false);
      if (sleepSavedVolumeRef.current !== null && videoRef.current) {
        try {
          videoRef.current.volume = sleepSavedVolumeRef.current;
        } catch {
          // Ignore locked mobile volume
        }
        sleepSavedVolumeRef.current = null;
      }
      setSleepPreset(preset);
      if (preset === 'off' || preset === 'end_of_video') {
        setSleepRemainingSec(null);
      } else {
        const minutes = Number(preset);
        setSleepRemainingSec(Number.isFinite(minutes) ? minutes * 60 : null);
      }
    },
    [videoRef],
  );

  useEffect(() => {
    if (sleepPreset === 'off' || sleepPreset === 'end_of_video' || sleepRemainingSec === null) {
      return;
    }
    const interval = window.setInterval(() => {
      setSleepRemainingSec((prev) => {
        if (prev === null) return null;
        const next = Math.max(0, prev - 1);
        const el = videoRef.current;
        if (el && next <= 3 && next > 0) {
          if (sleepSavedVolumeRef.current === null) {
            sleepSavedVolumeRef.current = el.volume;
          }
          try {
            el.volume = (sleepSavedVolumeRef.current ?? 1) * computeSleepFadeMultiplier(next);
          } catch {
            // Ignore locked mobile volume
          }
        }
        if (next === 0) {
          if (el) {
            el.pause();
            if (sleepSavedVolumeRef.current !== null) {
              try {
                el.volume = sleepSavedVolumeRef.current;
              } catch {
                // Ignore locked mobile volume
              }
              sleepSavedVolumeRef.current = null;
            }
          }
          setSleepPreset('off');
          setSleepTriggeredBanner(true);
          return null;
        }
        return next;
      });
    }, 1000);
    return () => window.clearInterval(interval);
  }, [sleepPreset, sleepRemainingSec, videoRef]);

  // External .srt / .vtt subtitle file handler
  const handleSubtitleFileChange = useCallback(async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    try {
      const buffer = await file.arrayBuffer();
      const text = decodeSubtitleBuffer(buffer);
      const parsed = parseSubtitleText(text);
      if (parsed.length === 0) {
        setSubtitleError('Не удалось распознать реплики — нужен файл .srt или .vtt');
        return;
      }
      setSubtitleCues(parsed);
      setSubtitleFileName(file.name);
      setSubtitlesEnabled(true);
      setSubtitleOffsetSec(0);
      setSubtitleError(null);
      flashCenterFeedback('info', `Субтитры: ${parsed.length}`);
    } catch {
      setSubtitleError('Не удалось прочитать файл субтитров');
    }
  }, [flashCenterFeedback]);

  // Screen lock helpers
  const revealUnlockBriefly = useCallback(() => {
    setLockButtonVisible(true);
    if (lockHintTimerRef.current) {
      window.clearTimeout(lockHintTimerRef.current);
    }
    lockHintTimerRef.current = window.setTimeout(() => {
      setLockButtonVisible(false);
    }, 3200);
  }, []);

  const toggleScreenLock = useCallback(() => {
    setIsLocked((prev) => {
      const next = !prev;
      if (next) {
        setSettingsOpen(false);
        setControlsVisible(false);
        revealUnlockBriefly();
      } else {
        if (lockHintTimerRef.current) {
          window.clearTimeout(lockHintTimerRef.current);
          lockHintTimerRef.current = null;
        }
        setLockButtonVisible(false);
        wakeControls();
      }
      return next;
    });
  }, [revealUnlockBriefly, wakeControls]);

  const toggleAutoPlayNext = useCallback(() => {
    setAutoPlayNext((prev) => {
      const next = !prev;
      try {
        window.localStorage.setItem(AUTOPLAY_NEXT_STORAGE_KEY, next ? '1' : '0');
      } catch {
        // Ignore storage restrictions
      }
      if (!next) {
        setAutoNextCountdownSec(null);
      }
      return next;
    });
  }, []);

  // Auto-next 5-second countdown ticker
  useEffect(() => {
    if (autoNextCountdownSec === null) return;
    if (autoNextCountdownSec <= 0) {
      setAutoNextCountdownSec(null);
      autoNextActionRef.current?.();
      return;
    }
    const timer = window.setTimeout(() => {
      setAutoNextCountdownSec((prev) => (prev === null ? null : prev - 1));
    }, 1000);
    return () => window.clearTimeout(timer);
  }, [autoNextCountdownSec]);

  // Global keyboard shortcuts while player is mounted
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (isLocked) return;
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
          if (videoRef.current) {
            try {
              videoRef.current.playbackRate = nextSpeed;
            } catch {
              // Ignore unsupported playbackRate on unready media
            }
          }
          flashCenterFeedback('speed', `${nextSpeed}×`);
          wakeControls();
          break;
        }
      }
    };
    const onEscapeExpanded = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && isExpandedFullscreen) {
        e.stopPropagation();
        lastExplicitExitFsAtRef.current = Date.now();
        shouldRestoreFullscreenOnReturnRef.current = false;
        pendingNativeFsUpgradeRef.current = false;
        setIsExpandedFullscreen(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('keydown', onEscapeExpanded, true);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('keydown', onEscapeExpanded, true);
    };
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
    isLocked,
    isExpandedFullscreen,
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
        try {
          videoRef.current.playbackRate = info.savedSpeed;
        } catch {
          // Ignore playbackRate errors on unready media
        }
      }
    }
  }, [videoRef]);

  const handleStagePointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (isLocked) {
      revealUnlockBriefly();
      return;
    }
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
        try {
          el.playbackRate = LONG_PRESS_SPEED;
        } catch {
          // Ignore unsupported playbackRate
        }
      }, LONG_PRESS_BOOST_MS);
    }
  };

  const handleStagePointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (isLocked) return;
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
    if (isLocked) return;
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
      if (!track) return { ratio: 0, timeSeconds: 0, trackWidth: 0 };
      const rect = track.getBoundingClientRect();
      const pos = computeScrubPosition(clientX, rect.left, rect.width, effectiveDuration);
      return { ...pos, trackWidth: rect.width };
    },
    [effectiveDuration],
  );

  const requestScrubPreviewFrame = useCallback(
    (timeSeconds: number) => {
      if (effectiveDuration <= 0) return;
      const extractor = thumbnailExtractorRef.current;
      if (!extractor) return;
      const result = extractor.requestFrame(timeSeconds, effectiveDuration);
      setScrubPreviewFrame(result);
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
    const { ratio, timeSeconds, trackWidth } = resolveScrubFromClientX(e.clientX);
    if (trackWidth > 0) setTrackWidthPx(trackWidth);
    setIsScrubbing(true);
    setScrubTime(timeSeconds);
    setHoverScrub({ ratio, time: timeSeconds });
    requestScrubPreviewFrame(timeSeconds);
    setControlsVisible(true);
  };

  const handleScrubPointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    e.stopPropagation();
    const { ratio, timeSeconds, trackWidth } = resolveScrubFromClientX(e.clientX);
    if (trackWidth > 0) setTrackWidthPx(trackWidth);
    setHoverScrub({ ratio, time: timeSeconds });
    requestScrubPreviewFrame(timeSeconds);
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
    if (e.pointerType === 'touch') {
      setHoverScrub(null);
    }
    thumbnailExtractorRef.current?.cancelPending();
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

  const activeSkipAction = useMemo(
    () =>
      resolveActiveSkipAction({
        currentTimeSec: currentTime,
        durationSec: effectiveDuration,
        skipSegments,
        isEpisodic: isEpisodic || hasPrevEpisode || hasNextEpisode,
        quickSkipDismissed,
      }),
    [currentTime, effectiveDuration, skipSegments, isEpisodic, hasPrevEpisode, hasNextEpisode, quickSkipDismissed],
  );

  const skipMarkers = useMemo(
    () => getSkipTimelineMarkers(skipSegments, effectiveDuration),
    [skipSegments, effectiveDuration],
  );

  const hoverSkipMarker = useMemo(
    () => (hoverScrub ? findSkipMarkerAtTime(skipMarkers, hoverScrub.time) : null),
    [skipMarkers, hoverScrub],
  );

  const activeSubtitleCues = useMemo(
    () =>
      subtitlesEnabled && subtitleCues.length > 0
        ? findActiveSubtitleCues(subtitleCues, currentTime, subtitleOffsetSec)
        : [],
    [subtitlesEnabled, subtitleCues, currentTime, subtitleOffsetSec],
  );

  const showOverlay = !isLocked && (controlsVisible || !isPlaying || settingsOpen || isScrubbing);
  const sleepActive = sleepPreset !== 'off';

  return (
    <div
      ref={internalStageRef}
      data-testid="cinema-video-player"
      data-controls-visible={showOverlay ? 'true' : 'false'}
      data-playing={isPlaying ? 'true' : 'false'}
      data-fit-mode={fitMode}
      data-locked={isLocked ? 'true' : 'false'}
      data-fullscreen={effectiveFullscreen ? 'true' : 'false'}
      data-expanded-fullscreen={isExpandedFullscreen ? 'true' : 'false'}
      onPointerDownCapture={promoteExpandedFullscreenToNative}
      onMouseLeave={() => {
        setHoverScrub(null);
        thumbnailExtractorRef.current?.cancelPending();
        if (isPlaying && !settingsOpen && !isScrubbing) {
          setControlsVisible(false);
        }
      }}
      className={`group/player flex select-none items-center justify-center overflow-hidden bg-black ${
        isExpandedFullscreen && !isFullscreen
          ? 'fixed inset-0 z-[120] h-[100dvh] w-[100dvw]'
          : 'relative h-full w-full'
      } ${!showOverlay && isPlaying && !isLocked ? 'cursor-none' : 'cursor-default'}`}
    >
      {/* Hidden subtitle file input (.srt / .vtt) */}
      <input
        ref={subtitleInputRef}
        type="file"
        accept=".srt,.vtt,text/vtt,application/x-subrip"
        data-testid="cinema-subtitle-file-input"
        onChange={handleSubtitleFileChange}
        className="sr-only"
      />

      {/* Underlying HTML5 Video Element (configured for cross-platform iPhone & Android PiP) */}
      <video
        ref={videoRef}
        src={src}
        autoPlay={autoPlay}
        playsInline
        disablePictureInPicture={false}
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
          setAutoNextCountdownSec(null);
          onVideoPlay?.(e.currentTarget);
        }}
        onPause={(e) => {
          setIsPlaying(false);
          setControlsVisible(true);
          onVideoPause?.(e.currentTarget);
        }}
        onSeeked={(e) => {
          setCurrentTime(e.currentTarget.currentTime);
          if (
            Number.isFinite(e.currentTarget.duration) &&
            e.currentTarget.duration > 5 &&
            e.currentTarget.currentTime < e.currentTarget.duration - 2
          ) {
            setAutoNextCountdownSec(null);
          }
          updateBuffered();
          onVideoSeeked?.(e.currentTarget);
        }}
        onEnded={(e) => {
          setIsPlaying(false);
          setControlsVisible(true);
          if (sleepPreset === 'end_of_video') {
            setSleepPreset('off');
            setSleepRemainingSec(null);
            setSleepTriggeredBanner(true);
            setAutoNextCountdownSec(null);
          } else if (
            shouldStartAutoNextCountdown({
              hasNextEpisode: Boolean(hasNextEpisode && (nextEpisodePrompt?.onPlay || onNextEpisode)),
              autoPlayNext,
              sleepPreset,
            })
          ) {
            nextEpisodePrompt?.onPrefetch?.();
            setAutoNextCountdownSec(AUTOPLAY_NEXT_COUNTDOWN_SECONDS);
          }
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
        onPointerLeave={clearLongPress}
        className="absolute inset-0 z-10 touch-manipulation"
      />

      {/* Top Gradient Scrim (visible in fullscreen or when controls/sleep indicator visible) */}
      <div
        className={`pointer-events-none absolute inset-x-0 top-0 z-20 flex items-start justify-between gap-3 bg-gradient-to-b from-black/80 via-black/35 to-transparent px-4 pt-3 pb-10 transition-opacity duration-200 ${
          showOverlay || sleepActive ? 'opacity-100' : 'opacity-0'
        }`}
      >
        <div className="flex min-w-0 items-center gap-2.5">
          {effectiveFullscreen && showOverlay && (
            <div className="min-w-0">
              <p className="truncate text-sm font-semibold text-white drop-shadow-xs sm:text-base">
                {title}
              </p>
              {subtitle && (
                <p className="truncate text-xs text-zinc-300 drop-shadow-xs">{subtitle}</p>
              )}
            </div>
          )}
          {sleepActive && (
            <button
              type="button"
              data-testid="cinema-sleep-badge"
              onClick={(e) => {
                e.stopPropagation();
                if (isLocked) return;
                setSettingsOpen(true);
                setSettingsTab('sleep');
              }}
              title="Настройки таймера сна"
              className="pointer-events-auto inline-flex items-center gap-1.5 rounded-full bg-zinc-950/80 px-2.5 py-1 font-mono text-[11px] font-semibold text-blue-300 tabular-nums shadow-md ring-1 ring-white/15 backdrop-blur-md transition-colors hover:bg-zinc-900"
            >
              <Moon className="h-3 w-3 shrink-0" aria-hidden="true" />
              <span>
                {sleepPreset === 'end_of_video'
                  ? 'До конца'
                  : sleepRemainingSec !== null
                    ? formatSleepCountdown(sleepRemainingSec)
                    : `${sleepPreset} мин`}
              </span>
            </button>
          )}
        </div>
        {topRightOverlay && showOverlay && (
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
          {centerFeedback.kind === 'info' && (
            <PictureInPicture2 className="h-5 w-5 text-blue-400" aria-hidden="true" />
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

      {/* External Subtitles Overlay (.srt / .vtt) */}
      {activeSubtitleCues.length > 0 && (
        <div
          data-testid="cinema-subtitle-overlay"
          aria-live="off"
          className={`pointer-events-none absolute inset-x-4 z-25 flex flex-col items-center gap-1 text-center transition-all duration-200 sm:inset-x-10 ${
            showOverlay ? 'bottom-20 sm:bottom-24' : 'bottom-5 sm:bottom-8'
          }`}
        >
          {activeSubtitleCues.map((cue, idx) => (
            <span
              key={`${cue.start}-${idx}`}
              className={`max-w-[90%] whitespace-pre-line rounded-md bg-black/78 px-3 py-1 font-medium leading-snug text-white shadow-md backdrop-blur-[2px] ${
                subtitleFontSize === 'sm'
                  ? 'text-xs sm:text-sm'
                  : subtitleFontSize === 'lg'
                    ? 'text-base sm:text-xl'
                    : 'text-sm sm:text-base'
              }`}
            >
              {cue.text}
            </span>
          ))}
        </div>
      )}

      {/* Screen Lock Unlock Pill */}
      {isLocked && lockButtonVisible && (
        <div className="absolute bottom-7 left-1/2 z-40 -translate-x-1/2">
          <button
            type="button"
            data-testid="cinema-unlock-btn"
            onClick={(e) => {
              e.stopPropagation();
              toggleScreenLock();
            }}
            className="inline-flex min-h-[40px] items-center gap-2 rounded-full border border-white/20 bg-zinc-950/90 px-4 py-2 text-xs font-semibold text-white shadow-2xl backdrop-blur-md transition-colors hover:bg-[#2563EB]"
          >
            <Unlock className="h-4 w-4" aria-hidden="true" />
            <span>Разблокировать экран</span>
          </button>
        </div>
      )}

      {/* Sleep Timer Triggered Banner */}
      {sleepTriggeredBanner && (
        <div
          data-testid="cinema-sleep-triggered"
          onClick={(e) => e.stopPropagation()}
          className="absolute top-1/2 left-1/2 z-40 flex w-[min(320px,90%)] -translate-x-1/2 -translate-y-1/2 flex-col items-center gap-3 rounded-2xl border border-white/15 bg-zinc-950/95 p-5 text-center shadow-2xl backdrop-blur-xl"
        >
          <Moon className="h-6 w-6 text-blue-400" aria-hidden="true" />
          <div className="space-y-1">
            <p className="text-sm font-semibold text-white">Таймер сна сработал</p>
            <p className="text-xs text-zinc-400">Просмотр поставлен на паузу</p>
          </div>
          <div className="flex w-full items-center justify-center gap-2 pt-1">
            <button
              type="button"
              onClick={() => {
                setSleepTriggeredBanner(false);
                togglePlay(false);
              }}
              className="inline-flex min-h-[36px] flex-1 items-center justify-center rounded-lg bg-[#2563EB] px-3 py-1.5 text-xs font-semibold text-white hover:bg-[#1D4ED8]"
            >
              Продолжить
            </button>
            <button
              type="button"
              onClick={() => {
                handleSelectSleepPreset('15');
                togglePlay(false);
              }}
              className="inline-flex min-h-[36px] flex-1 items-center justify-center rounded-lg border border-white/15 bg-white/10 px-3 py-1.5 text-xs font-semibold text-zinc-100 hover:bg-white/20"
            >
              +15 мин
            </button>
          </div>
        </div>
      )}

      {/* Smart Skip Opening / Skip Ending Floating Button */}
      {!isLocked && activeSkipAction && !sleepTriggeredBanner && (
        <div
          className={`absolute right-4 z-[35] flex items-center gap-1.5 transition-all duration-200 ${
            nextEpisodePrompt ? 'bottom-40' : showOverlay ? 'bottom-24' : 'bottom-6'
          }`}
        >
          <button
            type="button"
            data-testid="cinema-skip-opening-btn"
            onClick={(e) => {
              e.stopPropagation();
              seekTo(activeSkipAction.targetSeconds);
              flashCenterFeedback(
                'speed',
                activeSkipAction.kind === 'ending' ? 'Эндинг пропущен' : 'Опенинг пропущен',
              );
              if (!activeSkipAction.isExact) {
                setQuickSkipDismissed(true);
              }
            }}
            className="inline-flex min-h-[38px] items-center gap-2 rounded-xl border border-white/20 bg-zinc-950/90 px-3.5 py-2 text-xs font-semibold text-white shadow-xl backdrop-blur-md transition-colors hover:border-blue-400/60 hover:bg-[#2563EB]"
          >
            <FastForward className="h-3.5 w-3.5 text-blue-300" aria-hidden="true" />
            <span>{activeSkipAction.label}</span>
          </button>
          {!activeSkipAction.isExact && (
            <button
              type="button"
              aria-label="Скрыть кнопку пропуска опенинга"
              onClick={(e) => {
                e.stopPropagation();
                setQuickSkipDismissed(true);
              }}
              className="inline-flex h-9 w-9 items-center justify-center rounded-xl border border-white/15 bg-zinc-950/85 text-zinc-400 shadow-lg backdrop-blur-md transition-colors hover:bg-zinc-900 hover:text-white"
            >
              <X className="h-3.5 w-3.5" aria-hidden="true" />
            </button>
          )}
        </div>
      )}

      {/* Next Episode Floating Action Prompt / Auto-Next Countdown Card */}
      {!isLocked &&
        !sleepTriggeredBanner &&
        (nextEpisodePrompt || (autoNextCountdownSec !== null && hasNextEpisode && onNextEpisode)) && (
          <div
            data-testid="cinema-next-episode-card"
            data-countdown-active={autoNextCountdownSec !== null ? 'true' : 'false'}
            onClick={(e) => e.stopPropagation()}
            className="absolute right-4 bottom-24 z-[35] w-[min(320px,calc(100%-32px))] overflow-hidden rounded-xl border border-zinc-700/90 bg-zinc-950/94 shadow-2xl backdrop-blur-md"
          >
            <div className="flex items-center justify-between gap-3 px-3.5 py-2.5">
              <div className="min-w-0">
                <p className="text-[11px] font-medium text-zinc-400">
                  {autoNextCountdownSec !== null ? (
                    <span className="font-mono text-blue-300 tabular-nums">
                      Следующая серия через {autoNextCountdownSec} с
                    </span>
                  ) : (
                    'Следующая серия'
                  )}
                </p>
                <p className="truncate text-xs font-semibold text-white">
                  {nextEpisodePrompt
                    ? `Серия ${nextEpisodePrompt.number}${
                        nextEpisodePrompt.title && !/серия/i.test(nextEpisodePrompt.title)
                          ? ` · ${nextEpisodePrompt.title}`
                          : ''
                      }`
                    : nextEpisodeLabel || 'Следующая серия'}
                </p>
              </div>
              <div className="flex shrink-0 items-center gap-1.5">
                {autoNextCountdownSec !== null && (
                  <button
                    type="button"
                    data-testid="cinema-next-cancel-btn"
                    onClick={(e) => {
                      e.stopPropagation();
                      setAutoNextCountdownSec(null);
                    }}
                    className="inline-flex min-h-[34px] shrink-0 items-center justify-center rounded-lg border border-white/15 bg-white/10 px-2.5 py-1.5 text-xs font-semibold text-zinc-200 transition-colors hover:bg-white/20 hover:text-white"
                  >
                    Отмена
                  </button>
                )}
                <button
                  type="button"
                  data-testid="cinema-next-play-btn"
                  onPointerEnter={nextEpisodePrompt?.onPrefetch}
                  onClick={(e) => {
                    e.stopPropagation();
                    setAutoNextCountdownSec(null);
                    (nextEpisodePrompt?.onPlay ?? onNextEpisode)?.();
                  }}
                  className="inline-flex min-h-[34px] shrink-0 items-center gap-1.5 whitespace-nowrap rounded-lg bg-[#2563EB] px-3 py-1.5 text-xs font-semibold text-white transition-colors hover:bg-[#1D4ED8]"
                >
                  <SkipForward className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>Включить</span>
                </button>
              </div>
            </div>
            {autoNextCountdownSec !== null && (
              <div className="h-1 w-full bg-white/10">
                <div
                  className="h-full bg-[#2563EB] transition-all duration-1000 ease-linear"
                  style={{
                    width: `${Math.max(
                      0,
                      Math.min(
                        100,
                        ((AUTOPLAY_NEXT_COUNTDOWN_SECONDS - autoNextCountdownSec) /
                          AUTOPLAY_NEXT_COUNTDOWN_SECONDS) *
                          100,
                      ),
                    )}%`,
                  }}
                />
              </div>
            )}
          </div>
        )}

      {/* Settings Popover (Speed, Quality, Auto-Next, Subtitles, Sleep Timer, Frame Fit, Platform Embed Switch) */}
      {settingsOpen && !isLocked && (
        <PlayerSettingsPopover
          tab={settingsTab}
          onChangeTab={setSettingsTab}
          onClose={() => {
            setSettingsOpen(false);
            setSettingsTab('main');
          }}
          playbackSpeed={playbackSpeed}
          onSelectSpeed={(spd) => {
            onPlaybackSpeedChange(spd);
            if (videoRef.current) {
              try {
                videoRef.current.playbackRate = spd;
              } catch {
                // Ignore unsupported playbackRate
              }
            }
          }}
          qualities={qualities}
          activeQuality={activeQuality}
          qualityLabel={qualityLabel}
          onSelectQuality={onSelectQuality}
          fitMode={fitMode}
          onToggleFitMode={() => setFitMode((m) => (m === 'contain' ? 'cover' : 'contain'))}
          sleepPreset={sleepPreset}
          sleepRemainingSec={sleepRemainingSec}
          onSelectSleepPreset={handleSelectSleepPreset}
          showAutoPlayOption={Boolean(isEpisodic || hasPrevEpisode || hasNextEpisode)}
          autoPlayNext={autoPlayNext}
          onToggleAutoPlayNext={toggleAutoPlayNext}
          subtitleFileName={subtitleFileName}
          subtitleCueCount={subtitleCues.length}
          subtitlesEnabled={subtitlesEnabled}
          subtitleOffsetSec={subtitleOffsetSec}
          subtitleFontSize={subtitleFontSize}
          subtitleError={subtitleError}
          onTriggerSubtitleUpload={() => subtitleInputRef.current?.click()}
          onToggleSubtitles={() => setSubtitlesEnabled((v) => !v)}
          onChangeSubtitleOffset={(delta) =>
            setSubtitleOffsetSec((prev) => Math.max(-10, Math.min(10, Number((prev + delta).toFixed(1)))))
          }
          onResetSubtitleOffset={() => setSubtitleOffsetSec(0)}
          onChangeSubtitleFontSize={setSubtitleFontSize}
          onClearSubtitles={() => {
            setSubtitleCues([]);
            setSubtitleFileName(null);
            setSubtitleOffsetSec(0);
            setSubtitleError(null);
          }}
          showRestartOption={Boolean(onRestartFromBeginning && (resumedFromSec >= 5 || currentTime >= 15))}
          onRestartFromBeginning={onRestartFromBeginning}
          fallbackEmbedLabel={fallbackEmbedLabel}
          onSwitchToEmbed={onSwitchToEmbed}
        />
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
          onPointerCancel={() => {
            setIsScrubbing(false);
            setScrubTime(null);
            setHoverScrub(null);
          }}
          onPointerLeave={() => {
            if (!isScrubbing) setHoverScrub(null);
          }}
          onKeyDown={handleScrubKeyDown}
          className="group/scrub relative flex h-6 w-full cursor-pointer touch-none items-center focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-400"
        >
          {/* Floating hover / scrub visual frame preview + timestamp */}
          {hoverScrub && effectiveDuration > 0 && (
            <div
              data-testid="cinema-scrub-preview"
              style={{
                left: `${clampPreviewCardPercent(hoverScrub.ratio, trackWidthPx, 176)}%`,
              }}
              className="pointer-events-none absolute bottom-8 z-40 flex w-36 -translate-x-1/2 flex-col items-center sm:w-44"
            >
              <div className="relative aspect-video w-full overflow-hidden rounded-lg border border-white/25 bg-zinc-950 shadow-2xl">
                {scrubPreviewFrame?.dataUrl ? (
                  <img
                    src={scrubPreviewFrame.dataUrl}
                    alt=""
                    data-testid="cinema-scrub-preview-img"
                    className="h-full w-full object-cover"
                  />
                ) : poster ? (
                  <img
                    src={poster}
                    alt=""
                    referrerPolicy="no-referrer"
                    className="h-full w-full object-cover opacity-45"
                  />
                ) : (
                  <div className="flex h-full w-full items-center justify-center bg-zinc-900" />
                )}
                {!scrubPreviewFrame?.dataUrl && (
                  <div className="absolute inset-0 flex items-center justify-center bg-black/25">
                    <Loader2 className="h-4 w-4 animate-spin text-white/80" aria-hidden="true" />
                  </div>
                )}
                <div className="absolute inset-x-0 bottom-0 flex items-center justify-between gap-1 bg-gradient-to-t from-black/90 via-black/60 to-transparent px-2 pt-3 pb-1">
                  <span
                    data-testid="cinema-scrub-tooltip"
                    className="font-mono text-[11px] font-semibold text-white tabular-nums"
                  >
                    {formatPlayerTime(hoverScrub.time)}
                  </span>
                  {hoverSkipMarker && (
                    <span className="truncate rounded bg-amber-500/85 px-1.5 py-0.5 text-[10px] font-semibold text-zinc-950">
                      {hoverSkipMarker.label}
                    </span>
                  )}
                </div>
              </div>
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
            {/* Opening / Ending Segment Highlights */}
            {skipMarkers.map((marker) => (
              <div
                key={marker.kind}
                title={marker.label}
                style={{
                  left: `${marker.leftPercent}%`,
                  width: `${Math.max(0.8, marker.widthPercent)}%`,
                }}
                className="pointer-events-none absolute inset-y-0 bg-amber-400/80"
              />
            ))}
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

            {subtitleCues.length > 0 && (
              <button
                type="button"
                onClick={() => setSubtitlesEnabled((v) => !v)}
                aria-pressed={subtitlesEnabled}
                aria-label={subtitlesEnabled ? 'Выключить субтитры' : 'Включить субтитры'}
                title={subtitlesEnabled ? 'Выключить субтитры' : 'Включить субтитры'}
                className={`hidden h-9 w-9 shrink-0 items-center justify-center rounded-lg transition-colors sm:inline-flex ${
                  subtitlesEnabled
                    ? 'bg-blue-500/25 text-blue-300 hover:bg-blue-500/35'
                    : 'text-zinc-300 hover:bg-white/15 hover:text-white'
                }`}
              >
                <Subtitles className="h-4 w-4" aria-hidden="true" />
              </button>
            )}

            <button
              type="button"
              onClick={toggleScreenLock}
              aria-label="Заблокировать экран от случайных нажатий"
              data-testid="cinema-lock-btn"
              title="Блокировка экрана"
              className="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-lg text-zinc-200 transition-colors hover:bg-white/15 hover:text-white focus-visible:outline-2 focus-visible:outline-blue-400"
            >
              <Lock className="h-4 w-4" aria-hidden="true" />
            </button>

            <button
              type="button"
              onClick={() => {
                setSettingsOpen((v) => !v);
                setSettingsTab('main');
              }}
              aria-expanded={settingsOpen}
              aria-label="Настройки плеера"
              data-testid="cinema-settings-btn"
              title="Настройки (скорость, качество, субтитры, таймер сна)"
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
                aria-label={isPipActive ? 'Выйти из мини-окна' : 'Смотреть в мини-окне (картинка в картинке)'}
                data-testid="cinema-pip-btn"
                title="Мини-окно поверх приложений (картинка в картинке)"
                className={`inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-lg transition-colors focus-visible:outline-2 focus-visible:outline-blue-400 ${
                  isPipActive
                    ? 'bg-blue-500/25 text-blue-300 hover:bg-blue-500/35'
                    : 'text-zinc-200 hover:bg-white/15 hover:text-white'
                }`}
              >
                <PictureInPicture2 className="h-4 w-4" aria-hidden="true" />
              </button>
            )}

            <button
              type="button"
              onClick={() => void toggleFullscreen()}
              aria-label={effectiveFullscreen ? 'Выйти из полноэкранного режима' : 'На весь экран'}
              data-testid="cinema-fullscreen-btn"
              title={effectiveFullscreen ? 'Выйти из полного экрана (F)' : 'На весь экран (F)'}
              className="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-lg text-zinc-200 transition-colors hover:bg-white/15 hover:text-white focus-visible:outline-2 focus-visible:outline-blue-400"
            >
              {effectiveFullscreen ? (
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

  componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error('[CinemaVideoPlayer] Runtime error caught by boundary:', error, info.componentStack);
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

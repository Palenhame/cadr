/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { X } from 'lucide-react';
import type {
  DiscoveryChatHistoryTurn,
  DiscoveryChatMessage,
  DiscoveryTitleCard,
  DownloadJob,
  DriveOffloadJob,
  EconomyMode,
  FavoriteItem,
  FavoriteUpsertPayload,
  LibraryVideo,
  SearchClarificationTurn,
  SearchProgressEvent,
  SearchResponse,
  SearchScope,
  SelectedTitlePick,
  TitleSuggestionCard,
  TokenStats,
  VideoQuality,
  VideoSearchResult,
  WatchHistoryItem,
  WatchHistoryUpsertPayload,
  WatchPlaybackContext,
} from './shared/types';
import {
  mergeDiscoverySecondaryPool,
  shouldTriggerDiscoveryMode,
} from './shared/discoveryChat';
import {
  isUrlFavorited,
  toggleFavoriteItem,
} from './shared/favorites';
import {
  buildWatchHistoryId,
  extractEpisodeNumberFromTitle,
  findEpisodeNeighbors,
  getSavedEpisodeProgress,
  type LocalWatchBackupEntry,
  reconcileWatchHistoryWithLocalBackup,
  removeWatchHistoryItem,
  upsertWatchHistoryItem,
} from './shared/watchHistory';
import {
  apiAddFavorite,
  apiCancelDownload,
  apiClearFinishedDownloads,
  apiClearSearchCache,
  apiCreateDriveStreamSession,
  apiDeleteLibraryVideo,
  apiDeleteWatchHistory,
  apiDiscoveryChatTurn,
  apiFetchDownloads,
  apiFetchDriveOffloads,
  apiFetchEpisodes,
  apiFetchFavorites,
  apiFetchLibrary,
  apiFetchTokenStats,
  apiFetchWatchHistory,
  apiRemoveFavorite,
  apiRestoreFromDrive,
  apiRevokeDriveSessions,
  apiSearchVideosStream,
  apiStartDownload,
  apiStartDriveOffload,
  apiUpdateWatchProgress,
  apiUpsertWatchHistory,
} from './lib/api';
import {
  getAccessToken,
  googleSignIn,
  initAuth,
  logoutGoogle,
} from './lib/googleAuth';
import { TopBar, type ActiveTab } from './components/TopBar';
import { SearchView } from './components/SearchView';
import { LibraryView, type LibraryFilter } from './components/LibraryView';
import { DownloadsView } from './components/DownloadsView';
import { TokenEconomyView } from './components/TokenEconomyView';
import { VideoPlayerModal } from './components/VideoPlayerModal';
import { DirectUrlModal } from './components/DirectUrlModal';
import { EpisodePickerModal } from './components/EpisodePickerModal';
import { VideoPreviewModal } from './components/VideoPreviewModal';
import { DiscoveryModeView } from './components/DiscoveryModeView';
import { DiscoveryChatDrawer } from './components/DiscoveryChatDrawer';
import { OfflineIndicator } from './components/OfflineIndicator';
import { getThemeColorHex } from './shared/pwaUtils';

interface Notice {
  text: string;
  tone: 'info' | 'error';
}

const WATCH_BACKUP_STORAGE_KEY = 'kadr-watch-progress-backup-v1';
const LIBRARY_BACKUP_STORAGE_KEY = 'kadr-library-progress-backup-v1';

function readWatchBackups(): Record<string, LocalWatchBackupEntry> {
  try {
    const raw = localStorage.getItem(WATCH_BACKUP_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function writeWatchBackup(entry: LocalWatchBackupEntry): void {
  try {
    const map = readWatchBackups();
    map[entry.id] = entry;
    const keys = Object.keys(map);
    if (keys.length > 80) {
      keys
        .sort((a, b) => (map[b]?.updatedAt || '').localeCompare(map[a]?.updatedAt || ''))
        .slice(80)
        .forEach((k) => delete map[k]);
    }
    localStorage.setItem(WATCH_BACKUP_STORAGE_KEY, JSON.stringify(map));
  } catch {
    // Ignore storage quota errors
  }
}

function readLibraryProgressBackups(): Record<string, { seconds: number; updatedAt: number }> {
  try {
    const raw = localStorage.getItem(LIBRARY_BACKUP_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function writeLibraryProgressBackup(videoId: string, seconds: number): void {
  try {
    const map = readLibraryProgressBackups();
    map[videoId] = { seconds: Math.max(0, Math.floor(seconds)), updatedAt: Date.now() };
    localStorage.setItem(LIBRARY_BACKUP_STORAGE_KEY, JSON.stringify(map));
  } catch {
    // Ignore storage quota errors
  }
}

export default function App() {
  const [activeTab, setActiveTab] = useState<ActiveTab>('search');

  // Search state
  const [query, setQuery] = useState('');
  const [scope, setScope] = useState<SearchScope>('priority');
  const [economyMode, setEconomyMode] = useState<EconomyMode>('gigachat');
  const [quality, setQuality] = useState<VideoQuality>('best');
  const [isSearching, setIsSearching] = useState(false);
  const [isSearchingDeeper, setIsSearchingDeeper] = useState(false);
  const [deeperRoundNotice, setDeeperRoundNotice] = useState<string | null>(null);
  const [searchError, setSearchError] = useState<string | null>(null);
  const [searchResponse, setSearchResponse] = useState<SearchResponse | null>(null);
  const [searchProgress, setSearchProgress] = useState<SearchProgressEvent | null>(null);
  const [searchProgressLog, setSearchProgressLog] = useState<SearchProgressEvent[]>([]);
  const [clarifications, setClarifications] = useState<SearchClarificationTurn[]>([]);
  const [selectedTitle, setSelectedTitle] = useState<SelectedTitlePick | null>(null);
  const searchAbortRef = useRef<AbortController | null>(null);

  // Dedicated "What to Watch" Discovery Chat Mode state
  const [isDiscoveryActive, setIsDiscoveryActive] = useState(false);
  const [isDiscoveryDrawerOpen, setIsDiscoveryDrawerOpen] = useState(false);
  const [discoveryMessages, setDiscoveryMessages] = useState<DiscoveryChatMessage[]>([]);
  const [discoverySecondaryTitles, setDiscoverySecondaryTitles] = useState<DiscoveryTitleCard[]>([]);
  const [isDiscoveryLoading, setIsDiscoveryLoading] = useState(false);
  const [discoveryError, setDiscoveryError] = useState<string | null>(null);
  const discoveryAbortRef = useRef<AbortController | null>(null);
  const discoveryMessagesRef = useRef<DiscoveryChatMessage[]>([]);
  discoveryMessagesRef.current = discoveryMessages;
  const discoverySecondaryRef = useRef<DiscoveryTitleCard[]>([]);
  discoverySecondaryRef.current = discoverySecondaryTitles;

  // Persistent data state
  const [library, setLibrary] = useState<LibraryVideo[]>([]);
  const [watchHistory, setWatchHistory] = useState<WatchHistoryItem[]>([]);
  const [favorites, setFavorites] = useState<FavoriteItem[]>([]);
  const favoritesRef = useRef<FavoriteItem[]>([]);
  favoritesRef.current = favorites;
  const [libraryInitialFilter, setLibraryInitialFilter] = useState<LibraryFilter>('all');
  const [loadingNextWatchId, setLoadingNextWatchId] = useState<string | null>(null);
  const [isLibraryLoading, setIsLibraryLoading] = useState(true);
  const [downloads, setDownloads] = useState<DownloadJob[]>([]);
  const [tokenStats, setTokenStats] = useState<TokenStats | null>(null);

  // Theme state ('light' | 'dark') persisted in localStorage
  const [theme, setTheme] = useState<'light' | 'dark'>(() => {
    try {
      return localStorage.getItem('kadr-theme') === 'dark' ? 'dark' : 'light';
    } catch {
      return 'light';
    }
  });

  useEffect(() => {
    const root = document.documentElement;
    if (theme === 'dark') {
      root.classList.add('dark');
    } else {
      root.classList.remove('dark');
    }
    const themeMeta = document.querySelector('meta[name="theme-color"]');
    if (themeMeta) {
      themeMeta.setAttribute('content', getThemeColorHex(theme));
    }
    try {
      localStorage.setItem('kadr-theme', theme);
    } catch {
      // Ignore storage quota errors
    }
  }, [theme]);

  const handleToggleTheme = useCallback(() => {
    setTheme((prev) => (prev === 'dark' ? 'light' : 'dark'));
  }, []);

  // Modals & notice
  const [playingVideo, setPlayingVideo] = useState<LibraryVideo | null>(null);
  const [playingStreamUrls, setPlayingStreamUrls] = useState<{
    streamUrl: string;
    downloadUrl: string;
  } | null>(null);
  const [episodeModalVideo, setEpisodeModalVideo] = useState<VideoSearchResult | null>(null);
  const [watchContext, setWatchContext] = useState<WatchPlaybackContext | null>(null);
  const [isDirectModalOpen, setIsDirectModalOpen] = useState(false);
  const [notice, setNotice] = useState<Notice | null>(null);

  // Google Drive Auth & Offload state (access token lives strictly in JS memory via googleAuth.ts)
  const [googleUserEmail, setGoogleUserEmail] = useState<string | null>(null);
  const [isGoogleSigningIn, setIsGoogleSigningIn] = useState(false);
  const [driveOffloads, setDriveOffloads] = useState<DriveOffloadJob[]>([]);
  const [restoringVideoId, setRestoringVideoId] = useState<string | null>(null);

  const prevCompletedIdsRef = useRef<Set<string>>(new Set());
  const prevCompletedOffloadsRef = useRef<Set<string>>(new Set());
  const watchHistorySaveSeqRef = useRef<number>(0);

  const showNotice = useCallback((text: string, tone: 'info' | 'error' = 'info') => {
    setNotice({ text, tone });
  }, []);

  const refreshLibrary = useCallback(async () => {
    try {
      const [items, history, favs] = await Promise.all([
        apiFetchLibrary(),
        apiFetchWatchHistory().catch(() => [] as WatchHistoryItem[]),
        apiFetchFavorites().catch(() => [] as FavoriteItem[]),
      ]);
      const libBackups = readLibraryProgressBackups();
      const mergedLibrary = items.map((v) => {
        const b = libBackups[v.id];
        if (b && b.seconds > 5 && v.watchedSeconds <= 4) {
          return { ...v, watchedSeconds: b.seconds };
        }
        return v;
      });
      const reconciledHistory = reconcileWatchHistoryWithLocalBackup(
        history,
        readWatchBackups(),
      );
      setLibrary(mergedLibrary);
      setWatchHistory(reconciledHistory);
      setFavorites(favs);
    } catch {
      // Ignore transient refresh failure
    } finally {
      setIsLibraryLoading(false);
    }
  }, []);

  const refreshStats = useCallback(async () => {
    try {
      const stats = await apiFetchTokenStats();
      setTokenStats(stats);
    } catch {
      // Ignore transient refresh failure
    }
  }, []);

  const refreshDownloads = useCallback(async () => {
    try {
      const jobs = await apiFetchDownloads();
      setDownloads(jobs);

      let newlyCompleted = false;
      for (const job of jobs) {
        if (job.status === 'completed' && !prevCompletedIdsRef.current.has(job.id)) {
          prevCompletedIdsRef.current.add(job.id);
          newlyCompleted = true;
        }
      }
      if (newlyCompleted) {
        await refreshLibrary();
      }
    } catch {
      // Ignore transient refresh failure
    }
  }, [refreshLibrary]);

  const refreshDriveOffloads = useCallback(async () => {
    try {
      const jobs = await apiFetchDriveOffloads();
      setDriveOffloads(jobs);

      let newlyDone = false;
      for (const job of jobs) {
        if (job.status === 'completed' && !prevCompletedOffloadsRef.current.has(job.videoId)) {
          prevCompletedOffloadsRef.current.add(job.videoId);
          newlyDone = true;
          showNotice(job.statusDetail);
        }
      }
      if (newlyDone) {
        await refreshLibrary();
      }
    } catch {
      // Ignore transient refresh failure
    }
  }, [refreshLibrary, showNotice]);

  // Initial load & Google auth listener
  useEffect(() => {
    void refreshLibrary();
    void refreshDownloads();
    void refreshDriveOffloads();
    void refreshStats();

    const unsubscribe = initAuth(
      (user) => {
        setGoogleUserEmail(user.email || user.displayName || 'Google аккаунт');
      },
      () => {
        setGoogleUserEmail(null);
      },
    );
    return unsubscribe;
  }, [refreshLibrary, refreshDownloads, refreshDriveOffloads, refreshStats]);

  // Poll downloads only when there are active jobs
  const hasActiveDownloads = downloads.some(
    (j) => j.status === 'queued' || j.status === 'extracting' || j.status === 'downloading',
  );

  useEffect(() => {
    if (!hasActiveDownloads) return;
    const timer = window.setInterval(() => {
      void refreshDownloads();
    }, 650);
    return () => window.clearInterval(timer);
  }, [hasActiveDownloads, refreshDownloads]);

  // Poll Drive offloads only when there are active uploads
  const hasActiveDriveOffloads = driveOffloads.some((j) => j.status === 'uploading');

  useEffect(() => {
    if (!hasActiveDriveOffloads) return;
    const timer = window.setInterval(() => {
      void refreshDriveOffloads();
    }, 800);
    return () => window.clearInterval(timer);
  }, [hasActiveDriveOffloads, refreshDriveOffloads]);

  // Auto-dismiss info notices
  useEffect(() => {
    if (!notice || notice.tone === 'error') return;
    const timer = window.setTimeout(() => setNotice(null), 5000);
    return () => window.clearTimeout(timer);
  }, [notice]);

  const sendDiscoveryTurn = useCallback(
    async (userText: string, options?: { reuseLastUserMessage?: boolean }) => {
      const cleanText = userText.trim();
      if (!cleanText) return;

      discoveryAbortRef.current?.abort();
      const controller = new AbortController();
      discoveryAbortRef.current = controller;

      const baseMessages = discoveryMessagesRef.current;
      const nextMessages: DiscoveryChatMessage[] = options?.reuseLastUserMessage
        ? baseMessages
        : [
            ...baseMessages,
            {
              id: `disc_u_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
              role: 'user',
              text: cleanText,
              createdAt: new Date().toISOString(),
            },
          ];

      if (!options?.reuseLastUserMessage) {
        discoveryMessagesRef.current = nextMessages;
        setDiscoveryMessages(nextMessages);
      }

      setIsDiscoveryLoading(true);
      setDiscoveryError(null);

      const historyPayload: DiscoveryChatHistoryTurn[] = nextMessages.map((msg) => ({
        role: msg.role,
        text: msg.text,
        ...(msg.topPicks && msg.topPicks.length > 0
          ? { topTitles: msg.topPicks.map((p) => p.title) }
          : {}),
      }));

      const allExistingTopPicks = nextMessages.flatMap((m) => m.topPicks ?? []);
      const shownTopTitles = Array.from(new Set(allExistingTopPicks.map((p) => p.title)));
      const shownSecondaryTitles = discoverySecondaryRef.current.map((s) => s.title);

      try {
        const res = await apiDiscoveryChatTurn(
          {
            messages: historyPayload,
            scope,
            shownTopTitles,
            shownSecondaryTitles,
          },
          controller.signal,
        );
        if (controller.signal.aborted) return;

        const assistantMessage: DiscoveryChatMessage = {
          id: `disc_a_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
          role: 'assistant',
          text: res.assistantMessage,
          topPicks: res.topPicks,
          question: res.question,
          options: res.options,
          createdAt: new Date().toISOString(),
        };

        const updatedMessages = [...nextMessages, assistantMessage];
        discoveryMessagesRef.current = updatedMessages;
        setDiscoveryMessages(updatedMessages);

        const allTopAcrossChat = updatedMessages.flatMap((m) => m.topPicks ?? []);
        const mergedSecondary = mergeDiscoverySecondaryPool(
          discoverySecondaryRef.current,
          res.secondaryPicks,
          allTopAcrossChat,
        );
        discoverySecondaryRef.current = mergedSecondary;
        setDiscoverySecondaryTitles(mergedSecondary);
        void refreshStats();
      } catch (err) {
        if (controller.signal.aborted) return;
        setDiscoveryError(
          err instanceof Error ? err.message : 'Не удалось подобрать тайтлы. Попробуйте ещё раз.',
        );
      } finally {
        if (!controller.signal.aborted) {
          setIsDiscoveryLoading(false);
        }
      }
    },
    [scope, refreshStats],
  );

  const handleOpenDiscoveryMode = useCallback(
    (initialPrompt?: string) => {
      setActiveTab('search');
      setIsDiscoveryActive(true);
      setIsDiscoveryDrawerOpen(true);
      const cleanPrompt = initialPrompt?.trim();
      if (cleanPrompt) {
        const lastMsg = discoveryMessagesRef.current[discoveryMessagesRef.current.length - 1];
        if (!lastMsg || lastMsg.role !== 'user' || lastMsg.text.trim() !== cleanPrompt) {
          void sendDiscoveryTurn(cleanPrompt);
        }
      }
    },
    [sendDiscoveryTurn],
  );

  const handleRetryDiscoveryTurn = useCallback(() => {
    const lastUser = [...discoveryMessagesRef.current]
      .reverse()
      .find((m) => m.role === 'user');
    if (lastUser) {
      void sendDiscoveryTurn(lastUser.text, { reuseLastUserMessage: true });
    }
  }, [sendDiscoveryTurn]);

  const handleResetDiscoverySession = useCallback(() => {
    discoveryAbortRef.current?.abort();
    discoveryMessagesRef.current = [];
    discoverySecondaryRef.current = [];
    setDiscoveryMessages([]);
    setDiscoverySecondaryTitles([]);
    setDiscoveryError(null);
    setIsDiscoveryLoading(false);
  }, []);

  const handleSearch = useCallback(
    async (override?: {
      query?: string;
      economyMode?: EconomyMode;
      forceRefresh?: boolean;
      clarifications?: SearchClarificationTurn[];
      selectedTitle?: SelectedTitlePick | null;
      skipDiscoveryAuto?: boolean;
    }) => {
      const targetQuery = (override?.query ?? query).trim();
      if (!targetQuery) return;
      const targetMode = override?.economyMode ?? economyMode;
      const activeClarifications =
        override && 'clarifications' in override
          ? (override.clarifications ?? [])
          : [];
      const activeSelectedTitle =
        override && 'selectedTitle' in override
          ? (override.selectedTitle ?? null)
          : override?.forceRefresh && !override?.query
            ? selectedTitle
            : null;

      // Auto-launch dedicated "What to Watch" Discovery Chat Mode on broad/open-ended queries
      if (
        !activeSelectedTitle &&
        activeClarifications.length === 0 &&
        targetMode !== 'direct' &&
        !override?.skipDiscoveryAuto &&
        !override?.forceRefresh &&
        shouldTriggerDiscoveryMode(targetQuery)
      ) {
        handleOpenDiscoveryMode(targetQuery);
        return;
      }

      setClarifications(activeClarifications);
      setSelectedTitle(activeSelectedTitle);

      searchAbortRef.current?.abort();
      const controller = new AbortController();
      searchAbortRef.current = controller;

      setIsSearching(true);
      setIsSearchingDeeper(false);
      setDeeperRoundNotice(null);
      setSearchError(null);
      const initialEvent: SearchProgressEvent = {
        stage: targetMode === 'gigachat' || targetMode === 'gigachat_fast' ? 'analyzing' : 'searching',
        step: 1,
        totalSteps: targetMode === 'gigachat' ? 4 : 2,
        title:
          targetMode === 'gigachat'
            ? activeSelectedTitle
              ? `Ищем серии и видео для «${activeSelectedTitle.title}»…`
              : activeClarifications.length > 0
                ? 'Уточняем поиск с GigaChat по вашему ответу…'
                : 'Подключаемся к GigaChat для глубокого поиска…'
            : targetMode === 'gigachat_fast'
              ? 'GigaChat Быстрый (Lite): разбираем запрос…'
              : targetMode === 'direct'
                ? 'Запускаем прямой поиск по 11 площадкам…'
                : 'Запускаем ИИ-поиск видео…',
        detail:
          targetMode === 'gigachat'
            ? activeSelectedTitle
              ? 'Подбираем все доступные серии, плейлисты и озвучки без лишних вариантов…'
              : activeClarifications.length > 0
                ? `Учитываем уточнение: ${activeClarifications[activeClarifications.length - 1]?.answer}`
                : 'Анализируем запрос, определяем тип контента, подбираем тайтлы и кадры…'
            : targetMode === 'gigachat_fast'
              ? 'Исправляем опечатки и сразу ищем видео по площадкам…'
              : undefined,
      };
      setSearchProgress(initialEvent);
      setSearchProgressLog([initialEvent]);

      try {
        const result = await apiSearchVideosStream(
          {
            query: targetQuery,
            scope,
            economyMode: targetMode,
            forceRefresh: override?.forceRefresh,
            clarifications: activeClarifications.length > 0 ? activeClarifications : undefined,
            selectedTitle: activeSelectedTitle ?? undefined,
          },
          (event) => {
            if (controller.signal.aborted) return;
            setSearchProgress(event);
            setSearchProgressLog((prev) => {
              const last = prev[prev.length - 1];
              if (last && last.stage === event.stage && last.step === event.step) {
                return [...prev.slice(0, -1), event];
              }
              return [...prev, event];
            });
          },
          controller.signal,
        );
        if (controller.signal.aborted) return;
        setSearchResponse(result);
        void refreshStats();
      } catch (err) {
        if (controller.signal.aborted) return;
        setSearchError(
          err instanceof Error ? err.message : 'Не удалось выполнить поиск видео',
        );
      } finally {
        if (!controller.signal.aborted) {
          setIsSearching(false);
        }
      }
    },
    [query, scope, economyMode, selectedTitle, refreshStats, handleOpenDiscoveryMode],
  );

  const handleClarifySearch = useCallback(
    (question: string, answer: string) => {
      const trimmedAnswer = answer.trim();
      if (!trimmedAnswer) return;
      const baseQuery = (searchResponse?.query || query).trim();
      if (!baseQuery) return;

      const shownTitles = Array.from(
        new Set(
          [
            ...(searchResponse?.titleSuggestions?.map((s) => s.title) ?? []),
            searchResponse?.deepAnalysis?.canonicalTitle ?? '',
          ]
            .map((t) => t.trim())
            .filter((t) => t.length > 0),
        ),
      ).slice(0, 6);

      const shownVideoTitles = (searchResponse?.results ?? [])
        .map((r) => r.title.trim())
        .filter((t) => t.length > 0)
        .slice(0, 4);

      const assistantSummary =
        searchResponse?.deepAnalysis?.summary?.trim() ||
        (searchResponse?.deepAnalysis?.canonicalTitle
          ? `Показаны результаты по «${searchResponse.deepAnalysis.canonicalTitle}»`
          : undefined);

      const nextClarifications: SearchClarificationTurn[] = [
        ...clarifications,
        {
          question: question.trim() || 'Уточнение',
          answer: trimmedAnswer,
          ...(assistantSummary ? { assistantSummary } : {}),
          ...(shownTitles.length > 0 ? { shownTitles } : {}),
          ...(shownVideoTitles.length > 0 ? { shownVideoTitles } : {}),
          ...(searchResponse?.deepAnalysis?.contentType
            ? { contentType: searchResponse.deepAnalysis.contentType }
            : {}),
        },
      ];

      // If the user explicitly picked one of the already offered TitleSuggestionCards inside the dialogue
      // (e.g., clicked/typed "Монолог фармацевта 3 сезон. Часть 1"), lock selectedTitle immediately so
      // GigaChat searches videos directly instead of re-showing "Варианты по запросу"!
      const normKey = (s: string) =>
        s
          .toLowerCase()
          .replace(/ё/g, 'е')
          .replace(/[^\p{L}\p{N}]+/gu, ' ')
          .trim();
      const answerNorm = normKey(trimmedAnswer);
      const isExploratoryOrQuestion =
        trimmedAnswer.includes('?') ||
        /(?:не\s+то|покажи|друг(?:ое|ой|ие)|что\s+(?:уже\s+)?вышл|какие|ещ[её]|список)/i.test(
          trimmedAnswer,
        );
      const matchedSuggestion =
        !isExploratoryOrQuestion && answerNorm.length >= 3
          ? (searchResponse?.titleSuggestions ?? []).find((s) => {
              const tNorm = normKey(s.title);
              const origNorm = s.originalTitle ? normKey(s.originalTitle) : '';
              return (
                (tNorm.length >= 3 && (answerNorm === tNorm || answerNorm.includes(tNorm) || tNorm.includes(answerNorm))) ||
                (origNorm.length >= 3 && (answerNorm === origNorm || answerNorm.includes(origNorm)))
              );
            })
          : undefined;
      const lockedPick: SelectedTitlePick | undefined = matchedSuggestion
        ? {
            title: matchedSuggestion.title,
            originalTitle: matchedSuggestion.originalTitle,
            contentType: matchedSuggestion.contentType,
            year: matchedSuggestion.year,
            country: matchedSuggestion.country,
            episodesInfo: matchedSuggestion.episodesInfo,
            description: matchedSuggestion.description,
            matchReason: matchedSuggestion.matchReason,
            searchQuery: matchedSuggestion.searchQuery,
          }
        : undefined;

      if (economyMode !== 'gigachat') {
        setEconomyMode('gigachat');
      }
      void handleSearch({
        query: baseQuery,
        economyMode: 'gigachat',
        forceRefresh: true,
        clarifications: nextClarifications,
        ...(lockedPick ? { selectedTitle: lockedPick } : {}),
      });
    },
    [clarifications, economyMode, handleSearch, query, searchResponse],
  );

  const handleResetClarifications = useCallback(() => {
    const baseQuery = (searchResponse?.query || query).trim();
    setClarifications([]);
    if (!baseQuery) return;
    void handleSearch({
      query: baseQuery,
      forceRefresh: true,
      clarifications: [],
    });
  }, [handleSearch, query, searchResponse?.query]);

  const handleSelectTitleSuggestion = useCallback(
    (suggestion: TitleSuggestionCard) => {
      let targetQuery = (suggestion.title || suggestion.searchQuery || '').trim();
      if (!targetQuery) return;
      // Strip filler words like "все серии" / "смотреть онлайн" from the visible search query
      // so recon and exact title matching stay clean and accurate.
      targetQuery = targetQuery
        .replace(/(?:^|\s)(?:все\s+серии|смотреть\s+онлайн|бесплатно)(?=$|\s)/gi, ' ')
        .replace(/\s+/g, ' ')
        .trim();
      const isAsianDorama =
        suggestion.contentType === 'series' &&
        (/(?:китай|корея|япония|таиланд|тайвань)/i.test(suggestion.country || '') ||
          /дорам/i.test(`${suggestion.description} ${suggestion.matchReason ?? ''} ${suggestion.searchQuery ?? ''}`));
      const wordCount = targetQuery.split(/\s+/).filter(Boolean).length;
      const singleYear = suggestion.year?.match(/\b((?:19|20)\d{2})\b/)?.[1];
      if (isAsianDorama && !/(?:дорам|сериал)/i.test(targetQuery)) {
        targetQuery = `${targetQuery} дорама`;
      } else if (suggestion.contentType === 'anime' && !/(?:аниме|дунхуа)/i.test(targetQuery)) {
        targetQuery = `${targetQuery} аниме`;
      } else if (
        suggestion.contentType === 'cartoon' &&
        !/(?:мультфильм|мультсериал|мультик)/i.test(targetQuery)
      ) {
        const isCartoonSeries =
          /(?:сери[йяи]|сезон)/i.test(suggestion.episodesInfo || '') &&
          !/полнометраж/i.test(suggestion.episodesInfo || '');
        const formatWord = isCartoonSeries ? 'мультсериал' : 'мультфильм';
        targetQuery =
          wordCount <= 2 && singleYear && !targetQuery.includes(singleYear)
            ? `${targetQuery} ${formatWord} ${singleYear}`
            : `${targetQuery} ${formatWord}`;
      } else if (
        suggestion.contentType === 'movie' &&
        wordCount === 1 &&
        !/(?:фильм|кино)/i.test(targetQuery)
      ) {
        targetQuery =
          singleYear && !targetQuery.includes(singleYear)
            ? `${targetQuery} фильм ${singleYear}`
            : `${targetQuery} фильм`;
      }
      const picked: SelectedTitlePick = {
        title: suggestion.title.trim(),
        originalTitle: suggestion.originalTitle?.trim() || undefined,
        contentType: suggestion.contentType,
        year: suggestion.year?.trim() || undefined,
        country: suggestion.country?.trim() || undefined,
        episodesInfo: suggestion.episodesInfo?.trim() || undefined,
        description: suggestion.description?.trim() || undefined,
        matchReason: suggestion.matchReason?.trim() || undefined,
        searchQuery: suggestion.searchQuery?.trim() || undefined,
      };
      setQuery(targetQuery);
      void handleSearch({
        query: targetQuery,
        clarifications: [],
        selectedTitle: picked,
        skipDiscoveryAuto: true,
      });
    },
    [handleSearch],
  );

  const handleSelectDiscoveryTitle = useCallback(
    (card: DiscoveryTitleCard) => {
      setIsDiscoveryDrawerOpen(false);
      setIsDiscoveryActive(false);
      handleSelectTitleSuggestion(card);
    },
    [handleSelectTitleSuggestion],
  );

  const handleSearchDeeper = useCallback(async () => {
    const targetQuery = (searchResponse?.query || query).trim();
    if (!targetQuery || isSearching || isSearchingDeeper) return;

    const currentDepth = searchResponse?.searchDepth ?? 1;
    const nextDepth = Math.min(5, currentDepth + 1);
    const excludeUrls = (searchResponse?.results ?? []).map((item) => item.url);

    searchAbortRef.current?.abort();
    const controller = new AbortController();
    searchAbortRef.current = controller;

    setIsSearchingDeeper(true);
    setDeeperRoundNotice(null);
    setSearchError(null);

    const initialEvent: SearchProgressEvent = {
      stage: economyMode === 'gigachat' ? 'analyzing' : 'searching',
      step: 1,
      totalSteps: economyMode === 'gigachat' ? 4 : 3,
      title: `Раунд ${nextDepth} · Ищем новые сайты, плейлисты Rutube и видео`,
      detail: `Исключаем ${excludeUrls.length} уже показанных ссылок и запускаем поисковик + умный парсинг сайтов…`,
    };
    setSearchProgress(initialEvent);
    setSearchProgressLog([initialEvent]);

    try {
      const deeperResult = await apiSearchVideosStream(
        {
          query: targetQuery,
          scope,
          economyMode,
          forceRefresh: true,
          depth: nextDepth,
          excludeUrls,
          clarifications: clarifications.length > 0 ? clarifications : undefined,
          selectedTitle: selectedTitle ?? undefined,
        },
        (event) => {
          if (controller.signal.aborted) return;
          setSearchProgress(event);
          setSearchProgressLog((prev) => {
            const last = prev[prev.length - 1];
            if (last && last.stage === event.stage && last.step === event.step) {
              return [...prev.slice(0, -1), event];
            }
            return [...prev, event];
          });
        },
        controller.signal,
      );
      if (controller.signal.aborted) return;

      const currentExistingKeys = new Set(
        (searchResponse?.results ?? []).map((r) =>
          r.url.trim().toLowerCase().replace(/\/+$/, ''),
        ),
      );
      const uniqueIncoming: VideoSearchResult[] = [];
      for (const r of deeperResult.results) {
        const key = r.url.trim().toLowerCase().replace(/\/+$/, '');
        if (currentExistingKeys.has(key)) continue;
        currentExistingKeys.add(key);
        uniqueIncoming.push(r);
      }
      const addedCount = uniqueIncoming.length;

      setSearchResponse((prev) => {
        if (!prev) {
          return { ...deeperResult, searchDepth: nextDepth };
        }
        const existingKeys = new Set(
          prev.results.map((r) => r.url.trim().toLowerCase().replace(/\/+$/, '')),
        );
        const freshUnique = deeperResult.results.filter((r) => {
          const key = r.url.trim().toLowerCase().replace(/\/+$/, '');
          if (existingKeys.has(key)) return false;
          existingKeys.add(key);
          return true;
        });

        const mergedSources = Array.from(
          new Set([...(prev.sourcesUsed ?? []), ...(deeperResult.sourcesUsed ?? [])]),
        );

        return {
          ...prev,
          searchDepth: nextDepth,
          results: [...freshUnique, ...prev.results],
          sourcesUsed: mergedSources.length > 0 ? mergedSources : prev.sourcesUsed,
          suggestedTitles: deeperResult.suggestedTitles ?? prev.suggestedTitles,
          clarification: deeperResult.clarification ?? prev.clarification,
          titleSuggestions:
            deeperResult.titleSuggestions && deeperResult.titleSuggestions.length > 0
              ? deeperResult.titleSuggestions
              : prev.titleSuggestions,
          deepAnalysis: deeperResult.deepAnalysis
            ? {
                ...deeperResult.deepAnalysis,
                candidatesChecked:
                  (prev.deepAnalysis?.candidatesChecked ?? 0) +
                  deeperResult.deepAnalysis.candidatesChecked,
                keptCount: freshUnique.length + prev.results.length,
                filteredOutCount:
                  (prev.deepAnalysis?.filteredOutCount ?? 0) +
                  deeperResult.deepAnalysis.filteredOutCount,
              }
            : prev.deepAnalysis,
          usage: {
            ...deeperResult.usage,
            promptTokens: prev.usage.promptTokens + deeperResult.usage.promptTokens,
            outputTokens: prev.usage.outputTokens + deeperResult.usage.outputTokens,
            totalTokens: prev.usage.totalTokens + deeperResult.usage.totalTokens,
            cached: false,
            estimatedTokensSaved:
              prev.usage.estimatedTokensSaved + deeperResult.usage.estimatedTokensSaved,
          },
          searchedAt: deeperResult.searchedAt,
        };
      });

      setDeeperRoundNotice(
        addedCount > 0
          ? `Раунд ${nextDepth}: найдено +${addedCount} новых вариантов (добавлены в начало списка)`
          : `Раунд ${nextDepth}: новых уникальных сайтов или видео сверх показанных не нашлось`,
      );
      void refreshStats();
    } catch (err) {
      if (controller.signal.aborted) return;
      setSearchError(
        err instanceof Error ? err.message : 'Не удалось выполнить углублённый поиск',
      );
    } finally {
      if (!controller.signal.aborted) {
        setIsSearchingDeeper(false);
      }
    }
  }, [searchResponse, query, isSearching, isSearchingDeeper, scope, economyMode, clarifications, selectedTitle, refreshStats]);

  const handleDownloadSearchResult = useCallback(
    async (video: VideoSearchResult) => {
      try {
        const job = await apiStartDownload({
          url: video.url,
          title: video.title,
          channel: video.channel,
          thumbnail: video.thumbnail,
          quality,
        });
        setDownloads((prev) => [job, ...prev.filter((j) => j.id !== job.id)]);
        showNotice(`Загрузка «${video.title}» добавлена в очередь`);
      } catch (err) {
        showNotice(
          err instanceof Error ? err.message : 'Не удалось запустить загрузку',
          'error',
        );
      }
    },
    [quality, showNotice],
  );

  const handleDirectDownload = useCallback(
    async (params: { url: string; title?: string; quality: VideoQuality }) => {
      const job = await apiStartDownload(params);
      setDownloads((prev) => [job, ...prev.filter((j) => j.id !== job.id)]);
      setActiveTab('downloads');
      showNotice('Загрузка по ссылке запущена (0 токенов)');
    },
    [showNotice],
  );

  const handleCancelDownload = useCallback(
    async (jobId: string) => {
      try {
        await apiCancelDownload(jobId);
        await refreshDownloads();
      } catch (err) {
        showNotice(
          err instanceof Error ? err.message : 'Не удалось отменить загрузку',
          'error',
        );
      }
    },
    [refreshDownloads, showNotice],
  );

  const handleRetryDownload = useCallback(
    async (job: DownloadJob) => {
      try {
        const nextJob = await apiStartDownload({
          url: job.url,
          title: job.title,
          channel: job.channel,
          thumbnail: job.thumbnail,
          quality: job.quality,
        });
        setDownloads((prev) => [nextJob, ...prev.filter((j) => j.id !== job.id)]);
      } catch (err) {
        showNotice(
          err instanceof Error ? err.message : 'Не удалось повторить загрузку',
          'error',
        );
      }
    },
    [showNotice],
  );

  const handleClearFinishedDownloads = useCallback(async () => {
    await apiClearFinishedDownloads();
    await refreshDownloads();
  }, [refreshDownloads]);

  const handleSearchByTitle = useCallback(
    (title: string) => {
      const clean = title.trim();
      if (!clean) return;
      setQuery(clean);
      setActiveTab('search');
      void handleSearch({ query: clean, economyMode: 'direct' });
    },
    [handleSearch],
  );

  const handleGoogleSignIn = useCallback(async () => {
    setIsGoogleSigningIn(true);
    try {
      const result = await googleSignIn();
      setGoogleUserEmail(result.user.email || result.user.displayName || 'Google аккаунт');
      showNotice('Google Диск подключён — теперь можно выгружать видео для экономии места');
    } catch (err) {
      const message =
        err instanceof Error ? err.message : 'Не удалось войти через Google';
      if (!message.includes('popup-closed-by-user')) {
        showNotice(message, 'error');
      }
    } finally {
      setIsGoogleSigningIn(false);
    }
  }, [showNotice]);

  const handleGoogleLogout = useCallback(async () => {
    await logoutGoogle();
    await apiRevokeDriveSessions();
    setGoogleUserEmail(null);
    showNotice('Google Диск отключён');
  }, [showNotice]);

  const handleWatchLibraryVideo = useCallback(
    async (video: LibraryVideo) => {
      if (video.storageLocation === 'drive') {
        const token = await getAccessToken();
        if (!token) {
          showNotice(
            'Войдите через Google, чтобы смотреть видео с вашего Google Диска',
            'error',
          );
          return;
        }
        try {
          const urls = await apiCreateDriveStreamSession({
            videoId: video.id,
            accessToken: token,
          });
          setPlayingStreamUrls(urls);
          setPlayingVideo(video);
        } catch (err) {
          showNotice(
            err instanceof Error
              ? err.message
              : 'Не удалось открыть видео с Google Диска',
            'error',
          );
        }
        return;
      }

      setPlayingStreamUrls(null);
      setPlayingVideo(video);
    },
    [showNotice],
  );

  const handleOffloadToDrive = useCallback(
    async (videoId: string, deleteLocalAfterUpload: boolean) => {
      const token = await getAccessToken();
      if (!token) {
        showNotice('Войдите через Google, чтобы выгрузить видео на Google Диск', 'error');
        return;
      }
      try {
        prevCompletedOffloadsRef.current.delete(videoId);
        const job = await apiStartDriveOffload({
          videoId,
          accessToken: token,
          deleteLocalAfterUpload,
        });
        setDriveOffloads((prev) => [job, ...prev.filter((j) => j.videoId !== videoId)]);
        showNotice('Выгрузка видео на Google Диск началась…');
      } catch (err) {
        showNotice(
          err instanceof Error
            ? err.message
            : 'Не удалось запустить выгрузку на Google Диск',
          'error',
        );
      }
    },
    [showNotice],
  );

  const handleRestoreFromDrive = useCallback(
    async (videoId: string) => {
      const token = await getAccessToken();
      if (!token) {
        showNotice('Войдите через Google, чтобы вернуть видео на сервер', 'error');
        return;
      }
      setRestoringVideoId(videoId);
      try {
        await apiRestoreFromDrive({ videoId, accessToken: token });
        await refreshLibrary();
        showNotice('Видео возвращено на сервер');
      } catch (err) {
        showNotice(
          err instanceof Error
            ? err.message
            : 'Не удалось вернуть видео с Google Диска',
          'error',
        );
      } finally {
        setRestoringVideoId(null);
      }
    },
    [refreshLibrary, showNotice],
  );

  const handleDeleteLibraryVideo = useCallback(
    async (videoId: string, deleteFromDrive = false) => {
      try {
        const token = deleteFromDrive ? await getAccessToken() : null;
        if (deleteFromDrive && !token) {
          showNotice(
            'Войдите через Google, чтобы удалить файл с Google Диска',
            'error',
          );
          return;
        }
        await apiDeleteLibraryVideo(videoId, {
          deleteFromDrive,
          accessToken: token,
        });
        setLibrary((prev) => prev.filter((v) => v.id !== videoId));
        if (playingVideo?.id === videoId) {
          setPlayingVideo(null);
          setPlayingStreamUrls(null);
        }
        showNotice(
          deleteFromDrive
            ? 'Видео удалено из медиатеки и с Google Диска'
            : 'Видео удалено из медиатеки',
        );
      } catch (err) {
        showNotice(
          err instanceof Error ? err.message : 'Не удалось удалить видео',
          'error',
        );
      }
    },
    [playingVideo, showNotice],
  );

  const handleSaveWatchProgress = useCallback(
    (videoId: string, seconds: number, options?: { keepalive?: boolean }) => {
      const safeSec = Math.max(0, Math.floor(seconds));
      writeLibraryProgressBackup(videoId, safeSec);
      setLibrary((prev) =>
        prev.map((item) =>
          item.id === videoId
            ? { ...item, watchedSeconds: safeSec }
            : item,
        ),
      );
      void apiUpdateWatchProgress(videoId, safeSec, options);
    },
    [],
  );

  const handleSaveWatchHistory = useCallback(
    (payload: WatchHistoryUpsertPayload, options?: { keepalive?: boolean }) => {
      watchHistorySaveSeqRef.current += 1;
      const mySeq = watchHistorySaveSeqRef.current;

      setWatchHistory((prev) => {
        const res = upsertWatchHistoryItem(prev, payload);
        writeWatchBackup({
          id: res.item.id,
          activeUrl: res.item.activeUrl,
          watchedSeconds: res.item.watchedSeconds,
          durationSeconds: res.item.durationSeconds,
          updatedAt: res.item.updatedAt,
        });
        return res.items;
      });

      void apiUpsertWatchHistory(payload, options)
        .then((res) => {
          // Only apply server response if no newer local save occurred while in flight
          if (mySeq === watchHistorySaveSeqRef.current && Array.isArray(res.items)) {
            setWatchHistory(
              reconcileWatchHistoryWithLocalBackup(res.items, readWatchBackups()),
            );
          }
        })
        .catch(() => {
          // Keep optimistic local state & localStorage backup on transient network error
        });
    },
    [],
  );

  const handleRemoveWatchHistory = useCallback(
    (id: string) => {
      setWatchHistory((prev) => removeWatchHistoryItem(prev, id));
      void apiDeleteWatchHistory(id).catch(() => {});
      showNotice('Убрано из «Продолжить просмотр»');
    },
    [showNotice],
  );

  const handleToggleFavorite = useCallback(
    (payload: FavoriteUpsertPayload) => {
      const res = toggleFavoriteItem(favoritesRef.current, payload);
      favoritesRef.current = res.items;
      setFavorites(res.items);

      if (res.added) {
        showNotice(`«${payload.title}» добавлено в «Избранное»`);
        void apiAddFavorite(payload)
          .then((apiRes) => {
            if (Array.isArray(apiRes.items)) {
              favoritesRef.current = apiRes.items;
              setFavorites(apiRes.items);
            }
          })
          .catch(() => {});
      } else {
        showNotice(`«${payload.title}» убрано из «Избранного»`);
        void apiRemoveFavorite(res.item.id)
          .then((apiRes) => {
            if (Array.isArray(apiRes.items)) {
              favoritesRef.current = apiRes.items;
              setFavorites(apiRes.items);
            }
          })
          .catch(() => {});
      }
    },
    [showNotice],
  );

  const handleOpenLibraryWithFilter = useCallback((filter: LibraryFilter = 'all') => {
    setLibraryInitialFilter(filter);
    setActiveTab('library');
  }, []);

  const handlePreviewSearchVideo = useCallback(
    (video: VideoSearchResult) => {
      const expectedId = buildWatchHistoryId({
        seriesUrl: video.hasEpisodes ? video.url : undefined,
        activeUrl: video.url,
      });
      const existing = watchHistory.find((entry) => entry.id === expectedId);
      const epNum = extractEpisodeNumberFromTitle(video.title);
      const resumeSec =
        existing && !existing.completed && existing.watchedSeconds > 5
          ? existing.watchedSeconds
          : 0;

      setWatchContext({
        video,
        seriesUrl: video.hasEpisodes ? video.url : undefined,
        seriesTitle: video.hasEpisodes ? video.title : undefined,
        seriesPoster: video.thumbnail,
        totalEpisodes: video.episodesCount,
        episodeNumber: epNum,
        initialWatchedSeconds: resumeSec,
      });
    },
    [watchHistory],
  );

  const handleResumeWatchItem = useCallback((item: WatchHistoryItem) => {
    const resumeSec = !item.completed && item.watchedSeconds > 5 ? item.watchedSeconds : 0;
    setWatchContext({
      video: {
        id: item.id,
        title: item.activeTitle || item.title,
        url: item.activeUrl,
        platform: item.platform,
        channel: item.channel,
        duration: item.durationSeconds > 0 ? '' : '—',
        durationSeconds: item.durationSeconds || undefined,
        thumbnail: item.thumbnail,
        episodesCount: item.totalEpisodes,
        hasEpisodes: Boolean(item.seriesUrl),
        downloadableHint: 'extractor',
      },
      seriesUrl: item.seriesUrl,
      seriesTitle: item.title,
      seriesPoster: item.thumbnail,
      totalEpisodes: item.totalEpisodes,
      episodeNumber: item.activeEpisodeNumber,
      episodeTitle: item.activeEpisodeTitle,
      initialWatchedSeconds: resumeSec,
    });
  }, []);

  const handleOpenWatchEpisodes = useCallback((item: WatchHistoryItem) => {
    if (!item.seriesUrl) return;
    setEpisodeModalVideo({
      id: item.id,
      title: item.title,
      url: item.seriesUrl,
      platform: item.platform,
      channel: item.channel,
      duration: '—',
      thumbnail: item.thumbnail,
      episodesCount: item.totalEpisodes,
      hasEpisodes: true,
      downloadableHint: 'extractor',
    });
  }, []);

  const handleWatchNextEpisode = useCallback(
    async (item: WatchHistoryItem) => {
      if (!item.seriesUrl) {
        handleResumeWatchItem(item);
        return;
      }
      setLoadingNextWatchId(item.id);
      try {
        const res = await apiFetchEpisodes(item.seriesUrl);
        const { next } = findEpisodeNeighbors(
          res.episodes,
          item.activeEpisodeNumber,
          item.activeUrl,
        );
        const targetEp = next ?? res.episodes[0];
        if (!targetEp) {
          handleResumeWatchItem(item);
          return;
        }
        const epLabel =
          targetEp.title && targetEp.title !== `Серия ${targetEp.number}`
            ? `${res.title || item.title} — Серия ${targetEp.number} (${targetEp.title})`
            : `${res.title || item.title} — Серия ${targetEp.number}`;
        const savedEp = getSavedEpisodeProgress(item, targetEp.downloadUrl, targetEp.number);
        const savedStart =
          savedEp && savedEp.watchedSeconds > 5 && !savedEp.completed
            ? savedEp.watchedSeconds
            : 0;

        setWatchContext({
          video: {
            id: `${item.id}_ep${targetEp.number}`,
            title: epLabel,
            url: targetEp.downloadUrl,
            platform: item.platform,
            channel: item.channel,
            duration: targetEp.duration,
            durationSeconds: targetEp.durationSeconds,
            thumbnail: targetEp.thumbnail || res.poster || item.thumbnail,
            hasEpisodes: false,
            downloadableHint: 'extractor',
          },
          seriesUrl: item.seriesUrl,
          seriesTitle: res.title || item.title,
          seriesPoster: res.poster || item.thumbnail,
          totalEpisodes: res.episodes.length || item.totalEpisodes,
          episodes: res.episodes,
          episodeNumber: targetEp.number,
          episodeTitle: targetEp.title,
          initialWatchedSeconds: savedStart,
        });
      } catch {
        showNotice('Не удалось загрузить следующую серию — открываем список серий', 'error');
        handleOpenWatchEpisodes(item);
      } finally {
        setLoadingNextWatchId(null);
      }
    },
    [handleResumeWatchItem, handleOpenWatchEpisodes, showNotice],
  );

  const handleClearCache = useCallback(async () => {
    const cleared = await apiClearSearchCache();
    await refreshStats();
    showNotice(`Кэш поиска очищен (${cleared})`);
  }, [refreshStats, showNotice]);

  const activeDownloadsCount = downloads.filter(
    (j) => j.status === 'queued' || j.status === 'extracting' || j.status === 'downloading',
  ).length;
  const totalMediaCount = watchHistory.length + favorites.length + library.length;

  const discoveryTopPicksCount = discoveryMessages.reduce(
    (sum, msg) => sum + (msg.topPicks?.length ?? 0),
    0,
  );
  const hasDiscoverySession =
    discoveryMessages.length > 0 || discoverySecondaryTitles.length > 0;

  return (
    <div className="flex min-h-screen flex-col bg-[#F8F9FB] text-slate-900 transition-colors duration-200 dark:bg-[#0B0F17] dark:text-slate-100">
      <TopBar
        activeTab={activeTab}
        onSelectTab={(tab) => {
          if (tab === 'library') setLibraryInitialFilter('all');
          if (tab !== 'search') {
            setIsDiscoveryDrawerOpen(false);
          }
          setActiveTab(tab);
        }}
        libraryCount={totalMediaCount}
        activeDownloadsCount={activeDownloadsCount}
        onOpenDirectUrl={() => setIsDirectModalOpen(true)}
        theme={theme}
        onToggleTheme={handleToggleTheme}
      />

      {notice && (
        <div className="mx-auto mt-4 w-full max-w-[1200px] px-4 sm:px-6">
          <div
            role="status"
            className={`flex items-center justify-between gap-3 rounded-xl border px-4 py-2.5 text-sm font-medium ${
              notice.tone === 'error'
                ? 'border-rose-200 bg-rose-50 text-rose-800 dark:border-rose-900/60 dark:bg-rose-950/60 dark:text-rose-200'
                : 'border-slate-200 bg-white text-slate-800 dark:border-slate-800 dark:bg-[#111827] dark:text-slate-100'
            }`}
          >
            <span>{notice.text}</span>
            <button
              type="button"
              onClick={() => setNotice(null)}
              aria-label="Скрыть уведомление"
              className="rounded p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-700 dark:text-slate-400 dark:hover:bg-slate-800 dark:hover:text-slate-200"
            >
              <X className="h-4 w-4" aria-hidden="true" />
            </button>
          </div>
        </div>
      )}

      <main className="mx-auto w-full max-w-[1200px] flex-1 px-4 py-8 sm:px-6 sm:py-10">
        {activeTab === 'search' && isDiscoveryActive && (
          <DiscoveryModeView
            secondaryTitles={discoverySecondaryTitles}
            topPicksCount={discoveryTopPicksCount}
            messagesCount={discoveryMessages.length}
            isDrawerOpen={isDiscoveryDrawerOpen}
            isLoading={isDiscoveryLoading}
            onOpenDrawer={() => setIsDiscoveryDrawerOpen(true)}
            onExitDiscovery={() => {
              setIsDiscoveryDrawerOpen(false);
              setIsDiscoveryActive(false);
            }}
            onSelectTitle={handleSelectDiscoveryTitle}
          />
        )}

        {activeTab === 'search' && !isDiscoveryActive && (
          <SearchView
            query={query}
            onQueryChange={setQuery}
            scope={scope}
            onScopeChange={setScope}
            economyMode={economyMode}
            onEconomyModeChange={setEconomyMode}
            quality={quality}
            onQualityChange={setQuality}
            isSearching={isSearching}
            isSearchingDeeper={isSearchingDeeper}
            deeperRoundNotice={deeperRoundNotice}
            searchProgress={searchProgress}
            searchProgressLog={searchProgressLog}
            searchError={searchError}
            searchResponse={searchResponse}
            clarifications={clarifications}
            onSearch={handleSearch}
            onSearchDeeper={() => void handleSearchDeeper()}
            onClarifySearch={handleClarifySearch}
            onResetClarifications={handleResetClarifications}
            onSelectTitleSuggestion={handleSelectTitleSuggestion}
            library={library}
            watchHistory={watchHistory}
            favorites={favorites}
            loadingNextWatchId={loadingNextWatchId}
            downloads={downloads}
            onDownloadVideo={handleDownloadSearchResult}
            onOpenEpisodes={setEpisodeModalVideo}
            onPreviewVideo={handlePreviewSearchVideo}
            onWatchVideo={(v) => void handleWatchLibraryVideo(v)}
            onResumeWatch={handleResumeWatchItem}
            onWatchNextEpisode={(item) => void handleWatchNextEpisode(item)}
            onOpenWatchEpisodes={handleOpenWatchEpisodes}
            onRemoveWatchHistory={handleRemoveWatchHistory}
            onToggleFavorite={handleToggleFavorite}
            onGoToLibrary={(initialFilter) => handleOpenLibraryWithFilter(initialFilter ?? 'all')}
            onOpenDirectUrl={() => setIsDirectModalOpen(true)}
            hasDiscoverySession={hasDiscoverySession}
            discoverySecondaryCount={discoverySecondaryTitles.length}
            onOpenDiscoveryMode={handleOpenDiscoveryMode}
          />
        )}

        {activeTab === 'library' && (
          <LibraryView
            videos={library}
            watchHistory={watchHistory}
            favorites={favorites}
            downloads={downloads}
            quality={quality}
            initialFilter={libraryInitialFilter}
            loadingNextWatchId={loadingNextWatchId}
            isLoading={isLibraryLoading}
            googleUserEmail={googleUserEmail}
            isGoogleSigningIn={isGoogleSigningIn}
            driveOffloads={driveOffloads}
            restoringVideoId={restoringVideoId}
            onGoogleSignIn={() => void handleGoogleSignIn()}
            onGoogleLogout={() => void handleGoogleLogout()}
            onOffloadToDrive={(id, removeLocal) => void handleOffloadToDrive(id, removeLocal)}
            onRestoreFromDrive={(id) => void handleRestoreFromDrive(id)}
            onWatch={(v) => void handleWatchLibraryVideo(v)}
            onPreviewVideo={handlePreviewSearchVideo}
            onDownloadVideo={handleDownloadSearchResult}
            onOpenEpisodes={setEpisodeModalVideo}
            onDelete={(id, removeDrive) => void handleDeleteLibraryVideo(id, removeDrive)}
            onResumeWatch={handleResumeWatchItem}
            onWatchNextEpisode={(item) => void handleWatchNextEpisode(item)}
            onOpenWatchEpisodes={handleOpenWatchEpisodes}
            onRemoveWatchHistory={handleRemoveWatchHistory}
            onToggleFavorite={handleToggleFavorite}
            onGoToSearch={() => setActiveTab('search')}
            onOpenDirectUrl={() => setIsDirectModalOpen(true)}
          />
        )}

        {activeTab === 'downloads' && (
          <DownloadsView
            jobs={downloads}
            library={library}
            onCancel={handleCancelDownload}
            onDelete={handleCancelDownload}
            onRetry={handleRetryDownload}
            onSearchByTitle={handleSearchByTitle}
            onClearFinished={handleClearFinishedDownloads}
            onWatch={(v) => void handleWatchLibraryVideo(v)}
            onOpenDirectUrl={() => setIsDirectModalOpen(true)}
          />
        )}

        {activeTab === 'tokens' && (
          <TokenEconomyView
            stats={tokenStats}
            economyMode={economyMode}
            onEconomyModeChange={setEconomyMode}
            onClearCache={handleClearCache}
          />
        )}
      </main>

      <footer className="border-t border-slate-200/80 bg-white py-5 dark:border-slate-800/90 dark:bg-[#0F1521]">
        <div className="mx-auto flex max-w-[1200px] flex-wrap items-center justify-between gap-3 px-4 text-xs text-slate-500 sm:px-6 dark:text-slate-400">
          <span>Кадр · Поиск и локальный просмотр видео без рекламы</span>
          <div className="flex items-center gap-4">
            <button
              type="button"
              onClick={() => setActiveTab('tokens')}
              className="hover:text-slate-900 dark:hover:text-slate-100"
            >
              Экономия токенов
            </button>
            <button
              type="button"
              onClick={() => setActiveTab('library')}
              className="hover:text-slate-900 dark:hover:text-slate-100"
            >
              Медиатека ({totalMediaCount})
            </button>
          </div>
        </div>
      </footer>

      <VideoPlayerModal
        video={playingVideo}
        customStreamUrl={playingStreamUrls?.streamUrl}
        customDownloadUrl={playingStreamUrls?.downloadUrl}
        onClose={() => {
          setPlayingVideo(null);
          setPlayingStreamUrls(null);
        }}
        onSaveProgress={handleSaveWatchProgress}
      />

      <EpisodePickerModal
        video={episodeModalVideo}
        quality={quality}
        onQualityChange={setQuality}
        library={library}
        downloads={downloads}
        watchHistory={watchHistory}
        isFavorite={Boolean(episodeModalVideo && isUrlFavorited(favorites, episodeModalVideo.url))}
        onToggleFavorite={handleToggleFavorite}
        onClose={() => setEpisodeModalVideo(null)}
        onDownloadEpisode={handleDownloadSearchResult}
        onWatchEpisode={(ctx) => {
          setEpisodeModalVideo(null);
          setWatchContext(ctx);
        }}
        onWatchVideo={(v) => void handleWatchLibraryVideo(v)}
      />

      <VideoPreviewModal
        context={watchContext}
        quality={quality}
        onQualityChange={setQuality}
        library={library}
        downloads={downloads}
        watchHistory={watchHistory}
        isFavorite={Boolean(
          watchContext &&
            isUrlFavorited(favorites, watchContext.seriesUrl || watchContext.video.url),
        )}
        onToggleFavorite={handleToggleFavorite}
        onClose={() => setWatchContext(null)}
        onDownload={handleDownloadSearchResult}
        onWatchLibraryVideo={(v) => void handleWatchLibraryVideo(v)}
        onOpenEpisodes={setEpisodeModalVideo}
        onSelectContext={(next) => setWatchContext(next)}
        onSaveWatchHistory={handleSaveWatchHistory}
      />

      <DirectUrlModal
        isOpen={isDirectModalOpen}
        defaultQuality={quality}
        onClose={() => setIsDirectModalOpen(false)}
        onSubmit={handleDirectDownload}
      />

      <DiscoveryChatDrawer
        isOpen={activeTab === 'search' && isDiscoveryActive && isDiscoveryDrawerOpen}
        onClose={() => setIsDiscoveryDrawerOpen(false)}
        messages={discoveryMessages}
        secondaryCount={discoverySecondaryTitles.length}
        isLoading={isDiscoveryLoading}
        error={discoveryError}
        onSendMessage={(text) => void sendDiscoveryTurn(text)}
        onRetryLast={handleRetryDiscoveryTurn}
        onResetSession={handleResetDiscoverySession}
        onSelectTitle={handleSelectDiscoveryTitle}
      />

      <OfflineIndicator />
    </div>
  );
}

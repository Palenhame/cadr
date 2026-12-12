import { type FormEvent, useEffect, useMemo, useState } from 'react';
import {
  AlertCircle,
  Check,
  Download,
  ExternalLink,
  Film,
  Heart,
  ListVideo,
  Loader2,
  Play,
  RefreshCw,
  Search,
  Sparkles,
} from 'lucide-react';
import type {
  DownloadJob,
  EconomyMode,
  FavoriteItem,
  FavoriteUpsertPayload,
  LibraryVideo,
  ReleaseStatus,
  SearchClarificationTurn,
  SearchProgressEvent,
  SearchResponse,
  SearchScope,
  TitleSuggestionCard,
  VideoQuality,
  VideoSearchResult,
  WatchHistoryItem,
} from '../shared/types';
import {
  extractHostnameLabel,
  formatBytes,
  formatEstimatedSize,
  isSafeHttpUrl,
  MAX_TOTAL_MEDIA_BYTES,
  platformLabel,
} from '../shared/videoUtils';
import {
  favoriteFromSearchResult,
  favoriteFromWatchHistory,
  isUrlFavorited,
} from '../shared/favorites';
import { normalizeWatchUrlKey } from '../shared/watchHistory';
import { apiPrefetchPreview } from '../lib/api';
import { HERO_CINEMA_IMAGE, platformAccentClass } from '../lib/covers';
import { ContinueWatchingCard } from './ContinueWatchingCard';
import { FavoriteCard } from './FavoriteCard';
import { SearchClarificationBox } from './SearchClarificationBox';
import { TitleSuggestionsModal } from './TitleSuggestionsPanel';
import { VideoThumbnail } from './VideoThumbnail';

interface SearchViewProps {
  query: string;
  onQueryChange: (val: string) => void;
  scope: SearchScope;
  onScopeChange: (scope: SearchScope) => void;
  economyMode: EconomyMode;
  onEconomyModeChange: (mode: EconomyMode) => void;
  quality: VideoQuality;
  onQualityChange: (q: VideoQuality) => void;
  isSearching: boolean;
  isSearchingDeeper: boolean;
  deeperRoundNotice: string | null;
  searchProgress: SearchProgressEvent | null;
  searchProgressLog: SearchProgressEvent[];
  searchError: string | null;
  searchResponse: SearchResponse | null;
  clarifications: SearchClarificationTurn[];
  onSearch: (override?: {
    query?: string;
    economyMode?: EconomyMode;
    forceRefresh?: boolean;
    clarifications?: SearchClarificationTurn[];
  }) => void;
  onSearchDeeper: () => void;
  onClarifySearch: (question: string, answer: string) => void;
  onResetClarifications: () => void;
  onSelectTitleSuggestion: (suggestion: TitleSuggestionCard) => void;
  library: LibraryVideo[];
  watchHistory: WatchHistoryItem[];
  favorites: FavoriteItem[];
  loadingNextWatchId: string | null;
  downloads: DownloadJob[];
  onDownloadVideo: (video: VideoSearchResult) => void;
  onOpenEpisodes: (video: VideoSearchResult) => void;
  onPreviewVideo: (video: VideoSearchResult) => void;
  onWatchVideo: (video: LibraryVideo) => void;
  onResumeWatch: (item: WatchHistoryItem) => void;
  onWatchNextEpisode: (item: WatchHistoryItem) => void;
  onOpenWatchEpisodes: (item: WatchHistoryItem) => void;
  onRemoveWatchHistory: (id: string) => void;
  onToggleFavorite: (payload: FavoriteUpsertPayload) => void;
  onGoToLibrary: (initialFilter?: 'all' | 'favorites') => void;
  onOpenDirectUrl: () => void;
  hasDiscoverySession?: boolean;
  discoverySecondaryCount?: number;
  onOpenDiscoveryMode: (initialQuery?: string) => void;
}

const SCOPE_OPTIONS: Array<{ id: SearchScope; label: string }> = [
  { id: 'priority', label: 'Все площадки' },
  { id: 'movies', label: 'Фильмы и мульты' },
  { id: 'anime', label: 'Аниме' },
  { id: 'vk', label: 'VK Видео' },
  { id: 'rutube', label: 'Rutube' },
];

const SUGGESTED_QUERIES = [
  'Монолог фармацевта 1 сезон',
  'Киберпанк Бегущие по краю',
  'Шрек мультфильм',
  'Унесённые призраками',
];

const RELEASE_STATUS_META: Record<
  ReleaseStatus,
  { label: string; dotClass: string; textClass: string }
> = {
  released: {
    label: 'Вышел полностью',
    dotClass: 'bg-emerald-500',
    textClass: 'text-emerald-700 dark:text-emerald-400',
  },
  ongoing: {
    label: 'Выходит не полностью (онгоинг)',
    dotClass: 'bg-amber-500',
    textClass: 'text-amber-700 dark:text-amber-400',
  },
  not_released: {
    label: 'Ещё не вышел',
    dotClass: 'bg-violet-500',
    textClass: 'text-violet-700 dark:text-violet-400',
  },
  unknown: {
    label: 'Дата выхода неизвестна',
    dotClass: 'bg-slate-400',
    textClass: 'text-slate-600 dark:text-slate-300',
  },
};

function normalizeTitleCoreForDidYouMean(text: string): string {
  return text
    .toLowerCase()
    .replace(/ё/g, 'е')
    .replace(/[«»"'`()[\]]/g, '')
    .replace(
      /(?<![a-zа-яё0-9])(?:\d{1,2}\s*(?:сезон[а-яё]*|сери[ияй][а-яё]*|част[ьи][а-яё]*|season|part|cour|s\d{1,2}|e\d{1,3})|(?:сезон|серия|часть|season|part|cour)\s*\d{1,2}|s\d{1,2}(?:e\d{1,3})?)(?![a-zа-яё0-9])/gi,
      ' ',
    )
    .replace(
      /(?<![a-zа-яё0-9])(?:аниме|anime|сериал|series|дорама|dorama|kdrama|cdrama|фильм|movie|film|мультфильм|мультсериал|мультик|cartoon|смотреть|онлайн|бесплатно|все\s+серии|полностью|озвучка|субтитры|hd|1080p|720p|4k)(?![a-zа-яё0-9])/gi,
      ' ',
    )
    .replace(/(?<![a-zа-яё0-9])(?:19\d{2}|20\d{2})(?![a-zа-яё0-9])/g, ' ')
    .replace(/[-–—:|/.,!?]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function SearchView({
  query,
  onQueryChange,
  scope,
  onScopeChange,
  economyMode,
  onEconomyModeChange,
  quality,
  onQualityChange,
  isSearching,
  isSearchingDeeper,
  deeperRoundNotice,
  searchProgress,
  searchProgressLog,
  searchError,
  searchResponse,
  clarifications,
  onSearch,
  onSearchDeeper,
  onClarifySearch,
  onResetClarifications,
  onSelectTitleSuggestion,
  library,
  watchHistory,
  favorites,
  loadingNextWatchId,
  downloads,
  onDownloadVideo,
  onOpenEpisodes,
  onPreviewVideo,
  onWatchVideo,
  onResumeWatch,
  onWatchNextEpisode,
  onOpenWatchEpisodes,
  onRemoveWatchHistory,
  onToggleFavorite,
  onGoToLibrary,
  onOpenDirectUrl,
  hasDiscoverySession = false,
  discoverySecondaryCount = 0,
  onOpenDiscoveryMode,
}: SearchViewProps) {
  const [validationError, setValidationError] = useState<string | null>(null);
  const [visibleCount, setVisibleCount] = useState(24);
  const [isSuggestionsModalOpen, setIsSuggestionsModalOpen] = useState(false);

  useEffect(() => {
    setVisibleCount((prev) =>
      (searchResponse?.searchDepth ?? 1) > 1 ? Math.max(prev, 36) : 24,
    );
  }, [searchResponse?.searchedAt, searchResponse?.query, searchResponse?.searchDepth]);

  useEffect(() => {
    const hasSuggestions = Boolean(
      searchResponse?.titleSuggestions && searchResponse.titleSuggestions.length > 0,
    );
    const shouldAutoOpen = Boolean(
      hasSuggestions && searchResponse?.deepAnalysis?.isBroadQuery === true,
    );
    setIsSuggestionsModalOpen(shouldAutoOpen);
  }, [searchResponse?.searchedAt, searchResponse?.query]);

  const filteredSuggestedTitles = useMemo(() => {
    const raw = searchResponse?.suggestedTitles;
    if (!raw || raw.length === 0) return [];
    const queryCore = normalizeTitleCoreForDidYouMean(searchResponse.query || '');
    return raw.filter((title) => {
      const titleCore = normalizeTitleCoreForDidYouMean(title);
      return !queryCore || titleCore !== queryCore;
    });
  }, [searchResponse?.query, searchResponse?.suggestedTitles]);

  const effectiveCorrectedQuery = useMemo(() => {
    const corrected = searchResponse?.correctedQuery;
    if (!corrected) return undefined;
    const queryCore = normalizeTitleCoreForDidYouMean(searchResponse.query || '');
    const correctedCore = normalizeTitleCoreForDidYouMean(corrected);
    if (queryCore && correctedCore === queryCore) return undefined;
    return corrected;
  }, [searchResponse?.query, searchResponse?.correctedQuery]);

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    if (!query.trim()) {
      setValidationError('Введите тему или название видео для поиска');
      return;
    }
    setValidationError(null);
    onSearch();
  };

  const handleQuickTopic = (topic: string) => {
    setValidationError(null);
    onQueryChange(topic);
    onSearch({ query: topic });
  };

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

  const hasResults = Boolean(searchResponse);

  return (
    <div className="space-y-10">
      {/* Hero / Search Header */}
      {!hasResults && !isSearching ? (
        <section className="grid grid-cols-1 items-stretch gap-8 lg:grid-cols-12">
          <div className="flex flex-col justify-center space-y-6 lg:col-span-7">
            <div className="space-y-3">
              <p className="text-sm font-medium text-[#2563EB] dark:text-blue-400">
                VK Видео · Rutube · AnimeVost · AniLibria · Anime365 · YummyAnime · PeerTube · Dailymotion
              </p>
              <h1 className="text-3xl font-bold tracking-tight text-slate-950 sm:text-4xl lg:text-[42px] lg:leading-[1.12] dark:text-white">
                Фильмы, мультфильмы и аниме без рекламы в один клик
              </h1>
              <p className="max-w-xl text-base leading-relaxed text-slate-600 dark:text-slate-400">
                Глубокий поиск через GigaChat с вариантами, кадрами и уточнением запроса или
                прямой поиск по 11 площадкам за 0 токенов — без рекламы, с выбором серий и
                локальным плеером.
              </p>
            </div>

            <form onSubmit={handleSubmit} noValidate className="space-y-4">
              <div className="flex flex-col gap-2.5 sm:flex-row">
                <label htmlFor="video-search-input" className="sr-only">
                  Поисковый запрос
                </label>
                <div className="relative flex-1">
                  <Search
                    className="pointer-events-none absolute top-1/2 left-3.5 h-5 w-5 -translate-y-1/2 text-slate-400 dark:text-slate-500"
                    aria-hidden="true"
                  />
                  <input
                    id="video-search-input"
                    type="search"
                    value={query}
                    onChange={(e) => {
                      onQueryChange(e.target.value);
                      if (validationError) setValidationError(null);
                    }}
                    placeholder="Например: Монолог фармацевта 1 сезон, Шрек, Унесённые призраками..."
                    className="min-h-[48px] w-full rounded-xl border border-slate-200 bg-white py-3 pr-4 pl-11 text-base text-slate-900 placeholder:text-slate-400 focus:border-[#2563EB] focus:ring-2 focus:ring-[#2563EB]/20 focus:outline-none dark:border-slate-700/90 dark:bg-[#111827] dark:text-slate-100 dark:placeholder:text-slate-500"
                  />
                </div>
                <div className="flex shrink-0 flex-wrap gap-2 sm:flex-nowrap">
                  <button
                    type="submit"
                    className="inline-flex min-h-[48px] flex-1 shrink-0 items-center justify-center gap-2 whitespace-nowrap rounded-xl bg-slate-950 px-6 py-3 text-sm font-semibold text-white transition-colors duration-150 hover:bg-slate-800 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-slate-950 sm:flex-initial dark:bg-[#2563EB] dark:hover:bg-[#1D4ED8] dark:focus-visible:outline-blue-500"
                  >
                    <Search className="h-4 w-4" aria-hidden="true" />
                    <span>Найти видео</span>
                  </button>
                  <button
                    type="button"
                    data-testid="open-discovery-mode-btn"
                    onClick={() => onOpenDiscoveryMode(query.trim() || undefined)}
                    className="inline-flex min-h-[48px] shrink-0 items-center justify-center gap-1.5 whitespace-nowrap rounded-xl border border-slate-200 bg-white px-4 py-3 text-sm font-semibold text-slate-800 transition-colors duration-150 hover:border-[#2563EB] hover:text-[#2563EB] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#2563EB] dark:border-slate-700 dark:bg-[#111827] dark:text-slate-100 dark:hover:border-blue-500 dark:hover:text-blue-400"
                  >
                    <Sparkles className="h-4 w-4 text-[#2563EB] dark:text-blue-400" aria-hidden="true" />
                    <span>Что посмотреть</span>
                  </button>
                </div>
              </div>

              {validationError && (
                <p
                  role="alert"
                  className="flex items-center gap-1.5 text-sm font-medium text-rose-600 dark:text-rose-400"
                >
                  <AlertCircle className="h-4 w-4 shrink-0" aria-hidden="true" />
                  <span>{validationError}</span>
                </p>
              )}

              {/* Interactive filter controls */}
              <div className="flex flex-col gap-2.5 pt-1">
                <div
                  role="group"
                  aria-label="Приоритет площадок"
                  className="grid grid-cols-2 gap-1 rounded-lg bg-slate-200/70 p-1 sm:inline-flex sm:w-fit sm:flex-wrap sm:items-center dark:bg-slate-800/80"
                >
                  {SCOPE_OPTIONS.map((opt) => (
                    <button
                      key={opt.id}
                      type="button"
                      onClick={() => onScopeChange(opt.id)}
                      aria-pressed={scope === opt.id}
                      className={`min-h-[36px] shrink-0 whitespace-nowrap rounded-md px-3 py-1.5 text-xs font-semibold transition-colors duration-150 ${
                        scope === opt.id
                          ? 'bg-white text-slate-950 shadow-xs dark:bg-[#1E293B] dark:text-white'
                          : 'text-slate-600 hover:text-slate-950 dark:text-slate-400 dark:hover:text-slate-100'
                      }`}
                    >
                      {opt.label}
                    </button>
                  ))}
                </div>

                <div
                  role="group"
                  aria-label="Режим поиска"
                  className="grid grid-cols-3 gap-1 rounded-lg bg-slate-200/70 p-1 sm:inline-flex sm:w-fit sm:flex-wrap sm:items-center dark:bg-slate-800/80"
                >
                  <button
                    type="button"
                    onClick={() => onEconomyModeChange('gigachat')}
                    aria-pressed={economyMode === 'gigachat'}
                    className={`min-h-[36px] shrink-0 whitespace-nowrap rounded-md px-3 py-1.5 text-xs font-semibold transition-colors duration-150 ${
                      economyMode === 'gigachat'
                        ? 'bg-white text-emerald-700 shadow-xs dark:bg-[#1E293B] dark:text-emerald-400'
                        : 'text-slate-600 hover:text-slate-950 dark:text-slate-400 dark:hover:text-slate-100'
                    }`}
                  >
                    GigaChat Глубокий
                  </button>
                  <button
                    type="button"
                    onClick={() => onEconomyModeChange('gigachat_fast')}
                    aria-pressed={economyMode === 'gigachat_fast'}
                    className={`min-h-[36px] shrink-0 whitespace-nowrap rounded-md px-3 py-1.5 text-xs font-semibold transition-colors duration-150 ${
                      economyMode === 'gigachat_fast'
                        ? 'bg-white text-[#2563EB] shadow-xs dark:bg-[#1E293B] dark:text-blue-400'
                        : 'text-slate-600 hover:text-slate-950 dark:text-slate-400 dark:hover:text-slate-100'
                    }`}
                  >
                    GigaChat Быстрый
                  </button>
                  <button
                    type="button"
                    onClick={() => onEconomyModeChange('direct')}
                    aria-pressed={economyMode === 'direct'}
                    className={`min-h-[36px] shrink-0 whitespace-nowrap rounded-md px-3 py-1.5 text-xs font-semibold transition-colors duration-150 ${
                      economyMode === 'direct'
                        ? 'bg-white text-emerald-700 shadow-xs dark:bg-[#1E293B] dark:text-emerald-400'
                        : 'text-slate-600 hover:text-slate-950 dark:text-slate-400 dark:hover:text-slate-100'
                    }`}
                  >
                    Прямой (0 ток.)
                  </button>
                </div>
              </div>
            </form>

            {/* Quick topic buttons */}
            <div className="space-y-2 pt-1">
              <p className="text-xs font-medium text-slate-500 dark:text-slate-400">Популярные запросы</p>
              <div className="flex flex-wrap gap-x-5 gap-y-2">
                {SUGGESTED_QUERIES.map((topic) => (
                  <button
                    key={topic}
                    type="button"
                    onClick={() => handleQuickTopic(topic)}
                    className="text-left text-sm font-medium text-slate-700 underline decoration-slate-300 underline-offset-4 transition-colors hover:text-[#2563EB] hover:decoration-[#2563EB] dark:text-slate-300 dark:decoration-slate-700 dark:hover:text-blue-400 dark:hover:decoration-blue-400"
                  >
                    {topic}
                  </button>
                ))}
              </div>
            </div>
          </div>

          {/* Right column: matching height editorial screening frame */}
          <div className="overflow-hidden rounded-2xl border border-slate-200 bg-slate-900 lg:col-span-5 dark:border-slate-800">
            <img
              src={HERO_CINEMA_IMAGE}
              alt="Минималистичная монтажная студия с экраном для спокойного просмотра видео"
              referrerPolicy="no-referrer"
              className="h-64 w-full object-cover lg:h-full"
            />
          </div>
        </section>
      ) : (
        /* Compact sticky-style workspace search bar once results are displayed */
        <section className="space-y-4 border-b border-slate-200 pb-6 dark:border-slate-800">
          <form onSubmit={handleSubmit} noValidate className="space-y-3">
            <div className="flex flex-col gap-2.5 sm:flex-row">
              <label htmlFor="video-search-input" className="sr-only">
                Поисковый запрос
              </label>
              <div className="relative flex-1">
                <Search
                  className="pointer-events-none absolute top-1/2 left-3.5 h-5 w-5 -translate-y-1/2 text-slate-400 dark:text-slate-500"
                  aria-hidden="true"
                />
                <input
                  id="video-search-input"
                  type="search"
                  value={query}
                  onChange={(e) => {
                    onQueryChange(e.target.value);
                    if (validationError) setValidationError(null);
                  }}
                  placeholder="Фильмы, мультфильмы, аниме по всем площадкам..."
                  className="min-h-[46px] w-full rounded-xl border border-slate-200 bg-white py-2.5 pr-4 pl-11 text-base text-slate-900 placeholder:text-slate-400 focus:border-[#2563EB] focus:ring-2 focus:ring-[#2563EB]/20 focus:outline-none dark:border-slate-700/90 dark:bg-[#111827] dark:text-slate-100 dark:placeholder:text-slate-500"
                />
              </div>
              <div className="flex shrink-0 flex-wrap gap-2 sm:flex-nowrap">
                <button
                  type="submit"
                  disabled={isSearching}
                  className="inline-flex min-h-[46px] flex-1 shrink-0 items-center justify-center gap-2 whitespace-nowrap rounded-xl bg-slate-950 px-6 py-2.5 text-sm font-semibold text-white transition-colors hover:bg-slate-800 disabled:opacity-60 sm:flex-initial dark:bg-[#2563EB] dark:hover:bg-[#1D4ED8]"
                >
                  {isSearching ? (
                    <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
                  ) : (
                    <Search className="h-4 w-4" aria-hidden="true" />
                  )}
                  <span>{isSearching ? 'Поиск…' : 'Найти'}</span>
                </button>
                <button
                  type="button"
                  data-testid="open-discovery-mode-btn"
                  onClick={() => onOpenDiscoveryMode()}
                  className="inline-flex min-h-[46px] shrink-0 items-center justify-center gap-1.5 whitespace-nowrap rounded-xl border border-slate-200 bg-white px-3.5 py-2.5 text-sm font-semibold text-slate-800 transition-colors hover:border-[#2563EB] hover:text-[#2563EB] dark:border-slate-700 dark:bg-[#111827] dark:text-slate-100 dark:hover:border-blue-500 dark:hover:text-blue-400"
                >
                  <Sparkles className="h-4 w-4 text-[#2563EB] dark:text-blue-400" aria-hidden="true" />
                  <span>Что посмотреть</span>
                </button>
              </div>
            </div>

            {validationError && (
              <p
                role="alert"
                className="flex items-center gap-1.5 text-sm font-medium text-rose-600 dark:text-rose-400"
              >
                <AlertCircle className="h-4 w-4 shrink-0" aria-hidden="true" />
                <span>{validationError}</span>
              </p>
            )}

            <div className="flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
              <div className="flex flex-col gap-2.5 sm:flex-row sm:flex-wrap sm:items-center">
                <div
                  role="group"
                  aria-label="Приоритет площадок"
                  className="grid w-full grid-cols-2 gap-1 rounded-lg bg-slate-200/70 p-1 sm:inline-flex sm:w-fit sm:flex-wrap sm:items-center dark:bg-slate-800/80"
                >
                  {SCOPE_OPTIONS.map((opt) => (
                    <button
                      key={opt.id}
                      type="button"
                      onClick={() => onScopeChange(opt.id)}
                      aria-pressed={scope === opt.id}
                      className={`min-h-[34px] shrink-0 whitespace-nowrap rounded-md px-2.5 py-1 text-xs font-semibold transition-colors sm:px-3 ${
                        scope === opt.id
                          ? 'bg-white text-slate-950 shadow-xs dark:bg-[#1E293B] dark:text-white'
                          : 'text-slate-600 hover:text-slate-950 dark:text-slate-400 dark:hover:text-slate-100'
                      }`}
                    >
                      {opt.label}
                    </button>
                  ))}
                </div>

                <div
                  role="group"
                  aria-label="Режим поиска"
                  className="grid w-full grid-cols-3 gap-1 rounded-lg bg-slate-200/70 p-1 sm:inline-flex sm:w-fit sm:flex-wrap sm:items-center dark:bg-slate-800/80"
                >
                  <button
                    type="button"
                    onClick={() => onEconomyModeChange('gigachat')}
                    aria-pressed={economyMode === 'gigachat'}
                    className={`min-h-[34px] shrink-0 whitespace-nowrap rounded-md px-2 py-1 text-xs font-semibold transition-colors sm:px-3 ${
                      economyMode === 'gigachat'
                        ? 'bg-white text-emerald-700 shadow-xs dark:bg-[#1E293B] dark:text-emerald-400'
                        : 'text-slate-600 hover:text-slate-950 dark:text-slate-400 dark:hover:text-slate-100'
                    }`}
                  >
                    GigaChat Глубокий
                  </button>
                  <button
                    type="button"
                    onClick={() => onEconomyModeChange('gigachat_fast')}
                    aria-pressed={economyMode === 'gigachat_fast'}
                    className={`min-h-[34px] shrink-0 whitespace-nowrap rounded-md px-2 py-1 text-xs font-semibold transition-colors sm:px-3 ${
                      economyMode === 'gigachat_fast'
                        ? 'bg-white text-[#2563EB] shadow-xs dark:bg-[#1E293B] dark:text-blue-400'
                        : 'text-slate-600 hover:text-slate-950 dark:text-slate-400 dark:hover:text-slate-100'
                    }`}
                  >
                    GigaChat Быстрый
                  </button>
                  <button
                    type="button"
                    onClick={() => onEconomyModeChange('direct')}
                    aria-pressed={economyMode === 'direct'}
                    className={`min-h-[34px] shrink-0 whitespace-nowrap rounded-md px-2 py-1 text-xs font-semibold transition-colors sm:px-3 ${
                      economyMode === 'direct'
                        ? 'bg-white text-emerald-700 shadow-xs dark:bg-[#1E293B] dark:text-emerald-400'
                        : 'text-slate-600 hover:text-slate-950 dark:text-slate-400 dark:hover:text-slate-100'
                    }`}
                  >
                    Прямой (0 ток.)
                  </button>
                </div>
              </div>

              {/* Video quality selector */}
              <div className="flex items-center justify-between gap-2 text-xs text-slate-600 sm:justify-start dark:text-slate-400">
                <label htmlFor="quality-select" className="shrink-0 font-medium">
                  Качество видео:
                </label>
                <select
                  id="quality-select"
                  value={quality}
                  onChange={(e) => onQualityChange(e.target.value as VideoQuality)}
                  className="min-h-[36px] rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-xs font-semibold text-slate-800 focus:border-[#2563EB] focus:outline-none dark:border-slate-700 dark:bg-[#111827] dark:text-slate-100"
                >
                  <option value="best">Максимальное</option>
                  <option value="720p">720p HD</option>
                  <option value="480p">480p Эконом</option>
                </select>
              </div>
            </div>
          </form>
        </section>
      )}

      {/* Search error state */}
      {searchError && (
        <div
          role="alert"
          className="flex flex-col justify-between gap-4 rounded-xl border border-rose-200 bg-rose-50/70 p-4 text-sm text-rose-900 sm:flex-row sm:items-center dark:border-rose-900/60 dark:bg-rose-950/50 dark:text-rose-200"
        >
          <div className="flex items-start gap-3">
            <AlertCircle
              className="mt-0.5 h-5 w-5 shrink-0 text-rose-600 dark:text-rose-400"
              aria-hidden="true"
            />
            <div className="space-y-0.5">
              <p className="font-semibold">Не удалось выполнить поиск</p>
              <p className="text-rose-800 dark:text-rose-300">{searchError}</p>
            </div>
          </div>
          <div className="flex shrink-0 flex-wrap items-center gap-2">
            {economyMode !== 'direct' && (
              <button
                type="button"
                onClick={() => {
                  onEconomyModeChange('direct');
                  onSearch({ economyMode: 'direct' });
                }}
                className="min-h-[38px] shrink-0 whitespace-nowrap rounded-lg bg-slate-950 px-4 py-1.5 text-xs font-semibold text-white transition-colors hover:bg-slate-800 dark:bg-slate-100 dark:text-slate-950 dark:hover:bg-white"
              >
                Прямой поиск (0 токенов)
              </button>
            )}
            <button
              type="button"
              onClick={() => onSearch()}
              className="min-h-[38px] shrink-0 whitespace-nowrap rounded-lg border border-rose-300 bg-white px-4 py-1.5 text-xs font-semibold text-rose-800 transition-colors hover:bg-rose-50 dark:border-rose-800 dark:bg-rose-950/70 dark:text-rose-200 dark:hover:bg-rose-900/60"
            >
              Повторить
            </button>
          </div>
        </div>
      )}

      {/* Live search progress timeline + subtle loading skeleton */}
      {isSearching && (
        <section aria-busy="true" aria-label="Ход выполнения поиска" className="space-y-6">
          <div
            role="status"
            aria-live="polite"
            data-testid="search-progress-panel"
            className="rounded-2xl border border-slate-200 bg-white p-5 sm:p-6 dark:border-slate-800 dark:bg-[#111827]"
          >
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div className="flex items-start gap-3">
                <Loader2
                  className="mt-0.5 h-5 w-5 shrink-0 animate-spin text-[#2563EB] dark:text-blue-400"
                  aria-hidden="true"
                />
                <div className="space-y-1">
                  <p className="text-base font-semibold text-slate-950 dark:text-white">
                    {searchProgress?.title || 'Выполняем поиск видео…'}
                  </p>
                  {searchProgress?.detail && (
                    <p className="text-sm text-slate-600 dark:text-slate-400">
                      {searchProgress.detail}
                    </p>
                  )}
                </div>
              </div>
              {searchProgress && searchProgress.totalSteps > 1 && (
                <span className="shrink-0 font-mono text-xs font-medium text-slate-500 tabular-nums dark:text-slate-400">
                  Шаг {Math.min(searchProgress.step, searchProgress.totalSteps)} из{' '}
                  {searchProgress.totalSteps}
                </span>
              )}
            </div>

            {/* Clean progress bar */}
            {searchProgress && searchProgress.totalSteps > 1 && (
              <div className="mt-4 h-1.5 w-full overflow-hidden rounded-full bg-slate-100 dark:bg-slate-800">
                <div
                  className="h-full rounded-full bg-[#2563EB] transition-all duration-300 dark:bg-blue-500"
                  style={{
                    width: `${Math.max(
                      12,
                      Math.min(100, Math.round((searchProgress.step / searchProgress.totalSteps) * 100)),
                    )}%`,
                  }}
                />
              </div>
            )}

            {/* Live metadata discovered so far */}
            {(searchProgress?.mediaTypeLabel ||
              (searchProgress?.queries && searchProgress.queries.length > 0) ||
              typeof searchProgress?.candidatesCount === 'number') && (
              <div className="mt-4 flex flex-wrap items-center gap-x-4 gap-y-1.5 border-t border-slate-100 pt-3.5 text-xs text-slate-600 dark:border-slate-800/80 dark:text-slate-400">
                {searchProgress.mediaTypeLabel && (
                  <span>
                    Определён тип:{' '}
                    <strong className="font-semibold text-emerald-700 dark:text-emerald-400">
                      {searchProgress.mediaTypeLabel}
                    </strong>
                  </span>
                )}
                {searchProgress.queries && searchProgress.queries.length > 0 && (
                  <span>
                    Запросы:{' '}
                    <span className="font-medium text-slate-800 dark:text-slate-200">
                      {searchProgress.queries.join(' · ')}
                    </span>
                  </span>
                )}
                {typeof searchProgress.candidatesCount === 'number' && (
                  <span>
                    Кандидатов на проверке:{' '}
                    <span className="font-mono font-semibold text-slate-900 tabular-nums dark:text-white">
                      {searchProgress.candidatesCount}
                    </span>
                  </span>
                )}
              </div>
            )}

            {/* Step-by-step live log */}
            {searchProgressLog.length > 1 && (
              <ol className="mt-4 space-y-2 border-t border-slate-100 pt-3.5 text-xs dark:border-slate-800/80">
                {searchProgressLog.map((entry, idx) => {
                  const isCurrent = idx === searchProgressLog.length - 1;
                  return (
                    <li
                      key={`${entry.stage}-${entry.step}-${idx}`}
                      className={`flex items-center gap-2 ${
                        isCurrent
                          ? 'font-medium text-slate-900 dark:text-slate-100'
                          : 'text-slate-500 dark:text-slate-400'
                      }`}
                    >
                      {isCurrent ? (
                        <Loader2
                          className="h-3.5 w-3.5 shrink-0 animate-spin text-[#2563EB] dark:text-blue-400"
                          aria-hidden="true"
                        />
                      ) : (
                        <Check
                          className="h-3.5 w-3.5 shrink-0 text-emerald-600 dark:text-emerald-400"
                          aria-hidden="true"
                        />
                      )}
                      <span>{entry.title}</span>
                    </li>
                  );
                })}
              </ol>
            )}
          </div>

          <div className="grid grid-cols-1 gap-6 md:grid-cols-2 lg:grid-cols-3">
            {Array.from({ length: 3 }).map((_, idx) => (
              <div
                key={idx}
                className="overflow-hidden rounded-xl border border-slate-200 bg-white opacity-70 dark:border-slate-800 dark:bg-[#111827]"
              >
                <div className="aspect-video w-full animate-pulse bg-slate-200 dark:bg-slate-800" />
                <div className="space-y-3 p-4">
                  <div className="h-3.5 w-32 animate-pulse rounded bg-slate-200 dark:bg-slate-800" />
                  <div className="h-5 w-full animate-pulse rounded bg-slate-200 dark:bg-slate-800" />
                  <div className="h-5 w-2/3 animate-pulse rounded bg-slate-200 dark:bg-slate-800" />
                </div>
              </div>
            ))}
          </div>
        </section>
      )}

      {/* Populated results */}
      {!isSearching && searchResponse && (
        <section className="space-y-6" data-testid="search-results-section">
          {/* Unboxed clean search receipt with deep analysis & real token count */}
          <div className="space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-3 text-sm text-slate-600 dark:text-slate-400">
              <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                <span className="font-semibold text-slate-950 dark:text-white">
                  Найдено:{' '}
                  <span className="font-mono tabular-nums">{searchResponse.results.length}</span>
                </span>
                {searchResponse.deepAnalysis && (
                  <>
                    <span aria-hidden="true">·</span>
                    <span className="font-medium text-emerald-700 dark:text-emerald-400">
                      Тип: {searchResponse.deepAnalysis.contentTypeLabel}
                    </span>
                    {searchResponse.deepAnalysis.candidatesChecked > 0 && (
                      <>
                        <span aria-hidden="true">·</span>
                        <span className="text-slate-700 dark:text-slate-300">
                          проверено{' '}
                          <span className="font-mono tabular-nums">
                            {searchResponse.deepAnalysis.candidatesChecked}
                          </span>
                          , отсеяно{' '}
                          <span className="font-mono tabular-nums">
                            {searchResponse.deepAnalysis.filteredOutCount}
                          </span>
                        </span>
                      </>
                    )}
                  </>
                )}
                {effectiveCorrectedQuery && (
                  <>
                    <span aria-hidden="true">·</span>
                    <span className="font-medium text-[#2563EB] dark:text-blue-400">
                      Уточнено: «{effectiveCorrectedQuery}»
                    </span>
                  </>
                )}
                {searchResponse.sourcesUsed && searchResponse.sourcesUsed.length > 0 && (
                  <>
                    <span aria-hidden="true">·</span>
                    <span className="text-slate-700 dark:text-slate-300">
                      Источники: {searchResponse.sourcesUsed.join(', ')}
                    </span>
                  </>
                )}
                <span aria-hidden="true">·</span>
                {searchResponse.usage.cached ? (
                  <span className="font-medium text-emerald-700 dark:text-emerald-400">
                    Из кэша · <span className="font-mono tabular-nums">0</span> токенов
                  </span>
                ) : searchResponse.economyMode === 'direct' ? (
                  <span className="font-medium text-emerald-700 dark:text-emerald-400">
                    Прямой поиск · <span className="font-mono tabular-nums">0</span> токенов
                  </span>
                ) : (
                  <span>
                    Расход:{' '}
                    <span className="font-mono font-medium text-slate-900 tabular-nums dark:text-slate-100">
                      {searchResponse.usage.totalTokens}
                    </span>{' '}
                    ток. ({searchResponse.usage.model})
                  </span>
                )}
                {searchResponse.usage.estimatedTokensSaved > 0 && (
                  <>
                    <span aria-hidden="true">·</span>
                    <span className="text-slate-500 dark:text-slate-400">
                      Сэкономлено ~
                      <span className="font-mono tabular-nums">
                        {searchResponse.usage.estimatedTokensSaved}
                      </span>{' '}
                      ток.
                    </span>
                  </>
                )}
              </div>

              <div className="flex shrink-0 flex-wrap items-center gap-3">
                {hasDiscoverySession && (
                  <button
                    type="button"
                    onClick={() => onOpenDiscoveryMode()}
                    data-testid="return-to-discovery-btn"
                    className="inline-flex min-h-[34px] shrink-0 items-center gap-1.5 whitespace-nowrap rounded-lg border border-blue-200 bg-blue-50/70 px-3 py-1.5 text-xs font-semibold text-[#2563EB] transition-colors hover:border-[#2563EB] hover:bg-blue-100/70 dark:border-blue-800/80 dark:bg-blue-950/40 dark:text-blue-300 dark:hover:border-blue-500 dark:hover:bg-blue-950/70"
                  >
                    <Sparkles className="h-3.5 w-3.5" aria-hidden="true" />
                    <span>
                      Вернуться к подбору
                      {discoverySecondaryCount > 0 ? ` (${discoverySecondaryCount})` : ''}
                    </span>
                  </button>
                )}

                {searchResponse.titleSuggestions && searchResponse.titleSuggestions.length > 0 && (
                  <button
                    type="button"
                    onClick={() => setIsSuggestionsModalOpen(true)}
                    data-testid="open-suggestions-modal-btn"
                    className="inline-flex min-h-[34px] shrink-0 items-center gap-1.5 whitespace-nowrap rounded-lg border border-blue-200 bg-blue-50/70 px-3 py-1.5 text-xs font-semibold text-[#2563EB] transition-colors hover:border-[#2563EB] hover:bg-blue-100/70 dark:border-blue-800/80 dark:bg-blue-950/40 dark:text-blue-300 dark:hover:border-blue-500 dark:hover:bg-blue-950/70"
                  >
                    <Film className="h-3.5 w-3.5" aria-hidden="true" />
                    <span>
                      Варианты по запросу ({searchResponse.titleSuggestions.length})
                    </span>
                  </button>
                )}

                {searchResponse.usage.cached && (
                  <button
                    type="button"
                    onClick={() => onSearch({ forceRefresh: true })}
                    disabled={isSearchingDeeper}
                    className="inline-flex min-h-[34px] shrink-0 items-center gap-1.5 whitespace-nowrap text-xs font-semibold text-slate-600 transition-colors hover:text-[#2563EB] disabled:opacity-50 dark:text-slate-400 dark:hover:text-blue-400"
                  >
                    <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
                    <span>Обновить без кэша</span>
                  </button>
                )}

                {(searchResponse.searchDepth ?? 1) < 5 && (
                  <button
                    type="button"
                    onClick={onSearchDeeper}
                    disabled={isSearchingDeeper}
                    data-testid="search-deeper-top-btn"
                    className="inline-flex min-h-[34px] shrink-0 items-center gap-1.5 whitespace-nowrap rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-semibold text-slate-800 transition-colors hover:border-[#2563EB] hover:text-[#2563EB] disabled:opacity-50 dark:border-slate-700 dark:bg-[#111827] dark:text-slate-200 dark:hover:border-blue-500 dark:hover:text-blue-400"
                  >
                    {isSearchingDeeper ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                    ) : (
                      <Search className="h-3.5 w-3.5" aria-hidden="true" />
                    )}
                    <span>
                      {isSearchingDeeper
                        ? `Раунд ${(searchResponse.searchDepth ?? 1) + 1}…`
                        : 'Искать дальше'}
                    </span>
                  </button>
                )}
              </div>
            </div>

            {searchResponse.deepAnalysis?.summary && (
              <p className="text-xs leading-relaxed text-slate-500 dark:text-slate-400">
                GigaChat: {searchResponse.deepAnalysis.summary}
              </p>
            )}

            {/* Release Status & Verified Reference Sources (Deep Search only) */}
            {searchResponse.economyMode === 'gigachat' &&
              (searchResponse.deepAnalysis?.releaseStatusNote ||
                (searchResponse.deepAnalysis?.referenceLinks &&
                  searchResponse.deepAnalysis.referenceLinks.length > 0)) && (
                <div
                  data-testid="release-status-bar"
                  className="flex flex-col gap-2 rounded-xl border border-slate-200/90 bg-slate-50/80 px-4 py-3 text-xs dark:border-slate-800 dark:bg-[#0F172A]/80"
                >
                  {(searchResponse.deepAnalysis.releaseStatus ||
                    searchResponse.deepAnalysis.releaseStatusNote) && (
                    <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1">
                      {searchResponse.deepAnalysis.releaseStatus && (
                        <span
                          className={`inline-flex shrink-0 items-center gap-1.5 font-semibold ${RELEASE_STATUS_META[searchResponse.deepAnalysis.releaseStatus].textClass}`}
                        >
                          <span
                            className={`h-2 w-2 rounded-full ${RELEASE_STATUS_META[searchResponse.deepAnalysis.releaseStatus].dotClass}`}
                            aria-hidden="true"
                          />
                          {RELEASE_STATUS_META[searchResponse.deepAnalysis.releaseStatus].label}
                        </span>
                      )}
                      {searchResponse.deepAnalysis.releaseStatus &&
                        searchResponse.deepAnalysis.releaseStatusNote && (
                          <span className="text-slate-400 dark:text-slate-600" aria-hidden="true">
                            ·
                          </span>
                        )}
                      {searchResponse.deepAnalysis.releaseStatusNote && (
                        <span className="leading-relaxed text-slate-700 dark:text-slate-300">
                          {searchResponse.deepAnalysis.releaseStatusNote}
                        </span>
                      )}
                    </div>
                  )}

                  {searchResponse.deepAnalysis.referenceLinks &&
                    searchResponse.deepAnalysis.referenceLinks.length > 0 && (
                      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-slate-500 dark:text-slate-400">
                        <span className="font-medium text-slate-600 dark:text-slate-400">
                          Источники справки:
                        </span>
                        {searchResponse.deepAnalysis.referenceLinks.map((link) => (
                          <a
                            key={link.url}
                            href={isSafeHttpUrl(link.url) ? link.url : '#'}
                            target="_blank"
                            rel="noopener noreferrer"
                            title={link.title}
                            className="inline-flex items-center gap-1 font-medium text-[#2563EB] underline-offset-2 transition-colors hover:underline dark:text-blue-400"
                          >
                            <span>{link.source}</span>
                            <ExternalLink className="h-3 w-3 shrink-0" aria-hidden="true" />
                          </a>
                        ))}
                      </div>
                    )}
                </div>
              )}

            {deeperRoundNotice && !isSearchingDeeper && (
              <p
                role="status"
                data-testid="deeper-round-notice"
                className="rounded-lg border border-emerald-200/80 bg-emerald-50/60 px-3.5 py-2 text-xs font-medium text-emerald-800 dark:border-emerald-900/60 dark:bg-emerald-950/40 dark:text-emerald-300"
              >
                {deeperRoundNotice}
              </p>
            )}

            {/* Live progress panel during "Искать дальше" while keeping current results visible below */}
            {isSearchingDeeper && searchProgress && (
              <div
                role="status"
                aria-live="polite"
                data-testid="search-deeper-progress-panel"
                className="rounded-xl border border-blue-200/80 bg-white p-4 dark:border-blue-900/60 dark:bg-[#111827]"
              >
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div className="flex items-start gap-2.5">
                    <Loader2
                      className="mt-0.5 h-4 w-4 shrink-0 animate-spin text-[#2563EB] dark:text-blue-400"
                      aria-hidden="true"
                    />
                    <div className="space-y-0.5">
                      <p className="text-sm font-semibold text-slate-950 dark:text-white">
                        {searchProgress.title}
                      </p>
                      {searchProgress.detail && (
                        <p className="text-xs text-slate-600 dark:text-slate-400">
                          {searchProgress.detail}
                        </p>
                      )}
                    </div>
                  </div>
                  {searchProgress.totalSteps > 1 && (
                    <span className="shrink-0 font-mono text-xs text-slate-500 tabular-nums dark:text-slate-400">
                      Шаг {Math.min(searchProgress.step, searchProgress.totalSteps)} из{' '}
                      {searchProgress.totalSteps}
                    </span>
                  )}
                </div>
                {searchProgressLog.length > 1 && (
                  <ol className="mt-3 space-y-1.5 border-t border-slate-100 pt-2.5 text-xs dark:border-slate-800">
                    {searchProgressLog.map((entry, idx) => {
                      const isCurrent = idx === searchProgressLog.length - 1;
                      return (
                        <li
                          key={`deep-${entry.stage}-${entry.step}-${idx}`}
                          className={`flex items-center gap-2 ${
                            isCurrent
                              ? 'font-medium text-slate-900 dark:text-slate-100'
                              : 'text-slate-500 dark:text-slate-400'
                          }`}
                        >
                          {isCurrent ? (
                            <Loader2 className="h-3 w-3 shrink-0 animate-spin text-[#2563EB] dark:text-blue-400" aria-hidden="true" />
                          ) : (
                            <Check className="h-3 w-3 shrink-0 text-emerald-600 dark:text-emerald-400" aria-hidden="true" />
                          )}
                          <span>{entry.title}</span>
                        </li>
                      );
                    })}
                  </ol>
                )}
              </div>
            )}

            {/* Clickable "Возможно, вы имели в виду" title spelling suggestions */}
            {filteredSuggestedTitles.length > 0 && (
              <div
                data-testid="did-you-mean-bar"
                className="flex flex-wrap items-center gap-2 rounded-xl border border-blue-200/80 bg-blue-50/50 px-4 py-3 text-sm dark:border-blue-900/60 dark:bg-blue-950/30"
              >
                <span className="text-xs font-semibold text-slate-700 dark:text-slate-300">
                  Возможно, вы имели в виду:
                </span>
                <div className="flex flex-wrap items-center gap-2">
                  {filteredSuggestedTitles.map((title) => (
                    <button
                      key={title}
                      type="button"
                      onClick={() => handleQuickTopic(title)}
                      className="inline-flex min-h-[32px] items-center rounded-lg border border-blue-200 bg-white px-3 py-1 text-xs font-semibold text-[#2563EB] transition-colors hover:border-[#2563EB] hover:bg-blue-50 dark:border-blue-800/80 dark:bg-[#0F172A] dark:text-blue-300 dark:hover:border-blue-500 dark:hover:bg-blue-950/60"
                    >
                      {title}
                    </button>
                  ))}
                </div>
              </div>
            )}
          </div>

          {/* Interactive multi-turn dialogue with GigaChat + free-text refinement */}
          <SearchClarificationBox
            baseQuery={searchResponse.query}
            clarification={searchResponse.clarification}
            appliedClarifications={
              searchResponse.appliedClarifications && searchResponse.appliedClarifications.length > 0
                ? searchResponse.appliedClarifications
                : clarifications
            }
            economyMode={searchResponse.economyMode}
            isSearching={isSearching || isSearchingDeeper}
            onAnswer={onClarifySearch}
            onResetClarifications={onResetClarifications}
          />

          {/* Modal for visual title suggestions: hidden on named titles, auto-opens on free-form queries */}
          {searchResponse.titleSuggestions && searchResponse.titleSuggestions.length > 0 && (
            <TitleSuggestionsModal
              isOpen={isSuggestionsModalOpen}
              onClose={() => setIsSuggestionsModalOpen(false)}
              suggestions={searchResponse.titleSuggestions}
              query={searchResponse.query}
              isSearching={isSearching || isSearchingDeeper}
              onSelectTitle={onSelectTitleSuggestion}
            />
          )}

          {searchResponse.results.length === 0 ? (
            <div className="rounded-2xl border border-slate-200 bg-white px-6 py-12 text-center dark:border-slate-800 dark:bg-[#111827]">
              <p className="text-base font-semibold text-slate-900 dark:text-white">
                По запросу «{searchResponse.query}» видео не найдено
              </p>
              <p className="mx-auto mt-1.5 max-w-md text-sm text-slate-500 dark:text-slate-400">
                {searchResponse.titleSuggestions && searchResponse.titleSuggestions.length > 0
                  ? 'Откройте «Варианты по запросу» выше, чтобы выбрать нужный тайтл по кадрам и описанию.'
                  : filteredSuggestedTitles.length > 0
                    ? 'Выберите правильное название из подсказок выше или запустите углублённый поиск сайтов.'
                    : 'Запустите углублённый поиск по сайтам в сети, уточните формулировку или скачайте ролик напрямую по ссылке.'}
              </p>
              <div className="mt-5 flex flex-wrap items-center justify-center gap-3">
                {searchResponse.titleSuggestions && searchResponse.titleSuggestions.length > 0 && (
                  <button
                    type="button"
                    onClick={() => setIsSuggestionsModalOpen(true)}
                    className="inline-flex min-h-[40px] items-center gap-2 rounded-lg bg-[#2563EB] px-4 py-2 text-sm font-semibold text-white hover:bg-[#1D4ED8]"
                  >
                    <Film className="h-4 w-4" aria-hidden="true" />
                    <span>Открыть варианты ({searchResponse.titleSuggestions.length})</span>
                  </button>
                )}
                <button
                  type="button"
                  onClick={onSearchDeeper}
                  disabled={isSearchingDeeper}
                  className="inline-flex min-h-[40px] items-center gap-2 rounded-lg bg-[#2563EB] px-4 py-2 text-sm font-semibold text-white hover:bg-[#1D4ED8] disabled:opacity-50"
                >
                  <Search className="h-4 w-4" aria-hidden="true" />
                  <span>Искать дальше в сети</span>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    onScopeChange('priority');
                    onSearch({ forceRefresh: true });
                  }}
                  className="min-h-[40px] rounded-lg bg-slate-900 px-4 py-2 text-sm font-semibold text-white hover:bg-slate-800 dark:bg-slate-100 dark:text-slate-950 dark:hover:bg-white"
                >
                  Искать по всем площадкам
                </button>
                <button
                  type="button"
                  onClick={onOpenDirectUrl}
                  className="min-h-[40px] rounded-lg border border-slate-200 bg-white px-4 py-2 text-sm font-semibold text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-900/70 dark:text-slate-200 dark:hover:bg-slate-800"
                >
                  Скачать по ссылке
                </button>
              </div>
            </div>
          ) : (
            <div className="space-y-6">
              <div className="grid grid-cols-1 gap-5 sm:gap-6 md:grid-cols-2 lg:grid-cols-3">
                {searchResponse.results.slice(0, visibleCount).map((video) => {
                  const savedVideo = findInLibrary(video.url);
                  const activeJob = findActiveJob(video.url);
                  const safeHref = isSafeHttpUrl(video.url) ? video.url : '#';
                  const estimatedSize = formatEstimatedSize(
                    video.durationSeconds,
                    video.duration,
                    quality,
                  );

                  const isExternalWebCard =
                    video.platform === 'web' &&
                    !video.hasEpisodes &&
                    video.downloadableHint !== 'extractor';
                  const displayPlatform =
                    video.platform === 'web'
                      ? extractHostnameLabel(video.url)
                      : platformLabel(video.platform);
                  const favorited = isUrlFavorited(favorites, video.url);

                  return (
                    <article
                      key={`${video.id}-${video.url}`}
                      data-testid="search-result-card"
                      className="group flex flex-col overflow-hidden rounded-xl border border-slate-200 bg-white transition-colors duration-150 hover:border-slate-300 dark:border-slate-800 dark:bg-[#111827] dark:hover:border-slate-700"
                    >
                      <div className="relative">
                        {isExternalWebCard ? (
                          <a
                            href={safeHref}
                            target="_blank"
                            rel="noopener noreferrer"
                            aria-label={`Открыть сайт «${video.title}»`}
                            className="relative block w-full text-left focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-[#2563EB]"
                          >
                            <VideoThumbnail
                              thumbnail={video.thumbnail}
                              platform={video.platform}
                              title={video.title}
                              duration={video.duration}
                            />
                            <div className="pointer-events-none absolute inset-0 flex items-center justify-center bg-black/0 transition-colors duration-200 group-hover:bg-black/25">
                              <span className="flex h-11 w-11 scale-95 items-center justify-center rounded-full bg-white/95 text-slate-950 opacity-0 shadow-md transition-all duration-200 group-hover:scale-100 group-hover:opacity-100">
                                <ExternalLink className="h-5 w-5" aria-hidden="true" />
                              </span>
                            </div>
                          </a>
                        ) : (
                          <button
                            type="button"
                            onClick={() =>
                              video.hasEpisodes
                                ? onOpenEpisodes(video)
                                : savedVideo
                                  ? onWatchVideo(savedVideo)
                                  : onPreviewVideo(video)
                            }
                            aria-label={
                              video.hasEpisodes
                                ? `Открыть список серий «${video.title}»`
                                : `Смотреть «${video.title}»`
                            }
                            className="relative block w-full text-left focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-[#2563EB]"
                          >
                            <VideoThumbnail
                              thumbnail={video.thumbnail}
                              platform={video.platform}
                              title={video.title}
                              duration={video.duration}
                            />
                            <div className="pointer-events-none absolute inset-0 flex items-center justify-center bg-black/0 transition-colors duration-200 group-hover:bg-black/25">
                              <span className="flex h-11 w-11 scale-95 items-center justify-center rounded-full bg-white/95 text-slate-950 opacity-0 shadow-md transition-all duration-200 group-hover:scale-100 group-hover:opacity-100">
                                {video.hasEpisodes ? (
                                  <ListVideo className="h-5 w-5" aria-hidden="true" />
                                ) : (
                                  <Play className="ml-0.5 h-5 w-5 fill-current" aria-hidden="true" />
                                )}
                              </span>
                            </div>
                          </button>
                        )}

                        <button
                          type="button"
                          onClick={() => onToggleFavorite(favoriteFromSearchResult(video))}
                          aria-pressed={favorited}
                          aria-label={
                            favorited
                              ? `Убрать «${video.title}» из избранного`
                              : `Добавить «${video.title}» в избранное`
                          }
                          title={favorited ? 'В избранном' : 'В избранное'}
                          data-testid="card-favorite-btn"
                          className={`absolute top-2 right-2 inline-flex h-8 w-8 items-center justify-center rounded-lg shadow-sm backdrop-blur-xs transition-all duration-150 ${
                            favorited
                              ? 'bg-rose-600/95 text-white hover:bg-rose-700'
                              : 'bg-black/55 text-white/90 hover:bg-black/80 hover:text-white'
                          }`}
                        >
                          <Heart
                            className={`h-4 w-4 ${favorited ? 'fill-current' : ''}`}
                            aria-hidden="true"
                          />
                        </button>
                      </div>

                      <div className="flex flex-1 flex-col justify-between gap-4 p-4">
                        <div className="space-y-1.5">
                          {/* Unboxed clean metadata line (Zero-Pill Discipline) */}
                          <div className="flex min-w-0 items-center gap-1.5 text-xs font-medium text-slate-500 dark:text-slate-400">
                            <span
                              className={`shrink-0 truncate whitespace-nowrap ${platformAccentClass(video.platform)}`}
                            >
                              {displayPlatform}
                            </span>
                            {video.channel &&
                              video.channel !== displayPlatform &&
                              video.channel !== platformLabel(video.platform) && (
                                <>
                                  <span className="shrink-0" aria-hidden="true">
                                    ·
                                  </span>
                                  <span className="min-w-0 truncate">{video.channel}</span>
                                </>
                              )}
                            {video.episodesCount &&
                              video.episodesCount > 0 &&
                              !video.channel.includes('сер.') && (
                                <>
                                  <span className="shrink-0" aria-hidden="true">
                                    ·
                                  </span>
                                  <span className="shrink-0 font-mono whitespace-nowrap tabular-nums">
                                    {video.episodesAired &&
                                    video.episodesTotal &&
                                    video.episodesAired < video.episodesTotal
                                      ? `${video.episodesAired} из ${video.episodesTotal} сер.`
                                      : `${video.episodesCount} сер.`}
                                  </span>
                                </>
                              )}
                            {video.hasEpisodes && estimatedSize && (
                              <>
                                <span className="shrink-0" aria-hidden="true">
                                  ·
                                </span>
                                <span
                                  className="shrink-0 font-mono whitespace-nowrap text-slate-600 tabular-nums dark:text-slate-300"
                                  title="Примерный вес одной серии в выбранном качестве"
                                >
                                  {estimatedSize}/сер.
                                </span>
                              </>
                            )}
                          </div>

                          <h2 className="line-clamp-2 text-[15px] leading-snug font-semibold text-slate-950 dark:text-slate-50">
                            {video.title}
                          </h2>
                          {video.aiTag && (
                            <p className="text-xs font-medium text-emerald-700 dark:text-emerald-400">
                              {video.aiTag}
                            </p>
                          )}
                          {video.parsedInfo && (
                            <p className="truncate text-xs text-slate-500 dark:text-slate-400">
                              {video.parsedInfo}
                            </p>
                          )}
                        </div>

                        {/* Big primary Watch button + small secondary Download button */}
                        <div className="flex items-center gap-2 pt-1">
                          {video.hasEpisodes ? (
                            <button
                              type="button"
                              onClick={() => onOpenEpisodes(video)}
                              aria-label={`Смотреть серии «${video.title}»`}
                              className="inline-flex min-h-[40px] flex-1 items-center justify-center gap-2 whitespace-nowrap rounded-lg bg-[#2563EB] px-3.5 py-2 text-xs font-semibold text-white transition-colors hover:bg-[#1D4ED8]"
                            >
                              <Play className="h-3.5 w-3.5 shrink-0 fill-current" aria-hidden="true" />
                              <span>
                                Смотреть
                                {video.episodesAired &&
                                video.episodesTotal &&
                                video.episodesAired < video.episodesTotal
                                  ? ` · ${video.episodesAired} из ${video.episodesTotal} сер.`
                                  : video.episodesCount && video.episodesCount > 0
                                    ? ` · ${video.episodesCount} сер.`
                                    : ' серии'}
                              </span>
                            </button>
                          ) : savedVideo ? (
                            <button
                              type="button"
                              onClick={() => onWatchVideo(savedVideo)}
                              aria-label={`Смотреть «${video.title}» без рекламы`}
                              className="inline-flex min-h-[40px] flex-1 items-center justify-center gap-2 whitespace-nowrap rounded-lg bg-emerald-600 px-3.5 py-2 text-xs font-semibold text-white transition-colors hover:bg-emerald-700"
                            >
                              <Play className="h-3.5 w-3.5 fill-current" aria-hidden="true" />
                              <span>Смотреть (офлайн)</span>
                            </button>
                          ) : isExternalWebCard ? (
                            <a
                              href={safeHref}
                              target="_blank"
                              rel="noopener noreferrer"
                              aria-label={`Открыть сайт «${video.title}»`}
                              className="inline-flex min-h-[40px] flex-1 items-center justify-center gap-1.5 whitespace-nowrap rounded-lg bg-slate-950 px-3 py-2 text-xs font-semibold text-white transition-colors hover:bg-[#2563EB] dark:bg-slate-100 dark:text-slate-950 dark:hover:bg-[#2563EB] dark:hover:text-white"
                            >
                              <ExternalLink className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                              <span>Открыть сайт</span>
                            </a>
                          ) : (
                            <button
                              type="button"
                              onPointerEnter={() =>
                                apiPrefetchPreview(video.url, quality, {
                                  title: video.title,
                                  durationSeconds: video.durationSeconds,
                                })
                              }
                              onFocus={() =>
                                apiPrefetchPreview(video.url, quality, {
                                  title: video.title,
                                  durationSeconds: video.durationSeconds,
                                })
                              }
                              onClick={() => onPreviewVideo(video)}
                              aria-label={`Смотреть «${video.title}»`}
                              data-testid="card-watch-btn"
                              className="inline-flex min-h-[40px] flex-1 items-center justify-center gap-2 whitespace-nowrap rounded-lg bg-[#2563EB] px-3.5 py-2 text-xs font-semibold text-white transition-colors hover:bg-[#1D4ED8]"
                            >
                              <Play className="h-3.5 w-3.5 shrink-0 fill-current" aria-hidden="true" />
                              <span>Смотреть</span>
                            </button>
                          )}

                          {/* Small secondary button: Download (or Episode list / active progress) */}
                          {video.hasEpisodes ? (
                            <button
                              type="button"
                              onClick={() => onOpenEpisodes(video)}
                              aria-label={`Выбрать серию «${video.title}»`}
                              title="Список всех серий и загрузка"
                              className="inline-flex h-[40px] w-[40px] shrink-0 items-center justify-center rounded-lg border border-slate-200 text-slate-600 transition-colors hover:border-[#2563EB]/40 hover:bg-blue-50/50 hover:text-[#2563EB] dark:border-slate-700 dark:text-slate-300 dark:hover:border-blue-500/60 dark:hover:bg-blue-950/50 dark:hover:text-blue-400"
                            >
                              <ListVideo className="h-4 w-4" aria-hidden="true" />
                            </button>
                          ) : activeJob ? (
                            <div
                              title={`Загрузка ${activeJob.progress}%`}
                              aria-label={`Загрузка «${video.title}» ${activeJob.progress}%`}
                              className="inline-flex h-[40px] min-w-[40px] shrink-0 items-center justify-center gap-1 rounded-lg border border-slate-200 bg-slate-50 px-2 font-mono text-[11px] font-semibold text-slate-700 tabular-nums dark:border-slate-700 dark:bg-slate-800/80 dark:text-slate-200"
                            >
                              <Loader2
                                className="h-3.5 w-3.5 animate-spin text-[#2563EB] dark:text-blue-400"
                                aria-hidden="true"
                              />
                              <span>{activeJob.progress}%</span>
                            </div>
                          ) : !savedVideo ? (
                            <button
                              type="button"
                              onClick={() => onDownloadVideo(video)}
                              aria-label={`Скачать «${video.title}»${estimatedSize ? ` (${estimatedSize})` : ''}`}
                              title={
                                isExternalWebCard
                                  ? 'Попробовать извлечь видеопоток с сайта'
                                  : estimatedSize
                                    ? `Скачать (${estimatedSize})`
                                    : 'Скачать в медиатеку'
                              }
                              data-testid="card-download-btn"
                              className="inline-flex h-[40px] w-[40px] shrink-0 items-center justify-center rounded-lg border border-slate-200 text-slate-600 transition-colors hover:border-[#2563EB]/40 hover:bg-blue-50/50 hover:text-[#2563EB] dark:border-slate-700 dark:text-slate-300 dark:hover:border-blue-500/60 dark:hover:bg-blue-950/50 dark:hover:text-blue-400"
                            >
                              <Download className="h-4 w-4" aria-hidden="true" />
                            </button>
                          ) : null}

                          {!isExternalWebCard && (
                            <a
                              href={safeHref}
                              target="_blank"
                              rel="noopener noreferrer"
                              aria-label={`Открыть источник «${video.title}»`}
                              title="Открыть на оригинальной площадке"
                              className="inline-flex h-[40px] w-[40px] shrink-0 items-center justify-center rounded-lg border border-slate-200 text-slate-500 transition-colors hover:border-slate-300 hover:bg-slate-50 hover:text-slate-900 dark:border-slate-700 dark:text-slate-400 dark:hover:border-slate-600 dark:hover:bg-slate-800 dark:hover:text-slate-100"
                            >
                              <ExternalLink className="h-4 w-4" aria-hidden="true" />
                            </a>
                          )}
                        </div>
                      </div>
                    </article>
                  );
                })}
              </div>

              <div className="flex flex-col items-center justify-between gap-4 rounded-2xl border border-slate-200 bg-white px-5 py-4 sm:flex-row dark:border-slate-800 dark:bg-[#111827]">
                <div className="text-center sm:text-left">
                  <p className="text-sm font-semibold text-slate-900 dark:text-white">
                    Вывод не устроил или нужны другие сайты?
                  </p>
                  <p className="text-xs text-slate-500 dark:text-slate-400">
                    Запустим следующий раунд поисковика с умным парсингом страниц, спецсайтов и плейлистов Rutube.
                  </p>
                </div>

                <div className="flex shrink-0 flex-wrap items-center justify-center gap-2.5">
                  {searchResponse.results.length > visibleCount && (
                    <button
                      type="button"
                      onClick={() => setVisibleCount((prev) => prev + 24)}
                      className="inline-flex min-h-[42px] items-center justify-center gap-2 rounded-xl border border-slate-200 bg-white px-4 py-2 text-xs font-semibold text-slate-800 transition-colors hover:border-slate-300 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200 dark:hover:border-slate-600 dark:hover:bg-slate-800"
                    >
                      <span>Показать ещё ({searchResponse.results.length - visibleCount})</span>
                    </button>
                  )}

                  {(searchResponse.searchDepth ?? 1) < 5 && (
                    <button
                      type="button"
                      onClick={onSearchDeeper}
                      disabled={isSearchingDeeper}
                      data-testid="search-deeper-bottom-btn"
                      className="inline-flex min-h-[42px] items-center justify-center gap-2 whitespace-nowrap rounded-xl bg-slate-950 px-5 py-2 text-xs font-semibold text-white transition-colors hover:bg-[#2563EB] disabled:opacity-50 dark:bg-[#2563EB] dark:hover:bg-[#1D4ED8]"
                    >
                      {isSearchingDeeper ? (
                        <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
                      ) : (
                        <Search className="h-4 w-4" aria-hidden="true" />
                      )}
                      <span>
                        {isSearchingDeeper
                          ? `Ищем глубже (раунд ${(searchResponse.searchDepth ?? 1) + 1})…`
                          : 'Искать дальше (глубже)'}
                      </span>
                    </button>
                  )}
                </div>
              </div>
            </div>
          )}
        </section>
      )}

      {/* Continue Watching quick-resume shelf on initial screen */}
      {!hasResults && !isSearching && watchHistory.length > 0 && (
        <section
          aria-label="Продолжить просмотр"
          data-testid="home-continue-watching"
          className="space-y-4 border-t border-slate-200 pt-8 dark:border-slate-800"
        >
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <div className="space-y-0.5">
              <h2 className="text-lg font-bold tracking-tight text-slate-950 dark:text-white">
                Продолжить просмотр
              </h2>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                Недавние сериалы, мультфильмы и фильмы из вашей медиатеки
              </p>
            </div>
            <button
              type="button"
              onClick={() => onGoToLibrary('all')}
              className="text-xs font-semibold text-[#2563EB] transition-colors hover:underline dark:text-blue-400"
            >
              Вся медиатека ({watchHistory.length + favorites.length + library.length}) →
            </button>
          </div>

          <div className="grid grid-cols-1 gap-6 md:grid-cols-2 lg:grid-cols-3">
            {watchHistory.slice(0, 3).map((item) => (
              <ContinueWatchingCard
                key={item.id}
                item={item}
                isLoadingNext={loadingNextWatchId === item.id}
                isFavorite={isUrlFavorited(favorites, item.seriesUrl || item.activeUrl)}
                onToggleFavorite={(target) => onToggleFavorite(favoriteFromWatchHistory(target))}
                onResume={onResumeWatch}
                onWatchNext={onWatchNextEpisode}
                onOpenEpisodes={onOpenWatchEpisodes}
                onRemove={onRemoveWatchHistory}
              />
            ))}
          </div>
        </section>
      )}

      {/* Favorites quick shelf on initial screen */}
      {!hasResults && !isSearching && favorites.length > 0 && (
        <section
          aria-label="Избранное"
          data-testid="home-favorites"
          className="space-y-4 border-t border-slate-200 pt-8 dark:border-slate-800"
        >
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <div className="space-y-0.5">
              <h2 className="text-lg font-bold tracking-tight text-slate-950 dark:text-white">
                Избранное
              </h2>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                Сохранённые фильмы, сериалы и аниме для быстрого просмотра
              </p>
            </div>
            <button
              type="button"
              onClick={() => onGoToLibrary('favorites')}
              className="text-xs font-semibold text-[#2563EB] transition-colors hover:underline dark:text-blue-400"
            >
              Всё избранное ({favorites.length}) →
            </button>
          </div>

          <div className="grid grid-cols-1 gap-6 md:grid-cols-2 lg:grid-cols-3">
            {favorites.slice(0, 3).map((fav) => {
              const favKey = normalizeWatchUrlKey(fav.url);
              const matchedWatch = watchHistory.find(
                (w) =>
                  normalizeWatchUrlKey(w.seriesUrl || w.activeUrl) === favKey ||
                  normalizeWatchUrlKey(w.activeUrl) === favKey,
              );
              return (
                <FavoriteCard
                  key={fav.id}
                  item={fav}
                  quality={quality}
                  savedVideo={findInLibrary(fav.url)}
                  activeJob={findActiveJob(fav.url)}
                  watchEntry={matchedWatch}
                  onWatch={onPreviewVideo}
                  onWatchOffline={onWatchVideo}
                  onResumeWatch={onResumeWatch}
                  onOpenEpisodes={onOpenEpisodes}
                  onDownload={onDownloadVideo}
                  onRemoveFavorite={(target) => onToggleFavorite(target)}
                />
              );
            })}
          </div>
        </section>
      )}

      {/* Concise 3-column value row on initial screen */}
      {!hasResults && !isSearching && (
        <section
          aria-label="Как работает сервис"
          className="grid grid-cols-1 gap-6 border-t border-slate-200 pt-8 md:grid-cols-3 dark:border-slate-800"
        >
          <div className="space-y-1.5">
            <h2 className="text-sm font-bold text-slate-950 dark:text-white">
              01. 11 источников для кино и аниме
            </h2>
            <p className="text-sm leading-relaxed text-slate-600 dark:text-slate-400">
              Прямой поиск охватывает VK Видео, Rutube, AnimeVost, AniLibria, Anime365,
              YummyAnime, Shikimori, PeerTube, Dailymotion и Archive.org одновременно.
            </p>
          </div>
          <div className="space-y-1.5">
            <h2 className="text-sm font-bold text-slate-950 dark:text-white">02. Серии и вес заранее</h2>
            <p className="text-sm leading-relaxed text-slate-600 dark:text-slate-400">
              Открывайте список всех серий с длительностью и примерным размером файла до начала
              загрузки, не тратя токены в прямом режиме.
            </p>
          </div>
          <div className="space-y-1.5">
            <h2 className="text-sm font-bold text-slate-950 dark:text-white">03. Чистый просмотр без рекламы</h2>
            <p className="text-sm leading-relaxed text-slate-600 dark:text-slate-400">
              Серии и фильмы сохраняются локально в MP4 (до {formatBytes(MAX_TOTAL_MEDIA_BYTES)} в медиатеке) и воспроизводятся
              потоково прямо в браузере со скоростью до 2×.
            </p>
          </div>
        </section>
      )}

      {/* Subtle library link when user already has saved videos on start screen */}
      {!hasResults && !isSearching && library.length > 0 && (
        <section className="flex flex-wrap items-center justify-between gap-4 rounded-xl border border-slate-200 bg-white p-5 dark:border-slate-800 dark:bg-[#111827]">
          <div className="flex items-center gap-3">
            <Check className="h-5 w-5 text-emerald-600 dark:text-emerald-400" aria-hidden="true" />
            <div>
              <p className="text-sm font-semibold text-slate-950 dark:text-white">
                В вашей медиатеке уже {library.length} видео без рекламы
              </p>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                Последнее: {library[0].title}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={() => onWatchVideo(library[0])}
            className="inline-flex min-h-[40px] shrink-0 items-center gap-2 whitespace-nowrap rounded-lg bg-slate-950 px-4 py-2 text-xs font-semibold text-white hover:bg-slate-800 dark:bg-slate-100 dark:text-slate-950 dark:hover:bg-white"
          >
            <Play className="h-3.5 w-3.5 fill-current" aria-hidden="true" />
            <span>Продолжить просмотр</span>
          </button>
        </section>
      )}
    </div>
  );
}

import { useEffect, useMemo, useState } from 'react';
import { Film, Search, X, ZoomIn } from 'lucide-react';
import type { MediaContentType, TitleSuggestionCard } from '../shared/types';
import { getThumbnailSrc, PLATFORM_FALLBACK_IMAGES } from '../lib/covers';
import { ImageLightboxModal } from './ImageLightboxModal';

interface TitleSuggestionsPanelProps {
  suggestions: TitleSuggestionCard[];
  isSearching?: boolean;
  onSelectTitle: (suggestion: TitleSuggestionCard) => void;
}

interface TitleSuggestionsModalProps {
  isOpen: boolean;
  onClose: () => void;
  suggestions: TitleSuggestionCard[];
  query?: string;
  isSearching?: boolean;
  onSelectTitle: (suggestion: TitleSuggestionCard) => void;
}

const CONTENT_TYPE_LABELS: Record<MediaContentType, string> = {
  movie: 'Фильм',
  series: 'Сериал',
  anime: 'Аниме',
  cartoon: 'Мультфильм',
  video: 'Видео',
  music: 'Музыка',
};

function contentTypeAccentClass(type: MediaContentType): string {
  switch (type) {
    case 'anime':
      return 'font-semibold text-rose-700 dark:text-rose-400';
    case 'series':
      return 'font-semibold text-emerald-700 dark:text-emerald-400';
    case 'movie':
      return 'font-semibold text-[#2563EB] dark:text-blue-400';
    case 'cartoon':
      return 'font-semibold text-amber-700 dark:text-amber-400';
    default:
      return 'font-semibold text-slate-700 dark:text-slate-300';
  }
}

interface TitleSuggestionItemProps {
  suggestion: TitleSuggestionCard;
  isSearching: boolean;
  onSelectTitle: (suggestion: TitleSuggestionCard) => void;
}

function TitleSuggestionItem({
  suggestion,
  isSearching,
  onSelectTitle,
}: TitleSuggestionItemProps) {
  const [activeIndex, setActiveIndex] = useState(0);
  const [failedUrls, setFailedUrls] = useState<string[]>([]);
  const [portraitUrls, setPortraitUrls] = useState<Record<string, boolean>>({});
  const [isLightboxOpen, setIsLightboxOpen] = useState(false);

  const candidateUrls = useMemo(() => {
    const unique: string[] = [];
    const seen = new Set<string>();
    const raw = [...(suggestion.frames ?? []), ...(suggestion.posterUrl ? [suggestion.posterUrl] : [])];
    for (const url of raw) {
      const trimmed = url.trim();
      if (!trimmed || seen.has(trimmed)) continue;
      seen.add(trimmed);
      unique.push(trimmed);
    }
    return unique;
  }, [suggestion.frames, suggestion.posterUrl]);

  const visibleUrls = useMemo(
    () => candidateUrls.filter((url) => !failedUrls.includes(url)).slice(0, 3),
    [candidateUrls, failedUrls],
  );

  const safeIndex = visibleUrls.length > 0 ? Math.min(activeIndex, visibleUrls.length - 1) : 0;
  const activeUrl = visibleUrls[safeIndex];
  const displaySrc = activeUrl
    ? getThumbnailSrc(activeUrl, 'web')
    : PLATFORM_FALLBACK_IMAGES.web;
  const isActivePortrait = Boolean(activeUrl && portraitUrls[activeUrl]);

  const markFailed = (url: string) => {
    setFailedUrls((prev) => (prev.includes(url) ? prev : [...prev, url]));
  };

  const metaParts = [
    suggestion.year,
    suggestion.country,
    suggestion.episodesInfo,
  ].filter((part): part is string => Boolean(part && part.trim()));

  return (
    <article
      data-testid="title-suggestion-card"
      className="flex flex-col overflow-hidden rounded-xl border border-slate-200 bg-white transition-colors duration-150 hover:border-slate-300 dark:border-slate-800 dark:bg-[#111827] dark:hover:border-slate-700"
    >
      {/* 16:9 main still frame — opens full-size lightbox preview */}
      <button
        type="button"
        disabled={visibleUrls.length === 0}
        onClick={() => {
          if (visibleUrls.length > 0) {
            setIsLightboxOpen(true);
          }
        }}
        data-testid="suggestion-card-image-btn"
        aria-label={`Открыть кадр «${suggestion.title}» поближе`}
        className="group relative aspect-video w-full cursor-zoom-in overflow-hidden bg-slate-900 text-left focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-[#2563EB] disabled:cursor-default"
      >
        {isActivePortrait && (
          <img
            src={displaySrc}
            alt=""
            aria-hidden="true"
            referrerPolicy="no-referrer"
            className="pointer-events-none absolute inset-0 h-full w-full scale-110 object-cover opacity-45 blur-md"
          />
        )}
        <img
          src={displaySrc}
          alt={`Кадр из «${suggestion.title}»`}
          referrerPolicy="no-referrer"
          loading="lazy"
          onLoad={(e) => {
            if (!activeUrl) return;
            const img = e.currentTarget;
            if (img.naturalWidth > 0 && img.naturalHeight > img.naturalWidth * 1.1) {
              setPortraitUrls((prev) => (prev[activeUrl] ? prev : { ...prev, [activeUrl]: true }));
            }
          }}
          onError={() => {
            if (activeUrl) {
              markFailed(activeUrl);
            }
          }}
          className={`relative h-full w-full transition-transform duration-300 group-hover:scale-[1.02] ${
            isActivePortrait ? 'object-contain' : 'object-cover'
          }`}
        />
        {visibleUrls.length > 0 && (
          <span
            aria-hidden="true"
            className="pointer-events-none absolute top-2 right-2 inline-flex h-7 w-7 items-center justify-center rounded-lg bg-slate-950/65 text-white opacity-0 transition-opacity duration-150 group-hover:opacity-100 group-focus-visible:opacity-100"
          >
            <ZoomIn className="h-3.5 w-3.5" />
          </span>
        )}
        {visibleUrls.length > 1 && (
          <span className="pointer-events-none absolute right-2 bottom-2 rounded bg-slate-950/75 px-1.5 py-0.5 font-mono text-[11px] font-medium text-white tabular-nums">
            {safeIndex + 1}/{visibleUrls.length}
          </span>
        )}
      </button>

      {/* Interactive 2-3 frame thumbnail switcher */}
      {visibleUrls.length > 1 && (
        <div
          role="group"
          aria-label={`Кадры из «${suggestion.title}»`}
          className="grid grid-cols-3 gap-1.5 border-b border-slate-100 bg-slate-50/70 p-2 dark:border-slate-800/80 dark:bg-[#0B0F17]/60"
        >
          {visibleUrls.map((frameUrl, idx) => {
            const isSelected = idx === safeIndex;
            return (
              <button
                key={frameUrl}
                type="button"
                onClick={() => setActiveIndex(idx)}
                aria-pressed={isSelected}
                aria-label={`Кадр ${idx + 1} из ${visibleUrls.length} — ${suggestion.title}`}
                className={`relative aspect-video overflow-hidden rounded-md bg-slate-200 transition-all focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-[#2563EB] dark:bg-slate-800 ${
                  isSelected
                    ? 'ring-2 ring-[#2563EB] dark:ring-blue-400'
                    : 'opacity-75 hover:opacity-100'
                }`}
              >
                <img
                  src={getThumbnailSrc(frameUrl, 'web')}
                  alt=""
                  aria-hidden="true"
                  referrerPolicy="no-referrer"
                  loading="lazy"
                  onError={() => markFailed(frameUrl)}
                  className="h-full w-full object-cover"
                />
              </button>
            );
          })}
        </div>
      )}

      {/* Content & action */}
      <div className="flex flex-1 flex-col justify-between gap-3.5 p-4">
        <div className="space-y-1.5">
          {/* Unboxed clean metadata line (Zero-Pill) */}
          <div className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-xs text-slate-500 dark:text-slate-400">
            <span className={contentTypeAccentClass(suggestion.contentType)}>
              {CONTENT_TYPE_LABELS[suggestion.contentType] || 'Видео'}
            </span>
            {metaParts.map((part) => (
              <span key={part} className="inline-flex items-center gap-1.5">
                <span aria-hidden="true">·</span>
                <span>{part}</span>
              </span>
            ))}
          </div>

          <div>
            <h3 className="line-clamp-2 text-[15px] font-semibold leading-snug text-slate-950 dark:text-white">
              {suggestion.title}
            </h3>
            {suggestion.originalTitle &&
              suggestion.originalTitle.toLowerCase() !== suggestion.title.toLowerCase() && (
                <p className="mt-0.5 truncate text-xs text-slate-500 dark:text-slate-400">
                  {suggestion.originalTitle}
                </p>
              )}
          </div>

          <p className="line-clamp-3 text-xs leading-relaxed text-slate-600 dark:text-slate-300">
            {suggestion.description}
          </p>

          {suggestion.matchReason && (
            <p className="line-clamp-2 text-xs font-medium text-emerald-700 dark:text-emerald-400">
              {suggestion.matchReason}
            </p>
          )}
        </div>

        <button
          type="button"
          data-testid="title-suggestion-pick-btn"
          disabled={isSearching}
          onClick={() => onSelectTitle(suggestion)}
          className="inline-flex min-h-[40px] w-full items-center justify-center gap-2 rounded-lg bg-slate-950 px-3.5 py-2 text-xs font-semibold text-white transition-colors hover:bg-slate-800 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-slate-950 disabled:opacity-50 dark:bg-[#2563EB] dark:hover:bg-[#1D4ED8] dark:focus-visible:outline-blue-500"
        >
          <Search className="h-3.5 w-3.5" aria-hidden="true" />
          <span>Найти видео и серии</span>
        </button>
      </div>

      <ImageLightboxModal
        isOpen={isLightboxOpen}
        images={visibleUrls}
        initialIndex={safeIndex}
        title={suggestion.title}
        subtitle={[suggestion.originalTitle, suggestion.year].filter(Boolean).join(' · ') || undefined}
        onClose={() => setIsLightboxOpen(false)}
      />
    </article>
  );
}

export function TitleSuggestionsPanel({
  suggestions,
  isSearching = false,
  onSelectTitle,
}: TitleSuggestionsPanelProps) {
  if (!suggestions || suggestions.length === 0) {
    return null;
  }

  return (
    <section
      data-testid="title-suggestions-panel"
      aria-label="Варианты тайтлов с описанием и кадрами"
      className="space-y-4"
    >
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <div className="flex items-center gap-2">
          <Film className="h-4 w-4 text-[#2563EB] dark:text-blue-400" aria-hidden="true" />
          <h2 className="text-base font-semibold tracking-tight text-slate-950 dark:text-white">
            Варианты по запросу
          </h2>
          <span className="font-mono text-xs text-slate-500 tabular-nums dark:text-slate-400">
            ({suggestions.length})
          </span>
        </div>
        <p className="text-xs text-slate-500 dark:text-slate-400">
          Краткое описание и кадры — нажмите на нужный тайтл, чтобы сразу открыть серии и видео
        </p>
      </div>

      <div className="grid grid-cols-1 gap-5 md:grid-cols-2 lg:grid-cols-3">
        {suggestions.map((suggestion) => (
          <TitleSuggestionItem
            key={suggestion.id}
            suggestion={suggestion}
            isSearching={isSearching}
            onSelectTitle={onSelectTitle}
          />
        ))}
      </div>
    </section>
  );
}

export function TitleSuggestionsModal({
  isOpen,
  onClose,
  suggestions,
  query,
  isSearching = false,
  onSelectTitle,
}: TitleSuggestionsModalProps) {
  useEffect(() => {
    if (!isOpen) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        onClose();
      }
    };
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    window.addEventListener('keydown', handleKeyDown);
    return () => {
      document.body.style.overflow = previousOverflow;
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [isOpen, onClose]);

  if (!isOpen || !suggestions || suggestions.length === 0) {
    return null;
  }

  const handlePick = (suggestion: TitleSuggestionCard) => {
    onClose();
    onSelectTitle(suggestion);
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="title-suggestions-modal-heading"
      data-testid="title-suggestions-modal"
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/70 p-4 backdrop-blur-xs sm:p-6"
      onClick={(e) => {
        if (e.target === e.currentTarget) {
          onClose();
        }
      }}
    >
      <div className="flex max-h-[88vh] w-full max-w-5xl flex-col overflow-hidden rounded-2xl border border-slate-200 bg-slate-50 shadow-2xl dark:border-slate-800 dark:bg-[#0B0F17]">
        {/* Sticky modal header */}
        <div className="flex items-start justify-between gap-4 border-b border-slate-200 bg-white px-5 py-4 dark:border-slate-800 dark:bg-[#111827]">
          <div className="min-w-0 space-y-1">
            <div className="flex items-center gap-2">
              <Film className="h-4 w-4 shrink-0 text-[#2563EB] dark:text-blue-400" aria-hidden="true" />
              <h2
                id="title-suggestions-modal-heading"
                className="text-base font-semibold tracking-tight text-slate-950 dark:text-white"
              >
                Варианты по запросу
                {query ? ` «${query}»` : ''}
              </h2>
              <span className="font-mono text-xs text-slate-500 tabular-nums dark:text-slate-400">
                ({suggestions.length})
              </span>
            </div>
            <p className="text-xs text-slate-500 dark:text-slate-400">
              Краткое описание и кадры — выберите нужный тайтл, чтобы сразу открыть его серии и видео
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Закрыть варианты по запросу"
            data-testid="close-suggestions-modal-btn"
            className="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-slate-200 bg-white text-slate-600 transition-colors hover:bg-slate-100 hover:text-slate-950 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#2563EB] dark:border-slate-700 dark:bg-slate-900 dark:text-slate-300 dark:hover:bg-slate-800 dark:hover:text-white"
          >
            <X className="h-4 w-4" aria-hidden="true" />
          </button>
        </div>

        {/* Scrollable suggestion grid */}
        <div className="overflow-y-auto p-5">
          <div
            className={`grid grid-cols-1 gap-5 ${
              suggestions.length === 1
                ? 'mx-auto max-w-md'
                : suggestions.length === 2
                  ? 'md:grid-cols-2'
                  : 'md:grid-cols-2 lg:grid-cols-3'
            }`}
          >
            {suggestions.map((suggestion) => (
              <TitleSuggestionItem
                key={suggestion.id}
                suggestion={suggestion}
                isSearching={isSearching}
                onSelectTitle={handlePick}
              />
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}

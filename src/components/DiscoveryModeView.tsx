import { useMemo, useState } from 'react';
import { ArrowLeft, Layers, MessageSquare, Sparkles } from 'lucide-react';
import type {
  DiscoveryTitleCard as DiscoveryTitleCardModel,
  MediaContentType,
} from '../shared/types';
import { DiscoveryTitleCard } from './DiscoveryTitleCard';

type TypeFilter = 'all' | 'movie' | 'series' | 'anime' | 'cartoon';

const FILTER_OPTIONS: Array<{ id: TypeFilter; label: string }> = [
  { id: 'all', label: 'Все' },
  { id: 'movie', label: 'Фильмы' },
  { id: 'series', label: 'Сериалы' },
  { id: 'anime', label: 'Аниме' },
  { id: 'cartoon', label: 'Мультфильмы' },
];

interface DiscoveryModeViewProps {
  secondaryTitles: DiscoveryTitleCardModel[];
  topPicksCount: number;
  messagesCount: number;
  isDrawerOpen: boolean;
  isLoading: boolean;
  onOpenDrawer: () => void;
  onExitDiscovery: () => void;
  onSelectTitle: (card: DiscoveryTitleCardModel) => void;
}

export function DiscoveryModeView({
  secondaryTitles,
  topPicksCount,
  messagesCount,
  isDrawerOpen,
  isLoading,
  onOpenDrawer,
  onExitDiscovery,
  onSelectTitle,
}: DiscoveryModeViewProps) {
  const [activeFilter, setActiveFilter] = useState<TypeFilter>('all');

  const countsByType = useMemo(() => {
    const counts: Record<TypeFilter, number> = {
      all: secondaryTitles.length,
      movie: 0,
      series: 0,
      anime: 0,
      cartoon: 0,
    };
    for (const item of secondaryTitles) {
      const t: MediaContentType = item.contentType;
      if (t === 'movie' || t === 'series' || t === 'anime' || t === 'cartoon') {
        counts[t] += 1;
      }
    }
    return counts;
  }, [secondaryTitles]);

  const visibleTitles = useMemo(() => {
    if (activeFilter === 'all') return secondaryTitles;
    return secondaryTitles.filter((item) => item.contentType === activeFilter);
  }, [activeFilter, secondaryTitles]);

  return (
    <section
      data-testid="discovery-mode-view"
      aria-label="Запасные варианты подбора"
      className="space-y-6 pb-16"
    >
      {/* Header bar */}
      <div className="flex flex-col justify-between gap-4 border-b border-slate-200 pb-5 sm:flex-row sm:items-end dark:border-slate-800">
        <div className="space-y-1.5">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs font-medium text-[#2563EB] dark:text-blue-400">
            <Sparkles className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            <span>Режим подбора «Что посмотреть»</span>
            {topPicksCount > 0 && (
              <>
                <span aria-hidden="true">·</span>
                <span className="text-slate-500 tabular-nums dark:text-slate-400">
                  В топе чата: {topPicksCount}
                </span>
              </>
            )}
          </div>
          <div className="flex flex-wrap items-baseline gap-2.5">
            <h1 className="text-2xl font-bold tracking-tight text-slate-950 sm:text-[28px] dark:text-white">
              Запасные варианты по мнению модели
            </h1>
            <span
              data-testid="discovery-secondary-count"
              className="font-mono text-sm font-medium text-slate-500 tabular-nums dark:text-slate-400"
            >
              ({secondaryTitles.length})
            </span>
          </div>
          <p className="max-w-2xl text-sm text-slate-600 dark:text-slate-400">
            Менее перспективные и нишевые тайтлы, не вошедшие в топ чата — не более одной карточки
            на тайтл. Нажмите на любую карточку, чтобы сразу найти видео и серии.
          </p>
        </div>

        <div className="flex shrink-0 flex-wrap items-center gap-2.5">
          <button
            type="button"
            onClick={onExitDiscovery}
            data-testid="discovery-exit-btn"
            className="inline-flex min-h-[40px] shrink-0 items-center gap-1.5 whitespace-nowrap rounded-xl border border-slate-200 bg-white px-3.5 py-2 text-xs font-semibold text-slate-700 transition-colors hover:bg-slate-50 hover:text-slate-950 dark:border-slate-700 dark:bg-[#111827] dark:text-slate-200 dark:hover:bg-slate-800 dark:hover:text-white"
          >
            <ArrowLeft className="h-3.5 w-3.5" aria-hidden="true" />
            <span>К обычному поиску</span>
          </button>

          <button
            type="button"
            onClick={onOpenDrawer}
            data-testid="discovery-open-chat-header-btn"
            className="inline-flex min-h-[40px] shrink-0 items-center gap-2 whitespace-nowrap rounded-xl bg-slate-950 px-4 py-2 text-xs font-semibold text-white transition-colors hover:bg-slate-800 dark:bg-[#2563EB] dark:hover:bg-[#1D4ED8]"
          >
            <MessageSquare className="h-3.5 w-3.5" aria-hidden="true" />
            <span>Открыть чат</span>
          </button>
        </div>
      </div>

      {/* Type filter bar */}
      {secondaryTitles.length > 0 && (
        <div
          role="group"
          aria-label="Фильтр запасных вариантов по типу"
          className="inline-flex flex-wrap items-center gap-1 rounded-lg bg-slate-200/70 p-1 dark:bg-slate-800/80"
        >
          {FILTER_OPTIONS.filter(
            (opt) => opt.id === 'all' || countsByType[opt.id] > 0,
          ).map((opt) => (
            <button
              key={opt.id}
              type="button"
              onClick={() => setActiveFilter(opt.id)}
              aria-pressed={activeFilter === opt.id}
              className={`min-h-[34px] shrink-0 whitespace-nowrap rounded-md px-3 py-1 text-xs font-semibold transition-colors ${
                activeFilter === opt.id
                  ? 'bg-white text-slate-950 shadow-xs dark:bg-[#1E293B] dark:text-white'
                  : 'text-slate-600 hover:text-slate-950 dark:text-slate-400 dark:hover:text-slate-100'
              }`}
            >
              {opt.label}{' '}
              <span className="font-mono text-[11px] opacity-75 tabular-nums">
                {countsByType[opt.id]}
              </span>
            </button>
          ))}
        </div>
      )}

      {/* Initial loading skeleton */}
      {isLoading && secondaryTitles.length === 0 && (
        <div className="grid grid-cols-1 gap-5 md:grid-cols-2 lg:grid-cols-3">
          {Array.from({ length: 3 }).map((_, idx) => (
            <div
              key={idx}
              className="overflow-hidden rounded-xl border border-slate-200 bg-white opacity-75 dark:border-slate-800 dark:bg-[#111827]"
            >
              <div className="aspect-video w-full animate-pulse bg-slate-200 dark:bg-slate-800" />
              <div className="space-y-3 p-4">
                <div className="h-3.5 w-28 animate-pulse rounded bg-slate-200 dark:bg-slate-800" />
                <div className="h-5 w-3/4 animate-pulse rounded bg-slate-200 dark:bg-slate-800" />
                <div className="h-4 w-full animate-pulse rounded bg-slate-200 dark:bg-slate-800" />
              </div>
            </div>
          ))}
        </div>
      )}

      {/* Empty state */}
      {!isLoading && secondaryTitles.length === 0 && (
        <div
          data-testid="discovery-empty-secondary"
          className="flex flex-col items-center justify-center rounded-2xl border border-dashed border-slate-300 bg-white px-6 py-14 text-center dark:border-slate-700 dark:bg-[#111827]"
        >
          <Layers
            className="mb-3 h-8 w-8 text-slate-400 dark:text-slate-500"
            aria-hidden="true"
          />
          <h2 className="text-base font-semibold text-slate-900 dark:text-white">
            {messagesCount > 0
              ? 'Пока нет запасных вариантов'
              : 'Запасные варианты появятся после первого ответа в чате'}
          </h2>
          <p className="mt-1.5 max-w-md text-sm text-slate-500 dark:text-slate-400">
            Откройте чат подбора и расскажите о настроении или жанре — самые точные тайтлы
            появятся внутри диалога, а запасные и менее очевидные варианты соберутся здесь.
          </p>
          <button
            type="button"
            onClick={onOpenDrawer}
            className="mt-5 inline-flex min-h-[40px] items-center gap-2 rounded-xl bg-slate-950 px-5 py-2 text-xs font-semibold text-white transition-colors hover:bg-slate-800 dark:bg-[#2563EB] dark:hover:bg-[#1D4ED8]"
          >
            <MessageSquare className="h-4 w-4" aria-hidden="true" />
            <span>Открыть чат подбора</span>
          </button>
        </div>
      )}

      {/* Secondary titles grid (strictly <= 1 card per unique title) */}
      {visibleTitles.length > 0 && (
        <div
          data-testid="discovery-secondary-grid"
          className="grid grid-cols-1 gap-5 md:grid-cols-2 lg:grid-cols-3"
        >
          {visibleTitles.map((card) => (
            <DiscoveryTitleCard
              key={card.id}
              card={card}
              variant="grid"
              onSelect={onSelectTitle}
            />
          ))}
        </div>
      )}

      {/* Floating reopen chat button when drawer is closed */}
      {!isDrawerOpen && (
        <button
          type="button"
          onClick={onOpenDrawer}
          data-testid="discovery-reopen-fab"
          aria-label="Открыть чат подбора «Что посмотреть»"
          className="fixed right-4 bottom-5 z-40 inline-flex h-11 items-center gap-2 whitespace-nowrap rounded-full bg-slate-950 px-4 text-xs font-semibold text-white shadow-lg transition-transform duration-150 hover:scale-[1.02] hover:bg-slate-800 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#2563EB] sm:right-6 sm:bottom-6 dark:bg-[#2563EB] dark:hover:bg-[#1D4ED8]"
        >
          <MessageSquare className="h-4 w-4 shrink-0" aria-hidden="true" />
          <span>Открыть чат</span>
          {topPicksCount > 0 && (
            <span className="font-mono text-[11px] opacity-80 tabular-nums">
              · {topPicksCount}
            </span>
          )}
        </button>
      )}
    </section>
  );
}

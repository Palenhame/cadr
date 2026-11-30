import { useState } from 'react';
import { Trash2 } from 'lucide-react';
import type { EconomyMode, TokenStats } from '../shared/types';

interface TokenEconomyViewProps {
  stats: TokenStats | null;
  economyMode: EconomyMode;
  onEconomyModeChange: (mode: EconomyMode) => void;
  onClearCache: () => Promise<void>;
}

const SCOPE_LABELS: Record<string, string> = {
  priority: 'Все площадки',
  movies: 'Фильмы и мульты',
  vk: 'VK Видео',
  rutube: 'Rutube',
  anime: 'Аниме',
  all: 'Весь интернет',
};

function formatTime(iso: string): string {
  try {
    return new Intl.DateTimeFormat('ru-RU', {
      day: '2-digit',
      month: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
    }).format(new Date(iso));
  } catch {
    return iso;
  }
}

export function TokenEconomyView({
  stats,
  economyMode,
  onEconomyModeChange,
  onClearCache,
}: TokenEconomyViewProps) {
  const [isClearing, setIsClearing] = useState(false);

  const totalRequests = stats?.totalRequests ?? 0;
  const cacheHits = stats?.cacheHits ?? 0;
  const cacheRate =
    totalRequests > 0 ? Math.round((cacheHits / totalRequests) * 100) : 0;

  const handleClear = async () => {
    setIsClearing(true);
    try {
      await onClearCache();
    } finally {
      setIsClearing(false);
    }
  };

  return (
    <div className="space-y-8">
      <div className="flex flex-col justify-between gap-4 border-b border-slate-200 pb-6 sm:flex-row sm:items-end dark:border-slate-800">
        <div className="space-y-1">
          <h1 className="text-2xl font-bold tracking-tight text-slate-950 sm:text-3xl dark:text-white">
            Контроль и экономия токенов
          </h1>
          <p className="text-sm text-slate-500 dark:text-slate-400">
            Прозрачный учёт реальных вызовов нейросети и кэширования повторных запросов
          </p>
        </div>

        <button
          type="button"
          onClick={handleClear}
          disabled={isClearing || (stats?.cachedQueriesCount ?? 0) === 0}
          className="inline-flex min-h-[38px] shrink-0 items-center gap-2 whitespace-nowrap rounded-lg border border-slate-200 bg-white px-4 py-1.5 text-xs font-semibold text-slate-700 transition-colors hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-50 dark:border-slate-700 dark:bg-[#111827] dark:text-slate-200 dark:hover:bg-slate-800"
        >
          <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
          <span>Очистить кэш ({stats?.cachedQueriesCount ?? 0})</span>
        </button>
      </div>

      {/* 4-column flat metric grid (tabular numerals, single elevation) */}
      <section
        aria-label="Сводка расхода токенов"
        className="grid grid-cols-2 gap-4 lg:grid-cols-4"
      >
        <div className="rounded-xl border border-slate-200 bg-white p-5 dark:border-slate-800 dark:bg-[#111827]">
          <p className="text-xs font-medium text-slate-500 dark:text-slate-400">Потрачено токенов</p>
          <p className="mt-2 font-mono text-2xl font-bold text-slate-950 tabular-nums dark:text-white">
            {(stats?.totalTokens ?? 0).toLocaleString('ru-RU')}
          </p>
          <p className="mt-1 font-mono text-xs text-slate-400 tabular-nums dark:text-slate-500">
            вход {(stats?.promptTokens ?? 0).toLocaleString('ru-RU')} · выход{' '}
            {(stats?.outputTokens ?? 0).toLocaleString('ru-RU')}
          </p>
        </div>

        <div className="rounded-xl border border-slate-200 bg-white p-5 dark:border-slate-800 dark:bg-[#111827]">
          <p className="text-xs font-medium text-slate-500 dark:text-slate-400">Сэкономлено токенов</p>
          <p className="mt-2 font-mono text-2xl font-bold text-emerald-700 tabular-nums dark:text-emerald-400">
            {(stats?.estimatedTokensSaved ?? 0).toLocaleString('ru-RU')}
          </p>
          <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
            за счёт прямого поиска, кэша и короткого промпта
          </p>
        </div>

        <div className="rounded-xl border border-slate-200 bg-white p-5 dark:border-slate-800 dark:bg-[#111827]">
          <p className="text-xs font-medium text-slate-500 dark:text-slate-400">Попаданий в кэш</p>
          <p className="mt-2 font-mono text-2xl font-bold text-[#2563EB] tabular-nums dark:text-blue-400">
            {cacheRate}%
          </p>
          <p className="mt-1 font-mono text-xs text-slate-400 tabular-nums dark:text-slate-500">
            {cacheHits} из {totalRequests} запросов
          </p>
        </div>

        <div className="rounded-xl border border-slate-200 bg-white p-5 dark:border-slate-800 dark:bg-[#111827]">
          <p className="text-xs font-medium text-slate-500 dark:text-slate-400">Сохранённых запросов</p>
          <p className="mt-2 font-mono text-2xl font-bold text-slate-950 tabular-nums dark:text-white">
            {stats?.cachedQueriesCount ?? 0}
          </p>
          <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">срок хранения 24 часа</p>
        </div>
      </section>

      {/* Mode configuration & architecture explanation */}
      <section className="grid grid-cols-1 gap-6 lg:grid-cols-12">
        <div className="space-y-4 rounded-xl border border-slate-200 bg-white p-6 lg:col-span-5 dark:border-slate-800 dark:bg-[#111827]">
          <h2 className="text-base font-bold text-slate-950 dark:text-white">Режим расхода токенов</h2>
          <p className="text-sm leading-relaxed text-slate-600 dark:text-slate-400">
            Выберите баланс между прямым поиском за 0 токенов и поиском через нейросеть с
            приоритетом VK Видео, Rutube, AniLibria и AnimeGO.
          </p>

          <div className="space-y-2.5 pt-1">
            <button
              type="button"
              onClick={() => onEconomyModeChange('direct')}
              aria-pressed={economyMode === 'direct'}
              className={`flex w-full flex-col gap-1.5 rounded-xl border p-4 text-left transition-colors ${
                economyMode === 'direct'
                  ? 'border-emerald-600 bg-emerald-50/40 dark:border-emerald-500/80 dark:bg-emerald-950/35'
                  : 'border-slate-200 bg-white hover:bg-slate-50 dark:border-slate-800 dark:bg-[#0F172A] dark:hover:bg-slate-800/60'
              }`}
            >
              <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
                <span className="text-sm font-bold text-slate-950 dark:text-white">
                  Прямой поиск по площадкам
                </span>
                <span className="font-mono text-xs font-medium text-emerald-700 dark:text-emerald-400">
                  0 токенов
                </span>
              </div>
              <span className="text-xs leading-relaxed text-slate-600 dark:text-slate-400">
                Одновременный запрос напрямую к VK Видео, Rutube, AnimeVost, AniLibria,
                YummyAnime, Dailymotion и Archive.org без расхода квоты нейросети.
              </span>
            </button>

            <button
              type="button"
              onClick={() => onEconomyModeChange('gigachat')}
              aria-pressed={economyMode === 'gigachat'}
              className={`flex w-full flex-col gap-1.5 rounded-xl border p-4 text-left transition-colors ${
                economyMode === 'gigachat'
                  ? 'border-emerald-600 bg-emerald-50/40 dark:border-emerald-500/80 dark:bg-emerald-950/35'
                  : 'border-slate-200 bg-white hover:bg-slate-50 dark:border-slate-800 dark:bg-[#0F172A] dark:hover:bg-slate-800/60'
              }`}
            >
              <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
                <span className="text-sm font-bold text-slate-950 dark:text-white">
                  GigaChat Глубокий поиск (Сбер)
                </span>
                <span
                  className={`font-mono text-xs font-medium ${
                    stats?.aiProviders?.gigachatConfigured
                      ? 'text-emerald-700 dark:text-emerald-400'
                      : 'text-amber-700 dark:text-amber-400'
                  }`}
                >
                  {stats?.aiProviders?.gigachatConfigured
                    ? stats.aiProviders.gigachatScope
                    : 'Нужен GIGACHAT_AUTH_KEY'}
                </span>
              </div>
              <span className="text-xs leading-relaxed text-slate-600 dark:text-slate-400">
                Режим максимального качества: GigaChat определяет тип контента (фильм, аниме,
                мультфильм или обычное видео), предлагает правильное написание названия, собирает
                кандидатов с 11 площадок и вручную отсеивает трейлеры, обзоры и лишний шум.
              </span>
            </button>

            <button
              type="button"
              onClick={() => onEconomyModeChange('ultra')}
              aria-pressed={economyMode === 'ultra'}
              className={`flex w-full flex-col gap-1.5 rounded-xl border p-4 text-left transition-colors ${
                economyMode === 'ultra'
                  ? 'border-[#2563EB] bg-blue-50/40 dark:border-blue-500/80 dark:bg-blue-950/35'
                  : 'border-slate-200 bg-white hover:bg-slate-50 dark:border-slate-800 dark:bg-[#0F172A] dark:hover:bg-slate-800/60'
              }`}
            >
              <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
                <span className="text-sm font-bold text-slate-950 dark:text-white">ИИ Эконом</span>
                <span className="font-mono text-xs font-medium text-[#2563EB] dark:text-blue-400">
                  gemini-3.1-flash-lite
                </span>
              </div>
              <span className="text-xs leading-relaxed text-slate-600 dark:text-slate-400">
                Лёгкая модель без лишних размышлений и короткий промпт по VK Видео, Rutube,
                AniLibria и AnimeGO.
              </span>
            </button>

            <button
              type="button"
              onClick={() => onEconomyModeChange('balanced')}
              aria-pressed={economyMode === 'balanced'}
              className={`flex w-full flex-col gap-1.5 rounded-xl border p-4 text-left transition-colors ${
                economyMode === 'balanced'
                  ? 'border-[#2563EB] bg-blue-50/40 dark:border-blue-500/80 dark:bg-blue-950/35'
                  : 'border-slate-200 bg-white hover:bg-slate-50 dark:border-slate-800 dark:bg-[#0F172A] dark:hover:bg-slate-800/60'
              }`}
            >
              <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
                <span className="text-sm font-bold text-slate-950 dark:text-white">ИИ Стандарт</span>
                <span className="font-mono text-xs font-medium text-slate-500 dark:text-slate-400">
                  gemini-4-hydrogen
                </span>
              </div>
              <span className="text-xs leading-relaxed text-slate-600 dark:text-slate-400">
                Глубокий поиск через нейросеть для сложных запросов с низким уровнем размышлений.
              </span>
            </button>
          </div>
        </div>

        {/* Search history table */}
        <div className="overflow-hidden rounded-xl border border-slate-200 bg-white lg:col-span-7 dark:border-slate-800 dark:bg-[#111827]">
          <div className="border-b border-slate-200 px-5 py-4 dark:border-slate-800">
            <h2 className="text-base font-bold text-slate-950 dark:text-white">История запросов</h2>
          </div>

          {!stats || stats.history.length === 0 ? (
            <div className="px-5 py-12 text-center text-sm text-slate-500 dark:text-slate-400">
              Выполните первый поиск, чтобы увидеть точный расход токенов по каждому запросу.
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left text-sm">
                <thead className="border-b border-slate-100 bg-slate-50/70 text-xs font-semibold text-slate-500 dark:border-slate-800 dark:bg-slate-900/60 dark:text-slate-400">
                  <tr>
                    <th className="px-5 py-3">Запрос</th>
                    <th className="px-3 py-3">Площадка</th>
                    <th className="px-3 py-3 text-right">Токены</th>
                    <th className="px-5 py-3 text-right">Время</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                  {stats.history.map((entry) => (
                    <tr key={entry.id} className="hover:bg-slate-50/60 dark:hover:bg-slate-800/40">
                      <td className="max-w-[240px] truncate px-5 py-3 font-medium text-slate-900 dark:text-slate-100">
                        {entry.query}
                      </td>
                      <td className="whitespace-nowrap px-3 py-3 text-xs text-slate-600 dark:text-slate-400">
                        {SCOPE_LABELS[entry.scope] ?? entry.scope}
                      </td>
                      <td className="whitespace-nowrap px-3 py-3 text-right font-mono text-xs tabular-nums">
                        {entry.cached ? (
                          <span className="font-semibold text-emerald-700 dark:text-emerald-400">0 (кэш)</span>
                        ) : (
                          <span className="text-slate-900 dark:text-slate-100">
                            {entry.totalTokens.toLocaleString('ru-RU')}
                          </span>
                        )}
                      </td>
                      <td className="whitespace-nowrap px-5 py-3 text-right font-mono text-xs text-slate-400 tabular-nums dark:text-slate-500">
                        {formatTime(entry.timestamp)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </section>
    </div>
  );
}

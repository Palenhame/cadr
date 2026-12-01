import { type FormEvent, useState } from 'react';
import { MessageSquareText, RotateCcw, Send } from 'lucide-react';
import type {
  EconomyMode,
  SearchClarification,
  SearchClarificationTurn,
} from '../shared/types';

interface SearchClarificationBoxProps {
  baseQuery?: string;
  clarification?: SearchClarification;
  appliedClarifications?: SearchClarificationTurn[];
  economyMode: EconomyMode;
  isSearching: boolean;
  onAnswer: (question: string, answer: string) => void;
  onResetClarifications: () => void;
}

function formatTurnsLabel(count: number): string {
  const mod10 = count % 10;
  const mod100 = count % 100;
  if (mod10 === 1 && mod100 !== 11) return `${count} уточнение`;
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) return `${count} уточнения`;
  return `${count} уточнений`;
}

export function SearchClarificationBox({
  baseQuery,
  clarification,
  appliedClarifications = [],
  economyMode,
  isSearching,
  onAnswer,
  onResetClarifications,
}: SearchClarificationBoxProps) {
  const [freeText, setFreeText] = useState('');

  const hasApplied = appliedClarifications.length > 0;
  const hasClarification = Boolean(clarification && clarification.question.trim());

  if (!hasClarification && !hasApplied && economyMode !== 'gigachat') {
    return null;
  }

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    const trimmed = freeText.trim();
    if (!trimmed || isSearching) return;
    onAnswer(
      clarification?.question || 'Дополнительное уточнение',
      trimmed,
    );
    setFreeText('');
  };

  // Compact single-row refinement bar when GigaChat returned no explicit question yet and no prior turns
  if (!hasClarification && !hasApplied) {
    return (
      <section
        data-testid="search-clarification-box"
        aria-label="Диалог с GigaChat"
        className="rounded-xl border border-slate-200 bg-white px-4 py-3.5 dark:border-slate-800 dark:bg-[#111827]"
      >
        <form
          onSubmit={handleSubmit}
          className="flex flex-col gap-2.5 sm:flex-row sm:items-center"
        >
          <div className="flex shrink-0 items-center gap-2 text-xs font-semibold text-slate-700 dark:text-slate-300">
            <MessageSquareText
              className="h-4 w-4 text-[#2563EB] dark:text-blue-400"
              aria-hidden="true"
            />
            <label htmlFor="clarification-free-input">Диалог с GigaChat</label>
          </div>
          <div className="flex flex-1 flex-col gap-2 sm:flex-row">
            <input
              id="clarification-free-input"
              data-testid="clarification-input"
              type="text"
              value={freeText}
              onChange={(e) => setFreeText(e.target.value)}
              disabled={isSearching}
              placeholder="Уточните запрос: «не то, ищу аниме 2017», «китайская про киберспорт», «русская озвучка»..."
              className="min-h-[38px] flex-1 rounded-lg border border-slate-200 bg-slate-50/70 px-3 py-1.5 text-sm text-slate-900 placeholder:text-slate-400 focus:border-[#2563EB] focus:bg-white focus:ring-2 focus:ring-[#2563EB]/20 focus:outline-none disabled:opacity-60 dark:border-slate-700 dark:bg-[#0B0F17] dark:text-slate-100 dark:placeholder:text-slate-500 dark:focus:bg-[#0B0F17]"
            />
            <button
              type="submit"
              data-testid="clarification-submit"
              disabled={isSearching || !freeText.trim()}
              className="inline-flex min-h-[38px] shrink-0 items-center justify-center gap-1.5 whitespace-nowrap rounded-lg bg-slate-950 px-4 py-1.5 text-xs font-semibold text-white transition-colors hover:bg-slate-800 disabled:cursor-not-allowed disabled:opacity-50 dark:bg-[#2563EB] dark:hover:bg-[#1D4ED8]"
            >
              <Send className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Уточнить</span>
            </button>
          </div>
        </form>
      </section>
    );
  }

  return (
    <section
      data-testid="search-clarification-box"
      aria-label="Диалог и уточнение поиска с GigaChat"
      className="space-y-4 rounded-xl border border-slate-200 bg-white p-4 sm:p-5 dark:border-slate-800 dark:bg-[#111827]"
    >
      {hasApplied && (
        <div
          data-testid="applied-clarifications-bar"
          className="space-y-3 border-b border-slate-100 pb-3.5 dark:border-slate-800"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2 text-xs">
              <MessageSquareText
                className="h-4 w-4 text-[#2563EB] dark:text-blue-400"
                aria-hidden="true"
              />
              <span className="font-semibold text-slate-900 dark:text-slate-100">
                Диалог с GigaChat
              </span>
              <span className="text-slate-400 dark:text-slate-500" aria-hidden="true">
                ·
              </span>
              <span className="text-slate-500 dark:text-slate-400">
                {formatTurnsLabel(appliedClarifications.length)} в памяти
              </span>
            </div>
            <button
              type="button"
              data-testid="reset-clarifications-btn"
              onClick={onResetClarifications}
              disabled={isSearching}
              className="inline-flex min-h-[32px] shrink-0 items-center gap-1.5 whitespace-nowrap rounded-lg px-2.5 py-1 text-xs font-semibold text-slate-600 transition-colors hover:bg-slate-100 hover:text-slate-950 disabled:opacity-50 dark:text-slate-400 dark:hover:bg-slate-800 dark:hover:text-white"
            >
              <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Сбросить диалог</span>
            </button>
          </div>

          <ol
            data-testid="clarification-dialogue-thread"
            className="space-y-2 rounded-lg border border-slate-100 bg-slate-50/70 p-3 text-xs dark:border-slate-800/80 dark:bg-[#0B0F17]/70"
          >
            {baseQuery && (
              <li className="flex items-baseline gap-2 text-slate-700 dark:text-slate-300">
                <span className="w-16 shrink-0 font-semibold text-slate-500 dark:text-slate-400">
                  Вы:
                </span>
                <span className="font-medium text-slate-900 dark:text-slate-100">{baseQuery}</span>
              </li>
            )}
            {appliedClarifications.map((turn, idx) => {
              const hasShownTitles = Boolean(turn.shownTitles && turn.shownTitles.length > 0);
              const isGenericQuestion =
                !turn.question ||
                turn.question === 'Уточнение' ||
                turn.question === 'Дополнительное уточнение' ||
                turn.question === 'Уточнение пользователя';
              const assistantLine = [
                hasShownTitles
                  ? `Предлагал: ${turn.shownTitles!.slice(0, 3).join(', ')}`
                  : '',
                !isGenericQuestion ? turn.question : '',
              ]
                .filter(Boolean)
                .join(' — ');

              return (
                <li key={`${turn.answer}-${idx}`} className="space-y-1.5">
                  {assistantLine && (
                    <div className="flex items-baseline gap-2 text-slate-500 dark:text-slate-400">
                      <span className="w-16 shrink-0 font-semibold text-slate-400 dark:text-slate-500">
                        GigaChat:
                      </span>
                      <span className="line-clamp-2">{assistantLine}</span>
                    </div>
                  )}
                  <div className="flex items-baseline gap-2">
                    <span className="w-16 shrink-0 font-semibold text-[#2563EB] dark:text-blue-400">
                      Вы:
                    </span>
                    <span className="font-medium text-slate-950 dark:text-white">
                      {turn.answer}
                    </span>
                  </div>
                </li>
              );
            })}
          </ol>
        </div>
      )}

      {hasClarification && clarification && (
        <div className="space-y-3">
          <div className="flex items-start gap-2.5">
            <MessageSquareText
              className="mt-0.5 h-4 w-4 shrink-0 text-[#2563EB] dark:text-blue-400"
              aria-hidden="true"
            />
            <div className="space-y-0.5">
              <h2 className="text-sm font-semibold text-slate-950 dark:text-white">
                {clarification.question}
              </h2>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                Выберите вариант ниже или ответьте своими словами — GigaChat запомнит предыдущие варианты и обновит подборку.
              </p>
            </div>
          </div>

          {clarification.options.length > 0 && (
            <div className="flex flex-wrap gap-2">
              {clarification.options.map((opt) => (
                <button
                  key={`${opt.label}-${opt.answer}`}
                  type="button"
                  data-testid="clarification-option"
                  disabled={isSearching}
                  onClick={() => onAnswer(clarification.question, opt.answer)}
                  className="inline-flex min-h-[38px] flex-col items-start justify-center rounded-lg border border-slate-200 bg-slate-50/70 px-3.5 py-1.5 text-left transition-colors hover:border-[#2563EB] hover:bg-blue-50/60 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#2563EB] disabled:opacity-50 dark:border-slate-700/90 dark:bg-slate-900/60 dark:hover:border-blue-500 dark:hover:bg-blue-950/40"
                >
                  <span className="text-xs font-semibold text-slate-900 dark:text-slate-100">
                    {opt.label}
                  </span>
                  {opt.hint && (
                    <span className="text-[11px] leading-tight text-slate-500 dark:text-slate-400">
                      {opt.hint}
                    </span>
                  )}
                </button>
              ))}
            </div>
          )}
        </div>
      )}

      {(clarification?.allowFreeText !== false || hasApplied) && (
        <form
          onSubmit={handleSubmit}
          className="flex flex-col gap-2 sm:flex-row sm:items-center"
        >
          <label htmlFor="clarification-free-input" className="sr-only">
            Написать уточнение GigaChat своими словами
          </label>
          <input
            id="clarification-free-input"
            data-testid="clarification-input"
            type="text"
            value={freeText}
            onChange={(e) => setFreeText(e.target.value)}
            disabled={isSearching}
            placeholder={
              hasApplied
                ? 'Продолжить диалог: «не то, покажи другое», «хочу аниме 2017 года»...'
                : 'Или ответьте своими словами: «китайская с девушкой в команде», «не дорама, а аниме»...'
            }
            className="min-h-[38px] flex-1 rounded-lg border border-slate-200 bg-slate-50/70 px-3 py-1.5 text-sm text-slate-900 placeholder:text-slate-400 focus:border-[#2563EB] focus:bg-white focus:ring-2 focus:ring-[#2563EB]/20 focus:outline-none disabled:opacity-60 dark:border-slate-700 dark:bg-[#0B0F17] dark:text-slate-100 dark:placeholder:text-slate-500 dark:focus:bg-[#0B0F17]"
          />
          <button
            type="submit"
            data-testid="clarification-submit"
            disabled={isSearching || !freeText.trim()}
            className="inline-flex min-h-[38px] shrink-0 items-center justify-center gap-1.5 whitespace-nowrap rounded-lg bg-slate-950 px-4 py-1.5 text-xs font-semibold text-white transition-colors hover:bg-slate-800 disabled:cursor-not-allowed disabled:opacity-50 dark:bg-[#2563EB] dark:hover:bg-[#1D4ED8]"
          >
            <Send className="h-3.5 w-3.5" aria-hidden="true" />
            <span>Уточнить</span>
          </button>
        </form>
      )}
    </section>
  );
}

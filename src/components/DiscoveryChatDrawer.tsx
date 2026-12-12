import { type FormEvent, useEffect, useRef, useState } from 'react';
import {
  AlertCircle,
  Loader2,
  MessageSquare,
  RotateCcw,
  Send,
  Sparkles,
  X,
} from 'lucide-react';
import type {
  DiscoveryChatMessage,
  DiscoveryTitleCard as DiscoveryTitleCardModel,
} from '../shared/types';
import { DISCOVERY_STARTER_OPTIONS } from '../shared/discoveryChat';
import { DiscoveryTitleCard } from './DiscoveryTitleCard';

interface DiscoveryChatDrawerProps {
  isOpen: boolean;
  onClose: () => void;
  messages: DiscoveryChatMessage[];
  secondaryCount: number;
  isLoading: boolean;
  error: string | null;
  onSendMessage: (text: string) => void;
  onRetryLast: () => void;
  onResetSession: () => void;
  onSelectTitle: (card: DiscoveryTitleCardModel) => void;
}

export function DiscoveryChatDrawer({
  isOpen,
  onClose,
  messages,
  secondaryCount,
  isLoading,
  error,
  onSendMessage,
  onRetryLast,
  onResetSession,
  onSelectTitle,
}: DiscoveryChatDrawerProps) {
  const [draft, setDraft] = useState('');
  const feedEndRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (!isOpen) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        onClose();
      }
    };
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    window.addEventListener('keydown', handleKeyDown);
    return () => {
      document.body.style.overflow = prevOverflow;
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [isOpen, onClose]);

  useEffect(() => {
    if (!isOpen) return;
    const timer = window.setTimeout(() => {
      feedEndRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' });
    }, 60);
    return () => window.clearTimeout(timer);
  }, [isOpen, messages.length, isLoading]);

  if (!isOpen) return null;

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    const clean = draft.trim();
    if (!clean || isLoading) return;
    setDraft('');
    onSendMessage(clean);
  };

  const handleQuickOption = (answer: string) => {
    if (isLoading) return;
    onSendMessage(answer);
  };

  const latestAssistantIdx = (() => {
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      if (messages[i].role === 'assistant') return i;
    }
    return -1;
  })();

  const totalTopPicks = messages.reduce(
    (sum, msg) => sum + (msg.topPicks?.length ?? 0),
    0,
  );

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="discovery-drawer-heading"
      data-testid="discovery-chat-drawer"
      className="fixed inset-0 z-50 flex justify-end bg-slate-950/55 backdrop-blur-[2px]"
      onClick={(e) => {
        if (e.target === e.currentTarget) {
          onClose();
        }
      }}
    >
      <div className="flex h-full w-full max-w-[580px] flex-col border-l border-slate-200 bg-[#F8F9FB] shadow-2xl dark:border-slate-800 dark:bg-[#0B0F17]">
        {/* Drawer Header */}
        <header className="flex shrink-0 items-center justify-between gap-3 border-b border-slate-200 bg-white px-4 py-3.5 sm:px-5 dark:border-slate-800 dark:bg-[#111827]">
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <Sparkles
                className="h-4 w-4 shrink-0 text-[#2563EB] dark:text-blue-400"
                aria-hidden="true"
              />
              <h2
                id="discovery-drawer-heading"
                className="truncate text-base font-semibold tracking-tight text-slate-950 dark:text-white"
              >
                Подбор · Что посмотреть
              </h2>
            </div>
            <p className="mt-0.5 text-xs text-slate-500 tabular-nums dark:text-slate-400">
              {totalTopPicks > 0
                ? `В топе чата: ${totalTopPicks} · Запасных за чатом: ${secondaryCount}`
                : 'Ответьте на вопросы модели — лучшие тайтлы появятся в чате, запасные за ним'}
            </p>
          </div>

          <div className="flex shrink-0 items-center gap-1.5">
            {messages.length > 0 && (
              <button
                type="button"
                onClick={onResetSession}
                disabled={isLoading}
                data-testid="discovery-reset-btn"
                title="Начать подбор заново"
                className="inline-flex min-h-[34px] shrink-0 items-center gap-1.5 whitespace-nowrap rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-semibold text-slate-600 transition-colors hover:bg-slate-50 hover:text-slate-950 disabled:opacity-50 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-300 dark:hover:bg-slate-800 dark:hover:text-white"
              >
                <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
                <span className="hidden sm:inline">Заново</span>
              </button>
            )}
            <button
              type="button"
              onClick={onClose}
              aria-label="Закрыть чат подбора и посмотреть запасные варианты"
              data-testid="discovery-close-drawer-btn"
              className="inline-flex min-h-[34px] shrink-0 items-center gap-1.5 whitespace-nowrap rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-semibold text-slate-700 transition-colors hover:bg-slate-100 hover:text-slate-950 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#2563EB] dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800 dark:hover:text-white"
            >
              <span>Свернуть</span>
              <X className="h-4 w-4" aria-hidden="true" />
            </button>
          </div>
        </header>

        {/* Scrollable Chat Feed */}
        <div
          className="flex-1 space-y-5 overflow-y-auto px-4 py-5 sm:px-5"
          data-testid="discovery-chat-feed"
        >
          {/* Starter greeting when chat is empty */}
          {messages.length === 0 && !isLoading && (
            <div className="space-y-4">
              <div className="rounded-2xl border border-slate-200 bg-white p-4 text-sm leading-relaxed text-slate-700 dark:border-slate-800 dark:bg-[#111827] dark:text-slate-200">
                <div className="mb-1.5 flex items-center gap-2 text-xs font-semibold text-[#2563EB] dark:text-blue-400">
                  <MessageSquare className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>Куратор Кадра</span>
                </div>
                <p>
                  Расскажите, какое у вас настроение, жанр или любимые тайтлы. Я задам пару
                  коротких вопросов и покажу здесь самые точные варианты с кадрами, а запасные и
                  менее очевидные идеи соберу на экране за чатом.
                </p>
              </div>

              <div className="space-y-2">
                <p className="text-xs font-medium text-slate-500 dark:text-slate-400">
                  С чего начнём?
                </p>
                <div className="flex flex-wrap gap-2">
                  {DISCOVERY_STARTER_OPTIONS.map((opt) => (
                    <button
                      key={opt.label}
                      type="button"
                      onClick={() => handleQuickOption(opt.answer)}
                      data-testid="discovery-starter-chip"
                      className="min-h-[36px] rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-left text-xs font-semibold text-slate-800 transition-colors hover:border-[#2563EB] hover:bg-blue-50/50 hover:text-[#2563EB] dark:border-slate-700 dark:bg-[#111827] dark:text-slate-200 dark:hover:border-blue-500 dark:hover:bg-blue-950/40 dark:hover:text-blue-300"
                    >
                      {opt.label}
                    </button>
                  ))}
                </div>
              </div>
            </div>
          )}

          {/* Conversation messages */}
          {messages.map((msg, idx) => {
            if (msg.role === 'user') {
              return (
                <div key={msg.id} className="flex justify-end">
                  <div
                    data-testid="discovery-user-message"
                    className="max-w-[85%] rounded-2xl rounded-tr-sm bg-[#2563EB] px-4 py-2.5 text-sm leading-relaxed text-white"
                  >
                    {msg.text}
                  </div>
                </div>
              );
            }

            const isLatestAssistant = idx === latestAssistantIdx;
            const hasTopPicks = Boolean(msg.topPicks && msg.topPicks.length > 0);
            const hasOptions = Boolean(msg.options && msg.options.length > 0);

            return (
              <div
                key={msg.id}
                data-testid="discovery-assistant-message"
                className="space-y-3"
              >
                <div className="rounded-2xl rounded-tl-sm border border-slate-200 bg-white p-4 text-sm leading-relaxed text-slate-800 dark:border-slate-800 dark:bg-[#111827] dark:text-slate-100">
                  <p>{msg.text}</p>
                  {msg.question && (
                    <p className="mt-2.5 border-t border-slate-100 pt-2.5 text-sm font-semibold text-slate-950 dark:border-slate-800 dark:text-white">
                      {msg.question}
                    </p>
                  )}
                </div>

                {/* Top picks cards directly inside chat */}
                {hasTopPicks && (
                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                    {msg.topPicks!.map((card) => (
                      <DiscoveryTitleCard
                        key={card.id}
                        card={card}
                        variant="chat"
                        onSelect={onSelectTitle}
                      />
                    ))}
                  </div>
                )}

                {/* Quick-reply options for latest assistant turn */}
                {isLatestAssistant && hasOptions && !isLoading && (
                  <div className="flex flex-wrap gap-2 pt-0.5">
                    {msg.options!.map((opt) => (
                      <button
                        key={opt.label}
                        type="button"
                        onClick={() => handleQuickOption(opt.answer)}
                        data-testid="discovery-option-btn"
                        className="min-h-[36px] rounded-lg border border-blue-200 bg-blue-50/70 px-3 py-1.5 text-left text-xs font-semibold text-[#2563EB] transition-colors hover:border-[#2563EB] hover:bg-blue-100/70 dark:border-blue-800/80 dark:bg-blue-950/40 dark:text-blue-300 dark:hover:border-blue-500 dark:hover:bg-blue-950/70"
                      >
                        {opt.label}
                      </button>
                    ))}
                  </div>
                )}
              </div>
            );
          })}

          {/* Loading indicator */}
          {isLoading && (
            <div
              role="status"
              aria-live="polite"
              data-testid="discovery-loading-indicator"
              className="flex items-center gap-3 rounded-2xl border border-slate-200 bg-white px-4 py-3.5 text-sm text-slate-600 dark:border-slate-800 dark:bg-[#111827] dark:text-slate-300"
            >
              <Loader2
                className="h-4 w-4 shrink-0 animate-spin text-[#2563EB] dark:text-blue-400"
                aria-hidden="true"
              />
              <span>Подбираем лучшие тайтлы, кадры и запасные варианты…</span>
            </div>
          )}

          {/* Error banner */}
          {error && !isLoading && (
            <div
              role="alert"
              data-testid="discovery-error-banner"
              className="flex flex-col gap-3 rounded-xl border border-rose-200 bg-rose-50/80 p-3.5 text-xs text-rose-900 dark:border-rose-900/60 dark:bg-rose-950/50 dark:text-rose-200"
            >
              <div className="flex items-start gap-2">
                <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-rose-600 dark:text-rose-400" />
                <span>{error}</span>
              </div>
              <div className="flex justify-end">
                <button
                  type="button"
                  onClick={onRetryLast}
                  className="min-h-[32px] rounded-lg border border-rose-300 bg-white px-3 py-1 text-xs font-semibold text-rose-800 transition-colors hover:bg-rose-50 dark:border-rose-800 dark:bg-rose-950/70 dark:text-rose-200 dark:hover:bg-rose-900/60"
                >
                  Повторить
                </button>
              </div>
            </div>
          )}

          <div ref={feedEndRef} />
        </div>

        {/* Sticky Composer Footer */}
        <footer className="shrink-0 border-t border-slate-200 bg-white p-3.5 sm:px-5 dark:border-slate-800 dark:bg-[#111827]">
          <form onSubmit={handleSubmit} className="flex items-center gap-2">
            <label htmlFor="discovery-chat-input" className="sr-only">
              Напишите пожелания для подбора
            </label>
            <input
              ref={inputRef}
              id="discovery-chat-input"
              type="text"
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              disabled={isLoading}
              placeholder="Уточните жанр, настроение, страну или что исключить…"
              data-testid="discovery-chat-input"
              className="min-h-[42px] flex-1 rounded-xl border border-slate-200 bg-[#F8F9FB] px-3.5 py-2 text-sm text-slate-900 placeholder:text-slate-400 focus:border-[#2563EB] focus:bg-white focus:ring-2 focus:ring-[#2563EB]/20 focus:outline-none disabled:opacity-60 dark:border-slate-700 dark:bg-[#0B0F17] dark:text-slate-100 dark:placeholder:text-slate-500 dark:focus:bg-[#0F172A]"
            />
            <button
              type="submit"
              disabled={isLoading || !draft.trim()}
              aria-label="Отправить сообщение в чат подбора"
              data-testid="discovery-chat-send-btn"
              className="inline-flex min-h-[42px] shrink-0 items-center justify-center gap-1.5 whitespace-nowrap rounded-xl bg-slate-950 px-4 py-2 text-sm font-semibold text-white transition-colors hover:bg-slate-800 disabled:opacity-40 dark:bg-[#2563EB] dark:hover:bg-[#1D4ED8]"
            >
              <Send className="h-4 w-4" aria-hidden="true" />
              <span className="hidden sm:inline">Отправить</span>
            </button>
          </form>
        </footer>
      </div>
    </div>
  );
}

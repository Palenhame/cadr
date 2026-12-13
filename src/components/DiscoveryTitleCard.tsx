import { useMemo, useState } from 'react';
import { Info, Search, ZoomIn } from 'lucide-react';
import type { DiscoveryTitleCard as DiscoveryTitleCardModel, MediaContentType } from '../shared/types';
import { getThumbnailSrc, PLATFORM_FALLBACK_IMAGES } from '../lib/covers';
import { ImageLightboxModal } from './ImageLightboxModal';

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

interface DiscoveryTitleCardProps {
  card: DiscoveryTitleCardModel;
  variant: 'chat' | 'grid';
  disabled?: boolean;
  onSelect: (card: DiscoveryTitleCardModel) => void;
}

export function DiscoveryTitleCard({
  card,
  variant,
  disabled = false,
  onSelect,
}: DiscoveryTitleCardProps) {
  const [activeIndex, setActiveIndex] = useState(0);
  const [failedUrls, setFailedUrls] = useState<string[]>([]);
  const [portraitUrls, setPortraitUrls] = useState<Record<string, boolean>>({});
  const [isLightboxOpen, setIsLightboxOpen] = useState(false);

  const candidateUrls = useMemo(() => {
    const unique: string[] = [];
    const seen = new Set<string>();
    const raw = [...(card.frames ?? []), ...(card.posterUrl ? [card.posterUrl] : [])];
    for (const url of raw) {
      const trimmed = url.trim();
      if (!trimmed || seen.has(trimmed)) continue;
      seen.add(trimmed);
      unique.push(trimmed);
    }
    return unique;
  }, [card.frames, card.posterUrl]);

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

  const metaParts = [card.year, card.country, card.episodesInfo].filter(
    (part): part is string => Boolean(part && part.trim()),
  );

  const isChat = variant === 'chat';

  return (
    <article
      data-testid={card.tier === 'top' ? 'discovery-top-card' : 'discovery-secondary-card'}
      data-title-name={card.title}
      className="flex flex-col overflow-hidden rounded-xl border border-slate-200 bg-white transition-colors duration-150 hover:border-slate-300 dark:border-slate-800 dark:bg-[#111827] dark:hover:border-slate-700"
    >
      {/* Clickable 16:9 still frame — opens full-size lightbox preview (never triggers title search) */}
      <button
        type="button"
        disabled={visibleUrls.length === 0}
        onClick={() => {
          if (visibleUrls.length > 0) {
            setIsLightboxOpen(true);
          }
        }}
        data-testid="discovery-card-image-btn"
        aria-label={`Открыть кадр «${card.title}» поближе`}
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
          alt={`Кадр из «${card.title}»`}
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
          aria-label={`Кадры из «${card.title}»`}
          className={`grid grid-cols-3 gap-1.5 border-b border-slate-100 bg-slate-50/70 dark:border-slate-800/80 dark:bg-[#0B0F17]/60 ${
            isChat ? 'p-1.5' : 'p-2'
          }`}
        >
          {visibleUrls.map((frameUrl, idx) => {
            const isSelected = idx === safeIndex;
            return (
              <button
                key={frameUrl}
                type="button"
                onClick={() => setActiveIndex(idx)}
                aria-pressed={isSelected}
                aria-label={`Кадр ${idx + 1} из ${visibleUrls.length} — ${card.title}`}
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

      {/* Card body */}
      <div
        className={`flex flex-1 flex-col justify-between ${
          isChat ? 'gap-2.5 p-3' : 'gap-3.5 p-4'
        }`}
      >
        <div className="space-y-1.5">
          {/* Zero-pill clean metadata line */}
          <div className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-xs text-slate-500 dark:text-slate-400">
            <span className={contentTypeAccentClass(card.contentType)}>
              {CONTENT_TYPE_LABELS[card.contentType] || 'Видео'}
            </span>
            {metaParts.map((part) => (
              <span key={part} className="inline-flex items-center gap-1.5">
                <span aria-hidden="true">·</span>
                <span className="tabular-nums">{part}</span>
              </span>
            ))}
          </div>

          <div>
            <h3
              className={`line-clamp-2 font-semibold leading-snug text-slate-950 dark:text-white ${
                isChat ? 'text-sm' : 'text-[15px]'
              }`}
            >
              {card.title}
            </h3>
            {card.originalTitle &&
              card.originalTitle.toLowerCase() !== card.title.toLowerCase() && (
                <p className="mt-0.5 truncate text-xs text-slate-500 dark:text-slate-400">
                  {card.originalTitle}
                </p>
              )}
          </div>

          <p className="line-clamp-3 text-xs leading-relaxed text-slate-600 dark:text-slate-300">
            {card.description}
          </p>

          {card.tier === 'top' && card.matchReason && (
            <p className="line-clamp-2 text-xs font-medium text-emerald-700 dark:text-emerald-400">
              {card.matchReason}
            </p>
          )}

          {card.tier === 'secondary' && card.caveat && (
            <p className="flex items-start gap-1.5 pt-0.5 text-xs text-amber-800 dark:text-amber-300/90">
              <Info className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
              <span className="line-clamp-2">{card.caveat}</span>
            </p>
          )}
        </div>

        <button
          type="button"
          data-testid="discovery-pick-title-btn"
          disabled={disabled}
          onClick={() => onSelect(card)}
          className={`inline-flex w-full items-center justify-center gap-2 whitespace-nowrap rounded-lg px-3.5 text-xs font-semibold transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 disabled:opacity-50 ${
            isChat ? 'min-h-[36px] py-1.5' : 'min-h-[40px] py-2'
          } ${
            card.tier === 'top'
              ? 'bg-slate-950 text-white hover:bg-slate-800 focus-visible:outline-slate-950 dark:bg-[#2563EB] dark:hover:bg-[#1D4ED8] dark:focus-visible:outline-blue-500'
              : 'border border-slate-200 bg-slate-50 text-slate-900 hover:border-[#2563EB] hover:bg-white hover:text-[#2563EB] focus-visible:outline-[#2563EB] dark:border-slate-700 dark:bg-slate-800/70 dark:text-slate-100 dark:hover:border-blue-500 dark:hover:bg-slate-800 dark:hover:text-blue-400'
          }`}
        >
          <Search className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          <span>Найти видео и серии</span>
        </button>
      </div>

      <ImageLightboxModal
        isOpen={isLightboxOpen}
        images={visibleUrls}
        initialIndex={safeIndex}
        title={card.title}
        subtitle={[card.originalTitle, card.year].filter(Boolean).join(' · ') || undefined}
        onClose={() => setIsLightboxOpen(false)}
      />
    </article>
  );
}

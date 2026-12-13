import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { ChevronLeft, ChevronRight, X } from 'lucide-react';
import { getThumbnailSrc } from '../lib/covers';

interface ImageLightboxModalProps {
  isOpen: boolean;
  images: string[];
  initialIndex?: number;
  title: string;
  subtitle?: string;
  onClose: () => void;
}

export function ImageLightboxModal({
  isOpen,
  images,
  initialIndex = 0,
  title,
  subtitle,
  onClose,
}: ImageLightboxModalProps) {
  const [currentIndex, setCurrentIndex] = useState(initialIndex);

  useEffect(() => {
    if (isOpen) {
      setCurrentIndex(
        images.length > 0 ? Math.max(0, Math.min(initialIndex, images.length - 1)) : 0,
      );
    }
  }, [isOpen, initialIndex, images.length]);

  useEffect(() => {
    if (!isOpen) return;

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        onClose();
        return;
      }
      if (images.length > 1 && e.key === 'ArrowLeft') {
        e.preventDefault();
        e.stopPropagation();
        setCurrentIndex((prev) => (prev - 1 + images.length) % images.length);
      } else if (images.length > 1 && e.key === 'ArrowRight') {
        e.preventDefault();
        e.stopPropagation();
        setCurrentIndex((prev) => (prev + 1) % images.length);
      }
    };

    // Capture phase ensures Escape closes ONLY this lightbox, not underlying drawers/modals
    window.addEventListener('keydown', handleKeyDown, true);
    return () => {
      window.removeEventListener('keydown', handleKeyDown, true);
    };
  }, [isOpen, images.length, onClose]);

  if (!isOpen || images.length === 0) {
    return null;
  }

  const safeIndex = Math.max(0, Math.min(currentIndex, images.length - 1));
  const activeUrl = images[safeIndex];
  const displaySrc = getThumbnailSrc(activeUrl, 'web');
  const hasMultiple = images.length > 1;

  const goPrev = () => {
    setCurrentIndex((prev) => (prev - 1 + images.length) % images.length);
  };

  const goNext = () => {
    setCurrentIndex((prev) => (prev + 1) % images.length);
  };

  return createPortal(
    <div
      role="dialog"
      aria-modal="true"
      aria-label={`Просмотр кадра «${title}»`}
      data-testid="image-lightbox-modal"
      className="fixed inset-0 z-[70] flex flex-col items-center justify-center bg-slate-950/92 p-4 backdrop-blur-sm sm:p-6"
      onClick={(e) => {
        e.stopPropagation();
        if (e.target === e.currentTarget) {
          onClose();
        }
      }}
    >
      {/* Top caption & close bar */}
      <div className="mb-3 flex w-full max-w-5xl items-center justify-between gap-4 text-white">
        <div className="min-w-0">
          <h3 className="truncate text-sm font-semibold sm:text-base">{title}</h3>
          {(subtitle || hasMultiple) && (
            <p className="mt-0.5 flex items-center gap-2 text-xs text-slate-300">
              {subtitle && <span className="truncate">{subtitle}</span>}
              {subtitle && hasMultiple && <span aria-hidden="true">·</span>}
              {hasMultiple && (
                <span className="font-mono tabular-nums">
                  Кадр {safeIndex + 1} из {images.length}
                </span>
              )}
            </p>
          )}
        </div>
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            onClose();
          }}
          aria-label="Закрыть просмотр кадра"
          data-testid="image-lightbox-close-btn"
          className="inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border border-white/15 bg-white/10 text-white transition-colors hover:bg-white/20 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-400"
        >
          <X className="h-5 w-5" aria-hidden="true" />
        </button>
      </div>

      {/* Main zoomed frame stage */}
      <div className="relative flex w-full max-w-5xl flex-1 items-center justify-center">
        {hasMultiple && (
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              goPrev();
            }}
            aria-label="Предыдущий кадр"
            data-testid="image-lightbox-prev-btn"
            className="absolute left-0 z-10 inline-flex h-11 w-11 items-center justify-center rounded-full border border-white/15 bg-slate-950/75 text-white transition-colors hover:bg-slate-900 focus-visible:outline-2 focus-visible:outline-blue-400 sm:left-2"
          >
            <ChevronLeft className="h-6 w-6" aria-hidden="true" />
          </button>
        )}

        <img
          src={displaySrc}
          alt={`Кадр ${safeIndex + 1} из «${title}»`}
          referrerPolicy="no-referrer"
          data-testid="image-lightbox-img"
          onClick={(e) => e.stopPropagation()}
          className="max-h-[76vh] max-w-full rounded-xl object-contain shadow-2xl select-none"
        />

        {hasMultiple && (
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              goNext();
            }}
            aria-label="Следующий кадр"
            data-testid="image-lightbox-next-btn"
            className="absolute right-0 z-10 inline-flex h-11 w-11 items-center justify-center rounded-full border border-white/15 bg-slate-950/75 text-white transition-colors hover:bg-slate-900 focus-visible:outline-2 focus-visible:outline-blue-400 sm:right-2"
          >
            <ChevronRight className="h-6 w-6" aria-hidden="true" />
          </button>
        )}
      </div>

      {/* Thumbnail strip when multiple frames exist */}
      {hasMultiple && (
        <div
          role="group"
          aria-label="Выбор кадра"
          className="mt-4 flex max-w-full items-center gap-2 overflow-x-auto pb-1"
          onClick={(e) => e.stopPropagation()}
        >
          {images.map((url, idx) => {
            const isSelected = idx === safeIndex;
            return (
              <button
                key={url}
                type="button"
                onClick={() => setCurrentIndex(idx)}
                aria-pressed={isSelected}
                aria-label={`Показать кадр ${idx + 1} из ${images.length}`}
                className={`h-14 w-24 shrink-0 overflow-hidden rounded-lg bg-slate-900 transition-all focus-visible:outline-2 focus-visible:outline-blue-400 ${
                  isSelected
                    ? 'ring-2 ring-blue-400 opacity-100'
                    : 'opacity-55 hover:opacity-90'
                }`}
              >
                <img
                  src={getThumbnailSrc(url, 'web')}
                  alt=""
                  aria-hidden="true"
                  referrerPolicy="no-referrer"
                  className="h-full w-full object-cover"
                />
              </button>
            );
          })}
        </div>
      )}
    </div>,
    document.body,
  );
}

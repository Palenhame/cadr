import { useEffect, useState } from 'react';
import { Film } from 'lucide-react';
import type { VideoPlatform } from '../shared/types';
import { getThumbnailSrc, PLATFORM_FALLBACK_IMAGES } from '../lib/covers';

interface VideoThumbnailProps {
  thumbnail?: string;
  platform: VideoPlatform;
  title: string;
  duration?: string;
  watchedRatio?: number;
}

export function VideoThumbnail({
  thumbnail,
  platform,
  title,
  duration,
  watchedRatio,
}: VideoThumbnailProps) {
  const fallbackSrc = PLATFORM_FALLBACK_IMAGES[platform] ?? PLATFORM_FALLBACK_IMAGES.web;
  const primarySrc = getThumbnailSrc(thumbnail, platform) || fallbackSrc;

  const [src, setSrc] = useState(primarySrc);
  const [failedCompletely, setFailedCompletely] = useState(false);

  useEffect(() => {
    setSrc(primarySrc);
    setFailedCompletely(false);
  }, [primarySrc]);

  const handleError = () => {
    if (src && fallbackSrc && src !== fallbackSrc) {
      setSrc(fallbackSrc);
    } else {
      setFailedCompletely(true);
    }
  };

  return (
    <div className="relative aspect-video w-full overflow-hidden bg-slate-900">
      {src && !failedCompletely ? (
        <img
          src={src}
          alt={`Обложка видео: ${title}`}
          referrerPolicy="no-referrer"
          loading="lazy"
          onError={handleError}
          className="h-full w-full object-cover transition-transform duration-300 ease-out group-hover:scale-[1.03]"
        />
      ) : (
        <div className="flex h-full w-full flex-col items-center justify-center bg-gradient-to-br from-slate-800 to-slate-900 px-4 text-center text-slate-300">
          <Film className="mb-2 h-7 w-7 opacity-60" aria-hidden="true" />
          <span className="line-clamp-2 text-xs font-medium">{title}</span>
        </div>
      )}

      {/* Measured contrast scrim for duration legibility */}
      <div
        className="pointer-events-none absolute inset-x-0 bottom-0 h-16 bg-gradient-to-t from-black/80 via-black/30 to-transparent"
        aria-hidden="true"
      />

      {duration && duration !== '—' && (
        <span className="pointer-events-none absolute right-2 bottom-2 rounded bg-black/75 px-1.5 py-0.5 font-mono text-xs font-medium tracking-tight text-white tabular-nums">
          {duration}
        </span>
      )}

      {typeof watchedRatio === 'number' && watchedRatio > 0.01 && (
        <div
          className="absolute inset-x-0 bottom-0 h-1 bg-white/25"
          aria-hidden="true"
        >
          <div
            className="h-full bg-[#2563EB] transition-transform duration-200"
            style={{ width: `${Math.min(100, Math.round(watchedRatio * 100))}%` }}
          />
        </div>
      )}
    </div>
  );
}

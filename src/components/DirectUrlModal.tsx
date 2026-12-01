import { type FormEvent, useEffect, useState } from 'react';
import { AlertCircle, Download, Loader2, X } from 'lucide-react';
import type { VideoQuality } from '../shared/types';
import { formatBytes, isSafeHttpUrl, MAX_TOTAL_MEDIA_BYTES } from '../shared/videoUtils';

interface DirectUrlModalProps {
  isOpen: boolean;
  defaultQuality: VideoQuality;
  onClose: () => void;
  onSubmit: (params: {
    url: string;
    title?: string;
    quality: VideoQuality;
  }) => Promise<void>;
}

export function DirectUrlModal({
  isOpen,
  defaultQuality,
  onClose,
  onSubmit,
}: DirectUrlModalProps) {
  const [url, setUrl] = useState('');
  const [title, setTitle] = useState('');
  const [quality, setQuality] = useState<VideoQuality>(defaultQuality);
  const [error, setError] = useState<string | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);

  useEffect(() => {
    if (!isOpen) return;
    setQuality(defaultQuality);
    setError(null);

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isOpen, defaultQuality, onClose]);

  if (!isOpen) return null;

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    const trimmed = url.trim();
    if (!trimmed) {
      setError('Вставьте ссылку на видео с VK Видео, Rutube или прямой .mp4 / .m3u8');
      return;
    }
    if (!isSafeHttpUrl(trimmed)) {
      setError('Ссылка должна начинаться с http:// или https://');
      return;
    }

    setError(null);
    setIsSubmitting(true);
    try {
      await onSubmit({
        url: trimmed,
        title: title.trim() || undefined,
        quality,
      });
      setUrl('');
      setTitle('');
      onClose();
    } catch (err) {
      setError(
        err instanceof Error ? err.message : 'Не удалось запустить загрузку по этой ссылке',
      );
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="direct-url-title"
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/50 p-4 backdrop-blur-xs"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="w-full max-w-lg rounded-2xl border border-slate-200 bg-white p-6 shadow-xl dark:border-slate-800 dark:bg-[#111827]">
        <div className="flex items-start justify-between gap-4">
          <div className="space-y-1">
            <h2 id="direct-url-title" className="text-lg font-bold text-slate-950 dark:text-white">
              Скачать видео по ссылке
            </h2>
            <p className="text-xs text-slate-500 dark:text-slate-400">
              YouTube, VK Видео, Rutube, AnimeVost, AniLibria, YummyAnime, Dailymotion,
              Archive.org, прямой MP4 / HLS · лимит медиатеки {formatBytes(MAX_TOTAL_MEDIA_BYTES)}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Закрыть окно"
            className="inline-flex h-9 w-9 items-center justify-center rounded-lg text-slate-400 transition-colors hover:bg-slate-100 hover:text-slate-900 dark:hover:bg-slate-800 dark:hover:text-slate-100"
          >
            <X className="h-4 w-4" aria-hidden="true" />
          </button>
        </div>

        <form onSubmit={handleSubmit} noValidate className="mt-5 space-y-4">
          <div className="space-y-1.5">
            <label
              htmlFor="direct-video-url"
              className="block text-xs font-semibold text-slate-700 dark:text-slate-300"
            >
              Ссылка на видео
            </label>
            <input
              id="direct-video-url"
              type="url"
              value={url}
              onChange={(e) => {
                setUrl(e.target.value);
                if (error) setError(null);
              }}
              placeholder="https://youtu.be/..., https://vkvideo.ru/... или https://rutube.ru/..."
              autoFocus
              className="min-h-[44px] w-full rounded-xl border border-slate-200 bg-white px-3.5 py-2.5 text-sm text-slate-900 placeholder:text-slate-400 focus:border-[#2563EB] focus:ring-2 focus:ring-[#2563EB]/20 focus:outline-none dark:border-slate-700 dark:bg-[#0F172A] dark:text-slate-100 dark:placeholder:text-slate-500"
            />
          </div>

          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <div className="space-y-1.5">
              <label
                htmlFor="direct-video-title"
                className="block text-xs font-semibold text-slate-700 dark:text-slate-300"
              >
                Название (необязательно)
              </label>
              <input
                id="direct-video-title"
                type="text"
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                placeholder="Определится автоматически"
                className="min-h-[42px] w-full rounded-xl border border-slate-200 bg-white px-3.5 py-2 text-sm text-slate-900 placeholder:text-slate-400 focus:border-[#2563EB] focus:outline-none dark:border-slate-700 dark:bg-[#0F172A] dark:text-slate-100 dark:placeholder:text-slate-500"
              />
            </div>

            <div className="space-y-1.5">
              <label
                htmlFor="direct-video-quality"
                className="block text-xs font-semibold text-slate-700 dark:text-slate-300"
              >
                Качество
              </label>
              <select
                id="direct-video-quality"
                value={quality}
                onChange={(e) => setQuality(e.target.value as VideoQuality)}
                className="min-h-[42px] w-full rounded-xl border border-slate-200 bg-white px-3.5 py-2 text-sm font-medium text-slate-900 focus:border-[#2563EB] focus:outline-none dark:border-slate-700 dark:bg-[#0F172A] dark:text-slate-100"
              >
                <option value="best">Максимальное (без ограничений)</option>
                <option value="720p">720p HD</option>
                <option value="480p">480p (меньше вес)</option>
              </select>
            </div>
          </div>

          {error && (
            <p
              role="alert"
              className="flex items-start gap-2 rounded-lg bg-rose-50 px-3 py-2.5 text-xs font-medium text-rose-700 dark:bg-rose-950/60 dark:text-rose-300"
            >
              <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
              <span>{error}</span>
            </p>
          )}

          <div className="flex items-center justify-end gap-2.5 pt-2">
            <button
              type="button"
              onClick={onClose}
              className="min-h-[40px] rounded-lg border border-slate-200 bg-white px-4 py-2 text-sm font-semibold text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-900/70 dark:text-slate-200 dark:hover:bg-slate-800"
            >
              Отмена
            </button>
            <button
              type="submit"
              disabled={isSubmitting}
              className="inline-flex min-h-[40px] items-center gap-2 rounded-lg bg-[#2563EB] px-5 py-2 text-sm font-semibold text-white transition-colors hover:bg-[#1D4ED8] disabled:opacity-60"
            >
              {isSubmitting ? (
                <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
              ) : (
                <Download className="h-4 w-4" aria-hidden="true" />
              )}
              <span>Скачать без рекламы</span>
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

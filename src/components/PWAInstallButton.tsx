import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { Download, PlusSquare, Share, Smartphone, X } from 'lucide-react';
import { usePWAInstall } from '../hooks/usePWAInstall';

export function PWAInstallButton() {
  const { action, install } = usePWAInstall();
  const [isIosGuideOpen, setIsIosGuideOpen] = useState(false);

  useEffect(() => {
    if (!isIosGuideOpen) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setIsIosGuideOpen(false);
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [isIosGuideOpen]);

  if (action === 'hidden') {
    return null;
  }

  const handleClick = () => {
    if (action === 'native') {
      void install();
    } else if (action === 'ios-guide') {
      setIsIosGuideOpen(true);
    }
  };

  const iosGuideModal =
    isIosGuideOpen && typeof document !== 'undefined'
      ? createPortal(
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby="pwa-ios-guide-title"
            data-testid="pwa-ios-guide-modal"
            className="fixed inset-0 z-50 flex items-end justify-center bg-slate-950/65 p-4 backdrop-blur-xs sm:items-center"
            onClick={() => setIsIosGuideOpen(false)}
          >
            <div
              className="w-full max-w-md rounded-2xl border border-slate-200 bg-white p-5 shadow-2xl dark:border-slate-800 dark:bg-[#111827]"
              onClick={(e) => e.stopPropagation()}
            >
              <div className="flex items-start justify-between gap-3">
                <div className="flex items-center gap-3">
                  <img
                    src="/icons/kadr-192.png"
                    alt="Иконка Кадр"
                    className="h-11 w-11 shrink-0 rounded-xl shadow-xs"
                  />
                  <div>
                    <h2
                      id="pwa-ios-guide-title"
                      className="text-base font-bold text-slate-900 dark:text-white"
                    >
                      Установить «Кадр» на iPhone
                    </h2>
                    <p className="text-xs text-slate-500 dark:text-slate-400">
                      Открытие на весь экран без адресной строки Safari
                    </p>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => setIsIosGuideOpen(false)}
                  aria-label="Закрыть инструкцию"
                  className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-slate-400 hover:bg-slate-100 hover:text-slate-700 dark:hover:bg-slate-800 dark:hover:text-slate-200"
                >
                  <X className="h-4 w-4" aria-hidden="true" />
                </button>
              </div>

              <ol className="mt-4 space-y-3 text-sm text-slate-700 dark:text-slate-200">
                <li className="flex items-start gap-3 rounded-xl bg-slate-50 p-3 dark:bg-slate-800/60">
                  <span className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-[#2563EB]/10 text-[#2563EB] dark:bg-blue-500/20 dark:text-blue-400">
                    <Share className="h-4 w-4" aria-hidden="true" />
                  </span>
                  <div>
                    <p className="font-semibold text-slate-900 dark:text-white">
                      1. Нажмите «Поделиться»
                    </p>
                    <p className="mt-0.5 text-xs text-slate-500 dark:text-slate-400">
                      Кнопка с квадратом и стрелкой вверх в нижней панели Safari.
                    </p>
                  </div>
                </li>

                <li className="flex items-start gap-3 rounded-xl bg-slate-50 p-3 dark:bg-slate-800/60">
                  <span className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-[#2563EB]/10 text-[#2563EB] dark:bg-blue-500/20 dark:text-blue-400">
                    <PlusSquare className="h-4 w-4" aria-hidden="true" />
                  </span>
                  <div>
                    <p className="font-semibold text-slate-900 dark:text-white">
                      2. Выберите «На экран «Домой»»
                    </p>
                    <p className="mt-0.5 text-xs text-slate-500 dark:text-slate-400">
                      Прокрутите меню вниз и нажмите «На экран «Домой»».
                    </p>
                  </div>
                </li>

                <li className="flex items-start gap-3 rounded-xl bg-slate-50 p-3 dark:bg-slate-800/60">
                  <span className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-[#2563EB]/10 text-[#2563EB] dark:bg-blue-500/20 dark:text-blue-400">
                    <Smartphone className="h-4 w-4" aria-hidden="true" />
                  </span>
                  <div>
                    <p className="font-semibold text-slate-900 dark:text-white">
                      3. Нажмите «Добавить»
                    </p>
                    <p className="mt-0.5 text-xs text-slate-500 dark:text-slate-400">
                      На рабочем столе появится иконка «Кадр» — запускайте плеер как обычное приложение.
                    </p>
                  </div>
                </li>
              </ol>

              <button
                type="button"
                onClick={() => setIsIosGuideOpen(false)}
                className="mt-4 inline-flex min-h-[42px] w-full items-center justify-center rounded-xl bg-[#2563EB] px-4 py-2.5 text-sm font-semibold text-white transition-colors hover:bg-[#1D4ED8]"
              >
                Понятно
              </button>
            </div>
          </div>,
          document.body,
        )
      : null;

  return (
    <>
      <button
        type="button"
        onClick={handleClick}
        data-testid="pwa-install-btn"
        aria-label="Установить приложение Кадр"
        title="Установить как приложение"
        className="inline-flex h-[40px] shrink-0 items-center justify-center gap-1.5 whitespace-nowrap rounded-lg border border-slate-200 bg-white px-2.5 text-sm font-medium text-slate-700 transition-colors duration-150 hover:border-slate-300 hover:bg-slate-50 hover:text-slate-950 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#2563EB] sm:px-3 dark:border-slate-700/80 dark:bg-slate-900/70 dark:text-slate-200 dark:hover:border-slate-600 dark:hover:bg-slate-800 dark:hover:text-white"
      >
        <Download className="h-4 w-4 shrink-0 text-[#2563EB] dark:text-blue-400" aria-hidden="true" />
        <span className="hidden sm:inline">Установить</span>
      </button>

      {iosGuideModal}
    </>
  );
}

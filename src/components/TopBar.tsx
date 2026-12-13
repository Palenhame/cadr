import { Link2, Moon, Sun } from 'lucide-react';
import { PWAInstallButton } from './PWAInstallButton';

export type ActiveTab = 'search' | 'library' | 'downloads' | 'tokens';

interface TopBarProps {
  activeTab: ActiveTab;
  onSelectTab: (tab: ActiveTab) => void;
  libraryCount: number;
  activeDownloadsCount: number;
  onOpenDirectUrl: () => void;
  theme: 'light' | 'dark';
  onToggleTheme: () => void;
}

export function TopBar({
  activeTab,
  onSelectTab,
  libraryCount,
  activeDownloadsCount,
  onOpenDirectUrl,
  theme,
  onToggleTheme,
}: TopBarProps) {
  const navItems: Array<{ id: ActiveTab; label: string; count?: number }> = [
    { id: 'search', label: 'Поиск' },
    { id: 'library', label: 'Медиатека', count: libraryCount > 0 ? libraryCount : undefined },
    {
      id: 'downloads',
      label: 'Загрузки',
      count: activeDownloadsCount > 0 ? activeDownloadsCount : undefined,
    },
    { id: 'tokens', label: 'Токены' },
  ];

  const isDark = theme === 'dark';

  return (
    <header className="sticky top-0 z-30 border-b border-slate-200/90 bg-white/95 backdrop-blur-sm transition-colors duration-200 dark:border-slate-800/90 dark:bg-[#0F1521]/95">
      <div className="mx-auto flex max-w-[1200px] items-center justify-between gap-4 px-4 py-3.5 sm:px-6 md:gap-8">
        {/* Zone 1: Single text element wordmark */}
        <a
          href="#search"
          onClick={(e) => {
            e.preventDefault();
            onSelectTab('search');
          }}
          className="shrink-0 whitespace-nowrap text-xl font-extrabold tracking-tight text-slate-900 focus-visible:rounded focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-[#2563EB] dark:text-white"
        >
          Кадр
        </a>

        {/* Zone 2: 4 clean single-line text navigation links */}
        <nav
          aria-label="Основная навигация"
          className="hidden items-center gap-7 md:flex"
        >
          {navItems.map((item) => {
            const isActive = activeTab === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => onSelectTab(item.id)}
                aria-current={isActive ? 'page' : undefined}
                className={`relative shrink-0 whitespace-nowrap py-1 text-sm font-medium transition-colors duration-150 focus-visible:rounded focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-[#2563EB] ${
                  isActive
                    ? 'text-slate-950 dark:text-white'
                    : 'text-slate-500 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-100'
                }`}
              >
                <span>{item.label}</span>
                {typeof item.count === 'number' && (
                  <span className="ml-1.5 font-mono text-xs text-slate-400 tabular-nums dark:text-slate-500">
                    {item.count}
                  </span>
                )}
                {isActive && (
                  <span
                    className="absolute inset-x-0 -bottom-[15px] h-0.5 bg-[#2563EB] dark:bg-blue-500"
                    aria-hidden="true"
                  />
                )}
              </button>
            );
          })}
        </nav>

        {/* Zone 3: PWA install + Theme toggle + Primary action */}
        <div className="flex shrink-0 items-center gap-2">
          <PWAInstallButton />
          <button
            type="button"
            onClick={onToggleTheme}
            aria-label={isDark ? 'Включить светлую тему' : 'Включить тёмную тему'}
            title={isDark ? 'Светлая тема' : 'Тёмная тема'}
            aria-pressed={isDark}
            className="inline-flex h-[40px] w-[40px] shrink-0 items-center justify-center rounded-lg border border-slate-200 bg-white text-slate-600 transition-colors duration-150 hover:border-slate-300 hover:bg-slate-50 hover:text-slate-950 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#2563EB] dark:border-slate-700/80 dark:bg-slate-900/70 dark:text-slate-300 dark:hover:border-slate-600 dark:hover:bg-slate-800 dark:hover:text-white"
          >
            {isDark ? (
              <Sun className="h-4 w-4" aria-hidden="true" />
            ) : (
              <Moon className="h-4 w-4" aria-hidden="true" />
            )}
          </button>

          <button
            type="button"
            onClick={onOpenDirectUrl}
            className="inline-flex min-h-[40px] shrink-0 items-center gap-2 whitespace-nowrap rounded-lg bg-[#2563EB] px-4 py-2 text-sm font-semibold text-white transition-colors duration-150 hover:bg-[#1D4ED8] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#2563EB]"
          >
            <Link2 className="h-4 w-4" aria-hidden="true" />
            <span>По ссылке</span>
          </button>
        </div>
      </div>

      {/* Compact single-row mobile navigation (keeps sticky height well under 15% of mobile viewport) */}
      <nav
        aria-label="Мобильная навигация"
        className="flex items-center justify-between border-t border-slate-100 px-2 md:hidden dark:border-slate-800/80"
      >
        {navItems.map((item) => {
          const isActive = activeTab === item.id;
          return (
            <button
              key={item.id}
              type="button"
              onClick={() => onSelectTab(item.id)}
              aria-current={isActive ? 'page' : undefined}
              className={`flex min-h-[40px] flex-1 items-center justify-center gap-1 whitespace-nowrap border-b-2 px-2 py-2 text-xs font-medium transition-colors ${
                isActive
                  ? 'border-[#2563EB] text-slate-950 dark:border-blue-500 dark:text-white'
                  : 'border-transparent text-slate-500 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-100'
              }`}
            >
              <span>{item.label}</span>
              {typeof item.count === 'number' && (
                <span className="font-mono text-[11px] text-slate-400 tabular-nums dark:text-slate-500">
                  {item.count}
                </span>
              )}
            </button>
          );
        })}
      </nav>
    </header>
  );
}

import {
  Check,
  ChevronLeft,
  ChevronRight,
  MonitorPlay,
  Moon,
  RotateCcw,
  Subtitles,
  Trash2,
  Upload,
} from 'lucide-react';
import type { PreviewQualityOption } from '../shared/types';
import { CINEMA_PLAYBACK_SPEEDS, type PlayerFitMode } from '../shared/cinemaPlayer';
import {
  formatSleepCountdown,
  type SleepTimerPreset,
  type SubtitleFontSize,
} from '../shared/playerEnhancements';

export type PlayerSettingsTab = 'main' | 'speed' | 'quality' | 'sleep' | 'subtitles';

interface PlayerSettingsPopoverProps {
  tab: PlayerSettingsTab;
  onChangeTab: (tab: PlayerSettingsTab) => void;
  onClose: () => void;
  playbackSpeed: number;
  onSelectSpeed: (speed: number) => void;
  qualities?: PreviewQualityOption[];
  activeQuality?: PreviewQualityOption;
  qualityLabel?: string;
  onSelectQuality?: (id: string) => void;
  fitMode: PlayerFitMode;
  onToggleFitMode: () => void;
  sleepPreset: SleepTimerPreset;
  sleepRemainingSec: number | null;
  onSelectSleepPreset: (preset: SleepTimerPreset) => void;
  showAutoPlayOption?: boolean;
  autoPlayNext?: boolean;
  onToggleAutoPlayNext?: () => void;
  subtitleFileName: string | null;
  subtitleCueCount: number;
  subtitlesEnabled: boolean;
  subtitleOffsetSec: number;
  subtitleFontSize: SubtitleFontSize;
  subtitleError: string | null;
  onTriggerSubtitleUpload: () => void;
  onToggleSubtitles: () => void;
  onChangeSubtitleOffset: (deltaSec: number) => void;
  onResetSubtitleOffset: () => void;
  onChangeSubtitleFontSize: (size: SubtitleFontSize) => void;
  onClearSubtitles: () => void;
  showRestartOption: boolean;
  onRestartFromBeginning?: () => void;
  fallbackEmbedLabel?: string;
  onSwitchToEmbed?: () => void;
}

const SLEEP_OPTIONS: Array<{ preset: SleepTimerPreset; label: string }> = [
  { preset: 'off', label: 'Выключен' },
  { preset: '15', label: '15 минут' },
  { preset: '30', label: '30 минут' },
  { preset: '45', label: '45 минут' },
  { preset: '60', label: '60 минут' },
  { preset: 'end_of_video', label: 'До конца видео / серии' },
];

export function PlayerSettingsPopover({
  tab,
  onChangeTab,
  onClose,
  playbackSpeed,
  onSelectSpeed,
  qualities,
  activeQuality,
  qualityLabel,
  onSelectQuality,
  fitMode,
  onToggleFitMode,
  sleepPreset,
  sleepRemainingSec,
  onSelectSleepPreset,
  showAutoPlayOption = false,
  autoPlayNext = true,
  onToggleAutoPlayNext,
  subtitleFileName,
  subtitleCueCount,
  subtitlesEnabled,
  subtitleOffsetSec,
  subtitleFontSize,
  subtitleError,
  onTriggerSubtitleUpload,
  onToggleSubtitles,
  onChangeSubtitleOffset,
  onResetSubtitleOffset,
  onChangeSubtitleFontSize,
  onClearSubtitles,
  showRestartOption,
  onRestartFromBeginning,
  fallbackEmbedLabel,
  onSwitchToEmbed,
}: PlayerSettingsPopoverProps) {
  const sleepSummary =
    sleepPreset === 'off'
      ? 'Выкл'
      : sleepPreset === 'end_of_video'
        ? 'До конца'
        : sleepRemainingSec !== null
          ? formatSleepCountdown(sleepRemainingSec)
          : `${sleepPreset} мин`;

  const subtitleSummary =
    subtitleCueCount === 0
      ? 'Нет'
      : subtitlesEnabled
        ? 'Вкл'
        : 'Выкл';

  return (
    <div
      role="menu"
      aria-label="Настройки плеера"
      data-testid="cinema-settings-menu"
      onClick={(e) => e.stopPropagation()}
      className="absolute right-3 bottom-16 z-40 w-68 max-w-[calc(100vw-24px)] overflow-hidden rounded-xl border border-white/15 bg-zinc-950/95 text-xs text-zinc-100 shadow-2xl backdrop-blur-xl sm:right-4"
    >
      {tab === 'main' && (
        <div className="divide-y divide-white/10 py-1">
          <button
            type="button"
            onClick={() => onChangeTab('speed')}
            className="flex min-h-[40px] w-full items-center justify-between px-3.5 py-2 text-left transition-colors hover:bg-white/10"
          >
            <span className="font-medium text-zinc-200">Скорость</span>
            <span className="inline-flex items-center gap-1 font-mono text-zinc-400 tabular-nums">
              {playbackSpeed === 1 ? 'Обычная' : `${playbackSpeed}×`}
              <ChevronRight className="h-3.5 w-3.5" aria-hidden="true" />
            </span>
          </button>

          {qualities && qualities.length >= 2 && onSelectQuality && (
            <button
              type="button"
              onClick={() => onChangeTab('quality')}
              className="flex min-h-[40px] w-full items-center justify-between px-3.5 py-2 text-left transition-colors hover:bg-white/10"
            >
              <span className="font-medium text-zinc-200">Качество</span>
              <span className="inline-flex items-center gap-1 font-mono text-blue-400 tabular-nums">
                {activeQuality?.label || qualityLabel || 'Авто'}
                <ChevronRight className="h-3.5 w-3.5" aria-hidden="true" />
              </span>
            </button>
          )}

          {showAutoPlayOption && onToggleAutoPlayNext && (
            <button
              type="button"
              role="menuitemcheckbox"
              aria-checked={autoPlayNext}
              data-testid="cinema-autoplay-toggle-btn"
              onClick={onToggleAutoPlayNext}
              className="flex min-h-[40px] w-full items-center justify-between px-3.5 py-2 text-left transition-colors hover:bg-white/10"
            >
              <span className="font-medium text-zinc-200">Автопереход серий</span>
              <span
                className={`inline-flex h-5 w-9 shrink-0 items-center rounded-full p-0.5 transition-colors ${
                  autoPlayNext ? 'bg-[#2563EB]' : 'bg-white/20'
                }`}
              >
                <span
                  className={`h-4 w-4 rounded-full bg-white shadow-xs transition-transform ${
                    autoPlayNext ? 'translate-x-4' : 'translate-x-0'
                  }`}
                />
              </span>
            </button>
          )}

          <button
            type="button"
            data-testid="cinema-settings-subtitles-btn"
            onClick={() => onChangeTab('subtitles')}
            className="flex min-h-[40px] w-full items-center justify-between px-3.5 py-2 text-left transition-colors hover:bg-white/10"
          >
            <span className="inline-flex items-center gap-2 font-medium text-zinc-200">
              <Subtitles className="h-3.5 w-3.5 text-zinc-400" aria-hidden="true" />
              <span>Субтитры</span>
            </span>
            <span
              className={`inline-flex items-center gap-1 ${
                subtitleCueCount > 0 && subtitlesEnabled ? 'font-semibold text-blue-400' : 'text-zinc-400'
              }`}
            >
              {subtitleSummary}
              <ChevronRight className="h-3.5 w-3.5" aria-hidden="true" />
            </span>
          </button>

          <button
            type="button"
            data-testid="cinema-settings-sleep-btn"
            onClick={() => onChangeTab('sleep')}
            className="flex min-h-[40px] w-full items-center justify-between px-3.5 py-2 text-left transition-colors hover:bg-white/10"
          >
            <span className="inline-flex items-center gap-2 font-medium text-zinc-200">
              <Moon className="h-3.5 w-3.5 text-zinc-400" aria-hidden="true" />
              <span>Таймер сна</span>
            </span>
            <span
              className={`inline-flex items-center gap-1 font-mono tabular-nums ${
                sleepPreset !== 'off' ? 'font-semibold text-blue-400' : 'text-zinc-400'
              }`}
            >
              {sleepSummary}
              <ChevronRight className="h-3.5 w-3.5" aria-hidden="true" />
            </span>
          </button>

          <button
            type="button"
            onClick={onToggleFitMode}
            className="flex min-h-[40px] w-full items-center justify-between px-3.5 py-2 text-left transition-colors hover:bg-white/10"
          >
            <span className="font-medium text-zinc-200">Масштаб кадра</span>
            <span className="text-zinc-400">
              {fitMode === 'cover' ? 'Заполнить' : 'По размеру'}
            </span>
          </button>

          {showRestartOption && onRestartFromBeginning && (
            <button
              type="button"
              onClick={() => {
                onRestartFromBeginning();
                onClose();
              }}
              className="flex min-h-[40px] w-full items-center justify-between px-3.5 py-2 text-left transition-colors hover:bg-white/10"
            >
              <span className="font-medium text-zinc-200">Смотреть с начала</span>
              <RotateCcw className="h-3.5 w-3.5 text-zinc-400" aria-hidden="true" />
            </button>
          )}

          {onSwitchToEmbed && (
            <button
              type="button"
              data-testid="cinema-switch-embed-btn"
              onClick={() => {
                onClose();
                onSwitchToEmbed();
              }}
              className="flex min-h-[40px] w-full items-center justify-between px-3.5 py-2 text-left transition-colors hover:bg-white/10"
            >
              <span className="font-medium text-blue-300">
                {fallbackEmbedLabel || 'Плеер площадки'}
              </span>
              <MonitorPlay className="h-3.5 w-3.5 text-blue-400" aria-hidden="true" />
            </button>
          )}
        </div>
      )}

      {tab === 'speed' && (
        <div className="py-1">
          <button
            type="button"
            onClick={() => onChangeTab('main')}
            className="flex min-h-[38px] w-full items-center gap-1.5 border-b border-white/10 px-3 py-2 text-left font-semibold text-zinc-200 hover:bg-white/10"
          >
            <ChevronLeft className="h-3.5 w-3.5" aria-hidden="true" />
            <span>Скорость воспроизведения</span>
          </button>
          <div className="max-h-56 overflow-y-auto py-1">
            {CINEMA_PLAYBACK_SPEEDS.map((spd) => (
              <button
                key={spd}
                type="button"
                onClick={() => {
                  onSelectSpeed(spd);
                  onClose();
                }}
                className="flex min-h-[36px] w-full items-center justify-between px-3.5 py-1.5 text-left font-mono tabular-nums transition-colors hover:bg-white/10"
              >
                <span className={playbackSpeed === spd ? 'font-semibold text-white' : 'text-zinc-300'}>
                  {spd === 1 ? '1× (Обычная)' : `${spd}×`}
                </span>
                {playbackSpeed === spd && (
                  <Check className="h-3.5 w-3.5 text-blue-400" aria-hidden="true" />
                )}
              </button>
            ))}
          </div>
        </div>
      )}

      {tab === 'quality' && qualities && onSelectQuality && (
        <div className="py-1">
          <button
            type="button"
            onClick={() => onChangeTab('main')}
            className="flex min-h-[38px] w-full items-center gap-1.5 border-b border-white/10 px-3 py-2 text-left font-semibold text-zinc-200 hover:bg-white/10"
          >
            <ChevronLeft className="h-3.5 w-3.5" aria-hidden="true" />
            <span>Качество видео</span>
          </button>
          <div className="max-h-56 overflow-y-auto py-1">
            {qualities.map((opt, idx) => {
              const selected = activeQuality?.id === opt.id;
              const firstFixedIdx = qualities.findIndex((q) => q.id !== 'auto');
              const displayLabel =
                opt.id === 'auto'
                  ? opt.label
                  : idx === firstFixedIdx
                    ? `${opt.label} (макс.)`
                    : opt.label;
              return (
                <button
                  key={opt.id}
                  type="button"
                  onClick={() => {
                    onSelectQuality(opt.id);
                    onClose();
                  }}
                  className="flex min-h-[36px] w-full items-center justify-between px-3.5 py-1.5 text-left font-mono tabular-nums transition-colors hover:bg-white/10"
                >
                  <span className={selected ? 'font-semibold text-white' : 'text-zinc-300'}>
                    {displayLabel}
                  </span>
                  {selected && (
                    <Check className="h-3.5 w-3.5 text-blue-400" aria-hidden="true" />
                  )}
                </button>
              );
            })}
          </div>
        </div>
      )}

      {tab === 'sleep' && (
        <div className="py-1">
          <button
            type="button"
            onClick={() => onChangeTab('main')}
            className="flex min-h-[38px] w-full items-center gap-1.5 border-b border-white/10 px-3 py-2 text-left font-semibold text-zinc-200 hover:bg-white/10"
          >
            <ChevronLeft className="h-3.5 w-3.5" aria-hidden="true" />
            <span>Таймер сна</span>
          </button>
          <div className="max-h-60 overflow-y-auto py-1">
            {SLEEP_OPTIONS.map((opt) => {
              const selected = sleepPreset === opt.preset;
              return (
                <button
                  key={opt.preset}
                  type="button"
                  data-testid={`cinema-sleep-option-${opt.preset}`}
                  onClick={() => {
                    onSelectSleepPreset(opt.preset);
                    onClose();
                  }}
                  className="flex min-h-[36px] w-full items-center justify-between px-3.5 py-1.5 text-left transition-colors hover:bg-white/10"
                >
                  <span className={selected ? 'font-semibold text-white' : 'text-zinc-300'}>
                    {opt.label}
                  </span>
                  {selected && (
                    <Check className="h-3.5 w-3.5 text-blue-400" aria-hidden="true" />
                  )}
                </button>
              );
            })}
          </div>
        </div>
      )}

      {tab === 'subtitles' && (
        <div className="py-1">
          <button
            type="button"
            onClick={() => onChangeTab('main')}
            className="flex min-h-[38px] w-full items-center gap-1.5 border-b border-white/10 px-3 py-2 text-left font-semibold text-zinc-200 hover:bg-white/10"
          >
            <ChevronLeft className="h-3.5 w-3.5" aria-hidden="true" />
            <span>Субтитры (.srt / .vtt)</span>
          </button>

          <div className="space-y-2.5 p-3">
            <button
              type="button"
              data-testid="cinema-subtitle-upload-btn"
              onClick={onTriggerSubtitleUpload}
              className="flex min-h-[36px] w-full items-center justify-center gap-2 rounded-lg bg-[#2563EB] px-3 py-1.5 text-xs font-semibold text-white transition-colors hover:bg-[#1D4ED8]"
            >
              <Upload className="h-3.5 w-3.5" aria-hidden="true" />
              <span>{subtitleCueCount > 0 ? 'Загрузить другой файл' : 'Загрузить .srt или .vtt'}</span>
            </button>

            {subtitleError && (
              <p role="alert" className="text-[11px] text-rose-400">
                {subtitleError}
              </p>
            )}

            {subtitleCueCount > 0 && (
              <>
                <div className="flex items-center justify-between gap-2 rounded-lg bg-white/5 px-2.5 py-2">
                  <div className="min-w-0">
                    <p className="truncate font-medium text-zinc-100">
                      {subtitleFileName || 'Субтитры'}
                    </p>
                    <p className="text-[11px] text-zinc-400 tabular-nums">
                      {subtitleCueCount} реплик
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={onToggleSubtitles}
                    data-testid="cinema-subtitle-toggle-btn"
                    className={`shrink-0 rounded-md px-2.5 py-1 text-[11px] font-semibold transition-colors ${
                      subtitlesEnabled
                        ? 'bg-blue-500/25 text-blue-300 hover:bg-blue-500/35'
                        : 'bg-white/10 text-zinc-300 hover:bg-white/15'
                    }`}
                  >
                    {subtitlesEnabled ? 'Вкл' : 'Выкл'}
                  </button>
                </div>

                {/* Sync offset */}
                <div className="flex items-center justify-between gap-2">
                  <span className="text-zinc-400">Сдвиг</span>
                  <div className="flex items-center gap-1">
                    <button
                      type="button"
                      onClick={() => onChangeSubtitleOffset(-0.5)}
                      aria-label="Сдвинуть субтитры на полсекунды раньше"
                      className="rounded-md bg-white/10 px-2 py-1 font-mono text-[11px] text-zinc-200 hover:bg-white/20"
                    >
                      −0.5с
                    </button>
                    <button
                      type="button"
                      onClick={onResetSubtitleOffset}
                      title="Сбросить сдвиг"
                      className="min-w-[44px] rounded-md bg-white/5 px-1.5 py-1 text-center font-mono text-[11px] text-zinc-200 tabular-nums hover:bg-white/15"
                    >
                      {subtitleOffsetSec > 0 ? `+${subtitleOffsetSec.toFixed(1)}` : subtitleOffsetSec.toFixed(1)}с
                    </button>
                    <button
                      type="button"
                      onClick={() => onChangeSubtitleOffset(0.5)}
                      aria-label="Сдвинуть субтитры на полсекунды позже"
                      className="rounded-md bg-white/10 px-2 py-1 font-mono text-[11px] text-zinc-200 hover:bg-white/20"
                    >
                      +0.5с
                    </button>
                  </div>
                </div>

                {/* Font size */}
                <div className="flex items-center justify-between gap-2">
                  <span className="text-zinc-400">Размер</span>
                  <div className="flex items-center gap-1">
                    {([
                      { id: 'sm', label: 'S' },
                      { id: 'md', label: 'M' },
                      { id: 'lg', label: 'L' },
                    ] as const).map((sz) => (
                      <button
                        key={sz.id}
                        type="button"
                        onClick={() => onChangeSubtitleFontSize(sz.id)}
                        className={`h-7 w-7 rounded-md font-semibold transition-colors ${
                          subtitleFontSize === sz.id
                            ? 'bg-[#2563EB] text-white'
                            : 'bg-white/10 text-zinc-300 hover:bg-white/20'
                        }`}
                      >
                        {sz.label}
                      </button>
                    ))}
                  </div>
                </div>

                <button
                  type="button"
                  onClick={onClearSubtitles}
                  className="flex min-h-[32px] w-full items-center justify-center gap-1.5 rounded-lg border border-white/10 px-2.5 py-1 text-[11px] font-medium text-zinc-400 transition-colors hover:bg-white/10 hover:text-rose-300"
                >
                  <Trash2 className="h-3 w-3" aria-hidden="true" />
                  <span>Убрать субтитры</span>
                </button>
              </>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

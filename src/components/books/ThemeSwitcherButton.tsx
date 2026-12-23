/**
 * Compact Light / Night / OLED Dark mode switcher button with a glass popover menu.
 */
import { useEffect, useRef, useState } from 'react';
import { Check, Contrast, Moon, Sun } from 'lucide-react';
import {
  APP_THEME_EVENT,
  type AppThemeMode,
  readStoredAppTheme,
  setAppTheme,
} from '../../lib/books/appTheme.ts';

const OPTIONS: { id: AppThemeMode; label: string; desc: string }[] = [
  { id: 'light', label: 'Light', desc: 'Bright glass' },
  { id: 'night', label: 'Night', desc: 'Soft dark slate' },
  { id: 'oled', label: 'OLED Dark', desc: 'True pure black' },
];

export function ThemeSwitcherButton() {
  const [mode, setMode] = useState<AppThemeMode>(() => readStoredAppTheme());
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const onTheme = (e: Event) => {
      const next = (e as CustomEvent<AppThemeMode>).detail;
      if (next === 'light' || next === 'night' || next === 'oled') {
        setMode(next);
      }
    };
    window.addEventListener(APP_THEME_EVENT, onTheme);
    return () => window.removeEventListener(APP_THEME_EVENT, onTheme);
  }, []);

  useEffect(() => {
    if (!open) return;
    const onClickOutside = (e: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', onClickOutside);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onClickOutside);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  const choose = (next: AppThemeMode) => {
    setAppTheme(next);
    setMode(next);
    setOpen(false);
  };

  const ActiveIcon = mode === 'light' ? Sun : mode === 'night' ? Moon : Contrast;
  const activeLabel =
    mode === 'light' ? 'Light mode' : mode === 'night' ? 'Night mode' : 'OLED Dark mode';

  return (
    <div ref={wrapRef} className="relative">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-label={`Switch appearance theme (current: ${activeLabel})`}
        aria-expanded={open}
        aria-haspopup="menu"
        title={`Theme: ${activeLabel}`}
        className="pb-glass pb-icon-btn pb-press cursor-pointer"
      >
        <ActiveIcon className="w-[18px] h-[18px]" strokeWidth={2.1} />
      </button>

      {open && (
        <div
          role="menu"
          aria-label="Appearance mode"
          className="pb-glass pb-glass-strong absolute right-0 mt-2 w-48 rounded-2xl p-1.5 z-50 border border-slate-200/70 dark:border-white/15 shadow-xl"
        >
          {OPTIONS.map((opt) => {
            const Icon = opt.id === 'light' ? Sun : opt.id === 'night' ? Moon : Contrast;
            const selected = mode === opt.id;
            return (
              <button
                key={opt.id}
                type="button"
                role="menuitemradio"
                aria-checked={selected}
                onClick={() => choose(opt.id)}
                className={`w-full flex items-center gap-2.5 px-3 py-2 rounded-xl text-left text-[13px] transition-colors cursor-pointer ${
                  selected
                    ? 'bg-[#0a84ff]/15 text-[#0a84ff] font-semibold'
                    : 'text-slate-800 dark:text-slate-100 hover:bg-black/5 dark:hover:bg-white/10'
                }`}
              >
                <Icon className="w-4 h-4 shrink-0" />
                <span className="flex-1 min-w-0">
                  <span className="block leading-tight">{opt.label}</span>
                  <span className="block text-[11px] font-normal text-slate-500 dark:text-slate-400">
                    {opt.desc}
                  </span>
                </span>
                {selected && <Check className="w-4 h-4 shrink-0" />}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}

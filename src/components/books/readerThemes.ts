import type { HighlightColor, ReaderFont, ReaderPrefs, ReaderTheme } from '../../lib/books/bookStore.ts';

interface ThemeColors {
  bg: string;
  fg: string;
}
interface ThemeDef extends ThemeColors {
  label: string;
  bold?: boolean;
  dark?: ThemeColors; // variant used when "Match dark mode" is on and the app is dark
}

/** Apple Books-like reading themes. */
export const THEMES: Record<ReaderTheme, ThemeDef> = {
  original: { label: 'Original', bg: '#ffffff', fg: '#121212', dark: { bg: '#000000', fg: '#e3e3e3' } },
  quiet: { label: 'Quiet', bg: '#4a4a4d', fg: '#dedede' },
  paper: { label: 'Paper', bg: '#eeede8', fg: '#1d1d1b', dark: { bg: '#1e1e1c', fg: '#d0d0ca' } },
  bold: { label: 'Bold', bg: '#ffffff', fg: '#000000', bold: true, dark: { bg: '#000000', fg: '#ffffff' } },
  calm: { label: 'Calm', bg: '#f1e4c8', fg: '#3a2e1d', dark: { bg: '#2a2217', fg: '#e8d8b6' } },
  focus: { label: 'Focus', bg: '#fbf6e8', fg: '#161512', dark: { bg: '#1b1913', fg: '#ece4d0' } },
  night: { label: 'Night', bg: '#000000', fg: '#d2d2d2' },
};

export const THEME_ORDER: ReaderTheme[] = ['original', 'quiet', 'paper', 'bold', 'calm', 'focus', 'night'];

export const FONTS: { id: ReaderFont; label: string; css: string }[] = [
  { id: 'publisher', label: 'Original', css: '' },
  { id: 'newyork', label: 'New York', css: 'ui-serif, "New York", "Iowan Old Style", Charter, Georgia, serif' },
  { id: 'georgia', label: 'Georgia', css: 'Georgia, "Times New Roman", serif' },
  { id: 'palatino', label: 'Palatino', css: '"Palatino Linotype", Palatino, "Book Antiqua", serif' },
  { id: 'charter', label: 'Charter', css: 'Charter, "Bitstream Charter", "Sitka Text", Cambria, serif' },
  { id: 'sans', label: 'San Francisco', css: 'ui-sans-serif, -apple-system, "SF Pro Text", "Segoe UI", Roboto, sans-serif' },
];

export const HIGHLIGHT_HEX: Record<HighlightColor, string> = {
  yellow: '#FFD60A',
  green: '#30D158',
  blue: '#64D2FF',
  pink: '#FF6482',
  purple: '#BF5AF2',
  underline: '#FF453A',
};
export const HIGHLIGHT_ORDER: HighlightColor[] = ['yellow', 'green', 'blue', 'pink', 'purple', 'underline'];

export function isAppDark(): boolean {
  return typeof document !== 'undefined' && document.documentElement.classList.contains('dark');
}

function luminance(hex: string): number {
  const n = parseInt(hex.slice(1), 16);
  const r = (n >> 16) & 255;
  const g = (n >> 8) & 255;
  const b = n & 255;
  return (0.299 * r + 0.587 * g + 0.114 * b) / 255;
}

export function resolveTheme(prefs: ReaderPrefs, appDark: boolean): ThemeColors & { dark: boolean; bold: boolean } {
  const t = THEMES[prefs.theme] || THEMES.original;
  const c = prefs.autoNight && appDark && t.dark ? t.dark : t;
  return { bg: c.bg, fg: c.fg, dark: luminance(c.bg) < 0.5, bold: Boolean(t.bold || prefs.bold) };
}

export const MARGINS = [
  { gap: '3%', inline: 980 },
  { gap: '6%', inline: 740 },
  { gap: '9%', inline: 640 },
  { gap: '12%', inline: 560 },
];

/** CSS injected into the book pages. */
export function bookCss(prefs: ReaderPrefs, theme: ReturnType<typeof resolveTheme>): string {
  const font = FONTS.find((f) => f.id === prefs.font)?.css || '';
  const override = prefs.theme !== 'original' || theme.dark;
  const px = (16 * prefs.fontSize) / 100;
  return `
@namespace epub "http://www.idpf.org/2007/ops";
html { color-scheme: ${theme.dark ? 'dark' : 'light'}; font-size: ${px.toFixed(2)}px !important; -webkit-text-size-adjust: none; text-size-adjust: none; --p2p-lh: ${prefs.lineHeight};${font ? ` --p2p-latin-font: ${font};` : ''} }
html, body { background: transparent !important; color: ${theme.fg} !important; }
body { font-size: 1rem !important; ${font ? `font-family: ${font} !important;` : ''} }
${font ? 'body *:not(pre):not(code):not(kbd):not(samp):not(tt) { font-family: inherit !important; }' : ''}
p, li, blockquote, dd, td { line-height: ${prefs.lineHeight} !important; }
p, li, blockquote, dd {
  text-align: ${prefs.justify ? 'justify' : 'start'};
  -webkit-hyphens: ${prefs.justify ? 'auto' : 'manual'}; hyphens: ${prefs.justify ? 'auto' : 'manual'};
  hanging-punctuation: allow-end last; widows: 2; orphans: 2;
}
[align="left"] { text-align: left; } [align="right"] { text-align: right; }
[align="center"] { text-align: center; } [align="justify"] { text-align: justify; }
${override ? `body *:not(a):not(svg):not(svg *):not(img) { color: inherit !important; background-color: transparent !important; }` : ''}
a:link, a:visited { color: ${theme.dark ? '#6cb4ff' : '#0a64d6'} !important; text-decoration: none; }
${theme.bold ? 'body, body p, body li, body span, body div, body blockquote { font-weight: 600 !important; }' : ''}
img, svg, video { max-width: 100%; height: auto; }
${theme.dark ? 'img { filter: brightness(0.88) contrast(1.05); }' : ''}
pre { white-space: pre-wrap !important; }
.p2p-bilingual-tr { border: 0 !important; padding-left: 0 !important; padding-right: 0 !important; opacity: 1 !important; text-decoration: none !important; }
.p2p-bilingual-tr:not(span) { text-align: ${prefs.justify ? 'justify' : 'start'}; }
span.p2p-bilingual-tr { text-align: start; }
:is(h1, h2, h3, h4, h5, h6):has(+ .p2p-bilingual-tr) { border-bottom: 0 !important; text-decoration: none !important; box-shadow: none !important; }
::selection { background: ${theme.dark ? 'rgba(10,132,255,.45)' : 'rgba(10,132,255,.28)'}; }
aside[epub|type~="endnote"], aside[epub|type~="footnote"], aside[epub|type~="note"], aside[epub|type~="rearnote"] { display: none; }
`;
}

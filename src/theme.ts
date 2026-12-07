const STORAGE_KEY = "local-video-theme:v1";

export interface ThemeOption {
  id: string;
  label: string;
  /** Representative mid-tone of the palette, so the swatch reads on dark glass. */
  dot: string;
}

export const THEMES: ThemeOption[] = [
  { id: "warm", label: "暖炭灰", dot: "#6b5344" },
  { id: "slate", label: "蓝灰", dot: "#465773" },
  { id: "navy", label: "深藏青", dot: "#2f4a80" },
  { id: "forest", label: "深墨绿", dot: "#2f6350" },
  { id: "plum", label: "深紫", dot: "#54418a" },
  { id: "graphite", label: "中性灰", dot: "#4d4d4d" },
];

const DEFAULT_THEME = "warm";

function isTheme(id: string | null): id is string {
  return Boolean(id) && THEMES.some((theme) => theme.id === id);
}

export function getTheme(): string {
  try {
    const stored = localStorage.getItem(STORAGE_KEY);
    if (isTheme(stored)) return stored;
  } catch {
    // Storage can be unavailable; fall through to the default.
  }
  return DEFAULT_THEME;
}

export function applyTheme(id: string): void {
  const theme = isTheme(id) ? id : DEFAULT_THEME;
  const root = document.documentElement;
  // "warm" is the attribute-less default, so the other palettes stay additive.
  if (theme === DEFAULT_THEME) delete root.dataset.theme;
  else root.dataset.theme = theme;
  try {
    localStorage.setItem(STORAGE_KEY, theme);
  } catch {
    // Remembering the choice is optional.
  }
}

export function initTheme(): void {
  applyTheme(getTheme());
}

import { useSyncExternalStore } from "react";

export type ThemePreference = "system" | "dark" | "light";
export type ResolvedTheme = "dark" | "light";
export type ThemePalette = "default" | "classic" | "grove" | "ocean" | "ember" | "iris";

export interface ThemePaletteOption {
  id: ThemePalette;
  name: string;
  /** Colors the title bar of the installed app like the sidebar (`--color-surface-elevated`). */
  titleBar: Record<ResolvedTheme, string>;
  /** Preview colors shown in Settings for both dark and light modes. */
  swatch: Record<ResolvedTheme, { base: string; elevated: string; accent: string }>;
}

const DEFAULT_PALETTE: ThemePaletteOption = {
  id: "default",
  name: "Default",
  titleBar: { dark: "#111111", light: "#ffffff" },
  swatch: {
    dark: { base: "#0a0a0a", elevated: "#111111", accent: "#346bf1" },
    light: { base: "#f5f7f8", elevated: "#ffffff", accent: "#2672af" },
  },
};

export const THEME_PALETTES: readonly ThemePaletteOption[] = [
  DEFAULT_PALETTE,
  {
    id: "classic",
    name: "Classic",
    titleBar: { dark: "#111114", light: "#ffffff" },
    swatch: {
      dark: { base: "#09090b", elevated: "#111114", accent: "#5850ec" },
      light: { base: "#f4f5f7", elevated: "#ffffff", accent: "#4f46e5" },
    },
  },
  {
    id: "grove",
    name: "Grove",
    titleBar: { dark: "#0f1512", light: "#ffffff" },
    swatch: {
      dark: { base: "#090d0b", elevated: "#0f1512", accent: "#047857" },
      light: { base: "#f4f7f5", elevated: "#ffffff", accent: "#047857" },
    },
  },
  {
    id: "ocean",
    name: "Ocean",
    titleBar: { dark: "#0e151d", light: "#ffffff" },
    swatch: {
      dark: { base: "#080d12", elevated: "#0e151d", accent: "#0369a1" },
      light: { base: "#f2f6fa", elevated: "#ffffff", accent: "#0369a1" },
    },
  },
  {
    id: "ember",
    name: "Ember",
    titleBar: { dark: "#141110", light: "#ffffff" },
    swatch: {
      dark: { base: "#0c0a09", elevated: "#141110", accent: "#c2410c" },
      light: { base: "#f8f5f2", elevated: "#ffffff", accent: "#c2410c" },
    },
  },
  {
    id: "iris",
    name: "Iris",
    titleBar: { dark: "#121017", light: "#ffffff" },
    swatch: {
      dark: { base: "#0b090e", elevated: "#121017", accent: "#7c3aed" },
      light: { base: "#f6f4f9", elevated: "#ffffff", accent: "#6d28d9" },
    },
  },
];

const PALETTE_BY_ID = new Map<string, ThemePaletteOption>(
  THEME_PALETTES.map((option) => [option.id, option]),
);

const STORAGE_KEY = "b4work-theme";
const PALETTE_STORAGE_KEY = "b4work-palette";

function readStoredTheme(): ThemePreference {
  try {
    const stored = window.localStorage.getItem(STORAGE_KEY);
    if (stored === "light" || stored === "dark" || stored === "system") return stored;
  } catch {
    // No access to storage, so nothing was stored
  }
  return "system";
}

function readStoredPalette(): ThemePalette {
  try {
    const stored = window.localStorage.getItem(PALETTE_STORAGE_KEY);
    if (stored && PALETTE_BY_ID.has(stored)) return stored as ThemePalette;
  } catch {
    // No access to storage, so nothing was stored
  }
  return "default";
}

const systemIsLight = window.matchMedia?.("(prefers-color-scheme: light)");
const listeners = new Set<() => void>();
let preference = readStoredTheme();
let palette = readStoredPalette();

function resolveTheme(pref: ThemePreference): ResolvedTheme {
  return pref === "system" ? (systemIsLight?.matches ? "light" : "dark") : pref;
}

function applyTheme(nextPref: ThemePreference, nextPalette: ThemePalette): void {
  preference = nextPref;
  palette = nextPalette;
  const resolved = resolveTheme(nextPref);
  const option = PALETTE_BY_ID.get(nextPalette) ?? DEFAULT_PALETTE;
  const root = document.documentElement;
  root.dataset.theme = resolved;
  root.dataset.palette = nextPalette;
  root.classList.toggle("dark", resolved === "dark");
  root.classList.toggle("light", resolved === "light");
  document
    .querySelector('meta[name="theme-color"]')
    ?.setAttribute("content", option.titleBar[resolved]);
  for (const listener of listeners) listener();
  void window.b4workDesktop?.setTheme(nextPref);
}

export function setTheme(next: ThemePreference): void {
  try {
    window.localStorage.setItem(STORAGE_KEY, next);
  } catch {
    // Lasts until the page is closed
  }
  applyTheme(next, palette);
}

export function setPalette(next: ThemePalette): void {
  try {
    window.localStorage.setItem(PALETTE_STORAGE_KEY, next);
  } catch {
    // Lasts until the page is closed
  }
  applyTheme(preference, next);
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** The chosen theme. Every part of the app that shows it stays up to date. */
export function useThemePreference(): ThemePreference {
  return useSyncExternalStore(subscribe, () => preference);
}

/** Whether light or dark mode is active right now, after following the device when set to System. */
export function useResolvedTheme(): ResolvedTheme {
  return useSyncExternalStore(subscribe, () => resolveTheme(preference));
}

/** The chosen color preset. Every part of the app that shows it stays up to date. */
export function useThemePalette(): ThemePalette {
  return useSyncExternalStore(subscribe, () => palette);
}

// `index.html` already shows the right theme when the page opens. These follow later changes: the
// computer switching between light and dark, and a choice made in another tab.
systemIsLight?.addEventListener("change", () => applyTheme(preference, palette));
window.addEventListener("storage", (event) => {
  if (event.key === STORAGE_KEY || event.key === PALETTE_STORAGE_KEY) {
    applyTheme(readStoredTheme(), readStoredPalette());
  }
});
void window.b4workDesktop?.setTheme(preference);

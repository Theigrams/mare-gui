import { useCallback, useSyncExternalStore } from "react";
import type { ColorPalettePreset } from "@mare-gui/contracts";

export type FontScalePreset = 90 | 100 | 110;
export type TranscriptViewMode = "normal" | "thinking" | "verbose";
export type TranscriptWidthPreset = "narrow" | "medium" | "wide";

export const TRANSCRIPT_WIDTH_PX: Record<TranscriptWidthPreset, string> = {
  narrow: "680px",
  medium: "780px",
  wide: "960px",
};

export interface UserPreferences {
  palette: ColorPalettePreset;
  defaultTranscriptView: TranscriptViewMode;
  fontScale: FontScalePreset;
  uiFont: string;
  proseFont: string;
  codeFont: string;
  transcriptWidth: TranscriptWidthPreset;
  sidebarHoverPeek: boolean;
  reducedMotion: boolean;
  notificationsEnabled: boolean;
  soundCuesEnabled: boolean;
  autoTitleEnabled: boolean;
  autoTitleModel: string;
}

export const PREFERENCES_STORAGE_KEY = "mare-gui.preferences.v1";
export const OPEN_SETTINGS_EVENT = "mare:open-settings";
export const OPEN_COMMAND_PALETTE_EVENT = "mare:open-command-palette";
export const AUTO_TITLE_ENABLED_OPTION_KEY =
  "plugins.mare-gui-auto-title.enabled";
export const AUTO_TITLE_MODEL_OPTION_KEY = "plugins.mare-gui-auto-title.model";

export const DEFAULT_PREFERENCES: UserPreferences = {
  palette: "claude",
  defaultTranscriptView: "normal",
  fontScale: 100,
  uiFont: "",
  proseFont: "",
  codeFont: "",
  transcriptWidth: "medium",
  sidebarHoverPeek: true,
  reducedMotion: false,
  notificationsEnabled: true,
  soundCuesEnabled: true,
  autoTitleEnabled: true,
  autoTitleModel: "",
};

const VALID_PALETTES = new Set<ColorPalettePreset>([
  "claude",
  "parchment",
  "forest",
  "dusk",
  "rose",
]);

function normalizePreferences(raw: unknown): UserPreferences {
  if (!raw || typeof raw !== "object") return { ...DEFAULT_PREFERENCES };
  const obj = raw as Record<string, unknown>;
  const palette =
    typeof obj.palette === "string" &&
    VALID_PALETTES.has(obj.palette as ColorPalettePreset)
      ? (obj.palette as ColorPalettePreset)
      : DEFAULT_PREFERENCES.palette;
  const defaultTranscriptView: TranscriptViewMode =
    obj.defaultTranscriptView === "normal" ||
    obj.defaultTranscriptView === "thinking" ||
    obj.defaultTranscriptView === "verbose"
      ? obj.defaultTranscriptView
      : DEFAULT_PREFERENCES.defaultTranscriptView;
  const fontScale: FontScalePreset =
    obj.fontScale === 90 || obj.fontScale === 100 || obj.fontScale === 110
      ? obj.fontScale
      : DEFAULT_PREFERENCES.fontScale;
  const uiFont =
    typeof obj.uiFont === "string"
      ? obj.uiFont.trim().slice(0, 160)
      : DEFAULT_PREFERENCES.uiFont;
  const proseFont =
    typeof obj.proseFont === "string"
      ? obj.proseFont.trim().slice(0, 160)
      : DEFAULT_PREFERENCES.proseFont;
  const codeFont =
    typeof obj.codeFont === "string"
      ? obj.codeFont.trim().slice(0, 160)
      : DEFAULT_PREFERENCES.codeFont;
  const transcriptWidth: TranscriptWidthPreset =
    obj.transcriptWidth === "narrow" ||
    obj.transcriptWidth === "medium" ||
    obj.transcriptWidth === "wide"
      ? obj.transcriptWidth
      : DEFAULT_PREFERENCES.transcriptWidth;

  return {
    palette,
    defaultTranscriptView,
    fontScale,
    uiFont,
    proseFont,
    codeFont,
    transcriptWidth,
    sidebarHoverPeek:
      typeof obj.sidebarHoverPeek === "boolean"
        ? obj.sidebarHoverPeek
        : DEFAULT_PREFERENCES.sidebarHoverPeek,
    reducedMotion:
      typeof obj.reducedMotion === "boolean"
        ? obj.reducedMotion
        : DEFAULT_PREFERENCES.reducedMotion,
    notificationsEnabled:
      typeof obj.notificationsEnabled === "boolean"
        ? obj.notificationsEnabled
        : DEFAULT_PREFERENCES.notificationsEnabled,
    soundCuesEnabled:
      typeof obj.soundCuesEnabled === "boolean"
        ? obj.soundCuesEnabled
        : DEFAULT_PREFERENCES.soundCuesEnabled,
    autoTitleEnabled:
      typeof obj.autoTitleEnabled === "boolean"
        ? obj.autoTitleEnabled
        : DEFAULT_PREFERENCES.autoTitleEnabled,
    autoTitleModel:
      typeof obj.autoTitleModel === "string"
        ? obj.autoTitleModel.trim().slice(0, 200)
        : DEFAULT_PREFERENCES.autoTitleModel,
  };
}

export function loadPreferences(): UserPreferences {
  if (typeof window === "undefined") return { ...DEFAULT_PREFERENCES };
  try {
    const raw = window.localStorage.getItem(PREFERENCES_STORAGE_KEY);
    if (raw) {
      return normalizePreferences(JSON.parse(raw));
    }
  } catch {
    // ignore storage errors
  }
  return { ...DEFAULT_PREFERENCES };
}

export function applyPreferencesToDocument(prefs: UserPreferences): void {
  if (typeof document === "undefined") return;
  const root = document.documentElement;
  root.dataset.palette = prefs.palette;
  root.dataset.density = "compact";
  root.dataset.reducedMotion = prefs.reducedMotion ? "true" : "false";
  root.style.fontSize = prefs.fontScale === 100 ? "" : `${prefs.fontScale}%`;
  root.style.setProperty(
    "--cds-transcript-max-width",
    TRANSCRIPT_WIDTH_PX[prefs.transcriptWidth] ?? TRANSCRIPT_WIDTH_PX.medium,
  );
  const trimmedUiFont = prefs.uiFont.trim();
  const sanitizedUiFont = trimmedUiFont.replace(/"/g, "").trim();
  if (trimmedUiFont && (trimmedUiFont.includes(",") || sanitizedUiFont)) {
    const uiFontValue = trimmedUiFont.includes(",")
      ? trimmedUiFont
      : `"${sanitizedUiFont}", var(--font-sans-fallbacks)`;
    root.style.setProperty("--cds-font-sans", uiFontValue);
    root.style.setProperty("--cds-font-sans-display", uiFontValue);
  } else {
    root.style.removeProperty("--cds-font-sans");
    root.style.removeProperty("--cds-font-sans-display");
  }

  const trimmedProseFont = prefs.proseFont.trim();
  const sanitizedProseFont = trimmedProseFont.replace(/"/g, "").trim();
  if (
    trimmedProseFont &&
    (trimmedProseFont.includes(",") || sanitizedProseFont)
  ) {
    const proseFontValue = trimmedProseFont.includes(",")
      ? trimmedProseFont
      : `"${sanitizedProseFont}", ui-serif, Georgia, "Times New Roman", var(--font-cjk-sans-fallback), serif`;
    root.style.setProperty("--cds-font-voice", proseFontValue);
  } else {
    root.style.removeProperty("--cds-font-voice");
  }

  const trimmedCodeFont = prefs.codeFont.trim();
  const sanitizedCodeFont = trimmedCodeFont.replace(/"/g, "").trim();
  if (trimmedCodeFont && (trimmedCodeFont.includes(",") || sanitizedCodeFont)) {
    const fontValue = trimmedCodeFont.includes(",")
      ? trimmedCodeFont
      : `"${sanitizedCodeFont}", ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace`;
    root.style.setProperty("--cds-code-font", fontValue);
  } else {
    root.style.removeProperty("--cds-code-font");
  }
}

export function savePreferences(prefs: UserPreferences): void {
  applyPreferencesToDocument(prefs);
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(PREFERENCES_STORAGE_KEY, JSON.stringify(prefs));
  } catch {
    // ignore storage errors
  }
}

// Reactive singleton store so AppShell, TitleBar, SessionRail, SettingsDialog,
// and App.tsx stay synchronized without prop drilling.
let currentPrefs: UserPreferences = loadPreferences();
applyPreferencesToDocument(currentPrefs);
const prefListeners = new Set<() => void>();

export function subscribeUserPreferences(listener: () => void): () => void {
  prefListeners.add(listener);
  return () => {
    prefListeners.delete(listener);
  };
}

export function getPreferencesSnapshot(): UserPreferences {
  return currentPrefs;
}

export function updateUserPreferences(
  patch: Partial<UserPreferences>,
): UserPreferences {
  currentPrefs = normalizePreferences({ ...currentPrefs, ...patch });
  savePreferences(currentPrefs);
  for (const listener of prefListeners) listener();
  return currentPrefs;
}

export function resetUserPreferences(): UserPreferences {
  currentPrefs = { ...DEFAULT_PREFERENCES };
  savePreferences(currentPrefs);
  for (const listener of prefListeners) listener();
  return currentPrefs;
}

export function useUserPreferences(): {
  preferences: UserPreferences;
  updatePreferences: (patch: Partial<UserPreferences>) => void;
  resetPreferences: () => void;
} {
  const preferences = useSyncExternalStore(
    subscribeUserPreferences,
    getPreferencesSnapshot,
    getPreferencesSnapshot,
  );

  const updatePreferences = useCallback((patch: Partial<UserPreferences>) => {
    updateUserPreferences(patch);
  }, []);

  const resetPreferences = useCallback(() => {
    resetUserPreferences();
  }, []);

  return { preferences, updatePreferences, resetPreferences };
}

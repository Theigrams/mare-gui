import type { TranscriptViewMode } from "../settings/index.js";

export const SET_TRANSCRIPT_VIEW_EVENT = "mare:set-transcript-view";
export const MARE_TOAST_EVENT = "mare:toast";
export const TOGGLE_RIGHT_PANE_EXPAND_EVENT = "mare:toggle-right-pane-expand";
export const RIGHT_PANE_EXPAND_STATE_EVENT = "mare:right-pane-expand-state";

export type MareToastTone = "info" | "success" | "warning" | "error";

export interface MareToastDetail {
  /** Optional stable ID for in-place replacement (e.g. `"permission-mode"`, `"transcript-view"`). */
  id?: string;
  tone?: MareToastTone;
  message: string;
  detail?: string;
  durationMs?: number;
}

export interface ToastEntry {
  id: number;
  keyId?: string;
  tone: MareToastTone;
  message: string;
  detail?: string;
}

/**
 * Pure toast list updater supporting in-place replacement by `keyId` so repeated
 * mode toggles (`Shift+Tab`, `Ctrl+T`, `Ctrl+O`) update a single toast instead of stacking.
 */
export function upsertToastEntry(
  prev: readonly ToastEntry[],
  next: ToastEntry,
  maxVisible: number = 3,
): { list: ToastEntry[]; replacedId: number | null } {
  if (next.keyId) {
    const existingIdx = prev.findIndex((t) => t.keyId === next.keyId);
    if (existingIdx !== -1) {
      const replacedId = prev[existingIdx]!.id;
      const updated = prev.slice();
      updated[existingIdx] = next;
      return { list: updated, replacedId };
    }
  }
  const trimmed =
    prev.length >= maxVisible ? prev.slice(-(maxVisible - 1)) : prev.slice();
  return { list: [...trimmed, next], replacedId: null };
}

export function dispatchMareToast(detail: MareToastDetail): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(
    new CustomEvent<MareToastDetail>(MARE_TOAST_EVENT, { detail }),
  );
}

/**
 * Platform-aware primary modifier check for AppShell global shortcuts
 * (`Cmd/Ctrl+B`, `Cmd/Ctrl+N`, `Cmd/Ctrl+K`, `Cmd/Ctrl+,`, etc.):
 * - On macOS (`darwin`), ONLY `Meta` (⌘) is the primary modifier so native
 *   Cocoa text-editing shortcuts (`Ctrl+B`, `Ctrl+N`, `Ctrl+K`) are never hijacked.
 * - On Windows/Linux/Web, ONLY `Ctrl` (without `Meta`) is the primary modifier.
 */
export function isPrimaryModActive(
  event: { metaKey: boolean; ctrlKey: boolean; altKey?: boolean },
  isMac: boolean,
): boolean {
  if (event.altKey) return false;
  return isMac
    ? event.metaKey && !event.ctrlKey
    : event.ctrlKey && !event.metaKey;
}

export interface SetTranscriptViewEventDetail {
  mode?: TranscriptViewMode;
  cycle?: boolean;
  showToast?: boolean;
}

export interface TranscriptShortcutEventLike {
  key: string;
  ctrlKey: boolean;
  metaKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
  target?: EventTarget | null;
}

export interface TranscriptShortcutResolution {
  nextMode: TranscriptViewMode;
  shortcutLabel: string;
  toastText: string;
  /** True when shortcut is a Ctrl-only TUI binding that must yield to embedded xterm. */
  isCtrlOnlyTuiShortcut: boolean;
}

export const TRANSCRIPT_VIEW_LABELS: Record<TranscriptViewMode, string> = {
  normal: "Normal",
  thinking: "Thinking",
  verbose: "Verbose",
};

export function nextThinkingToggleMode(
  current: TranscriptViewMode,
): TranscriptViewMode {
  return current === "thinking" ? "normal" : "thinking";
}

export function nextVerboseToggleMode(
  current: TranscriptViewMode,
): TranscriptViewMode {
  return current === "verbose" ? "normal" : "verbose";
}

export function nextCycledTranscriptMode(
  current: TranscriptViewMode,
): TranscriptViewMode {
  if (current === "normal") return "thinking";
  if (current === "thinking") return "verbose";
  return "normal";
}

export interface ClosestCapableElement {
  closest: (selector: string) => unknown;
}

const TERMINAL_FOCUS_SELECTOR =
  '.xterm, .xterm-helper-textarea, [data-terminal-pane], [data-cds="TerminalView"]';

/**
 * Returns true if the event target (or activeElement) is inside an embedded
 * xterm / terminal pane so `Ctrl+T` / `Ctrl+O` pass through to the shell.
 */
export function isTerminalFocusTarget(
  target: EventTarget | ClosestCapableElement | null | undefined,
): boolean {
  let el: ClosestCapableElement | null = null;
  if (target && typeof (target as ClosestCapableElement).closest === "function") {
    el = target as ClosestCapableElement;
  } else if (
    typeof document !== "undefined" &&
    document.activeElement &&
    typeof document.activeElement.closest === "function"
  ) {
    el = document.activeElement;
  }
  if (!el) return false;
  return Boolean(el.closest(TERMINAL_FOCUS_SELECTOR));
}

/**
 * Resolves TUI-compatible Transcript view keyboard shortcuts:
 * - `Ctrl+T`: toggle Thinking (`normal -> thinking`, `thinking -> normal`, `verbose -> thinking`)
 * - `Ctrl+O`: toggle Verbose (`verbose -> normal`, `normal|thinking -> verbose`)
 * - `Cmd+Shift+O` / `Ctrl+Shift+O`: cycle `normal -> thinking -> verbose -> normal`
 *
 * Returns `null` when the shortcut does not match or when a Ctrl-only TUI
 * shortcut is triggered while focus is inside an embedded terminal pane.
 */
export function resolveTranscriptShortcut(
  event: TranscriptShortcutEventLike,
  currentMode: TranscriptViewMode,
  isMac: boolean = true,
): TranscriptShortcutResolution | null {
  if (event.altKey) return null;
  const key = event.key.toLowerCase();

  // Ctrl+T: Toggle Thinking (never intercepts xterm terminal focus)
  if (event.ctrlKey && !event.metaKey && !event.shiftKey && key === "t") {
    if (isTerminalFocusTarget(event.target)) return null;
    const nextMode = nextThinkingToggleMode(currentMode);
    const shortcutLabel = isMac ? "⌃T" : "Ctrl+T";
    return {
      nextMode,
      shortcutLabel,
      toastText:
        nextMode === "normal"
          ? "Transcript view: Normal"
          : `Transcript view: Thinking (${shortcutLabel})`,
      isCtrlOnlyTuiShortcut: true,
    };
  }

  // Ctrl+O: Toggle Verbose (never intercepts xterm terminal focus)
  if (event.ctrlKey && !event.metaKey && !event.shiftKey && key === "o") {
    if (isTerminalFocusTarget(event.target)) return null;
    const nextMode = nextVerboseToggleMode(currentMode);
    const shortcutLabel = isMac ? "⌃O" : "Ctrl+O";
    return {
      nextMode,
      shortcutLabel,
      toastText:
        nextMode === "normal"
          ? "Transcript view: Normal"
          : `Transcript view: Verbose (${shortcutLabel})`,
      isCtrlOnlyTuiShortcut: true,
    };
  }

  // Cmd+Shift+O / Ctrl+Shift+O: Cycle Normal -> Thinking -> Verbose -> Normal
  if ((event.metaKey || event.ctrlKey) && event.shiftKey && key === "o") {
    const nextMode = nextCycledTranscriptMode(currentMode);
    const shortcutLabel = isMac ? "⌘⇧O" : "Ctrl+Shift+O";
    return {
      nextMode,
      shortcutLabel,
      toastText: `Transcript view: ${TRANSCRIPT_VIEW_LABELS[nextMode]} (${shortcutLabel})`,
      isCtrlOnlyTuiShortcut: false,
    };
  }

  return null;
}

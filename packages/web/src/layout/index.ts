export {
  AppShell,
  FOCUS_SESSION_SEARCH_EVENT,
} from "./AppShell.js";
export type { AppShellProps } from "./AppShell.js";

export { TitleBar } from "./TitleBar.js";
export type { TitleBarProps } from "./TitleBar.js";

export {
  SET_TRANSCRIPT_VIEW_EVENT,
  MARE_TOAST_EVENT,
  TOGGLE_RIGHT_PANE_EXPAND_EVENT,
  RIGHT_PANE_EXPAND_STATE_EVENT,
  dispatchMareToast,
  upsertToastEntry,
  isPrimaryModActive,
  resolveTranscriptShortcut,
  isTerminalFocusTarget,
} from "./transcriptShortcuts.js";
export type {
  MareToastDetail,
  MareToastTone,
  SetTranscriptViewEventDetail,
  ToastEntry,
  TranscriptShortcutResolution,
} from "./transcriptShortcuts.js";

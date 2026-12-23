export * from "./rpc.js";
export * from "./session.js";
export * from "./conversation.js";
export * from "./composer.js";
export * from "./interactions.js";
export * from "./changes.js";
export * from "./config.js";
export * from "./desktop.js";

import type { ChangesSource, WorkspaceChangesSnapshot } from "./changes.js";
import type { ComposerActions } from "./composer.js";
import type { MareConfigActions } from "./config.js";
import type { ConversationView, SubagentActions } from "./conversation.js";
import type {
  AttentionNotificationEvent,
  DesktopBridge,
  ResolvedTheme,
  ThemePreference,
  WorkspaceFsSource,
} from "./desktop.js";
import type { InteractionActions, PendingInteraction } from "./interactions.js";
import type { ConnectionState, Unsubscribe } from "./rpc.js";
import type { SessionActions, SessionSummary, WorkspaceRef } from "./session.js";

/**
 * Shared top-level application state snapshot consumed by the 5 UI slots
 * (sidebar, layout, conversation, composer/interactions, diff-panel) and
 * produced by either the real protocol store or the Stage 0 fixture store.
 */
export interface MareAppState {
  mode: "live" | "fixtures";
  connectionState: ConnectionState;
  connectionError?: string | null;
  /** Monotonic RPC connection generation for keying generation-scoped interactions. */
  connectionGeneration?: number;
  workspaces: WorkspaceRef[];
  activeWorkspaceId: string | null;
  sessions: SessionSummary[];
  activeSessionId: string | null;
  conversation: ConversationView | null;
  pendingInteractions: PendingInteraction[];
  changesSnapshot: WorkspaceChangesSnapshot | null;
  changesLoading: boolean;
  themePreference: ThemePreference;
  resolvedTheme: ResolvedTheme;
  /** Most recent background completion or approval attention event for browser/desktop notification chimes. */
  lastAttentionEvent?: AttentionNotificationEvent | null;
}

export interface MareAppController {
  getState(): MareAppState;
  subscribe(listener: () => void): Unsubscribe;
  session: SessionActions;
  composer: ComposerActions;
  interactions: InteractionActions;
  changes: ChangesSource;
  fs?: WorkspaceFsSource;
  /** Optional live Mare engine configuration & runtime inspection RPC actions. */
  config?: MareConfigActions;
  /** Optional subagent inspection and control RPC actions (`subagent.*`). */
  subagents?: SubagentActions;
  refreshChanges(workspaceRoot?: string): Promise<void>;
  /** Notify store whether the right-hand Workspace Changes panel is open so background refreshes can be skipped while closed. */
  setChangesPanelOpen?(open: boolean): void;
  setThemePreference(preference: ThemePreference): void;
  desktop: DesktopBridge;
  /** Optional lifecycle hooks for StrictMode-safe connect/disconnect without permanent disposal. */
  connect?(): Promise<unknown>;
  disconnect?(): Promise<void>;
  dispose?(): void;
}

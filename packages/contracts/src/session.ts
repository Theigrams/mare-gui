/**
 * Workspace & session lifecycle contracts for multi-workspace single-host mare 1.0.0.
 */

export type SessionEpoch = string;

export type SessionStatus =
  | "idle"
  | "running"
  | "awaiting_approval"
  | "error";

export interface WorkspaceRef {
  /** Stable identifier (normalized canonical root path). */
  id: string;
  /** Absolute workspace directory path. */
  rootPath: string;
  /** Short display name (typically folder basename). */
  name: string;
  /** Whether the workspace is trusted by mare (`workspace.set_trust` is explicit and separate from directory selection). */
  trusted: boolean;
  /** Optional git metadata populated when available. */
  isGitRepo?: boolean;
  branch?: string;
}

export interface SessionRef {
  sessionId: string;
  sessionEpoch?: SessionEpoch;
  cwd: string;
}

export interface SessionSummary {
  sessionId: string;
  sessionEpoch?: SessionEpoch;
  cwd: string;
  name?: string;
  status: SessionStatus;
  loaded: boolean;
  archived?: boolean;
  /** True for a freshly created unsent placeholder session so Sidebar hides it and highlights `+ New`. */
  ephemeral?: boolean;
  parentSessionId?: string;
  createdAtMs: number;
  updatedAtMs: number;
  messageCount?: number;
  lastMessagePreview?: string;
  pendingApprovalCount?: number;
  /** True when a background session finished a turn while inactive, cleared on selection. */
  hasUnreadCompletion?: boolean;
}

export interface SessionSearchHit {
  sessionId: string;
  title: string;
  snippet: string;
  itemId?: string;
  updatedAtMs?: number;
  archived?: boolean;
}

export interface SessionActions {
  listSessions(): Promise<SessionSummary[]>;
  createSession(cwd: string, opts?: { name?: string }): Promise<SessionSummary>;
  selectSession(sessionId: string): Promise<void>;
  renameSession?(sessionId: string, name: string): Promise<SessionSummary>;
  searchSessions?(
    query: string,
    opts?: { limit?: number },
  ): Promise<SessionSearchHit[]>;
  archiveSession?(sessionId: string): Promise<void>;
  deleteSession?(sessionId: string): Promise<void>;
  forkSession?(
    sessionId: string,
    beforeItemId?: string,
  ): Promise<SessionSummary | null>;
  rewindSession?(
    sessionId: string,
    opts?: {
      beforeItemId?: string;
      restoreFiles?: boolean;
      summarize?: boolean;
    },
  ): Promise<SessionSummary>;
  addWorkspace(rootPath: string): Promise<WorkspaceRef>;
  /**
   * Switch the active new/empty session to another working directory (expanding `~/`),
   * registering the workspace, creating & selecting a session there, and cleaning up
   * the previous empty unused session (never deleting non-empty sessions).
   */
  switchNewSessionDirectory?(cwd: string): Promise<string | null>;
  removeWorkspace?(workspaceId: string): Promise<void>;
  setWorkspaceTrust(cwd: string, trusted: boolean, save?: boolean): Promise<void>;
}

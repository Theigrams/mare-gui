/**
 * Read-only Git workspace changes contracts shared between Electron Main,
 * Web same-origin gateway, and the Workspace Changes diff panel.
 */

import type { Unsubscribe } from "./rpc.js";

export type ChangeSection = "staged" | "unstaged" | "untracked";

export type ChangeStatus =
  | "modified"
  | "added"
  | "deleted"
  | "renamed"
  | "copied"
  | "untracked"
  | "conflicted";

export interface ChangedFileEntry {
  path: string;
  oldPath?: string;
  section: ChangeSection;
  status: ChangeStatus;
  additions: number;
  deletions: number;
  binary: boolean;
  truncated: boolean;
  sizeBytes?: number;
}

export interface WorkspaceChangesSnapshot {
  workspaceRoot: string;
  isGitRepo: boolean;
  /** Convenience flag mirroring `!isGitRepo` for explicit empty-state UI handling. */
  notGitRepo: boolean;
  branch?: string;
  headSha?: string;
  files: ChangedFileEntry[];
  totalAdditions: number;
  totalDeletions: number;
  truncated: boolean;
  generatedAtMs: number;
  error?: string;
}

export interface FilePatchResult {
  workspaceRoot: string;
  filePath: string;
  staged: boolean;
  patch: string;
  binary: boolean;
  truncated: boolean;
  additions: number;
  deletions: number;
  language?: string;
}

export interface ChangesSource {
  listChanges(workspaceRoot: string): Promise<WorkspaceChangesSnapshot>;
  getFilePatch(
    workspaceRoot: string,
    filePath: string,
    staged?: boolean,
  ): Promise<FilePatchResult>;
  watchChanges?(workspaceRoot: string, onChange: () => void): Unsubscribe;
  discardFile?(
    workspaceRoot: string,
    filePath: string,
    section?: ChangeSection,
  ): Promise<void>;
  discardHunk?(
    workspaceRoot: string,
    filePath: string,
    patch: string,
    staged?: boolean,
  ): Promise<void>;
}

/**
 * Composer draft and action contracts.
 */

import type {
  ContentPart,
  EffortLevel,
  QueuedInputLane,
} from "./conversation.js";
import type { SessionEpoch, WorkspaceRef } from "./session.js";

export interface ComposerWorkspacePickerProps {
  visible: boolean;
  currentPath: string | null;
  workspaces: WorkspaceRef[];
  onSelectDirectory: (path: string) => Promise<void>;
  onPickNativeDirectory?: () => Promise<string | null>;
}

export interface AttachmentItem {
  id: string;
  kind: "image" | "file";
  name: string;
  mime: string;
  size: number;
  dataBase64?: string;
  path?: string;
  previewUrl?: string;
}

export interface ComposerDraft {
  text: string;
  attachments: AttachmentItem[];
}

export interface CancelOptions {
  /**
   * Explicitly pass `false` for the Stop button so queued follow-up inputs are preserved
   * (mare defaults to clearing the queue when omitted).
   */
  clearQueue?: boolean;
  mode?: "cancel" | "halt";
  reason?: string;
  /** Scope cancellation to a specific session id so switching sessions cannot cancel another session. */
  sessionId?: string;
  /** Scope cancellation to the active turn id (`agent.cancel.turn_id`). */
  turnId?: string;
  /** Guard cancellation against stale session epochs (`agent.cancel.expected_epoch`, preserved verbatim as string). */
  expectedEpoch?: SessionEpoch | number;
}

export const MARE_SET_EDITOR_EVENT = "mare:ui-set-editor" as const;

export interface MareSetEditorEventDetail {
  sessionId?: string;
  text: string;
  keepDraft?: boolean;
  prepend?: boolean;
}

export interface RunSlashCommandOptions {
  draftText?: string;
  content?: unknown;
  images?: unknown[];
  delivery?: "prompt" | "steer";
}

export interface RunSlashCommandResult {
  handled: boolean;
  switchedSessionId?: string;
  error?: string;
}

export interface CompactSessionResult {
  status: string;
  tokensBefore: number;
  tokensAfter: number;
}

export interface ComposerActions {
  sendPrompt(
    input: string | ContentPart[],
    opts?: {
      whenBusy?: "queue" | "reject";
      effort?: EffortLevel;
      /** Caller-generated idempotency key for safe retries on indeterminate errors. */
      requestId?: string;
    },
  ): Promise<void>;
  steer(
    input: string | ContentPart[],
    opts?: { expectedTurnId?: string; requestId?: string },
  ): Promise<void>;
  cancel(opts?: CancelOptions): Promise<void>;
  updateQueued(
    inputId: string,
    patch: { text?: string; lane?: QueuedInputLane },
  ): Promise<void>;
  deleteQueued(inputId: string): Promise<void>;
  setModel(modelRef: string): Promise<void>;
  setEffort(effort: EffortLevel): Promise<void>;
  setPermissionMode(
    modeName: string,
    opts?: { confirm?: boolean },
  ): Promise<void>;
  uploadAttachment(file: File): Promise<AttachmentItem>;
  compactSession?: () => Promise<CompactSessionResult>;
  runSlashCommand?: (
    line: string,
    opts?: RunSlashCommandOptions,
  ) => Promise<RunSlashCommandResult>;
  closeUiOverlay?: (id?: string) => Promise<void>;
  sendSidePrompt?: (text: string) => Promise<{ ok: boolean; error?: string }>;
  cancelSideTurn?: () => Promise<void>;
  clearSideConversation?: () => Promise<void>;
  closeSideConversation?: () => Promise<void>;
}

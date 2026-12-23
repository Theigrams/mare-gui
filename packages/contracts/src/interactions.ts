/**
 * Pending interactive callback contracts (`approval.request`, `ui.questions`,
 * `ui.confirm`, `ui.select`, `ui.input`, `ui.editor`) and their replies.
 */

import type {
  JsonRpcId,
  UiQuestionItemWire,
  UiSelectItemWire,
} from "./rpc.js";

export type ApprovalDecision =
  | "allow"
  | "allow_session"
  | "allow_amend"
  | "deny"
  | "abort";

export type PermissionGrantScope = "turn" | "session";

export interface PermissionProfile {
  read?: string[] | null;
  write?: string[] | null;
  network?: boolean | string[] | null;
}

export interface ApprovalOrigin {
  subagentId?: string;
  agentId?: string;
  name?: string;
  label?: string;
  task?: string;
  runId?: string;
  phase?: string;
  parentSessionId?: string;
  parentSessionEpoch?: string;
}

export interface PendingApprovalInteraction {
  kind: "approval";
  requestId: JsonRpcId;
  /** RPC connection generation that delivered this reverse request. */
  connectionGeneration?: number;
  sessionId: string;
  turnId?: string | null;
  approvalId?: string | null;
  approvalKind: "tool" | "network" | string;
  toolCallId?: string | null;
  tool?: string | null;
  arguments?: unknown;
  command?: string | null;
  commandArgv?: string[] | null;
  diff?: string | null;
  host?: string | null;
  cwd: string;
  reason?: string | null;
  sideEffect?: "read" | "write" | "external" | string | null;
  unconfined?: boolean;
  proposedAmendment?: unknown;
  requestedPermissions?: PermissionProfile | null;
  scope?: PermissionGrantScope | null;
  origin?: ApprovalOrigin | null;
  receivedAtMs: number;
}

export interface PendingQuestionsInteraction {
  kind: "questions";
  requestId: JsonRpcId;
  connectionGeneration?: number;
  sessionId?: string | null;
  title?: string | null;
  questions: UiQuestionItemWire[];
  receivedAtMs: number;
}

export interface PendingConfirmInteraction {
  kind: "confirm";
  requestId: JsonRpcId;
  connectionGeneration?: number;
  sessionId?: string | null;
  prompt: string;
  defaultValue?: boolean | null;
  receivedAtMs: number;
}

export interface PendingSelectInteraction {
  kind: "select";
  requestId: JsonRpcId;
  connectionGeneration?: number;
  sessionId?: string | null;
  selectId?: string | null;
  title: string;
  body?: unknown[];
  items: UiSelectItemWire[];
  selected: number;
  multi: boolean;
  acceptLabel?: string | null;
  allowSearch?: boolean | null;
  filter?: string | null;
  receivedAtMs: number;
}

export interface PendingInputInteraction {
  kind: "input";
  requestId: JsonRpcId;
  connectionGeneration?: number;
  sessionId?: string | null;
  title: string;
  placeholder: string;
  defaultValue?: string | null;
  secret: boolean;
  receivedAtMs: number;
}

export interface PendingEditorInteraction {
  kind: "editor";
  requestId: JsonRpcId;
  connectionGeneration?: number;
  sessionId?: string | null;
  title: string;
  prefill: string;
  receivedAtMs: number;
}

export type PendingInteraction =
  | PendingApprovalInteraction
  | PendingQuestionsInteraction
  | PendingConfirmInteraction
  | PendingSelectInteraction
  | PendingInputInteraction
  | PendingEditorInteraction;

export type DismissalReason = "cancelled" | "interrupted";

export type InteractionReply =
  | {
      kind: "approval";
      decision: ApprovalDecision;
      permissions?: PermissionProfile;
      scope?: PermissionGrantScope;
      amendment?: unknown;
      reason?: string | null;
      connectionGeneration?: number;
    }
  | {
      kind: "questions";
      answers: Record<string, string | string[] | null> | null;
      reason?: DismissalReason | null;
      connectionGeneration?: number;
    }
  | {
      kind: "confirm";
      confirmed: boolean | null;
      reason?: DismissalReason | null;
      connectionGeneration?: number;
    }
  | {
      kind: "select";
      index?: number | null;
      indices?: number[] | null;
      value?: unknown;
      reason?: DismissalReason | null;
      connectionGeneration?: number;
    }
  | {
      kind: "input";
      text: string | null;
      reason?: DismissalReason | null;
      connectionGeneration?: number;
    }
  | {
      kind: "editor";
      text: string | null;
      reason?: DismissalReason | null;
      connectionGeneration?: number;
    };

export interface InteractionReplyOptions {
  connectionGeneration?: number;
}

export interface InteractionActions {
  resolveInteraction(
    requestId: JsonRpcId,
    reply: InteractionReply,
    opts?: InteractionReplyOptions,
  ): Promise<void>;
}

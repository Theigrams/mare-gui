import type {
  ApprovalOrigin,
  ApprovalOriginWire,
  ApprovalRequestWireParams,
  InteractionReply,
  JsonRpcId,
  PendingApprovalInteraction,
  PendingInteraction,
  PendingSelectInteraction,
  ReverseRequest,
  UiSelectItemWire,
} from "@mare-gui/contracts";
import type { BaselineHydrationPayload } from "@mare-gui/protocol";

export type BoundPendingInteraction = PendingInteraction & {
  /** Connection generation when this interaction was received (used to guard against stale replies). */
  connectionGeneration?: number;
  /** Optional delivery error surfaced if replying to mare failed transiently. */
  replyError?: string | null;
};

export interface TrackedPendingInteraction {
  generation: number;
  interaction: BoundPendingInteraction;
  error?: string | null;
}

function normalizeApprovalOrigin(
  raw: ApprovalOriginWire | null | undefined,
): ApprovalOrigin | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const pick = (v: unknown): string | undefined =>
    typeof v === "string" && v.trim().length > 0 ? v.trim() : undefined;
  const origin: ApprovalOrigin = {
    ...(pick(raw.subagent_id) ? { subagentId: pick(raw.subagent_id) } : {}),
    ...(pick(raw.agent_id) ? { agentId: pick(raw.agent_id) } : {}),
    ...(pick(raw.name) ? { name: pick(raw.name) } : {}),
    ...(pick(raw.label) ? { label: pick(raw.label) } : {}),
    ...(pick(raw.task) ? { task: pick(raw.task) } : {}),
    ...(pick(raw.run_id) ? { runId: pick(raw.run_id) } : {}),
    ...(pick(raw.phase) ? { phase: pick(raw.phase) } : {}),
    ...(pick(raw.parent_session_id)
      ? { parentSessionId: pick(raw.parent_session_id) }
      : {}),
    ...(pick(raw.parent_session_epoch)
      ? { parentSessionEpoch: pick(raw.parent_session_epoch) }
      : {}),
  };
  return Object.keys(origin).length > 0 ? origin : undefined;
}

/**
 * Convert an incoming mare RPC 3.2 reverse request into a UI `PendingInteraction`
 * bound to `connectionGeneration`.
 */
export function reverseRequestToPendingInteraction(
  request: ReverseRequest,
  receivedAtMs = Date.now(),
  connectionGeneration?: number,
): BoundPendingInteraction | null {
  switch (request.method) {
    case "approval.request": {
      const p = request.params;
      const commandArgv = Array.isArray(p.command_argv)
        ? p.command_argv.filter((arg): arg is string => typeof arg === "string")
        : undefined;
      return {
        kind: "approval",
        requestId: request.id,
        sessionId: p.session_id,
        turnId: p.turn_id,
        approvalId: p.approval_id,
        approvalKind: p.kind,
        toolCallId: p.tool_call_id,
        tool: p.tool,
        arguments: p.arguments,
        command: p.command,
        ...(commandArgv && commandArgv.length > 0 ? { commandArgv } : {}),
        diff: p.diff,
        host: p.host,
        cwd: p.cwd,
        reason: p.reason,
        sideEffect: p.side_effect,
        unconfined: p.unconfined,
        proposedAmendment: p.proposed_amendment,
        requestedPermissions: p.requested_permissions,
        scope: p.scope,
        origin: normalizeApprovalOrigin(p.origin),
        receivedAtMs,
        connectionGeneration,
      };
    }

    case "ui.questions": {
      const p = request.params;
      return {
        kind: "questions",
        requestId: request.id,
        sessionId: p.session_id,
        title: p.title,
        questions: Array.isArray(p.questions) ? p.questions : [],
        receivedAtMs,
        connectionGeneration,
      };
    }

    case "ui.confirm": {
      const p = request.params;
      return {
        kind: "confirm",
        requestId: request.id,
        sessionId: p.session_id,
        prompt: p.prompt ?? "",
        defaultValue: p.default,
        receivedAtMs,
        connectionGeneration,
      };
    }

    case "ui.select": {
      const p = request.params;
      return {
        kind: "select",
        requestId: request.id,
        sessionId: p.session_id,
        selectId: p.select_id,
        title: p.title ?? "Select an option",
        body: p.body,
        items: Array.isArray(p.items) ? p.items : [],
        selected: typeof p.selected === "number" ? p.selected : 0,
        multi: Boolean(p.multi),
        acceptLabel: p.accept_label,
        allowSearch: p.allow_search,
        filter: p.filter,
        receivedAtMs,
        connectionGeneration,
      };
    }

    case "ui.input": {
      const p = request.params;
      return {
        kind: "input",
        requestId: request.id,
        sessionId: p.session_id,
        title: p.title ?? "Input",
        placeholder: p.placeholder ?? "",
        defaultValue: p.default,
        secret: Boolean(p.secret),
        receivedAtMs,
        connectionGeneration,
      };
    }

    case "ui.editor": {
      const p = request.params;
      return {
        kind: "editor",
        requestId: request.id,
        sessionId: p.session_id,
        title: p.title ?? "Editor",
        prefill: p.prefill ?? "",
        receivedAtMs,
        connectionGeneration,
      };
    }

    case "$/cancel_request":
      return null;
  }
}

/**
 * Convert a UI `InteractionReply` into the exact wire JSON-RPC result expected by mare 1.0.0.
 */
export function interactionReplyToWireResult(
  reply: InteractionReply,
): Record<string, unknown> {
  switch (reply.kind) {
    case "approval": {
      const out: Record<string, unknown> = {
        decision: reply.decision,
      };
      if (reply.permissions !== undefined) out.permissions = reply.permissions;
      if (reply.scope !== undefined) out.scope = reply.scope;
      if (reply.amendment !== undefined) out.amendment = reply.amendment;
      if (reply.reason !== undefined) out.reason = reply.reason;
      return out;
    }

    case "questions": {
      if (reply.answers === null) {
        return {
          answers: {},
          dismissed: true,
          reason: reply.reason ?? "cancelled",
        };
      }
      return {
        answers: reply.answers,
        dismissed: false,
        ...(reply.reason ? { reason: reply.reason } : {}),
      };
    }

    case "confirm": {
      return {
        confirmed: reply.confirmed,
        ...(reply.reason ? { reason: reply.reason } : {}),
      };
    }

    case "select": {
      const out: Record<string, unknown> = {};
      if (reply.indices !== undefined) {
        out.selected_indices = reply.indices;
      }
      if (reply.index !== undefined) {
        out.index = reply.index;
      } else if (reply.indices === undefined) {
        out.index = null;
      }
      if (reply.reason) {
        out.reason = reply.reason;
      }
      return out;
    }

    case "input": {
      return {
        text: reply.text,
        ...(reply.reason ? { reason: reply.reason } : {}),
      };
    }

    case "editor": {
      return {
        text: reply.text,
        ...(reply.reason ? { reason: reply.reason } : {}),
      };
    }
  }
}

/**
 * Applies a `ui/select-updated` notification to any matching active select interaction.
 */
export function applySelectUpdated(
  tracked: TrackedPendingInteraction[],
  params: unknown,
): TrackedPendingInteraction[] {
  if (!params || typeof params !== "object") return tracked;
  const p = params as {
    select_id?: string;
    items?: UiSelectItemWire[];
  };
  if (!p.select_id || !Array.isArray(p.items)) return tracked;

  let changed = false;
  const next = tracked.map((entry) => {
    if (
      entry.interaction.kind === "select" &&
      entry.interaction.selectId === p.select_id
    ) {
      changed = true;
      const updated: PendingSelectInteraction & {
        connectionGeneration?: number;
        replyError?: string | null;
      } = {
        ...entry.interaction,
        items: p.items!,
      };
      return { ...entry, interaction: updated };
    }
    return entry;
  });
  return changed ? next : tracked;
}

/**
 * Applies a `ui/select-closed` notification by removing the matching select interaction.
 */
export function applySelectClosed(
  tracked: TrackedPendingInteraction[],
  params: unknown,
): TrackedPendingInteraction[] {
  if (!params || typeof params !== "object") return tracked;
  const p = params as { select_id?: string };
  if (!p.select_id) return tracked;

  const next = tracked.filter(
    (entry) =>
      !(
        entry.interaction.kind === "select" &&
        entry.interaction.selectId === p.select_id
      ),
  );
  return next.length === tracked.length ? tracked : next;
}

/**
 * Reconciles locally tracked pending approvals/interactions for a session against
 * `baseline.retained.pending_approvals` and `baseline.retained.pending_interactions`
 * for the active connection generation.
 */
export function reconcileBaselinePendingInteractions(
  tracked: TrackedPendingInteraction[],
  payload: BaselineHydrationPayload,
  currentGeneration: number,
  isRequestActiveOnClient: (id: JsonRpcId, gen: number) => boolean,
): TrackedPendingInteraction[] {
  const retained = payload.retained;
  const hasApprovalsField = Array.isArray(retained.pending_approvals);
  const hasInteractionsField = Array.isArray(retained.pending_interactions);
  if (!hasApprovalsField && !hasInteractionsField) {
    return tracked;
  }

  const rawApprovals = hasApprovalsField
    ? (retained.pending_approvals as unknown[])
    : [];
  const rawInteractions = hasInteractionsField
    ? (retained.pending_interactions as unknown[])
    : [];

  const activeApprovalIds = new Set<string>();
  const activeApprovalRequestIds = new Set<JsonRpcId>();
  const activeInteractionRequestIds = new Set<JsonRpcId>();

  for (const item of rawApprovals) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    if (typeof rec.approval_id === "string") activeApprovalIds.add(rec.approval_id);
    if (typeof rec.request_id === "string" || typeof rec.request_id === "number") {
      activeApprovalRequestIds.add(rec.request_id);
    } else if (typeof rec.id === "string" || typeof rec.id === "number") {
      activeApprovalRequestIds.add(rec.id);
    }
  }

  for (const item of rawInteractions) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    if (typeof rec.request_id === "string" || typeof rec.request_id === "number") {
      activeInteractionRequestIds.add(rec.request_id);
    } else if (typeof rec.id === "string" || typeof rec.id === "number") {
      activeInteractionRequestIds.add(rec.id);
    }
  }

  // Prune any interaction for this session that is neither reported in baseline nor actively tracked on the RPC client.
  const next: TrackedPendingInteraction[] = tracked.filter((entry) => {
    if (entry.generation !== currentGeneration) return false;
    if (entry.interaction.sessionId !== payload.sessionId) return true;

    if (entry.interaction.kind === "approval" && hasApprovalsField) {
      const apr = entry.interaction as PendingApprovalInteraction;
      const inBaseline =
        activeApprovalRequestIds.has(apr.requestId) ||
        (apr.approvalId != null && activeApprovalIds.has(apr.approvalId));
      if (!inBaseline && !isRequestActiveOnClient(apr.requestId, currentGeneration)) {
        return false;
      }
      return true;
    }

    if (entry.interaction.kind !== "approval" && hasInteractionsField) {
      const inBaseline = activeInteractionRequestIds.has(entry.interaction.requestId);
      if (
        !inBaseline &&
        !isRequestActiveOnClient(entry.interaction.requestId, currentGeneration)
      ) {
        return false;
      }
      return true;
    }

    return true;
  });

  // Add any baseline-reported pending approval/interaction that carries an active RPC request_id on this connection.
  const existingRequestIds = new Set(next.map((e) => e.interaction.requestId));

  for (const item of rawApprovals) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const reqId =
      typeof rec.request_id === "string" || typeof rec.request_id === "number"
        ? rec.request_id
        : typeof rec.id === "string" || typeof rec.id === "number"
          ? rec.id
          : null;
    if (reqId === null || existingRequestIds.has(reqId)) continue;
    if (!isRequestActiveOnClient(reqId, currentGeneration)) continue;

    const params: ApprovalRequestWireParams = {
      session_id: (typeof rec.session_id === "string" ? rec.session_id : payload.sessionId),
      turn_id: typeof rec.turn_id === "string" ? rec.turn_id : undefined,
      kind: typeof rec.kind === "string" ? rec.kind : "tool",
      approval_id: typeof rec.approval_id === "string" ? rec.approval_id : undefined,
      tool_call_id: typeof rec.tool_call_id === "string" ? rec.tool_call_id : undefined,
      tool: typeof rec.tool === "string" ? rec.tool : undefined,
      arguments: rec.arguments,
      command: typeof rec.command === "string" ? rec.command : undefined,
      diff: typeof rec.diff === "string" ? rec.diff : undefined,
      host: typeof rec.host === "string" ? rec.host : undefined,
      cwd: typeof rec.cwd === "string" ? rec.cwd : "",
      reason: typeof rec.reason === "string" ? rec.reason : undefined,
      side_effect: typeof rec.side_effect === "string" ? rec.side_effect : undefined,
      unconfined: typeof rec.unconfined === "boolean" ? rec.unconfined : undefined,
      proposed_amendment: rec.proposed_amendment,
      requested_permissions:
        rec.requested_permissions && typeof rec.requested_permissions === "object"
          ? (rec.requested_permissions as ApprovalRequestWireParams["requested_permissions"])
          : undefined,
      scope:
        rec.scope === "turn" || rec.scope === "session" ? rec.scope : undefined,
    };

    const synthesized = reverseRequestToPendingInteraction(
      { method: "approval.request", id: reqId, params },
      Date.now(),
      currentGeneration,
    );
    if (synthesized) {
      next.push({ generation: currentGeneration, interaction: synthesized });
      existingRequestIds.add(reqId);
    }
  }

  for (const item of rawInteractions) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const reqId =
      typeof rec.request_id === "string" || typeof rec.request_id === "number"
        ? rec.request_id
        : typeof rec.id === "string" || typeof rec.id === "number"
          ? rec.id
          : null;
    const method = typeof rec.method === "string" ? rec.method : null;
    if (reqId === null || !method || existingRequestIds.has(reqId)) continue;
    if (!isRequestActiveOnClient(reqId, currentGeneration)) continue;

    if (
      method === "ui.questions" ||
      method === "ui.confirm" ||
      method === "ui.select" ||
      method === "ui.input" ||
      method === "ui.editor"
    ) {
      const synthesized = reverseRequestToPendingInteraction(
        {
          method,
          id: reqId,
          params: (rec.params && typeof rec.params === "object"
            ? rec.params
            : rec) as never,
        },
        Date.now(),
        currentGeneration,
      );
      if (synthesized) {
        next.push({ generation: currentGeneration, interaction: synthesized });
        existingRequestIds.add(reqId);
      }
    }
  }

  return next;
}

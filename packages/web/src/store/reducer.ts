import type {
  AssistantTimelineItem,
  ContentPart,
  ConversationView,
  EffortLevel,
  InlineDiffData,
  MareEventEnvelope,
  QueuedInputItem,
  QueuedInputLane,
  ReasoningTimelineItem,
  SessionStatus,
  SideConversationState,
  SideConversationTurn,
  SubagentStatus,
  SubagentSummary,
  SystemTimelineItem,
  TimelineItem,
  TokenUsageSummary,
  ToolCallDetails,
  ToolCallItem,
  ToolCallStatus,
  ToolTimelineItem,
  UserTimelineItem,
} from "@mare-gui/contracts";
import {
  ItemDeltaAccumulator,
  type BaselineHydrationPayload,
  type HydratedBlockSeed,
  type ItemDeltaPayload,
} from "@mare-gui/protocol";

export interface EventReduceResult {
  conversation: ConversationView;
  needsRebuild?: boolean;
  shouldRefreshChanges?: boolean;
  shouldRefreshPermissions?: boolean;
  shouldRefreshModels?: boolean;
  shouldRefreshUsage?: boolean;
  shouldRefreshSessions?: boolean;
  shouldRefreshCommands?: boolean;
  sessionName?: string;
  sessionStatus?: SessionStatus;
  lastPreview?: string;
}

const FILE_MUTATING_TOOLS = new Set<string>([
  "edit",
  "write",
  "apply_patch",
  "bash",
  "shell",
  "delete",
  "move",
  "rename",
]);

export function isFileMutatingTool(toolName: string): boolean {
  const lower = toolName.toLowerCase();
  if (FILE_MUTATING_TOOLS.has(lower)) return true;
  return (
    lower.includes("write") ||
    lower.includes("edit") ||
    lower.includes("patch") ||
    lower.includes("bash")
  );
}

export function createEmptyConversation(
  sessionId: string,
  cwd: string,
  title: string,
  sessionEpoch?: string,
): ConversationView {
  return {
    sessionId,
    sessionEpoch,
    cwd,
    title: title || "New session",
    status: "idle",
    items: [],
    queuedInputs: [],
    models: [],
    permissionModes: [],
  };
}

export function buildItemIndex(items: readonly TimelineItem[]): Map<string, number> {
  const index = new Map<string, number>();
  for (let i = 0; i < items.length; i++) {
    const item = items[i]!;
    index.set(item.id, i);
    if (item.kind === "tool" && item.tool.toolCallId !== item.id) {
      index.set(item.tool.toolCallId, i);
    }
  }
  return index;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function asNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

export function normalizeSubagentStatus(raw: unknown): SubagentStatus {
  switch (raw) {
    case "running":
    case "completed":
    case "failed":
    case "cancelled":
    case "interrupted":
      return raw;
    case "working":
    case "pending":
    case "blocked":
      return "running";
    case "error":
      return "failed";
    default:
      return "running";
  }
}

export function mapWireSubagentRecord(
  raw: unknown,
): SubagentSummary | null {
  const rec = asRecord(raw);
  if (!rec) return null;
  const subagentId =
    asString(rec.subagent_id) ??
    asString(rec.task_id) ??
    asString(rec.id);
  if (!subagentId) return null;
  const kind = asString(rec.kind);
  if (kind && kind !== "subagent" && !asString(rec.subagent_id)) {
    return null;
  }
  const errRec = asRecord(rec.error);
  const errorMessage =
    asString(errRec?.message) ?? asString(rec.error) ?? undefined;
  return {
    subagentId,
    ...(asString(rec.name) ? { name: asString(rec.name) } : {}),
    ...(asString(rec.label) ? { label: asString(rec.label) } : {}),
    ...(asString(rec.type) ? { type: asString(rec.type) } : {}),
    ...(asString(rec.task) ? { task: asString(rec.task) } : {}),
    status: normalizeSubagentStatus(rec.status),
    ...(asNumber(rec.started_at_ms) !== undefined
      ? { startedAtMs: asNumber(rec.started_at_ms) }
      : {}),
    ...(asNumber(rec.ended_at_ms) !== undefined
      ? { endedAtMs: asNumber(rec.ended_at_ms) }
      : {}),
    ...(asString(rec.last_action) ? { lastAction: asString(rec.last_action) } : {}),
    ...(asString(rec.phase) ? { phase: asString(rec.phase) } : {}),
    ...(asNumber(rec.tool_count) !== undefined
      ? { toolCount: asNumber(rec.tool_count) }
      : {}),
    ...(asNumber(rec.tokens) !== undefined
      ? { tokens: asNumber(rec.tokens) }
      : {}),
    ...(rec.output_truncated === true || rec.truncated === true
      ? { outputTruncated: true }
      : {}),
    ...(asString(rec.stop_reason) ? { stopReason: asString(rec.stop_reason) } : {}),
    ...(errorMessage ? { errorMessage } : {}),
    ...(asString(rec.text) ? { textPreview: asString(rec.text)!.slice(0, 240) } : {}),
  };
}

function upsertSubagentSummary(
  existingList: readonly SubagentSummary[] | undefined,
  patch: Partial<SubagentSummary> & { subagentId: string },
): SubagentSummary[] {
  const list = existingList ? existingList.slice() : [];
  const idx = list.findIndex((s) => s.subagentId === patch.subagentId);
  if (idx >= 0) {
    const prev = list[idx]!;
    list[idx] = {
      ...prev,
      ...patch,
    };
  } else {
    list.unshift({
      status: "running",
      ...patch,
    });
  }
  return list;
}

function parseRetainedSubagents(
  retainedTasksEvent: unknown,
): SubagentSummary[] | undefined {
  const rec = asRecord(retainedTasksEvent);
  if (!rec) return undefined;
  const tasksContainer = asRecord(rec.tasks);
  const rawList = Array.isArray(tasksContainer?.data)
    ? tasksContainer.data
    : Array.isArray(rec.data)
      ? rec.data
      : null;
  if (!rawList) return undefined;
  const mapped: SubagentSummary[] = [];
  for (const item of rawList) {
    const sub = mapWireSubagentRecord(item);
    if (sub) mapped.push(sub);
  }
  return mapped;
}

function countDiffLines(patch: string): { additions: number; deletions: number } {
  let additions = 0;
  let deletions = 0;
  const lines = patch.split("\n");
  for (const line of lines) {
    if (line.startsWith("+++") || line.startsWith("---")) continue;
    if (line.startsWith("+")) additions += 1;
    else if (line.startsWith("-")) deletions += 1;
  }
  return { additions, deletions };
}

function extractTextFromContent(content: unknown): {
  text: string;
  parts?: ContentPart[];
} {
  if (typeof content === "string") {
    return { text: content };
  }
  if (!Array.isArray(content)) {
    return { text: "" };
  }
  const textChunks: string[] = [];
  const parts: ContentPart[] = [];
  for (const block of content) {
    const rec = asRecord(block);
    if (!rec) continue;
    const type = asString(rec.type);
    if (type === "text") {
      const t = asString(rec.text) ?? "";
      textChunks.push(t);
      parts.push({ type: "text", text: t });
    } else if (
      type === "image" ||
      type === "file" ||
      type === "audio" ||
      type === "video"
    ) {
      parts.push({
        type,
        data: asString(rec.data),
        mime: asString(rec.mime),
        path: asString(rec.path),
        name: asString(rec.name),
        duration_secs: asNumber(rec.duration_secs),
        transcription: asString(rec.transcription),
      });
    }
  }
  return {
    text: textChunks.join("\n"),
    parts: parts.length > 0 ? parts : undefined,
  };
}

function parseArgumentsObject(
  args: unknown,
): { argumentsText: string; parsedArguments?: Record<string, unknown> } {
  if (typeof args === "string") {
    try {
      const parsed = JSON.parse(args) as unknown;
      const rec = asRecord(parsed);
      return { argumentsText: args, parsedArguments: rec ?? undefined };
    } catch {
      return { argumentsText: args };
    }
  }
  const rec = asRecord(args);
  if (rec) {
    return {
      argumentsText: JSON.stringify(rec, null, 2),
      parsedArguments: rec,
    };
  }
  return { argumentsText: "" };
}

/**
 * Extracts structured inline diff and execution metadata from a completed mare 1.0.0
 * tool result's `item.message.details` payload (supports both v2 unified diffs and legacy old/new).
 */
export function extractToolDetails(
  _toolName: string,
  parsedArgs: Record<string, unknown> | undefined,
  rawDetails: unknown,
): ToolCallDetails | undefined {
  const details = asRecord(rawDetails);
  const argPath = asString(parsedArgs?.path);
  const argCommand = asString(parsedArgs?.command);

  if (!details) {
    if (argPath || argCommand) {
      return { path: argPath, command: argCommand };
    }
    return undefined;
  }

  const diffs: InlineDiffData[] = [];
  const detailPath = asString(details.path) ?? argPath;

  // Multi-file `apply_patch` details: `{ version: 2, changes: [{ path, move_to, diff, old, new }] }`
  if (Array.isArray(details.changes)) {
    for (const ch of details.changes) {
      const rec = asRecord(ch);
      if (!rec) continue;
      const p = asString(rec.move_to) ?? asString(rec.path) ?? detailPath ?? "";
      const patch = asString(rec.diff) ?? asString(rec.patch);
      const oldText = asString(rec.old);
      const newText = asString(rec.new);
      if (patch || oldText !== undefined || newText !== undefined) {
        const counts = patch ? countDiffLines(patch) : undefined;
        diffs.push({
          path: p,
          patch,
          oldText,
          newText,
          additions: asNumber(rec.additions) ?? counts?.additions,
          deletions: asNumber(rec.deletions) ?? counts?.deletions,
          truncated: rec.truncated === true ? true : undefined,
        });
      }
    }
  }

  // Single-file `edit` / `write` details: `{ version: 2, path, diff }` or legacy `{ path, old, new }`
  const singlePatch = asString(details.diff) ?? asString(details.patch);
  const singleOld = asString(details.old);
  const singleNew = asString(details.new);
  let singleDiff: InlineDiffData | undefined;
  if (singlePatch || singleOld !== undefined || singleNew !== undefined) {
    const counts = singlePatch ? countDiffLines(singlePatch) : undefined;
    singleDiff = {
      path: detailPath ?? "",
      patch: singlePatch,
      oldText: singleOld,
      newText: singleNew,
      additions: asNumber(details.additions) ?? counts?.additions,
      deletions: asNumber(details.deletions) ?? counts?.deletions,
      truncated: details.truncated === true ? true : undefined,
    };
  } else if (diffs.length === 1) {
    singleDiff = diffs[0];
  }

  const exitCode = asNumber(details.code) ?? asNumber(details.exit_code);
  const truncated =
    details.truncated === true || details.output_truncated === true
      ? true
      : undefined;

  return {
    diff: singleDiff,
    diffs: diffs.length > 0 ? diffs : singleDiff ? [singleDiff] : undefined,
    path: detailPath ?? singleDiff?.path,
    command: asString(details.command) ?? argCommand,
    exitCode,
    truncated,
    raw: details,
  };
}

function mapWireToolStatus(
  status: string | undefined,
  isError: boolean | undefined,
): ToolCallStatus {
  switch (status) {
    case "pending":
      return "pending";
    case "running":
      return "running";
    case "awaiting_approval":
      return "awaiting_approval";
    case "denied":
      return "denied";
    case "cancelled":
      return "cancelled";
    case "failed":
    case "persist_failed":
      return "error";
    case "completed":
      return isError ? "error" : "completed";
    default:
      return isError ? "error" : "completed";
  }
}

function mapWireStateToSessionStatus(state: string | undefined): SessionStatus {
  switch (state) {
    case "working":
    case "running":
    case "busy":
      return "running";
    case "blocked":
    case "awaiting_approval":
      return "awaiting_approval";
    case "error":
    case "failed":
      return "error";
    default:
      return "idle";
  }
}

function parseUsageObject(
  raw: unknown,
  existingUsage?: TokenUsageSummary,
): TokenUsageSummary | undefined {
  const rec = asRecord(raw);
  if (!rec) return undefined;
  const inputTokens = asNumber(rec.input) ?? asNumber(rec.input_tokens) ?? 0;
  const outputTokens = asNumber(rec.output) ?? asNumber(rec.output_tokens) ?? 0;
  const reasoningTokens =
    asNumber(rec.reasoning) ?? asNumber(rec.reasoning_tokens);
  const contextTokens =
    asNumber(rec.context_tokens) ??
    asNumber(rec.last_context) ??
    existingUsage?.contextTokens;
  const cacheReadTokens =
    asNumber(rec.cache_read) ?? asNumber(rec.cache_read_tokens);
  const cacheWriteTokens =
    asNumber(rec.cache_write) ?? asNumber(rec.cache_write_tokens);
  const contextWindow =
    asNumber(rec.context_window) ?? existingUsage?.contextWindow;
  const requests = asNumber(rec.requests) ?? existingUsage?.requests;
  return {
    inputTokens,
    outputTokens,
    ...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
    ...(contextTokens !== undefined ? { contextTokens } : {}),
    cacheReadTokens,
    cacheWriteTokens,
    contextWindow,
    ...(requests !== undefined ? { requests } : {}),
  };
}

function mapQueuedItem(raw: unknown, fallbackLane: QueuedInputLane = "follow_up"): QueuedInputItem | null {
  const rec = asRecord(raw);
  if (!rec) return null;
  const laneRaw = asString(rec.lane);
  const lane: QueuedInputLane = laneRaw === "steer" ? "steer" : fallbackLane;
  const inputId = asString(rec.input_id) ?? `queued-${Math.random().toString(36).slice(2, 10)}`;
  const text = asString(rec.text) ?? "";
  const imagesRaw = Array.isArray(rec.images) ? rec.images : [];
  const images = imagesRaw
    .map((img) => {
      const ir = asRecord(img);
      if (!ir || typeof ir.mime !== "string") return null;
      return {
        mime: ir.mime,
        path: asString(ir.path),
        size: asNumber(ir.size),
        data: asString(ir.data),
      };
    })
    .filter((v): v is NonNullable<typeof v> => v !== null);
  return {
    inputId,
    lane,
    text,
    images,
    createdAtMs: asNumber(rec.created_at_ms),
  };
}

function lookupItemIndex(
  items: readonly TimelineItem[],
  id: string,
  itemIndexById?: Map<string, number>,
): number {
  if (itemIndexById) {
    const cached = itemIndexById.get(id);
    if (cached !== undefined && cached < items.length) {
      const candidate = items[cached];
      if (
        candidate &&
        (candidate.id === id ||
          (candidate.kind === "tool" && candidate.tool.toolCallId === id))
      ) {
        return cached;
      }
    }
    // Re-sync lazily if the caller swapped `items` without rebuilding the map
    if (itemIndexById.size === 0 && items.length > 0) {
      for (let i = 0; i < items.length; i++) {
        const it = items[i]!;
        itemIndexById.set(it.id, i);
        if (it.kind === "tool" && it.tool.toolCallId !== it.id) {
          itemIndexById.set(it.tool.toolCallId, i);
        }
      }
      const synced = itemIndexById.get(id);
      if (synced !== undefined) return synced;
    }
    return -1;
  }
  return items.findIndex(
    (it) => it.id === id || (it.kind === "tool" && it.tool.toolCallId === id),
  );
}

function upsertTimelineItem(
  items: TimelineItem[],
  next: TimelineItem,
  itemIndexById?: Map<string, number>,
): TimelineItem[] {
  const idx = lookupItemIndex(items, next.id, itemIndexById);
  if (idx === -1) {
    const nextIdx = items.length;
    const copy = [...items, next];
    if (itemIndexById) {
      itemIndexById.set(next.id, nextIdx);
      if (next.kind === "tool" && next.tool.toolCallId !== next.id) {
        itemIndexById.set(next.tool.toolCallId, nextIdx);
      }
    }
    return copy;
  }
  const copy = items.slice();
  copy[idx] = next;
  if (itemIndexById) {
    itemIndexById.set(next.id, idx);
    if (next.kind === "tool" && next.tool.toolCallId !== next.id) {
      itemIndexById.set(next.tool.toolCallId, idx);
    }
  }
  return copy;
}

function findToolItemIndex(
  items: readonly TimelineItem[],
  toolCallId: string,
  itemIndexById?: Map<string, number>,
): number {
  const idx = lookupItemIndex(items, toolCallId, itemIndexById);
  if (idx >= 0 && items[idx]?.kind === "tool") {
    return idx;
  }
  return -1;
}

/**
 * Hydrates a `ConversationView` atomically from a paged `BaselineHydrationPayload`
 * (`entries` + `active_items` + `retained`), seeding `accumulators` (concatenating
 * alternating text/reasoning blocks, seeding event count offsets, and tracking
 * truncated tool_output tails) and rebuilding `itemIndexById` in O(N).
 */
export function hydrateConversationFromBaseline(
  prevConv: ConversationView,
  baseline: BaselineHydrationPayload,
  accumulators: Map<string, ItemDeltaAccumulator>,
  itemIndexById?: Map<string, number>,
): ConversationView {
  accumulators.clear();
  itemIndexById?.clear();

  let items: TimelineItem[] = [];
  const toolIndexById = new Map<string, number>();
  let lastRequestMs: number | null = null;
  let lastPrecedingMsgMs: number | null = null;
  const MAX_HISTORICAL_TPS_DURATION_MS = 600_000;

  // 1. Project persisted JSONL session entries (`entries` part)
  for (let i = 0; i < baseline.entries.length; i++) {
    const rawEntry = asRecord(baseline.entries[i]);
    if (!rawEntry) continue;

    const entryType = asString(rawEntry.type);
    const realEntryId = asString(rawEntry.entry_id) ?? asString(rawEntry.id);
    const entryId = realEntryId ?? `entry-${i}`;

    if (entryType === "custom" && asString(rawEntry.kind) === "agent/request") {
      const reqMs =
        asNumber(rawEntry.created_at_ms) ?? asNumber(rawEntry.timestamp);
      if (reqMs !== undefined) {
        lastRequestMs = reqMs;
      }
      continue;
    }

    if (entryType === "compaction") {
      lastRequestMs = null;
      lastPrecedingMsgMs = null;
      const summary = asString(rawEntry.summary) ?? "Conversation compacted.";
      items.push({
        kind: "system",
        id: entryId,
        ...(realEntryId ? { mareItemId: realEntryId } : {}),
        level: "compaction",
        title: "Context compacted",
        text: summary,
        createdAtMs: asNumber(rawEntry.timestamp) ?? Date.now(),
      });
      continue;
    }

    // Either `{ type: "message", message: { role, content, ... } }` or direct `{ role, content }`
    const msg =
      entryType === "message"
        ? asRecord(rawEntry.message)
        : asString(rawEntry.role)
          ? rawEntry
          : null;
    if (!msg) continue;

    const role = asString(msg.role);
    const explicitMsgMs =
      asNumber(msg.timestamp) ??
      asNumber(rawEntry.created_at_ms) ??
      asNumber(rawEntry.timestamp);
    const ts = explicitMsgMs ?? Date.now();
    const turnId = asString(msg.turn_id);

    if (role === "user") {
      if (msg.notification === true) continue;
      if (explicitMsgMs !== undefined) {
        lastPrecedingMsgMs = explicitMsgMs;
      }
      const { text, parts } = extractTextFromContent(msg.content);
      items.push({
        kind: "user",
        id: entryId,
        ...(realEntryId ? { mareItemId: realEntryId } : {}),
        text,
        parts,
        createdAtMs: ts,
        turnId,
      });
    } else if (role === "assistant") {
      const content = Array.isArray(msg.content) ? msg.content : [];
      const providerId = asString(msg.provider_id);
      const modelId = asString(msg.model_id);
      const modelRef =
        providerId && modelId ? `${providerId}/${modelId}` : modelId;
      const stopReason = asString(msg.stop_reason);
      const rawUsage = parseUsageObject(msg.usage, prevConv.usage);
      const startMs = lastRequestMs ?? lastPrecedingMsgMs;
      let usage = rawUsage;
      if (
        rawUsage &&
        rawUsage.outputTokens > 0 &&
        startMs !== null &&
        explicitMsgMs !== undefined
      ) {
        const elapsed = explicitMsgMs - startMs;
        if (
          elapsed >= MIN_TPS_DURATION_MS &&
          elapsed <= MAX_HISTORICAL_TPS_DURATION_MS
        ) {
          usage = {
            ...rawUsage,
            durationMs: elapsed,
            outputTokensPerSecond: rawUsage.outputTokens / (elapsed / 1000),
          };
        }
      }
      lastRequestMs = null;
      lastPrecedingMsgMs = null;

      let blockSeq = 0;
      for (const block of content) {
        const b = asRecord(block);
        if (!b) continue;
        const bType = asString(b.type);
        if (bType === "reasoning" || bType === "thinking") {
          const text = asString(b.text) ?? asString(b.thinking) ?? "";
          if (text.length > 0) {
            items.push({
              kind: "reasoning",
              id: `${entryId}:reasoning:${blockSeq++}`,
              ...(realEntryId ? { mareItemId: realEntryId } : {}),
              text,
              streaming: false,
              createdAtMs: ts,
              turnId,
            });
          }
        } else if (bType === "text") {
          const text = asString(b.text) ?? "";
          if (text.length > 0) {
            items.push({
              kind: "assistant",
              id: `${entryId}:text:${blockSeq++}`,
              ...(realEntryId ? { mareItemId: realEntryId } : {}),
              text,
              streaming: false,
              createdAtMs: ts,
              turnId,
              modelRef,
              stopReason,
              usage,
            });
          }
        } else if (bType === "tool_call") {
          const callId = asString(b.id) ?? asString(b.tool_call_id) ?? `${entryId}:tool:${blockSeq++}`;
          const name = asString(b.name) ?? "tool";
          const { argumentsText, parsedArguments } = parseArgumentsObject(b.arguments);
          const toolItem: ToolTimelineItem = {
            kind: "tool",
            id: callId,
            ...(realEntryId ? { mareItemId: realEntryId } : {}),
            createdAtMs: ts,
            turnId,
            tool: {
              id: callId,
              toolCallId: callId,
              name,
              status: "completed",
              argumentsText,
              parsedArguments,
              outputText: "",
              startedAtMs: ts,
              turnId,
            },
          };
          toolIndexById.set(callId, items.length);
          items.push(toolItem);
        }
      }
    } else if (role === "tool_result") {
      if (explicitMsgMs !== undefined) {
        lastPrecedingMsgMs = explicitMsgMs;
      }
      const callId = asString(msg.tool_call_id);
      if (!callId) continue;
      const { text: outputText } = extractTextFromContent(msg.content);
      const isError = msg.is_error === true;
      const existingIdx = toolIndexById.get(callId);
      if (existingIdx !== undefined) {
        const existing = items[existingIdx];
        if (existing && existing.kind === "tool") {
          const details = extractToolDetails(
            existing.tool.name,
            existing.tool.parsedArguments,
            msg.details,
          );
          items[existingIdx] = {
            ...existing,
            tool: {
              ...existing.tool,
              status: isError ? "error" : "completed",
              outputText,
              isError,
              details,
              completedAtMs: ts,
            },
          };
        }
      }
    }
  }

  // Build index for O(1) active_items upsert
  const localIndex = itemIndexById ?? new Map<string, number>();
  localIndex.clear();
  for (let i = 0; i < items.length; i++) {
    const it = items[i]!;
    localIndex.set(it.id, i);
    if (it.kind === "tool" && it.tool.toolCallId !== it.id) {
      localIndex.set(it.tool.toolCallId, i);
    }
  }

  // 2. Project in-progress active items (`active_items` part) & seed delta accumulators
  const activeTurnRec = asRecord(baseline.retained.active_turn);
  const activeTurnId = asString(activeTurnRec?.turn_id);
  const baselineTiming = getStreamTiming(accumulators);
  baselineTiming.itemStartedMs.clear();
  baselineTiming.firstDeltaMs.clear();
  baselineTiming.baselineHydratedIds.clear();
  baselineTiming.completedTurnAssistant.clear();

  for (const rawActive of baseline.activeItems) {
    const active = asRecord(rawActive);
    if (!active) continue;
    const itemId = asString(active.item_id);
    const itemDesc = asRecord(active.item);
    const blocks = Array.isArray(active.content) ? active.content : [];
    if (!itemId) continue;

    const itemType = asString(itemDesc?.type);
    const itemRole = asString(itemDesc?.role);
    const explicitEventCount =
      asNumber(active.event_offset) ??
      asNumber(active.event_count) ??
      asNumber(itemDesc?.event_offset);

    const seeds: HydratedBlockSeed[] = [];
    for (const blk of blocks) {
      const b = asRecord(blk);
      if (!b) continue;
      const kind = asString(b.kind);
      if (!kind) continue;
      seeds.push({
        kind,
        text: asString(b.text),
        offset: asNumber(b.offset),
        id: asString(b.id),
        truncated: b.truncated === true,
      });
    }

    if (itemType === "tool_call") {
      const callId = asString(itemDesc?.tool_call_id) ?? itemId;
      const mareItemId = asString(itemDesc?.entry_id);
      const acc = new ItemDeltaAccumulator(callId);
      acc.seedFromBlocks(seeds, { eventCount: explicitEventCount });
      accumulators.set(callId, acc);
      if (itemId !== callId) {
        accumulators.set(itemId, acc);
      }

      const name = asString(itemDesc?.name) ?? "tool";
      const { argumentsText, parsedArguments } = parseArgumentsObject(itemDesc?.arguments);
      const outputText = acc.toolOutput.getText();
      const toolTimeline: ToolTimelineItem = {
        kind: "tool",
        id: callId,
        ...(mareItemId ? { mareItemId } : {}),
        createdAtMs: Date.now(),
        turnId: activeTurnId,
        tool: {
          id: callId,
          toolCallId: callId,
          name,
          status: "running",
          argumentsText,
          parsedArguments,
          outputText,
          startedAtMs: Date.now(),
          turnId: activeTurnId,
        },
      };
      items = upsertTimelineItem(items, toolTimeline, localIndex);
    } else if (itemType === "assistant_message" || itemRole === "assistant") {
      const mareItemId = asString(itemDesc?.entry_id);
      const acc = new ItemDeltaAccumulator(itemId);
      acc.seedFromBlocks(seeds, { eventCount: explicitEventCount });
      accumulators.set(itemId, acc);
      baselineTiming.baselineHydratedIds.add(itemId);

      const reasoningText = acc.reasoning.getText();
      if (reasoningText.length > 0) {
        items = upsertTimelineItem(
          items,
          {
            kind: "reasoning",
            id: `${itemId}:reasoning`,
            ...(mareItemId ? { mareItemId } : {}),
            text: reasoningText,
            streaming: true,
            createdAtMs: Date.now(),
            turnId: activeTurnId,
          },
          localIndex,
        );
      }

      const assistantText = acc.text.getText();
      if (assistantText.length > 0) {
        items = upsertTimelineItem(
          items,
          {
            kind: "assistant",
            id: `${itemId}:text`,
            ...(mareItemId ? { mareItemId } : {}),
            text: assistantText,
            streaming: true,
            createdAtMs: Date.now(),
            turnId: activeTurnId,
            modelRef: prevConv.currentModelRef,
          },
          localIndex,
        );
      }

      // Project any in-progress tool_call blocks inside the assistant message
      const seenTools = new Set<string>();
      for (const blk of blocks) {
        const b = asRecord(blk);
        if (!b) continue;
        if (b.kind === "tool_call") {
          const blockId = asString(b.id);
          if (!blockId || seenTools.has(blockId)) continue;
          seenTools.add(blockId);
          const toolName = asString(b.name) ?? "tool";
          items = upsertTimelineItem(
            items,
            {
              kind: "tool",
              id: blockId,
              ...(mareItemId ? { mareItemId } : {}),
              createdAtMs: Date.now(),
              turnId: activeTurnId,
              tool: {
                id: blockId,
                toolCallId: blockId,
                name: toolName,
                status: "pending",
                argumentsText: acc.getToolArguments(blockId),
                outputText: "",
                turnId: activeTurnId,
              },
            },
            localIndex,
          );
        }
      }
    }
  }

  // 3. Extract retained queue, status, and usage
  const queuedInputs: QueuedInputItem[] = [];
  const retainedQueue = asRecord(baseline.retained.queue);
  if (retainedQueue) {
    if (Array.isArray(retainedQueue.steer)) {
      for (const q of retainedQueue.steer) {
        const mapped = mapQueuedItem(q, "steer");
        if (mapped) queuedInputs.push(mapped);
      }
    }
    if (Array.isArray(retainedQueue.follow_up)) {
      for (const q of retainedQueue.follow_up) {
        const mapped = mapQueuedItem(q, "follow_up");
        if (mapped) queuedInputs.push(mapped);
      }
    }
  }

  const retainedEvents = asRecord(baseline.retained.events);
  const usageFromRetained = retainedEvents
    ? parseUsageObject(retainedEvents["usage/changed"], prevConv.usage)
    : undefined;
  const subagentsFromRetained = retainedEvents
    ? parseRetainedSubagents(retainedEvents["tasks/changed"])
    : undefined;

  const status = mapWireStateToSessionStatus(asString(baseline.retained.state));

  return {
    ...prevConv,
    sessionEpoch: baseline.sessionEpoch,
    status,
    activeTurnId,
    items,
    queuedInputs,
    usage: usageFromRetained ?? prevConv.usage,
    ...(subagentsFromRetained !== undefined
      ? { subagents: subagentsFromRetained }
      : {}),
    retryStatus: null,
    isLoading: false,
    stopping: false,
    compacting: false,
    lastTurnTruncated: false,
    interruptedByUser: false,
    failedTurn: status === "error",
    errorMessage: status === "error" ? prevConv.errorMessage : null,
  };
}

export interface ApplyEventOptions {
  /**
   * Number of other unresolved approval interactions still pending for this session/turn
   * (e.g. concurrent network approvals or tool approvals not yet reflected as timeline items).
   */
  remainingPendingApprovals?: number;
  /** Optional clock override (ms) for deterministic testing of streaming TPS. */
  nowMs?: number;
}

interface StreamTimingState {
  itemStartedMs: Map<string, number>;
  firstDeltaMs: Map<string, number>;
  baselineHydratedIds: Set<string>;
  /** Saved elapsed duration for a streamed assistant item in a turn whose usage arrives on turn/completed. */
  completedTurnAssistant: Map<string, { textId: string; durationMs: number }>;
}

const streamTimingByAccumulators = new WeakMap<
  Map<string, ItemDeltaAccumulator>,
  StreamTimingState
>();

function getStreamTiming(
  accumulators: Map<string, ItemDeltaAccumulator>,
): StreamTimingState {
  let state = streamTimingByAccumulators.get(accumulators);
  if (!state) {
    state = {
      itemStartedMs: new Map(),
      firstDeltaMs: new Map(),
      baselineHydratedIds: new Set(),
      completedTurnAssistant: new Map(),
    };
    streamTimingByAccumulators.set(accumulators, state);
  }
  return state;
}

const MIN_TPS_DURATION_MS = 50;

function attachStreamingTps(
  usage: TokenUsageSummary | undefined,
  durationMs: number | undefined,
): TokenUsageSummary | undefined {
  if (!usage) return undefined;
  if (
    durationMs === undefined ||
    !Number.isFinite(durationMs) ||
    durationMs < MIN_TPS_DURATION_MS ||
    usage.outputTokens <= 0
  ) {
    return usage;
  }
  return {
    ...usage,
    durationMs,
    outputTokensPerSecond: usage.outputTokens / (durationMs / 1000),
  };
}

/**
 * Pure reducer applying a single mare 1.0.0 `event` envelope onto a `ConversationView`
 * using exact UTF-8 byte-offset accumulators and O(1) `itemIndexById` lookups.
 */
export function applyEventToConversation(
  conv: ConversationView,
  accumulators: Map<string, ItemDeltaAccumulator>,
  event: MareEventEnvelope,
  itemIndexById?: Map<string, number>,
  options?: ApplyEventOptions,
): EventReduceResult {
  const data = asRecord(event.data) ?? {};
  const turnId = event.turn_id ?? asString(data.turn_id);
  const nowMs = options?.nowMs ?? Date.now();
  const timing = getStreamTiming(accumulators);

  switch (event.type) {
    case "turn/started": {
      return {
        conversation: {
          ...conv,
          sessionEpoch: event.session_epoch ?? conv.sessionEpoch,
          status: "running",
          activeTurnId: turnId ?? conv.activeTurnId,
          retryStatus: null,
          isLoading: false,
          stopping: false,
          interruptedByUser: false,
          failedTurn: false,
          errorMessage: null,
        },
        sessionStatus: "running",
      };
    }

    case "step/started": {
      const modelRec = asRecord(data.model);
      const contextWindow = asNumber(modelRec?.context_window);
      const modelRef = asString(modelRec?.ref);
      const nextUsage =
        contextWindow !== undefined
          ? {
              inputTokens: conv.usage?.inputTokens ?? 0,
              outputTokens: conv.usage?.outputTokens ?? 0,
              ...(conv.usage?.reasoningTokens !== undefined
                ? { reasoningTokens: conv.usage.reasoningTokens }
                : {}),
              ...(conv.usage?.contextTokens !== undefined
                ? { contextTokens: conv.usage.contextTokens }
                : {}),
              cacheReadTokens: conv.usage?.cacheReadTokens,
              cacheWriteTokens: conv.usage?.cacheWriteTokens,
              ...(conv.usage?.requests !== undefined
                ? { requests: conv.usage.requests }
                : {}),
              contextWindow,
            }
          : conv.usage;
      return {
        conversation: {
          ...conv,
          currentModelRef: modelRef ?? conv.currentModelRef,
          usage: nextUsage,
        },
      };
    }

    case "step/completed": {
      const attempt = asNumber(data.attempt);
      const maxAttempts = asNumber(data.max_attempts);
      const delayMs = asNumber(data.delay_ms);
      const isRetry =
        (attempt !== undefined && attempt > 0) ||
        (delayMs !== undefined && delayMs > 0);
      if (isRetry) {
        return {
          conversation: {
            ...conv,
            retryStatus: {
              attempt: attempt ?? 1,
              ...(maxAttempts !== undefined ? { maxAttempts } : {}),
              ...(delayMs !== undefined ? { delayMs } : {}),
            },
          },
        };
      }
      if (conv.retryStatus) {
        return {
          conversation: {
            ...conv,
            retryStatus: null,
          },
        };
      }
      return { conversation: conv };
    }

    case "item/started": {
      const itemId = asString(data.item_id);
      const item = asRecord(data.item);
      if (!itemId || !item) return { conversation: conv };
      const itemType = asString(item.type);

      if (itemType === "user_message") {
        const msg = asRecord(item.message);
        if (msg?.notification === true) {
          return { conversation: conv };
        }
        const { text, parts } = extractTextFromContent(
          msg?.content ?? item.content,
        );
        const ts = asNumber(msg?.timestamp) ?? Date.now();
        // Only treat explicit `item.entry_id` as a persisted Mare entry ID.
        const mareItemId = asString(item.entry_id);
        const userItem: UserTimelineItem = {
          kind: "user",
          id: itemId,
          ...(mareItemId ? { mareItemId } : {}),
          text,
          parts,
          createdAtMs: ts,
          turnId,
        };
        return {
          conversation: {
            ...conv,
            items: upsertTimelineItem(conv.items, userItem, itemIndexById),
          },
          lastPreview: text.slice(0, 120),
        };
      }

      if (itemType === "assistant_message") {
        if (!accumulators.has(itemId)) {
          accumulators.set(itemId, new ItemDeltaAccumulator(itemId));
        }
        if (
          !timing.baselineHydratedIds.has(itemId) &&
          !timing.itemStartedMs.has(itemId)
        ) {
          timing.itemStartedMs.set(itemId, nowMs);
        }
        return {
          conversation: conv.retryStatus ? { ...conv, retryStatus: null } : conv,
        };
      }

      if (itemType === "tool_call") {
        const toolCallId = asString(item.tool_call_id) ?? itemId;
        const name = asString(item.name) ?? "tool";
        const { argumentsText, parsedArguments } = parseArgumentsObject(item.arguments);
        if (!accumulators.has(toolCallId)) {
          accumulators.set(toolCallId, new ItemDeltaAccumulator(toolCallId));
        }
        const existingIdx = findToolItemIndex(conv.items, toolCallId, itemIndexById);
        const existingTimeline =
          existingIdx >= 0 && conv.items[existingIdx]?.kind === "tool"
            ? (conv.items[existingIdx] as ToolTimelineItem)
            : undefined;
        const existingTool = existingTimeline?.tool;
        const mareItemId =
          asString(item.entry_id) ?? existingTimeline?.mareItemId;

        const nextTool: ToolCallItem = {
          id: toolCallId,
          toolCallId,
          name,
          status: mapWireToolStatus(asString(item.status) ?? "running", false),
          argumentsText: argumentsText || existingTool?.argumentsText || "",
          parsedArguments: parsedArguments ?? existingTool?.parsedArguments,
          outputText: existingTool?.outputText ?? "",
          startedAtMs: existingTool?.startedAtMs ?? Date.now(),
          turnId,
        };
        const nextTimeline: ToolTimelineItem = {
          kind: "tool",
          id: toolCallId,
          ...(mareItemId ? { mareItemId } : {}),
          tool: nextTool,
          createdAtMs: existingTool?.startedAtMs ?? Date.now(),
          turnId,
        };
        return {
          conversation: {
            ...conv,
            ...(conv.retryStatus ? { retryStatus: null } : {}),
            items: upsertTimelineItem(conv.items, nextTimeline, itemIndexById),
          },
        };
      }

      return {
        conversation: conv.retryStatus ? { ...conv, retryStatus: null } : conv,
      };
    }

    case "item/delta": {
      const itemId = asString(data.item_id);
      const kind = asString(data.kind) as ItemDeltaPayload["kind"] | undefined;
      const delta = asString(data.delta) ?? "";
      const offset = asNumber(data.offset);
      if (!itemId || !kind || offset === undefined) {
        return { conversation: conv };
      }

      const toolCallId = asString(data.tool_call_id);
      const accKey = kind === "tool_output" ? (toolCallId ?? itemId) : itemId;
      let acc = accumulators.get(accKey);
      if (!acc) {
        acc = new ItemDeltaAccumulator(accKey);
        accumulators.set(accKey, acc);
      }

      const outcome = acc.apply({
        turn_id: turnId,
        item_id: itemId,
        kind,
        delta,
        offset,
        tool_call_id: toolCallId,
        partial: data.partial,
        event: data.event,
        truncated: typeof data.truncated === "boolean" ? data.truncated : undefined,
      });

      if (outcome.mismatch) {
        return { conversation: conv, needsRebuild: true };
      }

      if (
        (kind === "text" || kind === "reasoning" || kind === "tool_arguments") &&
        !timing.baselineHydratedIds.has(itemId) &&
        !timing.firstDeltaMs.has(itemId)
      ) {
        timing.firstDeltaMs.set(itemId, nowMs);
      }

      if (kind === "reasoning") {
        const id = `${itemId}:reasoning`;
        const idx = lookupItemIndex(conv.items, id, itemIndexById);
        const existing =
          idx >= 0 && conv.items[idx]?.kind === "reasoning"
            ? (conv.items[idx] as ReasoningTimelineItem)
            : undefined;
        const nextItem: ReasoningTimelineItem = {
          kind: "reasoning",
          id,
          ...(existing?.mareItemId ? { mareItemId: existing.mareItemId } : {}),
          text: outcome.text ?? "",
          streaming: true,
          createdAtMs: existing?.createdAtMs ?? Date.now(),
          turnId,
        };
        return {
          conversation: {
            ...conv,
            ...(conv.retryStatus ? { retryStatus: null } : {}),
            items: upsertTimelineItem(conv.items, nextItem, itemIndexById),
          },
        };
      }

      if (kind === "text") {
        const id = `${itemId}:text`;
        const idx = lookupItemIndex(conv.items, id, itemIndexById);
        const existing =
          idx >= 0 && conv.items[idx]?.kind === "assistant"
            ? (conv.items[idx] as AssistantTimelineItem)
            : undefined;
        const nextItem: AssistantTimelineItem = {
          kind: "assistant",
          id,
          ...(existing?.mareItemId ? { mareItemId: existing.mareItemId } : {}),
          text: outcome.text ?? "",
          streaming: true,
          createdAtMs: existing?.createdAtMs ?? Date.now(),
          turnId,
          modelRef: existing?.modelRef ?? conv.currentModelRef,
        };
        return {
          conversation: {
            ...conv,
            ...(conv.retryStatus ? { retryStatus: null } : {}),
            items: upsertTimelineItem(conv.items, nextItem, itemIndexById),
          },
        };
      }

      if (kind === "tool_arguments") {
        const callId = outcome.toolCallId ?? toolCallId ?? itemId;
        const existingIdx = findToolItemIndex(conv.items, callId, itemIndexById);
        const existing =
          existingIdx >= 0 && conv.items[existingIdx]?.kind === "tool"
            ? (conv.items[existingIdx] as ToolTimelineItem)
            : undefined;
        const argsText = outcome.text ?? "";
        const nextItem: ToolTimelineItem = {
          kind: "tool",
          id: callId,
          ...(existing?.mareItemId ? { mareItemId: existing.mareItemId } : {}),
          createdAtMs: existing?.createdAtMs ?? Date.now(),
          turnId,
          tool: {
            id: callId,
            toolCallId: callId,
            name: existing?.tool.name ?? "tool",
            status: existing?.tool.status ?? "pending",
            argumentsText: argsText,
            parsedArguments: existing?.tool.parsedArguments,
            outputText: existing?.tool.outputText ?? "",
            startedAtMs: existing?.tool.startedAtMs ?? Date.now(),
            turnId,
          },
        };
        return {
          conversation: {
            ...conv,
            items: upsertTimelineItem(conv.items, nextItem, itemIndexById),
          },
        };
      }

      if (kind === "tool_output") {
        const callId = outcome.toolCallId ?? toolCallId ?? itemId;
        const existingIdx = findToolItemIndex(conv.items, callId, itemIndexById);
        if (existingIdx === -1) {
          return { conversation: conv };
        }
        const existing = conv.items[existingIdx] as ToolTimelineItem;
        const nextItem: ToolTimelineItem = {
          ...existing,
          tool: {
            ...existing.tool,
            outputText: outcome.text ?? "",
          },
        };
        return {
          conversation: {
            ...conv,
            items: upsertTimelineItem(conv.items, nextItem, itemIndexById),
          },
        };
      }

      if (kind === "event" && outcome.eventApplied) {
        const subEv = asRecord(outcome.event);
        if (subEv && subEv.type === "tool_call_start") {
          const callId = asString(subEv.tool_call_id);
          const name = asString(subEv.name) ?? "tool";
          if (callId) {
            const existingIdx = findToolItemIndex(conv.items, callId, itemIndexById);
            if (existingIdx === -1) {
              const nextTool: ToolTimelineItem = {
                kind: "tool",
                id: callId,
                createdAtMs: Date.now(),
                turnId,
                tool: {
                  id: callId,
                  toolCallId: callId,
                  name,
                  status: "pending",
                  argumentsText: acc.getToolArguments(callId),
                  outputText: "",
                  startedAtMs: Date.now(),
                  turnId,
                },
              };
              return {
                conversation: {
                  ...conv,
                  items: upsertTimelineItem(conv.items, nextTool, itemIndexById),
                },
              };
            }
          }
        }
      }

      return { conversation: conv };
    }

    case "item/completed": {
      const itemId = asString(data.item_id);
      const item = asRecord(data.item);
      if (!itemId || !item) return { conversation: conv };
      const itemType = asString(item.type);

      if (itemType === "user_message") {
        const msg = asRecord(item.message);
        if (msg?.notification === true) {
          return { conversation: conv };
        }
        const { text, parts } = extractTextFromContent(
          msg?.content ?? item.content,
        );
        const ts = asNumber(msg?.timestamp) ?? Date.now();
        // Mare's persist.lua sets `item.entry_id` ONLY when durably saved to session history.
        const mareItemId = asString(item.entry_id);
        const userItem: UserTimelineItem = {
          kind: "user",
          id: itemId,
          ...(mareItemId ? { mareItemId } : {}),
          text,
          parts,
          createdAtMs: ts,
          turnId,
        };
        return {
          conversation: {
            ...conv,
            items: upsertTimelineItem(conv.items, userItem, itemIndexById),
          },
          lastPreview: text.slice(0, 120),
        };
      }

      if (itemType === "assistant_message") {
        accumulators.delete(itemId);
        const startMs = timing.baselineHydratedIds.has(itemId)
          ? undefined
          : (timing.firstDeltaMs.get(itemId) ?? timing.itemStartedMs.get(itemId));
        timing.firstDeltaMs.delete(itemId);
        timing.itemStartedMs.delete(itemId);
        timing.baselineHydratedIds.delete(itemId);
        const streamDurationMs =
          startMs !== undefined ? Math.max(0, nowMs - startMs) : undefined;

        // Mare's persist.lua sets `item.entry_id` ONLY when persisted to session history;
        // aborted/cancelled/failed streaming items emitted via `reset_id()` omit `entry_id`.
        const mareItemId = asString(item.entry_id);
        const msg = asRecord(item.message);
        const content = Array.isArray(msg?.content) ? msg.content : [];
        const providerId = asString(msg?.provider_id);
        const modelId = asString(msg?.model_id);
        const modelRef =
          providerId && modelId
            ? `${providerId}/${modelId}`
            : modelId ?? conv.currentModelRef;
        const stopReason = asString(msg?.stop_reason);
        const ts = asNumber(msg?.timestamp) ?? nowMs;
        const usage = attachStreamingTps(
          parseUsageObject(msg?.usage, conv.usage),
          streamDurationMs,
        );

        let nextItems = conv.items.slice();
        const reasoningTexts: string[] = [];
        const assistantTexts: string[] = [];
        const toolBlocks: Record<string, unknown>[] = [];

        for (const blk of content) {
          const b = asRecord(blk);
          if (!b) continue;
          const bType = asString(b.type);
          if (bType === "reasoning" || bType === "thinking") {
            const t = asString(b.text) ?? asString(b.thinking) ?? "";
            if (t) reasoningTexts.push(t);
          } else if (bType === "text") {
            const t = asString(b.text) ?? "";
            if (t) assistantTexts.push(t);
          } else if (bType === "tool_call") {
            toolBlocks.push(b);
          }
        }

        const reasoningId = `${itemId}:reasoning`;
        const reasoningJoined = reasoningTexts.join("\n");
        const rIdx = lookupItemIndex(nextItems, reasoningId, itemIndexById);
        const existingReasoning =
          rIdx >= 0 && nextItems[rIdx]?.kind === "reasoning"
            ? (nextItems[rIdx] as ReasoningTimelineItem)
            : undefined;
        if (reasoningJoined.length > 0 || existingReasoning) {
          const createdAtMs = existingReasoning?.createdAtMs ?? ts;
          nextItems = upsertTimelineItem(
            nextItems,
            {
              kind: "reasoning",
              id: reasoningId,
              ...(mareItemId ? { mareItemId } : {}),
              text: reasoningJoined || existingReasoning?.text || "",
              streaming: false,
              durationMs: Math.max(0, ts - createdAtMs),
              createdAtMs,
              turnId,
            },
            itemIndexById,
          );
        }

        const textId = `${itemId}:text`;
        const textJoined = assistantTexts.join("\n");
        const aIdx = lookupItemIndex(nextItems, textId, itemIndexById);
        const existingAssistant =
          aIdx >= 0 && nextItems[aIdx]?.kind === "assistant"
            ? (nextItems[aIdx] as AssistantTimelineItem)
            : undefined;
        if (textJoined.length > 0 || existingAssistant) {
          if (
            turnId &&
            streamDurationMs !== undefined &&
            streamDurationMs >= MIN_TPS_DURATION_MS &&
            usage?.outputTokensPerSecond === undefined
          ) {
            timing.completedTurnAssistant.set(turnId, {
              textId,
              durationMs: streamDurationMs,
            });
          }
          nextItems = upsertTimelineItem(
            nextItems,
            {
              kind: "assistant",
              id: textId,
              ...(mareItemId ? { mareItemId } : {}),
              text: textJoined || existingAssistant?.text || "",
              streaming: false,
              createdAtMs: existingAssistant?.createdAtMs ?? ts,
              turnId,
              modelRef,
              stopReason,
              ...(stopReason === "length" ? { outputTruncated: true } : {}),
              usage,
            },
            itemIndexById,
          );
        }

        for (const tb of toolBlocks) {
          const callId = asString(tb.id) ?? asString(tb.tool_call_id);
          if (!callId) continue;
          const name = asString(tb.name) ?? "tool";
          const { argumentsText, parsedArguments } = parseArgumentsObject(tb.arguments);
          const existingIdx = findToolItemIndex(nextItems, callId, itemIndexById);
          const existingTool =
            existingIdx >= 0 && nextItems[existingIdx]?.kind === "tool"
              ? (nextItems[existingIdx] as ToolTimelineItem)
              : undefined;
          nextItems = upsertTimelineItem(
            nextItems,
            {
              kind: "tool",
              id: callId,
              ...(mareItemId ? { mareItemId } : {}),
              createdAtMs: existingTool?.createdAtMs ?? ts,
              turnId,
              tool: {
                id: callId,
                toolCallId: callId,
                name,
                status: existingTool?.tool.status ?? "pending",
                argumentsText: argumentsText || existingTool?.tool.argumentsText || "",
                parsedArguments: parsedArguments ?? existingTool?.tool.parsedArguments,
                outputText: existingTool?.tool.outputText ?? "",
                startedAtMs: existingTool?.tool.startedAtMs ?? ts,
                turnId,
              },
            },
            itemIndexById,
          );
        }

        return {
          conversation: {
            ...conv,
            items: nextItems,
            usage: usage ?? conv.usage,
          },
          lastPreview: textJoined ? textJoined.slice(0, 120) : undefined,
        };
      }

      if (itemType === "tool_call") {
        const toolCallId = asString(item.tool_call_id) ?? itemId;
        accumulators.delete(toolCallId);
        accumulators.delete(itemId);

        const name = asString(item.name) ?? "tool";
        const { argumentsText, parsedArguments } = parseArgumentsObject(item.arguments);
        const msg = asRecord(item.message);
        const resultMeta = asRecord(item.result);
        const isError =
          msg?.is_error === true || resultMeta?.is_error === true;
        const status = mapWireToolStatus(
          asString(item.status) ?? asString(data.status),
          isError,
        );
        const { text: msgOutput } = extractTextFromContent(msg?.content);
        const details = extractToolDetails(name, parsedArguments, msg?.details);

        const existingIdx = findToolItemIndex(conv.items, toolCallId, itemIndexById);
        const existingTimeline =
          existingIdx >= 0 && conv.items[existingIdx]?.kind === "tool"
            ? (conv.items[existingIdx] as ToolTimelineItem)
            : undefined;
        const existingTool = existingTimeline?.tool;
        const mareItemId =
          asString(item.entry_id) ??
          asString(item.result_entry_id) ??
          existingTimeline?.mareItemId;

        const completedAtMs = asNumber(msg?.timestamp) ?? Date.now();
        const nextTimeline: ToolTimelineItem = {
          kind: "tool",
          id: toolCallId,
          ...(mareItemId ? { mareItemId } : {}),
          createdAtMs: existingTimeline?.createdAtMs ?? completedAtMs,
          turnId,
          tool: {
            id: toolCallId,
            toolCallId,
            name,
            status,
            argumentsText: argumentsText || existingTool?.argumentsText || "",
            parsedArguments: parsedArguments ?? existingTool?.parsedArguments,
            outputText: msgOutput || existingTool?.outputText || "",
            isError,
            details,
            startedAtMs: existingTool?.startedAtMs ?? completedAtMs,
            completedAtMs,
            turnId,
          },
        };

        return {
          conversation: {
            ...conv,
            items: upsertTimelineItem(conv.items, nextTimeline, itemIndexById),
          },
          shouldRefreshChanges: isFileMutatingTool(name),
        };
      }

      return { conversation: conv };
    }

    case "turn/completed": {
      const wireStatus = asString(data.status);
      const errRec = asRecord(data.error);
      const errMessage = asString(errRec?.message) ?? null;
      const stopReason = asString(data.stop_reason);
      const outputTruncated =
        data.output_truncated === true ||
        data.truncated === true ||
        stopReason === "length";
      const nextStatus: SessionStatus =
        wireStatus === "failed" ? "error" : "idle";
      const rawTurnUsage = parseUsageObject(data.usage, conv.usage);
      const pendingTurnTiming = turnId
        ? timing.completedTurnAssistant.get(turnId)
        : undefined;
      if (turnId) {
        timing.completedTurnAssistant.delete(turnId);
      }
      const usage = attachStreamingTps(
        rawTurnUsage,
        pendingTurnTiming?.durationMs,
      );

      let lastAssistantIdxForTurn = -1;
      for (let i = conv.items.length - 1; i >= 0; i--) {
        const candidate = conv.items[i];
        if (
          candidate?.kind === "assistant" &&
          (!turnId || !candidate.turnId || candidate.turnId === turnId)
        ) {
          lastAssistantIdxForTurn = i;
          break;
        }
      }

      const settledItems = conv.items.map((item, idx) => {
        if (item.kind === "assistant") {
          const shouldAttachTurnUsage =
            pendingTurnTiming !== undefined &&
            item.id === pendingTurnTiming.textId &&
            usage !== undefined &&
            item.usage?.outputTokensPerSecond === undefined;
          const isFinalTurnAssistant = idx === lastAssistantIdxForTurn;
          const shouldAttachStopMeta =
            isFinalTurnAssistant &&
            ((outputTruncated && !item.outputTruncated) ||
              (stopReason !== undefined && item.stopReason !== stopReason));
          if (item.streaming || shouldAttachTurnUsage || shouldAttachStopMeta) {
            return {
              ...item,
              streaming: false,
              ...(shouldAttachTurnUsage ? { usage } : {}),
              ...(isFinalTurnAssistant && stopReason ? { stopReason } : {}),
              ...(isFinalTurnAssistant && outputTruncated
                ? { outputTruncated: true }
                : {}),
            };
          }
        }
        if (item.kind === "reasoning" && item.streaming) {
          return { ...item, streaming: false };
        }
        return item;
      });

      const finalItems: TimelineItem[] =
        wireStatus === "failed" && errMessage
          ? upsertTimelineItem(
              settledItems,
              {
                kind: "system",
                id: `turn-error-${turnId ?? Date.now()}`,
                level: "error",
                title: "Turn failed",
                text: errMessage,
                createdAtMs: Date.now(),
                turnId,
              },
              itemIndexById,
            )
          : settledItems;

      const textPreview = asString(data.text);

      return {
        conversation: {
          ...conv,
          status: nextStatus,
          activeTurnId: undefined,
          items: finalItems,
          usage: usage ?? conv.usage,
          retryStatus: null,
          isLoading: false,
          stopping: false,
          compacting: false,
          lastTurnTruncated: outputTruncated,
          interruptedByUser: wireStatus === "cancelled",
          failedTurn: wireStatus === "failed",
          errorMessage: wireStatus === "failed" ? errMessage : null,
        },
        sessionStatus: nextStatus,
        shouldRefreshChanges: true,
        shouldRefreshUsage: true,
        lastPreview: textPreview ? textPreview.slice(0, 120) : undefined,
      };
    }

    case "turn/cancelled":
    case "turn/failed": {
      const errRec = asRecord(data.error);
      const errMessage = asString(errRec?.message) ?? null;
      const nextStatus: SessionStatus =
        event.type === "turn/failed" ? "error" : "idle";
      return {
        conversation: {
          ...conv,
          status: nextStatus,
          activeTurnId: undefined,
          retryStatus: null,
          isLoading: false,
          stopping: false,
          compacting: false,
          lastTurnTruncated: false,
          interruptedByUser: event.type === "turn/cancelled",
          failedTurn: event.type === "turn/failed",
          errorMessage: event.type === "turn/failed" ? errMessage : null,
        },
        sessionStatus: nextStatus,
      };
    }

    case "status/changed": {
      const nextStatus = mapWireStateToSessionStatus(asString(data.state));
      const modelRef = asString(data.model);
      // When a side conversation (`/btw`) is open and focused while no main turn is
      // active, Mare's `conversations.lua` intercepts `agent.get` and reports the side
      // turn's busy state on `status/changed`. Never show a ghost spinner on the main thread!
      const sideBusyWithoutMainTurn =
        nextStatus === "running" &&
        !conv.activeTurnId &&
        Boolean(
          conv.sideConversation &&
            (conv.sideConversation.selected !== false ||
              conv.sideConversation.status === "streaming"),
        );
      if (sideBusyWithoutMainTurn) {
        return {
          conversation: {
            ...conv,
            currentModelRef: modelRef ?? conv.currentModelRef,
          },
        };
      }
      return {
        conversation: {
          ...conv,
          status: nextStatus,
          currentModelRef: modelRef ?? conv.currentModelRef,
        },
        sessionStatus: nextStatus,
      };
    }

    case "approval/requested": {
      const toolCallId = asString(data.tool_call_id);
      let nextItems = conv.items;
      if (toolCallId) {
        const idx = findToolItemIndex(conv.items, toolCallId, itemIndexById);
        if (idx >= 0 && conv.items[idx]?.kind === "tool") {
          const existing = conv.items[idx] as ToolTimelineItem;
          nextItems = upsertTimelineItem(
            conv.items,
            {
              ...existing,
              tool: {
                ...existing.tool,
                status: "awaiting_approval",
              },
            },
            itemIndexById,
          );
        }
      }
      return {
        conversation: {
          ...conv,
          status: "awaiting_approval",
          items: nextItems,
        },
        sessionStatus: "awaiting_approval",
      };
    }

    case "approval/resolved": {
      const toolCallId = asString(data.tool_call_id);
      const resRec = asRecord(data.result);
      const decision = asString(resRec?.decision);
      let nextItems = conv.items;
      if (toolCallId) {
        const idx = findToolItemIndex(conv.items, toolCallId, itemIndexById);
        if (idx >= 0 && conv.items[idx]?.kind === "tool") {
          const existing = conv.items[idx] as ToolTimelineItem;
          const nextToolStatus: ToolCallStatus =
            decision === "deny"
              ? "denied"
              : decision === "abort"
                ? "cancelled"
                : "running";
          nextItems = upsertTimelineItem(
            conv.items,
            {
              ...existing,
              tool: {
                ...existing.tool,
                status: nextToolStatus,
              },
            },
            itemIndexById,
          );
        }
      }
      const hasOtherAwaitingTool = nextItems.some(
        (item) =>
          item.kind === "tool" &&
          item.tool.status === "awaiting_approval" &&
          (!turnId || !item.turnId || item.turnId === turnId),
      );
      const hasOtherPendingApprovals =
        hasOtherAwaitingTool || (options?.remainingPendingApprovals ?? 0) > 0;
      const nextStatus: SessionStatus =
        conv.status === "awaiting_approval" && !hasOtherPendingApprovals
          ? "running"
          : conv.status;
      return {
        conversation: {
          ...conv,
          status: nextStatus,
          items: nextItems,
        },
        sessionStatus: nextStatus,
      };
    }

    case "queue/changed": {
      const rawItems = Array.isArray(data.items) ? data.items : [];
      const queuedInputs = rawItems
        .map((it) => mapQueuedItem(it))
        .filter((it): it is QueuedInputItem => it !== null);
      return {
        conversation: {
          ...conv,
          queuedInputs,
        },
      };
    }

    case "usage/changed": {
      const usage = parseUsageObject(data, conv.usage);
      if (!usage) return { conversation: conv };
      return {
        conversation: {
          ...conv,
          usage,
        },
      };
    }

    case "model/changed": {
      const ref = asString(data.ref);
      return {
        conversation: {
          ...conv,
          currentModelRef: ref ?? conv.currentModelRef,
        },
        shouldRefreshModels: true,
      };
    }

    case "llm/model-changed": {
      const modelRec = asRecord(data.model);
      const ref = asString(modelRec?.ref);
      const effort = (asString(data.effort) ??
        asString(modelRec?.default_effort)) as EffortLevel | undefined;
      const contextWindow = asNumber(modelRec?.context_window);
      const nextUsage =
        contextWindow !== undefined
          ? {
              inputTokens: conv.usage?.inputTokens ?? 0,
              outputTokens: conv.usage?.outputTokens ?? 0,
              ...(conv.usage?.reasoningTokens !== undefined
                ? { reasoningTokens: conv.usage.reasoningTokens }
                : {}),
              ...(conv.usage?.contextTokens !== undefined
                ? { contextTokens: conv.usage.contextTokens }
                : {}),
              cacheReadTokens: conv.usage?.cacheReadTokens,
              cacheWriteTokens: conv.usage?.cacheWriteTokens,
              ...(conv.usage?.requests !== undefined
                ? { requests: conv.usage.requests }
                : {}),
              contextWindow,
            }
          : conv.usage;
      return {
        conversation: {
          ...conv,
          currentModelRef: ref ?? conv.currentModelRef,
          currentEffort: effort ?? conv.currentEffort,
          usage: nextUsage,
        },
        shouldRefreshModels: true,
      };
    }

    case "llm/params-changed": {
      const param = asString(data.param);
      const modelRec = asRecord(data.model);
      const contextWindow = asNumber(modelRec?.context_window);
      const nextEffort =
        param === "effort" && typeof data.value === "string"
          ? (data.value as EffortLevel)
          : conv.currentEffort;
      const nextUsage =
        contextWindow !== undefined
          ? {
              inputTokens: conv.usage?.inputTokens ?? 0,
              outputTokens: conv.usage?.outputTokens ?? 0,
              ...(conv.usage?.reasoningTokens !== undefined
                ? { reasoningTokens: conv.usage.reasoningTokens }
                : {}),
              ...(conv.usage?.contextTokens !== undefined
                ? { contextTokens: conv.usage.contextTokens }
                : {}),
              cacheReadTokens: conv.usage?.cacheReadTokens,
              cacheWriteTokens: conv.usage?.cacheWriteTokens,
              ...(conv.usage?.requests !== undefined
                ? { requests: conv.usage.requests }
                : {}),
              contextWindow,
            }
          : conv.usage;
      return {
        conversation: {
          ...conv,
          currentEffort: nextEffort,
          usage: nextUsage,
        },
        shouldRefreshModels: true,
      };
    }

    case "permissions/changed":
    case "permission/changed":
    case "approval/changed": {
      return {
        conversation: conv,
        shouldRefreshPermissions: true,
      };
    }

    case "option/changed": {
      return {
        conversation: conv,
        shouldRefreshModels: true,
        shouldRefreshPermissions: true,
      };
    }

    case "compact/started": {
      return {
        conversation: {
          ...conv,
          compacting: true,
        },
      };
    }

    case "compact/completed": {
      if (data.changed !== true) {
        return {
          conversation: {
            ...conv,
            compacting: false,
          },
          shouldRefreshUsage: true,
        };
      }
      const tokensBefore = asNumber(data.tokens_before);
      const tokensAfter = asNumber(data.tokens_after);
      const tokenSummary =
        tokensBefore !== undefined && tokensAfter !== undefined
          ? ` (${Math.round(tokensBefore).toLocaleString()} → ${Math.round(tokensAfter).toLocaleString()} tokens)`
          : "";
      const sysItem: SystemTimelineItem = {
        kind: "system",
        id: `compact-${asString(data.compact_id) ?? event.seq}`,
        level: "compaction",
        title: "Context compacted",
        text: `Earlier messages were summarized to free context window${tokenSummary}.`,
        createdAtMs: Date.now(),
        turnId,
      };
      return {
        conversation: {
          ...conv,
          compacting: false,
          items: upsertTimelineItem(conv.items, sysItem, itemIndexById),
        },
        shouldRefreshUsage: true,
      };
    }

    case "session/navigated": {
      return {
        conversation: conv,
        needsRebuild: true,
        shouldRefreshChanges: true,
      };
    }

    case "session/named":
    case "mare-gui-auto-title/session-named": {
      const targetSid = asString(data.session_id);
      if (targetSid && targetSid !== conv.sessionId) {
        return { conversation: conv };
      }
      const nextName = asString(data.name)?.trim();
      if (!nextName) return { conversation: conv };
      return {
        conversation: {
          ...conv,
          title: nextName,
        },
        sessionName: nextName,
      };
    }

    case "session/new":
    case "session/closed":
    case "session/deleted": {
      return {
        conversation: conv,
        shouldRefreshSessions: true,
      };
    }

    case "commands/changed": {
      return {
        conversation: conv,
        shouldRefreshCommands: true,
      };
    }

    case "conversation/opened": {
      const id = asString(data.id);
      const targetSid = asString(data.session_id) ?? conv.sessionId;
      if (!id || targetSid !== conv.sessionId) {
        return { conversation: conv };
      }
      const model = asString(data.model);
      const existingPendingTurns =
        conv.sideConversation &&
        (conv.sideConversation.id === id || conv.sideConversation.id === "")
          ? conv.sideConversation.turns
          : [];
      const sideConversation: SideConversationState = {
        id,
        sessionId: targetSid,
        ...(model ? { model } : {}),
        selected: true,
        turns: existingPendingTurns,
        status: existingPendingTurns.some((t) => t.status === "streaming")
          ? "streaming"
          : existingPendingTurns.length > 0
            ? "settled"
            : "open",
      };
      return {
        conversation: {
          ...conv,
          sideConversation,
        },
      };
    }

    case "conversation/stream": {
      const id = asString(data.id);
      const targetSid = asString(data.session_id) ?? conv.sessionId;
      if (targetSid !== conv.sessionId) {
        return { conversation: conv };
      }
      const ev = asRecord(data.event);
      const evType = asString(ev?.type);
      const turnId = asString(data.turn_id) ?? "";

      const prev: SideConversationState =
        conv.sideConversation &&
        (!id ||
          conv.sideConversation.id === id ||
          conv.sideConversation.id === "")
          ? {
              ...conv.sideConversation,
              id: id ?? conv.sideConversation.id,
            }
          : {
              id: id ?? "side",
              sessionId: targetSid,
              selected: true,
              turns: [],
              status: "streaming",
            };

      const nextTurns = prev.turns.map((t) => ({ ...t }));
      let idx = turnId
        ? nextTurns.findIndex((t) => t.turnId === turnId)
        : -1;
      if (idx < 0) {
        // Adopt the oldest optimistic pending turn (`turnId === ""`) if present.
        idx = nextTurns.findIndex(
          (t) => t.turnId === "" && t.status === "streaming",
        );
      }
      if (idx < 0 && !turnId && nextTurns.length > 0) {
        const lastIdx = nextTurns.length - 1;
        if (nextTurns[lastIdx]?.status === "streaming") {
          idx = lastIdx;
        }
      }
      if (idx < 0) {
        nextTurns.push({
          turnId,
          prompt: "",
          reasoning: "",
          answer: "",
          status: "streaming",
        });
        idx = nextTurns.length - 1;
      }

      const currentTurn = nextTurns[idx]!;
      const updatedTurn: SideConversationTurn = {
        ...currentTurn,
        turnId: turnId || currentTurn.turnId,
        status: "streaming",
        error: undefined,
      };

      if (evType === "reasoning_delta") {
        const delta = asString(ev?.delta) ?? "";
        updatedTurn.reasoning = `${updatedTurn.reasoning}${delta}`;
      } else if (evType === "text_delta") {
        const delta = asString(ev?.delta) ?? "";
        updatedTurn.answer = `${updatedTurn.answer}${delta}`;
        updatedTurn.activeToolName = undefined;
      } else if (evType === "tool_start") {
        const callRec = asRecord(ev?.call);
        updatedTurn.activeToolName =
          asString(callRec?.name) ??
          asString(ev?.name) ??
          asString(ev?.tool) ??
          asString(ev?.tool_name) ??
          "tool";
      } else if (evType === "tool_result") {
        updatedTurn.activeToolName = undefined;
      }

      nextTurns[idx] = updatedTurn;
      return {
        conversation: {
          ...conv,
          sideConversation: {
            ...prev,
            turns: nextTurns,
            status: "streaming",
          },
        },
      };
    }

    case "conversation/settled": {
      const id = asString(data.id) ?? conv.sideConversation?.id ?? "side";
      const targetSid = asString(data.session_id) ?? conv.sessionId;
      if (targetSid !== conv.sessionId) {
        return { conversation: conv };
      }
      const turnId = asString(data.turn_id) ?? "";
      const prompt = asString(data.prompt);
      const wireText = asString(data.text);
      const msgRec = asRecord(data.message);
      const msgContent = Array.isArray(msgRec?.content)
        ? (msgRec.content as unknown[])
        : [];
      const extractedTextParts: string[] = [];
      const extractedReasoningParts: string[] = [];
      for (const block of msgContent) {
        const rec = asRecord(block);
        if (!rec) continue;
        const bType = asString(rec.type);
        const bText = asString(rec.text);
        if (!bText) continue;
        if (bType === "text") {
          extractedTextParts.push(bText);
        } else if (bType === "reasoning" || bType === "thinking") {
          extractedReasoningParts.push(bText);
        }
      }
      const errRaw = data.error;
      const errMsg =
        typeof errRaw === "string"
          ? errRaw.trim() || undefined
          : asString(asRecord(errRaw)?.message)?.trim() || undefined;

      const prev: SideConversationState =
        conv.sideConversation &&
        (!id ||
          conv.sideConversation.id === id ||
          conv.sideConversation.id === "")
          ? {
              ...conv.sideConversation,
              id: id || conv.sideConversation.id,
            }
          : {
              id,
              sessionId: targetSid,
              selected: true,
              turns: [],
              status: "settled",
            };

      const nextTurns = prev.turns.map((t) => ({ ...t }));
      let idx = turnId
        ? nextTurns.findIndex((t) => t.turnId === turnId)
        : -1;
      if (idx < 0) {
        idx = nextTurns.findIndex(
          (t) => t.turnId === "" && t.status === "streaming",
        );
      }
      if (idx < 0) {
        idx = nextTurns.findIndex((t) => t.status === "streaming");
      }

      const existingTurn = idx >= 0 ? nextTurns[idx] : undefined;
      const finalAnswer =
        (wireText !== undefined && wireText.length > 0 ? wireText : undefined) ??
        (existingTurn && existingTurn.answer.length > 0
          ? existingTurn.answer
          : undefined) ??
        (extractedTextParts.length > 0
          ? extractedTextParts.join("\n")
          : wireText ?? "");
      const finalReasoning =
        existingTurn && existingTurn.reasoning.length > 0
          ? existingTurn.reasoning
          : extractedReasoningParts.join("\n");

      const settledTurn: SideConversationTurn = {
        turnId: turnId || existingTurn?.turnId || `side-turn-${event.seq}`,
        prompt: prompt ?? existingTurn?.prompt ?? "",
        reasoning: finalReasoning,
        answer: finalAnswer,
        activeToolName: undefined,
        status: errMsg ? "error" : "settled",
        ...(errMsg ? { error: errMsg } : {}),
      };

      if (idx >= 0) {
        nextTurns[idx] = settledTurn;
      } else {
        nextTurns.push(settledTurn);
      }

      const anyStreaming = nextTurns.some((t) => t.status === "streaming");
      return {
        conversation: {
          ...conv,
          sideConversation: {
            ...prev,
            turns: nextTurns,
            status: anyStreaming ? "streaming" : errMsg ? "error" : "settled",
          },
        },
      };
    }

    case "conversation/changed": {
      const id = asString(data.id);
      const targetSid = asString(data.session_id) ?? conv.sessionId;
      if (targetSid !== conv.sessionId || !conv.sideConversation) {
        return { conversation: conv };
      }
      if (id && conv.sideConversation.id && conv.sideConversation.id !== id) {
        return { conversation: conv };
      }
      if (typeof data.selected === "boolean") {
        return {
          conversation: {
            ...conv,
            sideConversation: {
              ...conv.sideConversation,
              selected: data.selected,
            },
          },
        };
      }
      return { conversation: conv };
    }

    case "conversation/closed": {
      const id = asString(data.id);
      const targetSid = asString(data.session_id) ?? conv.sessionId;
      if (targetSid !== conv.sessionId || !conv.sideConversation) {
        return { conversation: conv };
      }
      if (id && conv.sideConversation.id && conv.sideConversation.id !== id) {
        return { conversation: conv };
      }
      return {
        conversation: {
          ...conv,
          sideConversation: null,
        },
      };
    }

    case "tasks/changed": {
      const tasksContainer = asRecord(data.tasks);
      if (Array.isArray(tasksContainer?.data)) {
        const nextSubs: SubagentSummary[] = [];
        for (const item of tasksContainer.data) {
          const mapped = mapWireSubagentRecord(item);
          if (mapped) nextSubs.push(mapped);
        }
        return {
          conversation: {
            ...conv,
            subagents: nextSubs,
          },
        };
      }
      const single = mapWireSubagentRecord(data.task);
      if (!single) return { conversation: conv };
      return {
        conversation: {
          ...conv,
          subagents: upsertSubagentSummary(conv.subagents, single),
        },
      };
    }

    case "tasks/progress": {
      const taskId = asString(data.task_id);
      if (!taskId) return { conversation: conv };
      const existing = conv.subagents?.find((s) => s.subagentId === taskId);
      if (!existing) return { conversation: conv };
      return {
        conversation: {
          ...conv,
          subagents: upsertSubagentSummary(conv.subagents, {
            subagentId: taskId,
            ...(asString(data.last_action)
              ? { lastAction: asString(data.last_action) }
              : {}),
            ...(asString(data.phase) ? { phase: asString(data.phase) } : {}),
            ...(asNumber(data.tool_count) !== undefined
              ? { toolCount: asNumber(data.tool_count) }
              : {}),
            ...(asNumber(data.tokens) !== undefined
              ? { tokens: asNumber(data.tokens) }
              : {}),
          }),
        },
      };
    }

    case "subagent/started": {
      const subagentId = asString(data.subagent_id);
      if (!subagentId) return { conversation: conv };
      return {
        conversation: {
          ...conv,
          subagents: upsertSubagentSummary(conv.subagents, {
            subagentId,
            ...(asString(data.name) ? { name: asString(data.name) } : {}),
            ...(asString(data.label) ? { label: asString(data.label) } : {}),
            ...(asString(data.type) ? { type: asString(data.type) } : {}),
            ...(asString(data.task) ? { task: asString(data.task) } : {}),
            status: "running",
            startedAtMs: Date.now(),
            endedAtMs: undefined,
            errorMessage: undefined,
          }),
        },
      };
    }

    case "subagent/progress": {
      const subagentId = asString(data.subagent_id);
      if (!subagentId) return { conversation: conv };
      const progress = asRecord(data.progress);
      return {
        conversation: {
          ...conv,
          subagents: upsertSubagentSummary(conv.subagents, {
            subagentId,
            status: "running",
            ...(asString(progress?.last_action)
              ? { lastAction: asString(progress?.last_action) }
              : {}),
            ...(asString(progress?.phase) ?? asString(progress?.state)
              ? { phase: asString(progress?.phase) ?? asString(progress?.state) }
              : {}),
            ...(asNumber(progress?.tool_count) !== undefined
              ? { toolCount: asNumber(progress?.tool_count) }
              : {}),
            ...(asNumber(progress?.tokens) !== undefined
              ? { tokens: asNumber(progress?.tokens) }
              : {}),
          }),
        },
      };
    }

    case "subagent/completed": {
      const subagentId = asString(data.subagent_id);
      if (!subagentId) return { conversation: conv };
      const errRec = asRecord(data.error);
      const errMsg = asString(errRec?.message);
      const stopReason = asString(data.stop_reason);
      const outputTruncated =
        data.output_truncated === true || stopReason === "length";
      return {
        conversation: {
          ...conv,
          subagents: upsertSubagentSummary(conv.subagents, {
            subagentId,
            ...(asString(data.name) ? { name: asString(data.name) } : {}),
            ...(asString(data.label) ? { label: asString(data.label) } : {}),
            status: normalizeSubagentStatus(data.status),
            endedAtMs: Date.now(),
            ...(stopReason ? { stopReason } : {}),
            ...(outputTruncated ? { outputTruncated: true } : {}),
            ...(errMsg ? { errorMessage: errMsg } : {}),
            ...(asString(data.text)
              ? { textPreview: asString(data.text)!.slice(0, 240) }
              : {}),
          }),
        },
      };
    }

    default:
      return { conversation: conv };
  }
}

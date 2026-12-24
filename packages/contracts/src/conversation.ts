/**
 * Conversation timeline, streaming items, inline diffs, models, and permission modes.
 */

import type { SessionEpoch, SessionStatus } from "./session.js";

export interface ContentPart {
  type: "text" | "image" | "file" | "audio" | "video";
  text?: string;
  data?: string;
  mime?: string;
  path?: string;
  name?: string;
  duration_secs?: number;
  transcription?: string;
}

export interface InlineDiffData {
  /** File path affected by the edit/write tool. */
  path: string;
  /** v2 unified diff patch string when provided by mare tool details. */
  patch?: string;
  /** Legacy before/after text fallback when unified patch is absent. */
  oldText?: string;
  newText?: string;
  additions?: number;
  deletions?: number;
  truncated?: boolean;
}

export type ToolCallStatus =
  | "pending"
  | "running"
  | "awaiting_approval"
  | "completed"
  | "error"
  | "denied"
  | "cancelled";

export interface ToolCallDetails {
  /** Structured inline diff extracted from completed tool `item.message.details`. */
  diff?: InlineDiffData;
  /** Multiple diffs if a multi-file patch tool returned several file diffs. */
  diffs?: InlineDiffData[];
  path?: string;
  command?: string;
  exitCode?: number;
  truncated?: boolean;
  raw?: Record<string, unknown>;
}

export interface ToolCallItem {
  id: string;
  toolCallId: string;
  name: string;
  status: ToolCallStatus;
  argumentsText: string;
  parsedArguments?: Record<string, unknown>;
  outputText: string;
  isError?: boolean;
  details?: ToolCallDetails;
  startedAtMs?: number;
  completedAtMs?: number;
  turnId?: string;
}

export interface TokenUsageSummary {
  inputTokens: number;
  outputTokens: number;
  /** Optional reasoning token count (`usage.reasoning`); explicit `0` is distinct from `undefined`. */
  reasoningTokens?: number;
  /** Current prompt/context footprint in tokens (`usage.get` -> `context_tokens`). */
  contextTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  contextWindow?: number;
  /** Cumulative LLM request count in this session. */
  requests?: number;
  /** Live streaming or historical elapsed duration in ms. */
  durationMs?: number;
  /** Effective output throughput in tokens/sec (`outputTokens / (durationMs / 1000)`). */
  outputTokensPerSecond?: number;
}

export type ConversationUsage = TokenUsageSummary;
export type MessageUsage = TokenUsageSummary;

export interface TurnRetryStatus {
  attempt: number;
  maxAttempts?: number;
  delayMs?: number;
}

export type SlashCommandSource =
  | "built-in"
  | "skill"
  | "plugin"
  | "user"
  | "project";

export interface SlashCommandInfo {
  name: string;
  description?: string;
  args?: string;
  autoExecute?: boolean;
  localOnly?: boolean;
  availability?: string | string[];
  source?: SlashCommandSource;
}

export interface SideConversationTurn {
  turnId: string;
  prompt: string;
  reasoning: string;
  answer: string;
  activeToolName?: string;
  status: "streaming" | "settled" | "error";
  error?: string;
}

export interface SideConversationState {
  id: string;
  sessionId: string;
  model?: string;
  selected: boolean;
  turns: SideConversationTurn[];
  status: "open" | "streaming" | "settled" | "error";
}

export interface ActiveUiOverlay {
  id?: string;
  sessionId?: string;
  title: string;
  node: unknown;
  context?: unknown;
}

export interface UserTimelineItem {
  kind: "user";
  id: string;
  /**
   * Real Mare projected `entry_id` / `item_id` for protocol operations such as
   * `session.fork { before_item_id }`, distinct from synthetic UI row IDs.
   */
  mareItemId?: string;
  text: string;
  parts?: ContentPart[];
  createdAtMs: number;
  turnId?: string;
}

export interface AssistantTimelineItem {
  kind: "assistant";
  id: string;
  /**
   * Real Mare projected `entry_id` / `item_id` (shared across split text blocks
   * whose UI row IDs have the form `${entryId}:text:${blockSeq}`).
   */
  mareItemId?: string;
  text: string;
  streaming: boolean;
  createdAtMs: number;
  turnId?: string;
  modelRef?: string;
  stopReason?: string;
  /** True when the final model response stopped at the output token limit (`output_truncated` / `stop_reason === "length"`). */
  outputTruncated?: boolean;
  usage?: TokenUsageSummary;
}

export interface ReasoningTimelineItem {
  kind: "reasoning";
  id: string;
  /** Real Mare projected `entry_id` / `item_id` when backed by a session entry. */
  mareItemId?: string;
  text: string;
  streaming: boolean;
  durationMs?: number;
  createdAtMs: number;
  turnId?: string;
}

export interface ToolTimelineItem {
  kind: "tool";
  id: string;
  /** Real Mare projected `entry_id` / `item_id` when backed by a session entry. */
  mareItemId?: string;
  tool: ToolCallItem;
  createdAtMs: number;
  turnId?: string;
}

export interface SystemTimelineItem {
  kind: "system";
  id: string;
  /** Real Mare projected `entry_id` / `item_id` when backed by a session entry. */
  mareItemId?: string;
  level: "info" | "warning" | "error" | "compaction";
  title?: string;
  text: string;
  createdAtMs: number;
  turnId?: string;
}

export type TimelineItem =
  | UserTimelineItem
  | AssistantTimelineItem
  | ReasoningTimelineItem
  | ToolTimelineItem
  | SystemTimelineItem;

export type QueuedInputLane = "follow_up" | "steer";

export interface QueuedImageRef {
  mime: string;
  path?: string;
  size?: number;
  data?: string;
}

export interface QueuedInputItem {
  inputId: string;
  lane: QueuedInputLane;
  text: string;
  images: QueuedImageRef[];
  createdAtMs?: number;
}

export type EffortLevel =
  | "off"
  | "minimal"
  | "low"
  | "medium"
  | "high"
  | "xhigh"
  | "max"
  | "ultra"
  | "persistent";

export interface ModelInfo {
  ref: string;
  modelId: string;
  provider: string;
  name: string;
  reasoning: boolean;
  images: boolean;
  available: boolean;
  ready: boolean;
  efforts: EffortLevel[];
  defaultEffort?: EffortLevel;
  contextWindow?: number;
  contextWindowMeasured?: boolean;
  maxOutput?: number;
  unavailableReason?: string;
  readyReason?: string;
}

export type SubagentStatus =
  | "running"
  | "completed"
  | "failed"
  | "cancelled"
  | "interrupted";

export interface SubagentSummary {
  subagentId: string;
  name?: string;
  label?: string;
  type?: string;
  task?: string;
  status: SubagentStatus;
  startedAtMs?: number;
  endedAtMs?: number;
  lastAction?: string;
  phase?: string;
  toolCount?: number;
  tokens?: number;
  outputTruncated?: boolean;
  stopReason?: string;
  errorMessage?: string;
  textPreview?: string;
}

export interface SubagentTranscriptEntry {
  id: string;
  role: "user" | "assistant" | "tool" | "system";
  text: string;
  toolName?: string;
  isError?: boolean;
  timestampMs?: number;
}

export interface SubagentTranscriptSnapshot {
  subagentId: string;
  status: SubagentStatus;
  live: boolean;
  hasSessionFile: boolean;
  entries: SubagentTranscriptEntry[];
  errorMessage?: string;
}

export interface SubagentActions {
  listSubagents(sessionId: string): Promise<SubagentSummary[]>;
  getTranscript(
    sessionId: string,
    subagentId: string,
  ): Promise<SubagentTranscriptSnapshot>;
  steerSubagent?(
    sessionId: string,
    subagentId: string,
    text: string,
  ): Promise<void>;
  cancelSubagent?(sessionId: string, subagentId: string): Promise<void>;
  resumeSubagent?(
    sessionId: string,
    subagentId: string,
    prompt: string,
  ): Promise<SubagentSummary | null>;
}

export type PermissionPresetKind = "read-only" | "auto" | "full-access";

export interface PermissionModeInfo {
  name: string;
  label: string;
  desc: string;
  like: PermissionPresetKind;
  level: string;
  current: boolean;
}

export interface ConversationView {
  sessionId: string;
  sessionEpoch?: SessionEpoch;
  cwd: string;
  title: string;
  status: SessionStatus;
  activeTurnId?: string;
  items: TimelineItem[];
  queuedInputs: QueuedInputItem[];
  models: ModelInfo[];
  currentModelRef?: string;
  currentEffort?: EffortLevel;
  permissionModes: PermissionModeInfo[];
  currentPermissionMode?: string;
  slashCommands?: SlashCommandInfo[];
  usage?: TokenUsageSummary;
  retryStatus?: TurnRetryStatus | null;
  /** True while the session's initial baseline snapshot is still hydrating. */
  isLoading?: boolean;
  /** True while an explicit user Stop (`agent.cancel`) RPC is in flight. */
  stopping?: boolean;
  /** True when the most recent turn ended cancelled by the user. */
  interruptedByUser?: boolean;
  /** True when the most recent turn ended in a failed state. */
  failedTurn?: boolean;
  /** True when the most recent turn stopped at the output token limit. */
  lastTurnTruncated?: boolean;
  /** True while context compaction is in progress (`compact/started` -> `compact/completed`). */
  compacting?: boolean;
  /** Live and completed subagent tasks associated with this session. */
  subagents?: SubagentSummary[];
  /** Ephemeral side conversation state (`/btw`, `/side`). */
  sideConversation?: SideConversationState | null;
  /** Active modal UI overlay pushed by `ui.overlay` (`/help`, `/profile`, `/commands`, `/news`). */
  activeUiOverlay?: ActiveUiOverlay | null;
  errorMessage?: string | null;
}

export type ConversationState = ConversationView;

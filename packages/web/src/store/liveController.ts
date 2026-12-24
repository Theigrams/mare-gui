import {
  MARE_SET_EDITOR_EVENT,
  type ActiveUiOverlay,
  type AttachmentItem,
  type AttentionNotificationEvent,
  type CancelOptions,
  type CompactSessionResult,
  type ConnectionState,
  type ContentPart,
  type ConversationView,
  type DesktopBridge,
  type EffortLevel,
  type InitializeResult,
  type InteractionReply,
  type InteractionReplyOptions,
  type JsonRpcId,
  type MareAppController,
  type MareAppState,
  type MareConfigActions,
  type MareEngineStatus,
  type MareFlagInfo,
  type MareMcpServerInfo,
  type MareOptionDescriptor,
  type MarePluginDiagnostic,
  type MarePluginInfo,
  type MareProviderInfo,
  type MareRuntimeErrorSlot,
  type MareRuntimeSnapshot,
  type MareSetEditorEventDetail,
  type MareSetOptionResult,
  type ModelInfo,
  type PendingInteraction,
  type PermissionModeInfo,
  type QueuedInputItem,
  type QueuedInputLane,
  type RpcTransport,
  type RunSlashCommandOptions,
  type RunSlashCommandResult,
  type SessionActions,
  type SessionSearchHit,
  type SessionStatus,
  type SessionSummary,
  type SideConversationTurn,
  type SlashCommandInfo,
  type SlashCommandSource,
  type SubagentActions,
  type SubagentSummary,
  type SubagentTranscriptEntry,
  type SubagentTranscriptSnapshot,
  type ThemePreference,
  type TimelineItem,
  type Unsubscribe,
  type WorkspaceChangesSnapshot,
  type WorkspaceFsEntry,
  type WorkspaceFsReadResult,
  type WorkspaceFsSource,
  type WorkspaceFsStatResult,
  type WorkspaceRef,
} from "@mare-gui/contracts";
import {
  DesktopBridgeRpcTransport,
  ItemDeltaAccumulator,
  MareRpcClient,
  MareRpcError,
  SessionStreamRecovery,
  WebSocketRpcTransport,
  extractRpcErrorCode,
  resolveDefaultWebSocketUrl,
  type BaselineHydrationPayload,
} from "@mare-gui/protocol";
import {
  applySelectClosed,
  applySelectUpdated,
  interactionReplyToWireResult,
  reconcileBaselinePendingInteractions,
  reverseRequestToPendingInteraction,
  type TrackedPendingInteraction,
} from "./interactions.js";
import {
  applyEventToConversation,
  buildItemIndex,
  createEmptyConversation,
  hydrateConversationFromBaseline,
  mapWireSubagentRecord,
  normalizeSubagentStatus,
} from "./reducer.js";
import { emitToast, formatUserError } from "./errors.js";
import {
  AUTO_TITLE_ENABLED_OPTION_KEY,
  AUTO_TITLE_MODEL_OPTION_KEY,
  getPreferencesSnapshot,
  subscribeUserPreferences,
} from "../settings/preferences.js";

export const ACTIVE_SESSION_STORAGE_KEY = "mare-gui.active-session.v1";

export interface LiveAppControllerOptions {
  desktop: DesktopBridge;
  /** Override WebSocket URL in web mode (defaults to same-origin `/rpc`). */
  rpcUrl?: string;
  /** Optional explicit launch workspace directory (e.g. `MARE_CWD`) prioritized on cold boot. */
  launchCwd?: string | null;
  /** Optional pre-built transport (useful for tests). */
  transport?: RpcTransport;
  /** Optional pre-built MareRpcClient (useful for tests). */
  client?: MareRpcClient;
  /** Connect automatically upon creation (default `true`). */
  autoConnect?: boolean;
  /** Initial visibility of the Changes panel; automatic refreshes are skipped while closed (default `true`). */
  changesPanelOpen?: boolean;
  /** Max inactive session conversation histories retained in memory via LRU (default `12`). */
  maxCachedInactiveSessions?: number;
}

export interface ExtendedSessionActions extends SessionActions {
  renameSession(sessionId: string, name: string): Promise<SessionSummary>;
  searchSessions(
    query: string,
    opts?: { limit?: number },
  ): Promise<SessionSearchHit[]>;
  forkSession(
    sessionId: string,
    beforeItemIdOrOpts?: string | { beforeItemId?: string },
  ): Promise<SessionSummary>;
  unarchiveSession(sessionId: string): Promise<void>;
  closeSession(sessionId: string): Promise<void>;
  rewindSession(
    sessionId: string,
    opts?: { beforeItemId?: string; restoreFiles?: boolean; summarize?: boolean },
  ): Promise<SessionSummary>;
  switchNewSessionDirectory(cwd: string): Promise<string | null>;
}

export interface LiveMareAppController extends MareAppController {
  session: ExtendedSessionActions;
  client: MareRpcClient;
  recovery: SessionStreamRecovery;
  connect(): Promise<InitializeResult>;
  disconnect(): Promise<void>;
  /** Inform the store whether the Workspace Changes panel is open; skips background git refreshes while closed and refreshes immediately when opened. */
  setChangesPanelOpen(open: boolean): void;
}

interface WireSessionRecord {
  session_id: string;
  session_epoch?: string;
  cwd: string;
  name?: string | null;
  status?: string;
  loaded: boolean;
  archived?: boolean;
  ephemeral?: boolean;
  parent_session_id?: string | null;
  created_at_ms: number;
  updated_at_ms: number;
}

interface WireSessionListResult {
  data: WireSessionRecord[];
  next_cursor?: string | null;
}

interface WireSessionSearchHit {
  session_id: string;
  title?: string;
  snippet?: string;
  item_id?: string | null;
  updated_at_ms?: number;
  archived?: boolean;
}

interface WireSessionSearchResult {
  data: WireSessionSearchHit[];
  corpus_revision?: number;
  incomplete?: boolean;
  next_cursor?: string | null;
}

interface WireWorkspaceGetResult {
  root: string;
  dirs: string[];
  trusted: boolean;
}

interface WireModelRecord {
  ref: string;
  model_id: string;
  provider: string;
  name?: string;
  reasoning?: boolean;
  images?: boolean;
  available?: boolean;
  ready?: boolean;
  efforts?: string[];
  default_effort?: string;
  context_window?: number;
  context_window_measured?: boolean;
  max_output?: number;
  unavailable_reason?: string;
  ready_reason?: string;
}

interface WireModelListResult {
  data: WireModelRecord[];
}

interface WireGetModelResult {
  ref?: string;
  model_id?: string;
  provider?: string;
  name?: string;
  reasoning?: boolean;
  images?: boolean;
  available?: boolean;
  ready?: boolean;
  efforts?: string[];
  default_effort?: string;
  effort?: string;
  context_window?: number;
  context_window_measured?: boolean;
  max_output?: number;
  unavailable_reason?: string;
  ready_reason?: string;
  model?: Partial<WireModelRecord>;
}

interface WireSubagentListResult {
  data?: unknown[];
}

interface WireSubagentTranscriptResult {
  subagent_id: string;
  status?: string;
  live?: boolean;
  has_session_file?: boolean;
  messages?: unknown[];
  active_items?: unknown[];
  error?: { message?: string } | null;
}

interface WireUsageGetResult {
  context_tokens?: number;
  totals?: {
    input?: number;
    output?: number;
    reasoning?: number;
    reasoning_tokens?: number;
    cache_read?: number;
    cache_write?: number;
    last_context?: number;
    cost?: number;
    requests?: number;
  };
  rate_limits?: Record<string, unknown>;
}

interface WireCommandsListItem {
  name: string;
  description?: string;
  args?: string;
  auto_execute?: boolean;
  local_only?: boolean;
  availability?: string | string[];
  alias_of?: string;
}

interface WireCommandsListResult {
  data: WireCommandsListItem[];
}

interface WireCommandMatchResult {
  name: string;
  invoked?: string;
  args?: string;
  submits_prompt?: boolean;
}

interface WireCommandsRunResult {
  result?: unknown;
}

const SESSION_SUBSCRIBE_FILTER = {
  include: ["*"],
  exclude: [
    "request/*",
    "input/*",
    "agent/step-ready",
    "session/recorded",
    "llm/usage",
  ],
};

const KNOWN_MARE_BUILTIN_COMMANDS = new Set<string>([
  "btw",
  "side",
  "new",
  "clear",
  "compact",
  "help",
  "status",
  "model",
  "effort",
  "name",
  "resume",
  "clone",
  "undo",
  "rewind",
  "review",
  "skills",
  "profile",
  "commands",
  "news",
  "exit",
  "quit",
]);

function isSlashCommandSupportedInGui(cmd: WireCommandsListItem): boolean {
  if (cmd.local_only === true) {
    return false;
  }
  if (cmd.availability === "tui") {
    return false;
  }
  if (
    Array.isArray(cmd.availability) &&
    cmd.availability.length > 0 &&
    cmd.availability.every((entry) => entry === "tui")
  ) {
    return false;
  }
  return true;
}

function deriveSlashCommandSource(name: string): SlashCommandSource {
  const lower = name.toLowerCase();
  if (lower.startsWith("skill:")) {
    return "skill";
  }
  if (KNOWN_MARE_BUILTIN_COMMANDS.has(lower)) {
    return "built-in";
  }
  return "plugin";
}

interface WireCompactRunResult {
  status: string;
  tokens_before: number;
  tokens_after: number;
  dropped?: number;
  summary?: string;
}

interface WireFsListResult {
  data: Array<{
    file_name: string;
    is_file: boolean;
    is_directory: boolean;
  }>;
}

interface WireFsReadResult {
  data_base64: string;
}

interface WireFsStatResult {
  is_file: boolean;
  is_directory: boolean;
  size: number;
  created_at_ms: number;
  modified_at_ms: number;
}

interface WireOptionDescriptor {
  effective?: unknown;
  default?: unknown;
  source?: {
    layer: string;
    where?: string | null;
  } | null;
  description?: string | null;
  type?: string | null;
  sensitive?: boolean;
  redacted?: boolean;
}

interface WireConfigDescribeResult {
  options?: Record<string, WireOptionDescriptor>;
  warnings?: string[];
}

interface WireProviderRecord {
  provider: string;
  label?: string;
  logged_in?: boolean;
  state?: string;
  method?: string;
  account?: string;
  hint?: string;
  origin?: string;
  plugin?: string;
  reason?: string;
  source?: string;
  wire?: string;
  no_key?: boolean;
}

interface WireListProvidersResult {
  data?: WireProviderRecord[];
}

interface WireMcpServerRecord {
  name: string;
  state: string;
  tools?: number;
  transport?: string;
  target?: string;
  source?: string;
  tier?: string;
  error?: string;
  missing?: string[];
}

interface WireMcpListServersResult {
  data?: WireMcpServerRecord[];
  errors?: string[];
}

interface WirePluginRecord {
  name: string;
  display?: string;
  scope?: string;
  url?: string;
  dir?: string;
  local?: boolean;
  installed?: boolean;
  disabled?: boolean;
  dirty?: boolean;
  problem?: string;
}

interface WirePluginsListResult {
  data?: WirePluginRecord[];
  diagnostics?: MarePluginDiagnostic[];
}

interface WireFlagRecord {
  name: string;
  type?: string;
  description?: string | null;
  default?: unknown;
  value?: unknown;
  source?: string | null;
}

interface WireFlagsListResult {
  data?: WireFlagRecord[];
}

interface WireStatusGetResult {
  state?: string;
  message?: string;
  cwd?: string;
  model?: string;
  pid?: number;
  seq?: number;
  session?: {
    session_id?: string;
    path?: string;
    resume?: string[];
  };
}

interface WirePermissionListResult {
  data: PermissionModeInfo[];
}

interface WirePermissionGetResult {
  preset: string;
  label: string;
  partial: boolean;
  policy_revision: number;
}

interface WireQueueListResult {
  data: Array<{
    input_id: string;
    lane: QueuedInputLane;
    text: string;
    images: Array<{ mime: string; path?: string; size?: number; data?: string }>;
  }>;
}

function normalizePath(p: string): string {
  if (p.length > 1 && p.endsWith("/")) {
    return p.slice(0, -1);
  }
  return p;
}

function expandHomeDirectory(rawPath: string, homeDir?: string | null): string {
  const trimmed = rawPath.trim();
  if (!trimmed) return "";
  if (homeDir) {
    const cleanHome = normalizePath(homeDir);
    if (trimmed === "~") return cleanHome;
    if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
      return normalizePath(`${cleanHome}/${trimmed.slice(2)}`);
    }
  }
  return normalizePath(trimmed);
}

function basenameOf(p: string): string {
  const clean = normalizePath(p);
  const parts = clean.split("/").filter(Boolean);
  return parts[parts.length - 1] ?? clean;
}

function mapWireSession(rec: WireSessionRecord): SessionSummary {
  let status: SessionStatus = "idle";
  if (rec.status === "busy" || rec.status === "running" || rec.status === "working") {
    status = "running";
  } else if (rec.status === "blocked" || rec.status === "awaiting_approval") {
    status = "awaiting_approval";
  } else if (rec.status === "error") {
    status = "error";
  }

  return {
    sessionId: rec.session_id,
    sessionEpoch: rec.session_epoch,
    cwd: normalizePath(rec.cwd),
    name: rec.name ?? undefined,
    status,
    loaded: Boolean(rec.loaded),
    archived: rec.archived,
    ephemeral: rec.ephemeral,
    parentSessionId: rec.parent_session_id ?? undefined,
    createdAtMs: rec.created_at_ms,
    updatedAtMs: rec.updated_at_ms,
  };
}

const VALID_EFFORT_LEVELS = new Set<EffortLevel>([
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
  "ultra",
  "persistent",
]);

function toEffortLevel(value: unknown): EffortLevel | undefined {
  if (typeof value !== "string") return undefined;
  return VALID_EFFORT_LEVELS.has(value as EffortLevel)
    ? (value as EffortLevel)
    : undefined;
}

function mapWireModel(rec: WireModelRecord): ModelInfo {
  const efforts = (rec.efforts ?? [])
    .map((e) => toEffortLevel(e))
    .filter((e): e is EffortLevel => e !== undefined);
  return {
    ref: rec.ref,
    modelId: rec.model_id,
    provider: rec.provider,
    name: rec.name || rec.model_id || rec.ref,
    reasoning: Boolean(rec.reasoning),
    images: Boolean(rec.images),
    available: rec.available !== false,
    ready: rec.ready !== false,
    efforts,
    defaultEffort: toEffortLevel(rec.default_effort),
    contextWindow: rec.context_window,
    ...(typeof rec.context_window_measured === "boolean"
      ? { contextWindowMeasured: rec.context_window_measured }
      : {}),
    maxOutput: rec.max_output,
    unavailableReason: rec.unavailable_reason,
    readyReason: rec.ready_reason,
  };
}

function makeIdempotentRequestId(prefix: string): string {
  if (
    typeof crypto !== "undefined" &&
    typeof crypto.randomUUID === "function"
  ) {
    return `${prefix}-${crypto.randomUUID()}`;
  }
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function extractSubagentMessageText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const chunks: string[] = [];
  for (const part of content) {
    if (!part || typeof part !== "object") continue;
    const p = part as Record<string, unknown>;
    const type = typeof p.type === "string" ? p.type : "";
    if (type === "text" && typeof p.text === "string" && p.text.trim()) {
      chunks.push(p.text);
    } else if (
      (type === "reasoning" || type === "thinking") &&
      typeof (p.text ?? p.thinking) === "string"
    ) {
      const t = String(p.text ?? p.thinking).trim();
      if (t) chunks.push(`[Thinking] ${t}`);
    } else if (type === "tool_call" && typeof p.name === "string") {
      chunks.push(`[Tool call: ${p.name}]`);
    }
  }
  return chunks.join("\n").trim();
}

function parseSubagentTranscriptSnapshot(
  raw: WireSubagentTranscriptResult,
): SubagentTranscriptSnapshot {
  const entries: SubagentTranscriptEntry[] = [];
  const rawMessages = Array.isArray(raw.messages) ? raw.messages : [];
  for (let i = 0; i < rawMessages.length; i++) {
    const item = rawMessages[i];
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const msg =
      rec.message && typeof rec.message === "object"
        ? (rec.message as Record<string, unknown>)
        : rec;
    const rawRole = typeof msg.role === "string" ? msg.role : "";
    const role: SubagentTranscriptEntry["role"] =
      rawRole === "user"
        ? "user"
        : rawRole === "assistant"
          ? "assistant"
          : rawRole === "tool_result" || rawRole === "tool"
            ? "tool"
            : "system";
    const text = extractSubagentMessageText(msg.content ?? msg.text);
    if (!text) continue;
    entries.push({
      id:
        (typeof rec.entry_id === "string" && rec.entry_id) ||
        (typeof rec.id === "string" && rec.id) ||
        `msg-${i}`,
      role,
      text,
      ...(typeof msg.tool_name === "string" ? { toolName: msg.tool_name } : {}),
      ...(msg.is_error === true ? { isError: true } : {}),
      ...(typeof msg.timestamp === "number" ? { timestampMs: msg.timestamp } : {}),
    });
  }
  return {
    subagentId: raw.subagent_id,
    status: normalizeSubagentStatus(raw.status),
    live: Boolean(raw.live),
    hasSessionFile: Boolean(raw.has_session_file),
    entries,
    ...(typeof raw.error?.message === "string"
      ? { errorMessage: raw.error.message }
      : {}),
  };
}

function decodeBase64ToBytes(base64: string): Uint8Array {
  if (!base64) return new Uint8Array(0);
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function decodeWorkspaceFileContent(base64: string): {
  content: string;
  isBinary: boolean;
  size: number;
} {
  const bytes = decodeBase64ToBytes(base64);
  const size = bytes.byteLength;
  const sampleLen = Math.min(size, 8192);
  for (let i = 0; i < sampleLen; i++) {
    if (bytes[i] === 0) {
      return { content: "", isBinary: true, size };
    }
  }
  try {
    const content = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    return { content, isBinary: false, size };
  } catch {
    return { content: "", isBinary: true, size };
  }
}

function summarizeInteractionForAttention(
  interaction: PendingInteraction,
): string {
  switch (interaction.kind) {
    case "approval": {
      if (interaction.tool && interaction.command) {
        return `${interaction.tool}: ${interaction.command}`;
      }
      if (interaction.tool && interaction.reason) {
        return `${interaction.tool}: ${interaction.reason}`;
      }
      if (interaction.tool) {
        return `Approve ${interaction.tool}`;
      }
      if (interaction.host) {
        return `Network access: ${interaction.host}`;
      }
      return interaction.reason || "Tool approval requested";
    }
    case "questions":
      return (
        interaction.title ||
        interaction.questions[0]?.question ||
        "Input requested"
      );
    case "confirm":
      return interaction.prompt || "Confirmation requested";
    case "select":
      return interaction.title || "Selection requested";
    case "input":
      return interaction.title || "Input requested";
    case "editor":
      return interaction.title || "Editor input requested";
  }
}

function mapWireMcpServer(rec: WireMcpServerRecord): MareMcpServerInfo {
  return {
    name: rec.name,
    state: rec.state,
    tools: typeof rec.tools === "number" ? rec.tools : 0,
    transport: rec.transport,
    target: rec.target,
    source: rec.source,
    tier: rec.tier,
    error: rec.error,
    missing: Array.isArray(rec.missing) ? rec.missing : undefined,
  };
}

function isWireOptionDescriptor(value: unknown): value is WireOptionDescriptor {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const obj = value as Record<string, unknown>;
  return (
    "effective" in obj ||
    "default" in obj ||
    "source" in obj ||
    "description" in obj ||
    "redacted" in obj ||
    "sensitive" in obj
  );
}

function mapWireOptionDescriptor(
  key: string,
  raw: unknown,
  existing?: MareOptionDescriptor,
  sessionScoped = false,
): MareOptionDescriptor {
  if (isWireOptionDescriptor(raw)) {
    const sensitive = Boolean(raw.sensitive || existing?.sensitive);
    const redacted = Boolean(raw.redacted || existing?.redacted || sensitive);
    return {
      key,
      effective: "effective" in raw ? raw.effective : (existing?.effective ?? null),
      defaultValue: "default" in raw ? raw.default : existing?.defaultValue,
      source: raw.source !== undefined ? raw.source : existing?.source,
      description:
        raw.description !== undefined ? raw.description : existing?.description,
      valueType: raw.type !== undefined ? raw.type : existing?.valueType,
      sensitive,
      redacted,
      sessionScoped: sessionScoped || existing?.sessionScoped,
    };
  }
  return {
    key,
    effective: raw,
    defaultValue: existing?.defaultValue,
    source: existing?.source,
    description: existing?.description,
    valueType: existing?.valueType,
    sensitive: Boolean(existing?.sensitive),
    redacted: Boolean(existing?.redacted),
    sessionScoped: sessionScoped || existing?.sessionScoped,
  };
}

function formatRpcError(reason: unknown): string {
  if (reason instanceof Error && reason.message) return reason.message;
  if (typeof reason === "string") return reason;
  return "Request failed";
}

function isSessionNotFoundRpcError(err: unknown): boolean {
  const rpcCode = extractRpcErrorCode(err)?.toLowerCase();
  if (err instanceof MareRpcError) {
    if (err.code === -32004) return true;
    // Mare 1.0.0 real structured not-found error: `{ code: -32000, data: { code: "unknown_session" } }`
    if (err.code === -32000 && rpcCode === "unknown_session") return true;
  }
  if (err && typeof err === "object") {
    const rec = err as { code?: unknown; data?: { code?: unknown } };
    if (rec.code === -32004) return true;
    if (
      rec.code === -32000 &&
      typeof rec.data?.code === "string" &&
      rec.data.code.toLowerCase() === "unknown_session"
    ) {
      return true;
    }
  }
  if (
    rpcCode === "unknown_session" ||
    rpcCode === "session_not_found" ||
    rpcCode === "not_found"
  ) {
    return true;
  }
  const msg =
    err instanceof Error ? err.message : typeof err === "string" ? err : "";
  return /no session matches/i.test(msg);
}

const PERSISTED_DRAFTS_STORAGE_KEY = "mare-gui.drafts.v1";

function hasNonEmptySessionDraft(sessionId: string): boolean {
  if (typeof window === "undefined") return false;
  try {
    const raw = window.localStorage?.getItem(PERSISTED_DRAFTS_STORAGE_KEY);
    if (!raw) return false;
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object") return false;
    const rec = parsed as Record<string, unknown>;
    const entry = rec[sessionId] ?? (rec.drafts as Record<string, unknown> | undefined)?.[sessionId];
    if (typeof entry === "string") return entry.trim().length > 0;
    if (entry && typeof entry === "object") {
      const text = (entry as { text?: unknown }).text;
      if (typeof text === "string" && text.trim().length > 0) return true;
    }
  } catch {
    // Ignore storage / parse errors
  }
  return false;
}

function readPersistedActiveSessionId(): string | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = window.sessionStorage?.getItem(ACTIVE_SESSION_STORAGE_KEY);
    return raw && raw.trim().length > 0 ? raw.trim() : null;
  } catch {
    return null;
  }
}

function writePersistedActiveSessionId(sessionId: string | null): void {
  if (typeof window === "undefined") return;
  try {
    if (sessionId) {
      window.sessionStorage?.setItem(ACTIVE_SESSION_STORAGE_KEY, sessionId);
    } else {
      window.sessionStorage?.removeItem(ACTIVE_SESSION_STORAGE_KEY);
    }
  } catch {
    // Ignore storage access errors in restricted/private environments
  }
}

function isPromptPrefixFallbackTitle(
  title: string,
  initialPrompt: string | undefined,
): boolean {
  const trimmedTitle = title.trim();
  if (!trimmedTitle) return true;
  if (!initialPrompt) return false;
  const normalizedPrompt = initialPrompt.replace(/\s+/g, " ").trim();
  if (!normalizedPrompt) return false;
  const withoutEllipsis = trimmedTitle.replace(/(?:\.\.\.|…)+$/, "").trim();
  if (!withoutEllipsis) return true;
  return (
    normalizedPrompt === trimmedTitle ||
    (withoutEllipsis.length >= 4 && normalizedPrompt.startsWith(withoutEllipsis))
  );
}

function readFileAsBase64(file: File): Promise<string | undefined> {
  if (typeof file.arrayBuffer === "function") {
    return file.arrayBuffer().then((buf) => {
      const bytes = new Uint8Array(buf);
      let binary = "";
      for (let i = 0; i < bytes.byteLength; i++) {
        binary += String.fromCharCode(bytes[i]!);
      }
      if (typeof btoa === "function") {
        return btoa(binary);
      }
      return undefined;
    });
  }
  return Promise.resolve(undefined);
}

/**
 * External observable store (`useSyncExternalStore`-compatible) implementing
 * `MareAppController` / `MareAppState` against a real mare 1.0.0 RPC 3.0 backend.
 */
export function createLiveAppController(
  options: LiveAppControllerOptions,
): LiveMareAppController {
  const { desktop } = options;
  const maxCachedInactiveSessions = Math.max(
    1,
    options.maxCachedInactiveSessions ?? 12,
  );

  const transport: RpcTransport =
    options.transport ??
    (desktop.isElectron
      ? new DesktopBridgeRpcTransport(desktop)
      : new WebSocketRpcTransport({
          url: options.rpcUrl ?? resolveDefaultWebSocketUrl(),
        }));

  const client =
    options.client ??
    new MareRpcClient({
      transport,
      clientInfo: { name: "mare-gui", version: "0.1.0" },
      capabilities: {
        approvals: true,
        ui: true,
        elicitation: false,
      },
    });

  const listeners = new Set<() => void>();

  // Internal mutable store backing fields; `state` snapshot is rebuilt immutably on every emit().
  let connectionState: ConnectionState = client.getState();
  let connectionError: string | null = null;
  let workspaces: WorkspaceRef[] = [];
  let activeWorkspaceId: string | null = null;
  let sessions: SessionSummary[] = [];
  let activeSessionId: string | null = null;
  let selectionVersion = 0;

  const setActiveSessionId = (nextId: string | null) => {
    activeSessionId = nextId;
    writePersistedActiveSessionId(nextId);
  };

  const conversations = new Map<string, ConversationView>();
  const accumulatorsBySession = new Map<string, Map<string, ItemDeltaAccumulator>>();
  const itemIndicesBySession = new Map<string, Map<string, number>>();
  /** Insertion-ordered LRU of cached session IDs (oldest first, most recently used last). */
  const sessionLruOrder = new Set<string>();

  /** Sessions created empty via GUI `session.create`; cleared immediately once any prompt/turn/item arrives. */
  const createdEmptySessionIds = new Set<string>();
  /** Untitled `init.session` reported by Mare on cold boot; stays ephemeral until proven non-empty. */
  let initBlankSessionId: string | null = null;
  /** Sessions that have received any user prompt, slash command, turn/item event, or non-empty history. */
  const usedSessionIds = new Set<string>();
  /** Sessions explicitly renamed by the user via `renameSession`; auto-title sync NEVER overwrites these. */
  const manualRenamedSessionIds = new Set<string>();
  /** Sessions whose auto-generated LLM title has already settled (no further polling needed). */
  const titleSettledSessionIds = new Set<string>();
  /** First user prompt text per session, used to detect raw prompt-prefix fallback titles (F-1). */
  const initialPromptBySession = new Map<string, string>();
  /** Monotonic per-session request generation for `refreshSessionTitle` stale-response guards. */
  const titleRefreshRequestGenBySession = new Map<string, number>();
  /** Active bounded title-refresh timers per session (cleaned up on rename/delete/disconnect/dispose). */
  const titleRefreshTimersBySession = new Map<
    string,
    Set<ReturnType<typeof setTimeout>>
  >();

  const clearTitleRefreshTimers = (sessionId?: string) => {
    if (sessionId !== undefined) {
      const timers = titleRefreshTimersBySession.get(sessionId);
      if (timers) {
        for (const t of timers) clearTimeout(t);
        titleRefreshTimersBySession.delete(sessionId);
      }
      return;
    }
    for (const timers of titleRefreshTimersBySession.values()) {
      for (const t of timers) clearTimeout(t);
    }
    titleRefreshTimersBySession.clear();
  };

  const isSessionKnownEmpty = (sessionId: string): boolean => {
    if (usedSessionIds.has(sessionId)) return false;
    const summary = sessions.find((s) => s.sessionId === sessionId);
    if (summary?.archived) return false;
    const conv = conversations.get(sessionId);
    const isBusy =
      conv?.status === "running" ||
      conv?.status === "awaiting_approval" ||
      summary?.status === "running" ||
      summary?.status === "awaiting_approval";
    if (isBusy) return false;

    const recState = recovery.getSessionState(sessionId);
    const isHydrating =
      recState?.phase === "subscribing" ||
      recState?.phase === "hydrating_baseline";

    if (conv) {
      return conv.items.length === 0 && !isHydrating;
    }
    // NEVER infer emptiness from `summary.messageCount === 0` for unloaded sessions from `session.list`!
    return createdEmptySessionIds.has(sessionId);
  };

  const findReusableEmptySession = (
    normalizedCwd: string,
  ): SessionSummary | null => {
    if (activeSessionId) {
      const activeSummary = sessions.find(
        (s) => s.sessionId === activeSessionId,
      );
      if (
        activeSummary &&
        !activeSummary.archived &&
        normalizePath(activeSummary.cwd) === normalizedCwd &&
        isSessionKnownEmpty(activeSessionId)
      ) {
        return activeSummary;
      }
    }
    let best: SessionSummary | null = null;
    for (const s of sessions) {
      if (s.archived) continue;
      if (normalizePath(s.cwd) !== normalizedCwd) continue;
      if (!isSessionKnownEmpty(s.sessionId)) continue;
      if (!best || s.updatedAtMs > best.updatedAtMs) {
        best = s;
      }
    }
    return best;
  };

  const isUntitledSession = (sessionId: string): boolean => {
    const summary = sessions.find((s) => s.sessionId === sessionId);
    const name = summary?.name?.trim() ?? "";
    return name.length === 0 || name === sessionId;
  };

  const refreshSessionTitle = async (
    sessionId: string,
  ): Promise<string | null> => {
    if (
      disposed ||
      client.getState() !== "ready" ||
      manualRenamedSessionIds.has(sessionId) ||
      titleSettledSessionIds.has(sessionId)
    ) {
      return null;
    }
    const existingBefore = sessions.find((s) => s.sessionId === sessionId);
    if (!existingBefore) return null;

    const reqGen = (titleRefreshRequestGenBySession.get(sessionId) ?? 0) + 1;
    titleRefreshRequestGenBySession.set(sessionId, reqGen);
    const connGen = client.getConnectionGeneration();
    const capturedEpoch =
      existingBefore.sessionEpoch ?? conversations.get(sessionId)?.sessionEpoch;

    let remoteRec: WireSessionRecord | null = null;
    try {
      remoteRec = await client.call<WireSessionRecord>("session.get", {
        session_id: sessionId,
      });
    } catch {
      // Fallback to session.list if session.get is unavailable on this host
      try {
        const listRes = await client.call<WireSessionListResult>("session.list", {
          all: true,
        });
        if (Array.isArray(listRes?.data)) {
          remoteRec =
            listRes.data.find((r) => r.session_id === sessionId) ?? null;
        }
      } catch {
        return null;
      }
    }

    // Stale-response guard: discard if disposed, manually renamed, already settled,
    // superseded by a newer request/rename/reconnect, or session epoch rotated.
    if (
      disposed ||
      manualRenamedSessionIds.has(sessionId) ||
      titleSettledSessionIds.has(sessionId) ||
      client.getConnectionGeneration() !== connGen ||
      titleRefreshRequestGenBySession.get(sessionId) !== reqGen ||
      !remoteRec
    ) {
      return null;
    }
    const currentSummary = sessions.find((s) => s.sessionId === sessionId);
    if (!currentSummary) return null;
    const currentEpoch =
      currentSummary.sessionEpoch ?? conversations.get(sessionId)?.sessionEpoch;
    if (
      capturedEpoch !== undefined &&
      currentEpoch !== undefined &&
      currentEpoch !== capturedEpoch
    ) {
      return null;
    }
    if (
      capturedEpoch !== undefined &&
      remoteRec.session_epoch !== undefined &&
      remoteRec.session_epoch !== capturedEpoch
    ) {
      return null;
    }

    const nextName = (remoteRec.name ?? "").trim();
    if (!nextName || nextName === sessionId) {
      return null;
    }

    const prevName = (currentSummary.name ?? "").trim();
    const initialPrompt = initialPromptBySession.get(sessionId);
    if (nextName !== prevName) {
      // F-1: Mark title settled once it changes meaningfully from an earlier fallback title
      // OR is not just the raw initial prompt prefix, cancelling remaining stepped timers.
      const prevWasFallback =
        prevName.length === 0 ||
        prevName === sessionId ||
        isPromptPrefixFallbackTitle(prevName, initialPrompt);
      const nextIsFallback = isPromptPrefixFallbackTitle(nextName, initialPrompt);
      if ((prevName.length > 0 && prevName !== sessionId) || (!prevWasFallback || !nextIsFallback)) {
        if (!nextIsFallback || (prevName.length > 0 && prevName !== sessionId)) {
          titleSettledSessionIds.add(sessionId);
          clearTitleRefreshTimers(sessionId);
        }
      }
      updateSessionSummary(sessionId, {
        name: nextName,
        ...(typeof remoteRec.updated_at_ms === "number"
          ? { updatedAtMs: remoteRec.updated_at_ms }
          : {}),
      });
      const conv = conversations.get(sessionId);
      if (conv) {
        conversations.set(sessionId, {
          ...conv,
          title: nextName,
        });
      }
      emit();
    }
    return nextName;
  };

  const scheduleTitleRefresh = (
    sessionId: string,
    delaysMs: readonly number[],
  ) => {
    if (
      disposed ||
      manualRenamedSessionIds.has(sessionId) ||
      titleSettledSessionIds.has(sessionId)
    ) {
      return;
    }
    let set = titleRefreshTimersBySession.get(sessionId);
    if (!set) {
      set = new Set();
      titleRefreshTimersBySession.set(sessionId, set);
    }
    for (const delay of delaysMs) {
      const handle = setTimeout(() => {
        const activeSet = titleRefreshTimersBySession.get(sessionId);
        activeSet?.delete(handle);
        if (activeSet && activeSet.size === 0) {
          titleRefreshTimersBySession.delete(sessionId);
        }
        if (
          disposed ||
          manualRenamedSessionIds.has(sessionId) ||
          titleSettledSessionIds.has(sessionId)
        ) {
          return;
        }
        void refreshSessionTitle(sessionId);
      }, delay);
      set.add(handle);
    }
  };

  type SessionFieldKey =
    | "models"
    | "model"
    | "effort"
    | "permissions"
    | "queue"
    | "usage"
    | "commands";

  interface FieldGuardState {
    /** Bumped on every authoritative live event / baseline hydration for this field. */
    eventVersion: number;
    /** Monotonic per-field RPC sequence number to prevent out-of-order concurrent RPC commits. */
    nextRequestSeq: number;
    /** Highest requestSeq already committed for this field. */
    lastCommittedSeq: number;
  }

  interface FieldGuardToken {
    gen: number;
    epoch: string | undefined;
    eventVersion: number;
    requestSeq: number;
  }

  const fieldGuardsBySession = new Map<
    string,
    Record<SessionFieldKey, FieldGuardState>
  >();

  const getSessionFieldGuards = (
    sessionId: string,
  ): Record<SessionFieldKey, FieldGuardState> => {
    let record = fieldGuardsBySession.get(sessionId);
    if (!record) {
      record = {
        models: { eventVersion: 0, nextRequestSeq: 0, lastCommittedSeq: 0 },
        model: { eventVersion: 0, nextRequestSeq: 0, lastCommittedSeq: 0 },
        effort: { eventVersion: 0, nextRequestSeq: 0, lastCommittedSeq: 0 },
        permissions: { eventVersion: 0, nextRequestSeq: 0, lastCommittedSeq: 0 },
        queue: { eventVersion: 0, nextRequestSeq: 0, lastCommittedSeq: 0 },
        usage: { eventVersion: 0, nextRequestSeq: 0, lastCommittedSeq: 0 },
        commands: { eventVersion: 0, nextRequestSeq: 0, lastCommittedSeq: 0 },
      };
      fieldGuardsBySession.set(sessionId, record);
    }
    return record;
  };

  const captureFieldGuard = (
    sessionId: string,
    field: SessionFieldKey,
    epochOverride?: string,
  ): FieldGuardToken => {
    const state = getSessionFieldGuards(sessionId)[field];
    state.nextRequestSeq += 1;
    return {
      gen: client.getConnectionGeneration(),
      epoch: epochOverride ?? conversations.get(sessionId)?.sessionEpoch,
      eventVersion: state.eventVersion,
      requestSeq: state.nextRequestSeq,
    };
  };

  const bumpFieldEventVersion = (
    sessionId: string,
    field: SessionFieldKey,
  ): number => {
    const state = getSessionFieldGuards(sessionId)[field];
    state.eventVersion += 1;
    return state.eventVersion;
  };

  const canCommitField = (
    sessionId: string,
    field: SessionFieldKey,
    guard: FieldGuardToken,
  ): boolean => {
    if (disposed) return false;
    if (client.getConnectionGeneration() !== guard.gen) return false;
    const latest = conversations.get(sessionId);
    if (!latest) return false;
    if (guard.epoch !== undefined && latest.sessionEpoch !== guard.epoch) {
      return false;
    }
    const state = getSessionFieldGuards(sessionId)[field];
    if (state.eventVersion !== guard.eventVersion) return false;
    if (guard.requestSeq < state.lastCommittedSeq) return false;
    return true;
  };

  const markFieldCommitted = (
    sessionId: string,
    field: SessionFieldKey,
    guard: FieldGuardToken,
  ): void => {
    const state = getSessionFieldGuards(sessionId)[field];
    if (guard.requestSeq > state.lastCommittedSeq) {
      state.lastCommittedSeq = guard.requestSeq;
    }
  };

  interface PendingApprovalRecord {
    turnId?: string;
    approvalId?: string;
    toolCallId?: string;
    requestId?: JsonRpcId;
    generation?: number;
  }

  /**
   * Explicit pending approvals tracked per session so `approval/resolved`,
   * `$/cancel_request`, reverse-request completion, and generation bumps share
   * one unified source of truth and never leave a session stuck in `awaiting_approval`.
   */
  const pendingApprovalsBySession = new Map<string, PendingApprovalRecord[]>();

  const registerPendingApproval = (
    sessionId: string,
    info: PendingApprovalRecord,
  ): void => {
    if (!sessionId) return;
    let list = pendingApprovalsBySession.get(sessionId);
    if (!list) {
      list = [];
      pendingApprovalsBySession.set(sessionId, list);
    }
    const existing = list.find(
      (item) =>
        (info.approvalId && item.approvalId === info.approvalId) ||
        (info.toolCallId && item.toolCallId === info.toolCallId) ||
        (info.requestId !== undefined && item.requestId === info.requestId),
    );
    if (existing) {
      if (info.turnId && !existing.turnId) existing.turnId = info.turnId;
      if (info.approvalId && !existing.approvalId) {
        existing.approvalId = info.approvalId;
      }
      if (info.toolCallId && !existing.toolCallId) {
        existing.toolCallId = info.toolCallId;
      }
      if (info.requestId !== undefined) existing.requestId = info.requestId;
      if (info.generation !== undefined) existing.generation = info.generation;
      return;
    }
    list.push({ ...info });
  };

  const settlePendingApproval = (
    sessionId: string,
    matcher: {
      approvalId?: string | null;
      toolCallId?: string | null;
      requestId?: JsonRpcId;
    },
  ): boolean => {
    const list = pendingApprovalsBySession.get(sessionId);
    if (!list || list.length === 0) return false;
    const next = list.filter((item) => {
      if (matcher.approvalId && item.approvalId === matcher.approvalId) {
        return false;
      }
      if (matcher.toolCallId && item.toolCallId === matcher.toolCallId) {
        return false;
      }
      if (
        matcher.requestId !== undefined &&
        item.requestId === matcher.requestId
      ) {
        return false;
      }
      return true;
    });
    if (next.length === list.length) return false;
    if (next.length === 0) {
      pendingApprovalsBySession.delete(sessionId);
    } else {
      pendingApprovalsBySession.set(sessionId, next);
    }
    return true;
  };

  const countPendingApprovals = (sessionId: string, turnId?: string): number => {
    const list = pendingApprovalsBySession.get(sessionId);
    if (!list || list.length === 0) return 0;
    let count = 0;
    for (const item of list) {
      if (!turnId || !item.turnId || item.turnId === turnId) {
        count += 1;
      }
    }
    return count;
  };

  const recomputeApprovalStatusForSession = (sessionId: string): boolean => {
    const conv = conversations.get(sessionId);
    if (!conv || conv.status !== "awaiting_approval") return false;
    const turnId = conv.activeTurnId;
    const hasAwaitingTool = conv.items.some(
      (item) =>
        item.kind === "tool" &&
        item.tool.status === "awaiting_approval" &&
        (!turnId || !item.turnId || item.turnId === turnId),
    );
    const remaining = countPendingApprovals(sessionId, turnId);
    if (!hasAwaitingTool && remaining === 0) {
      conversations.set(sessionId, {
        ...conv,
        status: "running",
      });
      updateSessionSummary(sessionId, { status: "running" });
      return true;
    }
    return false;
  };

  const rebuildPendingApprovalsFromTracked = (sessionId: string): void => {
    const currentGen = client.getConnectionGeneration();
    pendingApprovalsBySession.delete(sessionId);
    for (const entry of trackedInteractions) {
      if (entry.generation !== currentGen) continue;
      if (entry.interaction.kind !== "approval") continue;
      if (entry.interaction.sessionId !== sessionId) continue;
      registerPendingApproval(sessionId, {
        turnId: entry.interaction.turnId ?? undefined,
        approvalId: entry.interaction.approvalId ?? undefined,
        toolCallId: entry.interaction.toolCallId ?? undefined,
        requestId: entry.interaction.requestId,
        generation: entry.generation,
      });
    }
  };

  let trackedInteractions: TrackedPendingInteraction[] = [];
  const EMPTY_INTERACTIONS: PendingInteraction[] = [];
  let cachedVisibleInteractions: PendingInteraction[] = EMPTY_INTERACTIONS;
  let cachedInteractionsSource: TrackedPendingInteraction[] | null = null;
  let cachedInteractionsGen = -1;
  let cachedInteractionsSessionId: string | null = null;

  // Per-connection-generation caches for global catalog RPCs (UX 3.3).
  let cachedModelsGen = -1;
  let cachedModelsList: ModelInfo[] | null = null;
  let cachedCommandsGen = -1;
  let cachedCommandsList: SlashCommandInfo[] | null = null;
  let autoTitlePluginSupportedGen = -1;
  let autoTitlePluginSupported: boolean | null = null;
  let autoTitleProbeInFlight: Promise<boolean> | null = null;
  let lastAutoTitlePrefEnabled = getPreferencesSnapshot().autoTitleEnabled;
  let lastAutoTitlePrefModel = getPreferencesSnapshot().autoTitleModel;

  // Per-normalized-cwd single-flight deduplication for rapid `+` / `Cmd+N` session creates.
  const createSessionInFlightByCwd = new Map<string, Promise<SessionSummary>>();

  let lastReportedBusy = false;
  let attentionSeq = 0;
  let lastAttentionEvent: AttentionNotificationEvent | null = null;
  const changesByWorkspace = new Map<string, WorkspaceChangesSnapshot>();
  let changesLoading = false;
  let changesPanelOpen = options.changesPanelOpen ?? true;
  const changesDirtyRoots = new Set<string>();
  const changesInFlightByRoot = new Map<string, Promise<void>>();
  const changesGenerationByRoot = new Map<string, number>();
  const changesPendingRerunByRoot = new Set<string>();
  const changesDebounceTimersByRoot = new Map<
    string,
    ReturnType<typeof setTimeout>
  >();
  const CHANGES_DEBOUNCE_MS = 1500;
  let unsubChangesWatch: Unsubscribe | null = null;
  let watchedWorkspaceRoot: string | null = null;

  let pendingRafId: number | null = null;
  let disposed = false;

  // Client & bridge subscription handles (re-bindable for StrictMode disconnect/connect cycling)
  let unsubState: Unsubscribe | null = null;
  let unsubGeneration: Unsubscribe | null = null;
  let unsubReverse: Unsubscribe | null = null;
  let unsubNotification: Unsubscribe | null = null;
  let unsubReconnect: Unsubscribe | null = null;
  let unsubTokenRotated: Unsubscribe | null = null;
  let unsubTheme: Unsubscribe | null = null;
  let unsubPrefs: Unsubscribe | null = null;

  const hasAutoTitlePluginOptions = (
    optionsMap: Record<string, unknown> | undefined | null,
  ): boolean => {
    if (!optionsMap || typeof optionsMap !== "object") return false;
    if (
      AUTO_TITLE_ENABLED_OPTION_KEY in optionsMap ||
      AUTO_TITLE_MODEL_OPTION_KEY in optionsMap
    ) {
      return true;
    }
    const pluginsEntry = (optionsMap as Record<string, unknown>).plugins;
    if (
      pluginsEntry &&
      typeof pluginsEntry === "object" &&
      !Array.isArray(pluginsEntry)
    ) {
      const nested = (pluginsEntry as Record<string, unknown>)[
        "mare-gui-auto-title"
      ];
      if (nested && typeof nested === "object") return true;
    }
    return false;
  };

  const probeAutoTitlePluginSupport = async (): Promise<boolean> => {
    if (disposed || client.getState() !== "ready") return false;
    const gen = client.getConnectionGeneration();
    if (
      autoTitlePluginSupportedGen === gen &&
      autoTitlePluginSupported !== null
    ) {
      return autoTitlePluginSupported;
    }
    if (autoTitleProbeInFlight) {
      return autoTitleProbeInFlight;
    }
    let probe: Promise<boolean> | null = null;
    probe = (async () => {
      try {
        const res = await client.call<WireConfigDescribeResult>(
          "config.describe",
          {},
        );
        const supported = hasAutoTitlePluginOptions(res?.options);
        if (!disposed && client.getConnectionGeneration() === gen) {
          autoTitlePluginSupportedGen = gen;
          autoTitlePluginSupported = supported;
        }
        return supported;
      } catch {
        // External/older hosts without config.describe or plugin support: fail silently
        return false;
      } finally {
        if (autoTitleProbeInFlight === probe) {
          autoTitleProbeInFlight = null;
        }
      }
    })();
    autoTitleProbeInFlight = probe;
    return probe;
  };

  const syncAutoTitleOptions = async (
    sessionId?: string | null,
  ): Promise<void> => {
    if (disposed || client.getState() !== "ready") return;
    const targetSessionId =
      sessionId !== undefined ? sessionId : activeSessionId;
    if (!targetSessionId) return;
    const supported = await probeAutoTitlePluginSupport();
    if (!supported || disposed || client.getState() !== "ready") return;
    const prefs = getPreferencesSnapshot();
    try {
      await client.call("options.set", {
        session_id: targetSessionId,
        values: {
          [AUTO_TITLE_ENABLED_OPTION_KEY]: prefs.autoTitleEnabled,
          [AUTO_TITLE_MODEL_OPTION_KEY]: prefs.autoTitleModel,
        },
      });
    } catch {
      // Silently ignore if the session closed or host lacks the plugin
    }
  };

  const getAccumulators = (sessionId: string): Map<string, ItemDeltaAccumulator> => {
    let map = accumulatorsBySession.get(sessionId);
    if (!map) {
      map = new Map<string, ItemDeltaAccumulator>();
      accumulatorsBySession.set(sessionId, map);
    }
    return map;
  };

  const getItemIndex = (
    sessionId: string,
    items?: readonly TimelineItem[],
  ): Map<string, number> => {
    let map = itemIndicesBySession.get(sessionId);
    if (!map) {
      map = items ? buildItemIndex(items) : new Map<string, number>();
      itemIndicesBySession.set(sessionId, map);
    }
    return map;
  };

  const touchSessionLru = (sessionId: string) => {
    sessionLruOrder.delete(sessionId);
    sessionLruOrder.add(sessionId);
    evictInactiveSessions();
  };

  const evictInactiveSessions = () => {
    const inactive: string[] = [];
    for (const sid of sessionLruOrder) {
      if (sid === activeSessionId) continue;
      const conv = conversations.get(sid);
      if (!conv) continue;
      if (conv.status === "running" || conv.status === "awaiting_approval") {
        continue;
      }
      inactive.push(sid);
    }

    const overflow = inactive.length - maxCachedInactiveSessions;
    for (let i = 0; i < overflow; i++) {
      const victim = inactive[i]!;
      sessionLruOrder.delete(victim);
      conversations.delete(victim);
      accumulatorsBySession.delete(victim);
      itemIndicesBySession.delete(victim);
      fieldGuardsBySession.delete(victim);
      pendingApprovalsBySession.delete(victim);
      recovery.forgetSession(victim);
    }
  };

  const resolveActiveChangesRoot = (): string | null => {
    if (activeSessionId) {
      const conv = conversations.get(activeSessionId);
      if (conv?.cwd) return normalizePath(conv.cwd);
      const summary = sessions.find((s) => s.sessionId === activeSessionId);
      if (summary?.cwd) return normalizePath(summary.cwd);
    }
    return activeWorkspaceId ? normalizePath(activeWorkspaceId) : null;
  };

  const clearChangesDebounceTimers = (root?: string) => {
    if (root !== undefined) {
      const existing = changesDebounceTimersByRoot.get(root);
      if (existing) {
        clearTimeout(existing);
        changesDebounceTimersByRoot.delete(root);
      }
      return;
    }
    for (const timer of changesDebounceTimersByRoot.values()) {
      clearTimeout(timer);
    }
    changesDebounceTimersByRoot.clear();
  };

  const syncDesktopBusyState = () => {
    if (!desktop.setBusyState) return;
    const anyBusy =
      sessions.some(
        (s) => s.status === "running" || s.status === "awaiting_approval",
      ) ||
      Array.from(conversations.values()).some(
        (c) => c.status === "running" || c.status === "awaiting_approval",
      );
    if (anyBusy !== lastReportedBusy) {
      lastReportedBusy = anyBusy;
      desktop.setBusyState(anyBusy);
    }
  };

  const buildState = (): MareAppState => {
    const conversation = activeSessionId
      ? (conversations.get(activeSessionId) ?? null)
      : null;
    const activeRoot = resolveActiveChangesRoot();
    const changesSnapshot = activeRoot
      ? (changesByWorkspace.get(activeRoot) ?? null)
      : null;
    const currentGen = client.getConnectionGeneration();
    if (
      cachedInteractionsSource !== trackedInteractions ||
      cachedInteractionsGen !== currentGen ||
      cachedInteractionsSessionId !== activeSessionId
    ) {
      const filtered = trackedInteractions
        .filter(
          (t) =>
            t.generation === currentGen &&
            (!t.interaction.sessionId ||
              t.interaction.sessionId === activeSessionId),
        )
        .map((t) =>
          t.error
            ? { ...t.interaction, replyError: t.error }
            : t.interaction,
        );
      cachedVisibleInteractions =
        filtered.length === 0 ? EMPTY_INTERACTIONS : filtered;
      cachedInteractionsSource = trackedInteractions;
      cachedInteractionsGen = currentGen;
      cachedInteractionsSessionId = activeSessionId;
    }

    return {
      mode: "live",
      connectionState,
      connectionError,
      connectionGeneration: currentGen,
      workspaces,
      activeWorkspaceId,
      sessions,
      activeSessionId,
      conversation,
      pendingInteractions: cachedVisibleInteractions,
      changesSnapshot,
      changesLoading,
      themePreference: desktop.theme.getPreference(),
      resolvedTheme: desktop.theme.getResolved(),
      lastAttentionEvent,
    };
  };

  const pushAttentionEvent = (
    kind: "approval" | "completed",
    sessionId: string,
    title: string,
    body: string,
  ) => {
    attentionSeq += 1;
    lastAttentionEvent = {
      id: attentionSeq,
      kind,
      sessionId,
      title,
      body,
      timestampMs: Date.now(),
    };
  };

  let state: MareAppState = buildState();

  const cancelPendingRaf = () => {
    if (pendingRafId !== null) {
      if (typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(pendingRafId);
      }
      pendingRafId = null;
    }
  };

  const emit = () => {
    if (disposed) return;
    cancelPendingRaf();
    syncDesktopBusyState();
    state = buildState();
    for (const listener of listeners) {
      listener();
    }
  };

  /**
   * Coalesces rapid `item/delta` UI notifications to 1 emit per animation frame when
   * `requestAnimationFrame` is available; falls back to synchronous emit in headless/Node environments.
   */
  const scheduleDeltaEmit = () => {
    if (disposed) return;
    if (typeof requestAnimationFrame !== "function") {
      emit();
      return;
    }
    if (pendingRafId !== null) return;
    pendingRafId = requestAnimationFrame(() => {
      pendingRafId = null;
      if (disposed) return;
      state = buildState();
      for (const listener of listeners) {
        listener();
      }
    });
  };

  const updateSessionSummary = (
    sessionId: string,
    patch: Partial<SessionSummary>,
  ) => {
    let found = false;
    sessions = sessions.map((s) => {
      if (s.sessionId !== sessionId) return s;
      found = true;
      return { ...s, ...patch };
    });
    if (!found && patch.cwd) {
      sessions = [
        {
          sessionId,
          cwd: patch.cwd,
          status: patch.status ?? "idle",
          loaded: patch.loaded ?? true,
          createdAtMs: patch.createdAtMs ?? Date.now(),
          updatedAtMs: patch.updatedAtMs ?? Date.now(),
          name: patch.name,
          sessionEpoch: patch.sessionEpoch,
          ...(patch.hasUnreadCompletion !== undefined
            ? { hasUnreadCompletion: patch.hasUnreadCompletion }
            : {}),
        },
        ...sessions,
      ];
    }
  };

  const recomputePendingApprovalCounts = () => {
    const currentGen = client.getConnectionGeneration();
    const counts = new Map<string, number>();
    for (const entry of trackedInteractions) {
      if (entry.generation !== currentGen) continue;
      if (entry.interaction.kind === "approval" && entry.interaction.sessionId) {
        counts.set(
          entry.interaction.sessionId,
          (counts.get(entry.interaction.sessionId) ?? 0) + 1,
        );
      }
    }
    sessions = sessions.map((s) => ({
      ...s,
      pendingApprovalCount: counts.get(s.sessionId) ?? 0,
    }));
  };

  const ensureWorkspaceKnown = async (
    rawPath: string,
    queryTrust = true,
  ): Promise<WorkspaceRef> => {
    const rootPath = normalizePath(rawPath);
    const existing = workspaces.find((w) => w.rootPath === rootPath);
    if (existing) {
      if (queryTrust && client.getState() === "ready") {
        try {
          const info = await client.call<WireWorkspaceGetResult>(
            "workspace.get",
            { cwd: rootPath },
          );
          if (info.trusted !== existing.trusted) {
            const updated: WorkspaceRef = { ...existing, trusted: Boolean(info.trusted) };
            workspaces = workspaces.map((w) =>
              w.rootPath === rootPath ? updated : w,
            );
            emit();
            return updated;
          }
        } catch {
          // Ignore workspace.get errors if server does not support it
        }
      }
      return existing;
    }

    let trusted = false;
    if (queryTrust && client.getState() === "ready") {
      try {
        const info = await client.call<WireWorkspaceGetResult>(
          "workspace.get",
          { cwd: rootPath },
        );
        trusted = Boolean(info.trusted);
      } catch {
        trusted = false;
      }
    }

    const existingAfter = workspaces.find((w) => w.rootPath === rootPath);
    if (existingAfter) {
      if (trusted !== existingAfter.trusted) {
        const updated: WorkspaceRef = { ...existingAfter, trusted };
        workspaces = workspaces.map((w) =>
          w.rootPath === rootPath ? updated : w,
        );
        emit();
        return updated;
      }
      return existingAfter;
    }

    const ws: WorkspaceRef = {
      id: rootPath,
      rootPath,
      name: basenameOf(rootPath),
      trusted,
    };
    workspaces = [...workspaces, ws];
    emit();
    return ws;
  };

  const setupChangesWatcher = (workspaceRoot: string) => {
    if (watchedWorkspaceRoot === workspaceRoot) return;
    unsubChangesWatch?.();
    unsubChangesWatch = null;
    watchedWorkspaceRoot = workspaceRoot;

    if (desktop.changes.watchChanges) {
      unsubChangesWatch = desktop.changes.watchChanges(workspaceRoot, () => {
        void maybeAutoRefreshChanges(workspaceRoot);
      });
    }
  };

  const maybeAutoRefreshChanges = async (workspaceRoot?: string): Promise<void> => {
    const targetRoot = workspaceRoot ?? resolveActiveChangesRoot();
    if (!targetRoot) return;
    const normalized = normalizePath(targetRoot);
    if (!changesPanelOpen) {
      changesDirtyRoots.add(normalized);
      return;
    }
    clearChangesDebounceTimers(normalized);
    await refreshChanges(normalized);
  };

  /**
   * Trailing debounce (`1500ms`) for mid-turn file-mutating / bash tool completions so
   * rapid shell commands do not spawn overlapping `git status` / `git diff` scans (B-10).
   */
  const scheduleDebouncedChangesRefresh = (workspaceRoot?: string): void => {
    const targetRoot = workspaceRoot ?? resolveActiveChangesRoot();
    if (!targetRoot) return;
    const normalized = normalizePath(targetRoot);
    if (!changesPanelOpen) {
      changesDirtyRoots.add(normalized);
      return;
    }
    clearChangesDebounceTimers(normalized);
    const timer = setTimeout(() => {
      changesDebounceTimersByRoot.delete(normalized);
      if (disposed || !changesPanelOpen) return;
      void refreshChanges(normalized);
    }, CHANGES_DEBOUNCE_MS);
    changesDebounceTimersByRoot.set(normalized, timer);
  };

  /**
   * Coalesces concurrent `listChanges` requests per workspace root with a monotonic
   * generation guard so stale snapshots never overwrite newer ones.
   */
  const refreshChanges = async (workspaceRoot?: string): Promise<void> => {
    const targetRoot = workspaceRoot ?? resolveActiveChangesRoot();
    if (!targetRoot) return;

    const normalized = normalizePath(targetRoot);
    clearChangesDebounceTimers(normalized);
    setupChangesWatcher(normalized);
    changesDirtyRoots.delete(normalized);

    const existingInFlight = changesInFlightByRoot.get(normalized);
    if (existingInFlight) {
      changesPendingRerunByRoot.add(normalized);
      return existingInFlight;
    }

    const runRefresh = async (): Promise<void> => {
      const gen = (changesGenerationByRoot.get(normalized) ?? 0) + 1;
      changesGenerationByRoot.set(normalized, gen);

      changesLoading = true;
      emit();

      try {
        const snapshot = await desktop.changes.listChanges(normalized);
        if (disposed || changesGenerationByRoot.get(normalized) !== gen) {
          return;
        }
        changesByWorkspace.set(normalized, snapshot);

        // Update workspace git metadata from snapshot
        workspaces = workspaces.map((w) =>
          w.rootPath === normalized
            ? {
                ...w,
                isGitRepo: snapshot.isGitRepo,
                branch: snapshot.branch,
              }
            : w,
        );
      } catch {
        // Keep previous snapshot on transient errors
      } finally {
        changesInFlightByRoot.delete(normalized);
        if (changesPendingRerunByRoot.delete(normalized) && !disposed) {
          // Run one coalesced trailing refresh for mutations observed while in flight
          void refreshChanges(normalized);
        } else {
          changesLoading = changesInFlightByRoot.size > 0;
          emit();
        }
      }
    };

    const promise = runRefresh();
    changesInFlightByRoot.set(normalized, promise);
    return promise;
  };

  const setChangesPanelOpen = (open: boolean): void => {
    const wasOpen = changesPanelOpen;
    changesPanelOpen = open;
    if (open && !wasOpen) {
      const activeRoot = resolveActiveChangesRoot();
      if (
        activeRoot &&
        (changesDirtyRoots.has(activeRoot) || !changesByWorkspace.has(activeRoot))
      ) {
        void refreshChanges(activeRoot);
      } else if (activeRoot) {
        void refreshChanges(activeRoot);
      }
    }
  };

  const refreshSessionUsage = async (sessionId: string): Promise<void> => {
    const conv = conversations.get(sessionId);
    if (!conv || client.getState() !== "ready") return;
    const usageGuard = captureFieldGuard(sessionId, "usage", conv.sessionEpoch);
    try {
      const usageRes = await client.call<WireUsageGetResult>("usage.get", {
        session_id: sessionId,
      });
      if (!usageRes || !canCommitField(sessionId, "usage", usageGuard)) {
        return;
      }
      const latest = conversations.get(sessionId);
      if (!latest) return;
      const totals = usageRes.totals;
      const reasoningTokens =
        typeof totals?.reasoning === "number"
          ? totals.reasoning
          : typeof totals?.reasoning_tokens === "number"
            ? totals.reasoning_tokens
            : latest.usage?.reasoningTokens;
      const contextTokens =
        (typeof usageRes.context_tokens === "number" && usageRes.context_tokens > 0
          ? usageRes.context_tokens
          : undefined) ??
        (typeof totals?.last_context === "number" ? totals.last_context : undefined) ??
        (typeof usageRes.context_tokens === "number" ? usageRes.context_tokens : undefined);
      const activeModelInfo = latest.models.find(
        (m) => m.ref === latest.currentModelRef,
      );
      conversations.set(sessionId, {
        ...latest,
        usage: {
          inputTokens: totals?.input ?? latest.usage?.inputTokens ?? 0,
          outputTokens: totals?.output ?? latest.usage?.outputTokens ?? 0,
          ...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
          ...(contextTokens !== undefined ? { contextTokens } : {}),
          cacheReadTokens: totals?.cache_read ?? latest.usage?.cacheReadTokens,
          cacheWriteTokens: totals?.cache_write ?? latest.usage?.cacheWriteTokens,
          ...(totals?.requests !== undefined
            ? { requests: totals.requests }
            : latest.usage?.requests !== undefined
              ? { requests: latest.usage.requests }
              : {}),
          contextWindow:
            activeModelInfo?.contextWindow ?? latest.usage?.contextWindow,
        },
      });
      markFieldCommitted(sessionId, "usage", usageGuard);
      emit();
    } catch {
      // Ignore transient usage.get failures
    }
  };

  const refreshSessionMetadata = async (sessionId: string): Promise<void> => {
    const conv = conversations.get(sessionId);
    if (!conv || client.getState() !== "ready") return;

    const epoch = conv.sessionEpoch;
    const modelsGuard = captureFieldGuard(sessionId, "models", epoch);
    const modelGuard = captureFieldGuard(sessionId, "model", epoch);
    const effortGuard = captureFieldGuard(sessionId, "effort", epoch);
    const permsGuard = captureFieldGuard(sessionId, "permissions", epoch);
    const queueGuard = captureFieldGuard(sessionId, "queue", epoch);
    const commandsGuard = captureFieldGuard(sessionId, "commands", epoch);
    const usageGuard = captureFieldGuard(sessionId, "usage", epoch);

    // Each metadata slice commits independently as soon as its own RPC(s) settle,
    // and ONLY if connectionGeneration, sessionEpoch, field eventVersion, AND
    // per-field requestSeq >= lastCommittedSeq all pass.
    const modelsAndEffortTask = (async () => {
      const hasCachedModels =
        cachedModelsGen === modelsGuard.gen && cachedModelsList !== null;
      const [modelsRes, currentModelRes, optionsRes] = await Promise.allSettled([
        // IMPORTANT: mare `llm.list_models` has `additionalProperties: false`
        // and takes `{}` (NO `session_id` key!). Cache non-empty catalog per connection generation.
        hasCachedModels
          ? Promise.resolve(null as WireModelListResult | null)
          : client.call<WireModelListResult>("llm.list_models", {}),
        client.call<WireGetModelResult>("llm.get_model", {
          session_id: sessionId,
        }),
        client.call<Record<string, unknown>>("options.get", {
          session_id: sessionId,
          keys: ["effort"],
        }),
      ]);

      const modelsFresh = canCommitField(sessionId, "models", modelsGuard);
      const modelFresh = canCommitField(sessionId, "model", modelGuard);
      const effortFresh = canCommitField(sessionId, "effort", effortGuard);
      if (!modelsFresh && !modelFresh && !effortFresh) return;

      const latest = conversations.get(sessionId);
      if (!latest) return;

      let models = latest.models;
      if (modelsFresh) {
        if (hasCachedModels && cachedModelsList) {
          models = cachedModelsList;
        } else if (
          modelsRes.status === "fulfilled" &&
          modelsRes.value &&
          Array.isArray(modelsRes.value.data)
        ) {
          models = modelsRes.value.data.map(mapWireModel);
          if (
            models.length > 0 &&
            client.getConnectionGeneration() === modelsGuard.gen
          ) {
            cachedModelsGen = modelsGuard.gen;
            cachedModelsList = models;
          }
        }
      }

      let currentModelRef = latest.currentModelRef;
      let cmEffort: EffortLevel | undefined;
      let cmDefaultEffort: EffortLevel | undefined;
      let cmContextWindow: number | undefined;
      if (
        modelFresh &&
        currentModelRes.status === "fulfilled" &&
        currentModelRes.value
      ) {
        const cm = currentModelRes.value;
        const cmSource = cm.model ?? cm;
        const resolvedRef =
          cm.ref ??
          cm.model?.ref ??
          (cmSource.provider && cmSource.model_id
            ? `${cmSource.provider}/${cmSource.model_id}`
            : undefined);
        if (resolvedRef) {
          currentModelRef = resolvedRef;
        }
        cmEffort = toEffortLevel(cm.effort);
        cmDefaultEffort = toEffortLevel(cmSource.default_effort);
        cmContextWindow = cmSource.context_window;

        // Ensure unlisted/custom active models are always visible and selectable in `models`.
        if (resolvedRef && !models.some((m) => m.ref === resolvedRef)) {
          const provider =
            cmSource.provider ??
            (resolvedRef.includes("/") ? resolvedRef.split("/")[0]! : "custom");
          const modelId =
            cmSource.model_id ??
            (resolvedRef.includes("/")
              ? resolvedRef.slice(resolvedRef.indexOf("/") + 1)
              : resolvedRef);
          const activeSynthetic = mapWireModel({
            ref: resolvedRef,
            model_id: modelId,
            provider,
            name: cmSource.name ?? modelId,
            reasoning: cmSource.reasoning,
            images: cmSource.images,
            available: cmSource.available,
            ready: cmSource.ready,
            efforts: cmSource.efforts,
            default_effort: cmSource.default_effort,
            context_window: cmSource.context_window,
            max_output: cmSource.max_output,
            unavailable_reason: cmSource.unavailable_reason,
            ready_reason: cmSource.ready_reason,
          });
          models = [activeSynthetic, ...models];
        }
      }

      const activeModelInfo = models.find((m) => m.ref === currentModelRef);

      let currentEffort = latest.currentEffort;
      if (effortFresh) {
        const optionsEffort =
          optionsRes.status === "fulfilled" && optionsRes.value
            ? toEffortLevel(optionsRes.value.effort)
            : undefined;
        currentEffort =
          optionsEffort ??
          cmEffort ??
          cmDefaultEffort ??
          activeModelInfo?.defaultEffort ??
          (activeModelInfo && activeModelInfo.efforts.length > 0
            ? activeModelInfo.efforts[0]
            : undefined) ??
          latest.currentEffort;
      }

      const resolvedContextWindow =
        activeModelInfo?.contextWindow ??
        (modelFresh ? cmContextWindow : undefined) ??
        latest.usage?.contextWindow;
      const usage =
        resolvedContextWindow !== undefined &&
        latest.usage &&
        latest.usage.contextWindow !== resolvedContextWindow
          ? { ...latest.usage, contextWindow: resolvedContextWindow }
          : latest.usage;

      conversations.set(sessionId, {
        ...latest,
        models,
        currentModelRef,
        currentEffort,
        usage,
      });
      if (modelsFresh) markFieldCommitted(sessionId, "models", modelsGuard);
      if (modelFresh) markFieldCommitted(sessionId, "model", modelGuard);
      if (effortFresh) markFieldCommitted(sessionId, "effort", effortGuard);
      emit();
    })();

    const permissionsTask = (async () => {
      const [permsListRes, permsGetRes] = await Promise.allSettled([
        client.call<WirePermissionListResult>("permissions.list", {
          session_id: sessionId,
        }),
        client.call<WirePermissionGetResult>("permissions.get", {
          session_id: sessionId,
        }),
      ]);

      if (!canCommitField(sessionId, "permissions", permsGuard)) {
        return;
      }
      const latest = conversations.get(sessionId);
      if (!latest) return;

      let permissionModes = latest.permissionModes;
      if (
        permsListRes.status === "fulfilled" &&
        Array.isArray(permsListRes.value.data)
      ) {
        permissionModes = permsListRes.value.data;
      }

      let currentPermissionMode = latest.currentPermissionMode;
      if (permsGetRes.status === "fulfilled" && permsGetRes.value?.preset) {
        currentPermissionMode = permsGetRes.value.preset;
        permissionModes = permissionModes.map((m) => ({
          ...m,
          current: m.name === currentPermissionMode,
        }));
      } else if (!currentPermissionMode) {
        currentPermissionMode = permissionModes.find((m) => m.current)?.name;
      }

      conversations.set(sessionId, {
        ...latest,
        permissionModes,
        currentPermissionMode,
      });
      markFieldCommitted(sessionId, "permissions", permsGuard);
      emit();
    })();

    const queueTask = (async () => {
      try {
        const queueRes = await client.call<WireQueueListResult>("agent.list_queue", {
          session_id: sessionId,
        });
        if (
          !Array.isArray(queueRes?.data) ||
          !canCommitField(sessionId, "queue", queueGuard)
        ) {
          return;
        }
        const latest = conversations.get(sessionId);
        if (!latest) return;

        const queuedInputs: QueuedInputItem[] = queueRes.data.map((q) => ({
          inputId: q.input_id,
          lane: q.lane,
          text: q.text,
          images: q.images ?? [],
        }));
        conversations.set(sessionId, {
          ...latest,
          queuedInputs,
        });
        markFieldCommitted(sessionId, "queue", queueGuard);
        emit();
      } catch {
        // Ignore transient agent.list_queue failures
      }
    })();

    const commandsTask = (async () => {
      try {
        let slashCommands: SlashCommandInfo[];
        if (
          cachedCommandsGen === commandsGuard.gen &&
          cachedCommandsList !== null
        ) {
          slashCommands = cachedCommandsList;
        } else {
          // IMPORTANT: mare `commands.list` has `additionalProperties: false` and takes `{}`.
          const commandsRes = await client.call<WireCommandsListResult>(
            "commands.list",
            {},
          );
          if (!Array.isArray(commandsRes?.data)) {
            return;
          }
          slashCommands = commandsRes.data
            .filter(isSlashCommandSupportedInGui)
            .map((c) => ({
              name: c.name,
              description: c.description,
              args: c.args,
              autoExecute: c.auto_execute,
              ...(c.local_only !== undefined
                ? { localOnly: c.local_only }
                : {}),
              ...(c.availability !== undefined
                ? { availability: c.availability }
                : {}),
              source: deriveSlashCommandSource(c.name),
            }));
          if (
            slashCommands.length > 0 &&
            client.getConnectionGeneration() === commandsGuard.gen
          ) {
            cachedCommandsGen = commandsGuard.gen;
            cachedCommandsList = slashCommands;
          }
        }
        if (!canCommitField(sessionId, "commands", commandsGuard)) {
          return;
        }
        const latest = conversations.get(sessionId);
        if (!latest) return;

        conversations.set(sessionId, {
          ...latest,
          slashCommands,
        });
        markFieldCommitted(sessionId, "commands", commandsGuard);
        emit();
      } catch {
        // Ignore transient commands.list failures
      }
    })();

    const usageTask = (async () => {
      try {
        const usageRes = await client.call<WireUsageGetResult>("usage.get", {
          session_id: sessionId,
        });
        if (!usageRes || !canCommitField(sessionId, "usage", usageGuard)) {
          return;
        }
        const latest = conversations.get(sessionId);
        if (!latest) return;

        const activeModelInfo = latest.models.find(
          (m) => m.ref === latest.currentModelRef,
        );
        const resolvedContextWindow =
          activeModelInfo?.contextWindow ?? latest.usage?.contextWindow;
        const totals = usageRes.totals;
        const reasoningTokens =
          typeof totals?.reasoning === "number"
            ? totals.reasoning
            : typeof totals?.reasoning_tokens === "number"
              ? totals.reasoning_tokens
              : latest.usage?.reasoningTokens;
        const contextTokens =
          (typeof usageRes.context_tokens === "number" &&
          usageRes.context_tokens > 0
            ? usageRes.context_tokens
            : undefined) ??
          (typeof totals?.last_context === "number"
            ? totals.last_context
            : undefined) ??
          (typeof usageRes.context_tokens === "number"
            ? usageRes.context_tokens
            : undefined);
        conversations.set(sessionId, {
          ...latest,
          usage: {
            inputTokens: totals?.input ?? latest.usage?.inputTokens ?? 0,
            outputTokens: totals?.output ?? latest.usage?.outputTokens ?? 0,
            ...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
            ...(contextTokens !== undefined ? { contextTokens } : {}),
            cacheReadTokens: totals?.cache_read ?? latest.usage?.cacheReadTokens,
            cacheWriteTokens:
              totals?.cache_write ?? latest.usage?.cacheWriteTokens,
            ...(totals?.requests !== undefined
              ? { requests: totals.requests }
              : latest.usage?.requests !== undefined
                ? { requests: latest.usage.requests }
                : {}),
            contextWindow: resolvedContextWindow,
          },
        });
        markFieldCommitted(sessionId, "usage", usageGuard);
        emit();
      } catch {
        // Ignore transient usage.get failures
      }
    })();

    const subagentsTask = (async () => {
      if (!client.hasMethod("subagent.list")) return;
      try {
        const res = await client.call<WireSubagentListResult>("subagent.list", {
          session_id: sessionId,
        });
        if (disposed || !Array.isArray(res?.data)) return;
        const latest = conversations.get(sessionId);
        if (!latest) return;
        const fetched: SubagentSummary[] = [];
        for (const item of res.data) {
          const mapped = mapWireSubagentRecord(item);
          if (mapped) fetched.push(mapped);
        }
        // Merge with existing live progress fields (toolCount/tokens/lastAction) when IDs overlap
        const prevById = new Map(
          (latest.subagents ?? []).map((s) => [s.subagentId, s] as const),
        );
        const merged = fetched.map((sub) => {
          const prev = prevById.get(sub.subagentId);
          return prev
            ? {
                ...prev,
                ...sub,
                ...(sub.lastAction === undefined && prev.lastAction !== undefined
                  ? { lastAction: prev.lastAction }
                  : {}),
                ...(sub.toolCount === undefined && prev.toolCount !== undefined
                  ? { toolCount: prev.toolCount }
                  : {}),
                ...(sub.tokens === undefined && prev.tokens !== undefined
                  ? { tokens: prev.tokens }
                  : {}),
              }
            : sub;
        });
        conversations.set(sessionId, {
          ...latest,
          subagents: merged,
        });
        emit();
      } catch {
        // Ignore transient subagent.list failures
      }
    })();

    await Promise.allSettled([
      modelsAndEffortTask,
      permissionsTask,
      queueTask,
      commandsTask,
      usageTask,
      subagentsTask,
    ]);
  };

  // Wire up 3-mode recovery state machine
  const recovery = new SessionStreamRecovery({
    client,
    async beforeResubscribe(sessionId) {
      // UX 3.1: After a Mare crash + restart, persisted sessions are unloaded in memory.
      // Calling `session.load({ session_id, subscribe: false })` before `events.subscribe`
      // ensures `NotLoaded` never permanently strands sessions in error state.
      if (disposed || client.getState() !== "ready") return;
      try {
        const loadedRec = await client.call<WireSessionRecord>("session.load", {
          session_id: sessionId,
          subscribe: false,
        });
        if (
          loadedRec &&
          typeof loadedRec === "object" &&
          "session_id" in loadedRec
        ) {
          updateSessionSummary(sessionId, mapWireSession(loadedRec));
        }
      } catch {
        // Already loaded or unsupported on older/mock hosts; proceed to authoritative `events.subscribe`.
      }
    },
    onBaselineReady(payload: BaselineHydrationPayload) {
      const summary = sessions.find((s) => s.sessionId === payload.sessionId);
      const existing =
        conversations.get(payload.sessionId) ??
        createEmptyConversation(
          payload.sessionId,
          summary?.cwd ?? activeWorkspaceId ?? "",
          summary?.name ?? "Session",
          payload.sessionEpoch,
        );
      const itemIndex = getItemIndex(payload.sessionId);
      const hydrated = hydrateConversationFromBaseline(
        existing,
        payload,
        getAccumulators(payload.sessionId),
        itemIndex,
      );
      conversations.set(payload.sessionId, hydrated);
      const isConfirmedEmptyInit =
        hydrated.items.length === 0 &&
        !usedSessionIds.has(payload.sessionId) &&
        !summary?.archived &&
        hydrated.status === "idle" &&
        (payload.sessionId === initBlankSessionId ||
          createdEmptySessionIds.has(payload.sessionId));
      if (hydrated.items.length > 0) {
        createdEmptySessionIds.delete(payload.sessionId);
        if (initBlankSessionId === payload.sessionId) {
          initBlankSessionId = null;
        }
        usedSessionIds.add(payload.sessionId);
      } else if (isConfirmedEmptyInit) {
        createdEmptySessionIds.add(payload.sessionId);
      }
      bumpFieldEventVersion(payload.sessionId, "queue");
      if (hydrated.usage !== existing.usage) {
        bumpFieldEventVersion(payload.sessionId, "usage");
      }
      touchSessionLru(payload.sessionId);
      updateSessionSummary(payload.sessionId, {
        sessionEpoch: payload.sessionEpoch,
        status: hydrated.status,
        loaded: true,
        ...(hydrated.items.length > 0
          ? { ephemeral: false }
          : isConfirmedEmptyInit
            ? { ephemeral: true }
            : {}),
      });

      // Reconcile pending approvals & interactions from baseline retained snapshot for active connection
      const currentGen = client.getConnectionGeneration();
      const reconciled = reconcileBaselinePendingInteractions(
        trackedInteractions,
        payload,
        currentGen,
        (id, gen) => client.isReverseRequestActive(id, gen),
      );
      if (reconciled !== trackedInteractions) {
        trackedInteractions = reconciled;
        recomputePendingApprovalCounts();
      }
      rebuildPendingApprovalsFromTracked(payload.sessionId);

      emit();
    },
    onEvent(event) {
      const sid = event.session_id;
      if (!sid) return;
      const summary = sessions.find((s) => s.sessionId === sid);
      const existing =
        conversations.get(sid) ??
        createEmptyConversation(
          sid,
          summary?.cwd ?? activeWorkspaceId ?? "",
          summary?.name ?? "Session",
          event.session_epoch ?? undefined,
        );
      const itemIndex = getItemIndex(sid, existing.items);
      const evData =
        event.data && typeof event.data === "object"
          ? (event.data as Record<string, unknown>)
          : undefined;
      const evTurnId =
        event.turn_id ??
        (typeof evData?.turn_id === "string" ? evData.turn_id : undefined);

      let remainingPendingApprovals = 0;
      if (event.type === "approval/requested") {
        registerPendingApproval(sid, {
          turnId: evTurnId,
          approvalId:
            typeof evData?.approval_id === "string"
              ? evData.approval_id
              : undefined,
          toolCallId:
            typeof evData?.tool_call_id === "string"
              ? evData.tool_call_id
              : undefined,
        });
      } else if (event.type === "approval/resolved") {
        settlePendingApproval(sid, {
          approvalId:
            typeof evData?.approval_id === "string"
              ? evData.approval_id
              : undefined,
          toolCallId:
            typeof evData?.tool_call_id === "string"
              ? evData.tool_call_id
              : undefined,
        });
        remainingPendingApprovals = countPendingApprovals(sid, evTurnId);
      } else if (event.type === "turn/completed") {
        pendingApprovalsBySession.delete(sid);
      }

      const result = applyEventToConversation(
        existing,
        getAccumulators(sid),
        event,
        itemIndex,
        { remainingPendingApprovals },
      );
      if (result.needsRebuild) {
        if (result.shouldRefreshChanges && sid === activeSessionId) {
          void maybeAutoRefreshChanges(existing.cwd);
        }
        return { needsRebuild: true };
      }
      conversations.set(sid, result.conversation);
      if (
        event.type === "turn/started" ||
        event.type === "item/started" ||
        event.type === "item/delta" ||
        event.type === "item/completed" ||
        event.type === "turn/completed"
      ) {
        createdEmptySessionIds.delete(sid);
        usedSessionIds.add(sid);
        const curSummary = sessions.find((s) => s.sessionId === sid);
        if (curSummary?.ephemeral) {
          updateSessionSummary(sid, { ephemeral: false });
        }
      }
      if (!initialPromptBySession.has(sid)) {
        const firstUserItem = result.conversation.items.find(
          (item) => item.kind === "user" && item.text.trim().length > 0,
        );
        if (firstUserItem && firstUserItem.kind === "user") {
          initialPromptBySession.set(sid, firstUserItem.text.trim());
        }
      }
      touchSessionLru(sid);

      // Bump per-field event versions BEFORE scheduling any follow-up metadata/usage fetches
      // so older in-flight RPC snapshots can never overwrite newer authoritative live events.
      switch (event.type) {
        case "queue/changed":
          bumpFieldEventVersion(sid, "queue");
          break;
        case "usage/changed":
          bumpFieldEventVersion(sid, "usage");
          break;
        case "item/completed":
        case "turn/completed":
          if (result.conversation.usage !== existing.usage) {
            bumpFieldEventVersion(sid, "usage");
          }
          break;
        case "model/changed":
          bumpFieldEventVersion(sid, "model");
          break;
        case "llm/model-changed":
          bumpFieldEventVersion(sid, "model");
          if (result.conversation.currentEffort !== existing.currentEffort) {
            bumpFieldEventVersion(sid, "effort");
          }
          break;
        case "llm/params-changed": {
          if (evData?.param === "effort") {
            bumpFieldEventVersion(sid, "effort");
          }
          break;
        }
        case "step/started":
        case "status/changed":
          if (result.conversation.currentModelRef !== existing.currentModelRef) {
            bumpFieldEventVersion(sid, "model");
          }
          break;
        case "permissions/changed":
        case "approval/changed":
          bumpFieldEventVersion(sid, "permissions");
          break;
      }
      const isTurnCompleted = event.type === "turn/completed";
      const markUnread = isTurnCompleted && sid !== activeSessionId;
      if (
        result.sessionStatus !== undefined ||
        result.sessionName !== undefined ||
        result.lastPreview !== undefined ||
        markUnread
      ) {
        if (result.sessionName !== undefined) {
          titleSettledSessionIds.add(sid);
          clearTitleRefreshTimers(sid);
        }
        updateSessionSummary(sid, {
          ...(result.sessionStatus !== undefined
            ? { status: result.sessionStatus }
            : {}),
          ...(result.sessionName !== undefined
            ? { name: result.sessionName }
            : {}),
          ...(result.lastPreview !== undefined
            ? { lastMessagePreview: result.lastPreview }
            : {}),
          ...(markUnread ? { hasUnreadCompletion: true } : {}),
          updatedAtMs: Date.now(),
        });
      }
      if (result.shouldRefreshSessions) {
        void listSessions().catch(() => {});
      }
      if (result.shouldRefreshCommands) {
        cachedCommandsGen = -1;
        cachedCommandsList = null;
        void refreshSessionMetadata(sid);
      }

      if (event.type === "turn/started") {
        if (
          isUntitledSession(sid) &&
          !manualRenamedSessionIds.has(sid) &&
          !titleRefreshTimersBySession.has(sid)
        ) {
          scheduleTitleRefresh(sid, [1200]);
        }
      }

      if (isTurnCompleted) {
        const latestSummary = sessions.find((s) => s.sessionId === sid);
        pushAttentionEvent(
          "completed",
          sid,
          latestSummary?.name || "Turn completed",
          result.lastPreview || latestSummary?.lastMessagePreview || "Response ready",
        );
        // F-1: Stepped auto-title sync after turn completion (session-title plugin
        // updates index.sqlite with an immediate fallback title and then an async LLM title).
        const curSummaryForTitle = sessions.find((s) => s.sessionId === sid);
        const curNameForTitle = curSummaryForTitle?.name?.trim() ?? "";
        const needsAutoTitle =
          isUntitledSession(sid) ||
          isPromptPrefixFallbackTitle(
            curNameForTitle,
            initialPromptBySession.get(sid),
          );
        if (
          !manualRenamedSessionIds.has(sid) &&
          !titleSettledSessionIds.has(sid) &&
          (needsAutoTitle || curNameForTitle.length > 0)
        ) {
          clearTitleRefreshTimers(sid);
          void refreshSessionTitle(sid);
          scheduleTitleRefresh(sid, [1500, 5000, 12000]);
        }
      }

      // Coalesce high-frequency item/delta UI notifications to animation frames;
      // flush synchronously on item/completed, turn/completed, and all other lifecycle events.
      if (event.type === "item/delta" && result.sessionStatus === undefined) {
        scheduleDeltaEmit();
      } else {
        emit();
      }

      if (result.shouldRefreshChanges && sid === activeSessionId) {
        if (event.type === "item/completed") {
          scheduleDebouncedChangesRefresh(result.conversation.cwd);
        } else {
          void maybeAutoRefreshChanges(result.conversation.cwd);
        }
      }
      if (
        (result.shouldRefreshPermissions || result.shouldRefreshModels) &&
        sid === activeSessionId
      ) {
        void refreshSessionMetadata(sid);
      } else if (result.shouldRefreshUsage && sid === activeSessionId) {
        void refreshSessionUsage(sid);
      }
    },
    onError(sessionId, err) {
      // Keep session-level recovery errors scoped to the conversation view instead of
      // hijacking the global connection banner (UX 3.1).
      const message = formatUserError(err, "Failed to sync session stream.");
      const conv = conversations.get(sessionId);
      if (conv) {
        conversations.set(sessionId, {
          ...conv,
          status: "error",
          isLoading: false,
          stopping: false,
          errorMessage: message,
        });
        updateSessionSummary(sessionId, { status: "error" });
      } else {
        connectionError = message;
      }
      emit();
    },
  });

  const bindListeners = () => {
    if (unsubState) return;

    unsubState = client.onStateChange((next) => {
      connectionState = next;
      connectionError = client.getLastError();
      emit();
    });

    unsubGeneration = client.onGenerationChange((newGen) => {
      // Invalidate per-connection-generation catalog caches
      if (cachedModelsGen !== newGen) {
        cachedModelsGen = -1;
        cachedModelsList = null;
      }
      if (cachedCommandsGen !== newGen) {
        cachedCommandsGen = -1;
        cachedCommandsList = null;
      }
      if (autoTitlePluginSupportedGen !== newGen) {
        autoTitlePluginSupportedGen = -1;
        autoTitlePluginSupported = null;
        autoTitleProbeInFlight = null;
      }
      // Invalidate all pending interactions from older generations immediately!
      const staleSessions = new Set<string>();
      const kept: TrackedPendingInteraction[] = [];
      for (const entry of trackedInteractions) {
        if (entry.generation === newGen) {
          kept.push(entry);
        } else if (
          entry.interaction.kind === "approval" &&
          entry.interaction.sessionId
        ) {
          staleSessions.add(entry.interaction.sessionId);
          settlePendingApproval(entry.interaction.sessionId, {
            approvalId: entry.interaction.approvalId,
            toolCallId: entry.interaction.toolCallId,
            requestId: entry.interaction.requestId,
          });
        }
      }
      const changed = kept.length !== trackedInteractions.length;
      trackedInteractions = kept;
      for (const sid of staleSessions) {
        recomputeApprovalStatusForSession(sid);
      }
      if (changed) {
        recomputePendingApprovalCounts();
        emit();
      }
    });

    unsubReverse = client.onReverseRequest((request) => {
      if (request.method === "$/cancel_request") {
        const targetId = request.params.id;
        const removed = trackedInteractions.filter(
          (t) => t.interaction.requestId === targetId,
        );
        if (removed.length > 0) {
          trackedInteractions = trackedInteractions.filter(
            (t) => t.interaction.requestId !== targetId,
          );
          for (const entry of removed) {
            if (
              entry.interaction.kind === "approval" &&
              entry.interaction.sessionId
            ) {
              settlePendingApproval(entry.interaction.sessionId, {
                approvalId: entry.interaction.approvalId,
                toolCallId: entry.interaction.toolCallId,
                requestId: entry.interaction.requestId,
              });
              recomputeApprovalStatusForSession(entry.interaction.sessionId);
            }
          }
          recomputePendingApprovalCounts();
          emit();
        }
        return;
      }

      const gen = client.getConnectionGeneration();
      const interaction = reverseRequestToPendingInteraction(
        request,
        Date.now(),
        gen,
      );
      if (!interaction) return;

      trackedInteractions = [
        ...trackedInteractions.filter(
          (t) => t.interaction.requestId !== interaction.requestId,
        ),
        { generation: gen, interaction },
      ];
      if (interaction.kind === "approval" && interaction.sessionId) {
        registerPendingApproval(interaction.sessionId, {
          turnId: interaction.turnId ?? undefined,
          approvalId: interaction.approvalId ?? undefined,
          toolCallId: interaction.toolCallId ?? undefined,
          requestId: interaction.requestId,
          generation: gen,
        });
      }
      recomputePendingApprovalCounts();
      const targetSessionId = interaction.sessionId ?? activeSessionId ?? "";
      const targetSummary = targetSessionId
        ? sessions.find((s) => s.sessionId === targetSessionId)
        : undefined;
      pushAttentionEvent(
        "approval",
        targetSessionId,
        targetSummary?.name || "Approval needed",
        summarizeInteractionForAttention(interaction),
      );
      emit();
    });

    unsubNotification = client.onNotification((notif) => {
      if (notif.method === "ui/select-updated") {
        const updated = applySelectUpdated(trackedInteractions, notif.params);
        if (updated !== trackedInteractions) {
          trackedInteractions = updated;
          emit();
        }
      } else if (notif.method === "ui/select-closed") {
        const updated = applySelectClosed(trackedInteractions, notif.params);
        if (updated !== trackedInteractions) {
          trackedInteractions = updated;
          emit();
        }
      } else if (
        notif.method === "ui.responder_changed" &&
        notif.params &&
        typeof notif.params === "object"
      ) {
        const params = notif.params as {
          session_id?: unknown;
          responder?: unknown;
        };
        const targetSid =
          typeof params.session_id === "string" ? params.session_id : undefined;
        if (
          typeof params.responder === "boolean" &&
          (!targetSid || targetSid === activeSessionId)
        ) {
          emitToast({
            tone: params.responder ? "info" : "warning",
            message: params.responder
              ? "Interactive approval control restored for this session."
              : "Another client took over interactive approvals for this session.",
          });
        }
      } else if (
        notif.method === "ui.notify" &&
        notif.params &&
        typeof notif.params === "object"
      ) {
        const params = notif.params as {
          session_id?: unknown;
          text?: unknown;
          level?: unknown;
        };
        const targetSid =
          typeof params.session_id === "string" ? params.session_id : undefined;
        const text =
          typeof params.text === "string" ? params.text.trim() : "";
        if (text && (!targetSid || targetSid === activeSessionId)) {
          const rawLevel =
            typeof params.level === "string" ? params.level.toLowerCase() : "";
          const tone =
            rawLevel === "error" ||
            rawLevel === "warning" ||
            rawLevel === "success"
              ? rawLevel
              : "info";
          emitToast({ tone, message: text });
        }
      } else if (
        notif.method === "ui.overlay" &&
        notif.params &&
        typeof notif.params === "object"
      ) {
        const params = notif.params as {
          session_id?: unknown;
          title?: unknown;
          node?: unknown;
          open?: unknown;
          context?: unknown;
          opening_id?: unknown;
        };
        const targetSid =
          (typeof params.session_id === "string"
            ? params.session_id
            : undefined) ?? activeSessionId;
        if (!targetSid) return;
        const cur = conversations.get(targetSid);
        if (!cur) return;
        if (params.open === false) {
          if (cur.activeUiOverlay) {
            conversations.set(targetSid, {
              ...cur,
              activeUiOverlay: null,
            });
            emit();
          }
        } else if (typeof params.title === "string") {
          const overlay: ActiveUiOverlay = {
            ...(typeof params.opening_id === "string"
              ? { id: params.opening_id }
              : {}),
            sessionId: targetSid,
            title: params.title,
            node: params.node,
            ...(params.context !== undefined
              ? { context: params.context }
              : {}),
          };
          conversations.set(targetSid, {
            ...cur,
            activeUiOverlay: overlay,
          });
          emit();
        }
      } else if (
        notif.method === "ui.set_editor" &&
        notif.params &&
        typeof notif.params === "object"
      ) {
        const params = notif.params as {
          session_id?: unknown;
          text?: unknown;
          keep_draft?: unknown;
          prepend?: unknown;
        };
        if (
          typeof params.text === "string" &&
          typeof window !== "undefined" &&
          typeof CustomEvent !== "undefined"
        ) {
          const detail: MareSetEditorEventDetail = {
            ...(typeof params.session_id === "string"
              ? { sessionId: params.session_id }
              : {}),
            text: params.text,
            ...(typeof params.keep_draft === "boolean"
              ? { keepDraft: params.keep_draft }
              : {}),
            ...(typeof params.prepend === "boolean"
              ? { prepend: params.prepend }
              : {}),
          };
          window.dispatchEvent(new CustomEvent(MARE_SET_EDITOR_EVENT, { detail }));
        }
      }
    });

    unsubReconnect = client.onReconnect((init) => {
      void bootstrapAfterConnect(init, true);
    });

    unsubTokenRotated = client.onTokenRotated(() => {
      connectionError =
        client.getLastError() ??
        "Authentication token rotated (WebSocket close 4001). Reconnecting...";
      emit();
    });

    unsubTheme = desktop.theme.onResolvedChange(() => {
      emit();
    });

    const initialPrefs = getPreferencesSnapshot();
    lastAutoTitlePrefEnabled = initialPrefs.autoTitleEnabled;
    lastAutoTitlePrefModel = initialPrefs.autoTitleModel;
    unsubPrefs = subscribeUserPreferences(() => {
      const next = getPreferencesSnapshot();
      if (
        next.autoTitleEnabled !== lastAutoTitlePrefEnabled ||
        next.autoTitleModel !== lastAutoTitlePrefModel
      ) {
        lastAutoTitlePrefEnabled = next.autoTitleEnabled;
        lastAutoTitlePrefModel = next.autoTitleModel;
        void syncAutoTitleOptions(activeSessionId);
      }
    });
  };

  const unbindListeners = () => {
    unsubState?.();
    unsubGeneration?.();
    unsubReverse?.();
    unsubNotification?.();
    unsubReconnect?.();
    unsubTokenRotated?.();
    unsubTheme?.();
    unsubPrefs?.();
    unsubState = null;
    unsubGeneration = null;
    unsubReverse = null;
    unsubNotification = null;
    unsubReconnect = null;
    unsubTokenRotated = null;
    unsubTheme = null;
    unsubPrefs = null;
  };

  bindListeners();

  // Paginated session.list { all: true }
  const listSessions = async (): Promise<SessionSummary[]> => {
    const collected: SessionSummary[] = [];
    let cursor: string | undefined = undefined;

    for (;;) {
      const res: WireSessionListResult = await client.call<WireSessionListResult>(
        "session.list",
        {
          all: true,
          ...(cursor ? { cursor } : {}),
        },
      );
      if (Array.isArray(res.data)) {
        collected.push(...res.data.map(mapWireSession));
      }
      if (!res.next_cursor) {
        break;
      }
      cursor = res.next_cursor;
    }

    // Preserve local preview/pending/unread/ephemeral state for already-known sessions
    const prevById = new Map(sessions.map((s) => [s.sessionId, s]));
    sessions = collected.map((next) => {
      const prev = prevById.get(next.sessionId);
      const isLocalEphemeral =
        createdEmptySessionIds.has(next.sessionId) &&
        !usedSessionIds.has(next.sessionId);
      return {
        ...next,
        ...(isLocalEphemeral ? { ephemeral: true } : {}),
        lastMessagePreview: prev?.lastMessagePreview ?? next.lastMessagePreview,
        pendingApprovalCount: prev?.pendingApprovalCount ?? 0,
        ...(prev?.hasUnreadCompletion !== undefined
          ? { hasUnreadCompletion: prev.hasUnreadCompletion }
          : {}),
      };
    });

    // Discover workspaces from sessions in parallel without mutating trust (UX 3.3)
    const uniqueRoots = new Set<string>(sessions.map((s) => s.cwd));
    await Promise.all(
      Array.from(uniqueRoots).map((root) => ensureWorkspaceKnown(root, true)),
    );

    emit();
    return sessions;
  };

  const attachUiBridge = async (sessionId: string | null): Promise<void> => {
    if (!sessionId || disposed) return;
    try {
      await client.call("ui.attach", { session_id: sessionId });
    } catch {
      // Older or mock Mare hosts may not implement `ui.attach`; continue gracefully.
    }
  };

  const selectSession = async (sessionId: string): Promise<void> => {
    const myVersion = ++selectionVersion;

    let summary = sessions.find((s) => s.sessionId === sessionId);
    if (!summary) {
      await listSessions();
      if (disposed || selectionVersion !== myVersion) return;
      summary = sessions.find((s) => s.sessionId === sessionId);
      if (!summary) return;
    }

    // Load the session in mare if not currently loaded in memory
    if (!summary.loaded) {
      const loadedRec = await client.call<WireSessionRecord>("session.load", {
        session_id: sessionId,
        subscribe: false,
      });
      if (disposed || selectionVersion !== myVersion) return;
      summary = mapWireSession(loadedRec);
      updateSessionSummary(sessionId, summary);
    }

    if (disposed || selectionVersion !== myVersion) return;

    setActiveSessionId(sessionId);
    activeWorkspaceId = summary.cwd;
    updateSessionSummary(sessionId, { hasUnreadCompletion: false });

    const createdPlaceholder = !conversations.has(sessionId);
    if (createdPlaceholder) {
      conversations.set(sessionId, {
        ...createEmptyConversation(
          sessionId,
          summary.cwd,
          summary.name ?? "Session",
          summary.sessionEpoch,
        ),
        isLoading: true,
      });
    }
    touchSessionLru(sessionId);
    emit();

    let subResult: { mode: string };
    try {
      subResult = await recovery.subscribe(sessionId, SESSION_SUBSCRIBE_FILTER);
    } catch (err) {
      if (!disposed) {
        const cur = conversations.get(sessionId);
        if (cur) {
          conversations.set(sessionId, {
            ...cur,
            isLoading: false,
            errorMessage: formatUserError(err, "Failed to load session."),
          });
          emit();
        }
      }
      throw err;
    }
    if (disposed || selectionVersion !== myVersion) return;

    if (subResult.mode !== "baseline") {
      const cur = conversations.get(sessionId);
      if (cur?.isLoading) {
        conversations.set(sessionId, { ...cur, isLoading: false });
        emit();
      }
    }

    await Promise.all([
      attachUiBridge(sessionId),
      refreshSessionMetadata(sessionId),
      maybeAutoRefreshChanges(summary.cwd),
      syncAutoTitleOptions(sessionId),
    ]);
  };

  const bootstrapAfterConnect = async (
    init: InitializeResult,
    isReconnect: boolean,
  ): Promise<void> => {
    if (disposed) return;

    try {
      await listSessions();
    } catch {
      // Proceed even if session.list fails
    }

    if (disposed) return;

    const preExistingSessionIds = new Set(sessions.map((s) => s.sessionId));

    if (init.session?.cwd) {
      await ensureWorkspaceKnown(init.session.cwd, true);
      const existingInit = sessions.find(
        (s) => s.sessionId === init.session!.session_id,
      );
      const isAutoBlank =
        !init.session.name && !(existingInit?.name?.trim());
      if (!existingInit) {
        if (isAutoBlank) {
          createdEmptySessionIds.add(init.session.session_id);
          initBlankSessionId = init.session.session_id;
        }
        updateSessionSummary(init.session.session_id, {
          sessionEpoch: init.session.session_epoch,
          cwd: normalizePath(init.session.cwd),
          name: init.session.name ?? undefined,
          loaded: true,
          status: "idle",
          ...(isAutoBlank ? { ephemeral: true } : {}),
        });
      } else if (
        isAutoBlank &&
        !existingInit.archived &&
        existingInit.status === "idle" &&
        !usedSessionIds.has(init.session.session_id) &&
        (conversations.get(init.session.session_id)?.items.length ?? 0) === 0
      ) {
        // Live Mare 1.0.0 cold boot already includes its freshly created blank `init.session`
        // in `session.list` (`name: null`, 0 entries). Mark it ephemeral until baseline/prompt
        // proves it has messages so `+ New` highlights cleanly and no fake row appears!
        createdEmptySessionIds.add(init.session.session_id);
        initBlankSessionId = init.session.session_id;
        updateSessionSummary(init.session.session_id, { ephemeral: true });
      }
    }

    if (isReconnect && activeSessionId) {
      await recovery.resubscribeAll();
      await Promise.all([
        attachUiBridge(activeSessionId),
        refreshSessionMetadata(activeSessionId),
        syncAutoTitleOptions(activeSessionId),
      ]);
      const cwd = resolveActiveChangesRoot();
      if (cwd) {
        void maybeAutoRefreshChanges(cwd);
      }
      return;
    }

    // B-1: Restore activeSessionId across Cmd+R reload from sessionStorage if still present
    const persistedSessionId = !activeSessionId
      ? readPersistedActiveSessionId()
      : null;
    if (
      persistedSessionId &&
      sessions.some((s) => s.sessionId === persistedSessionId)
    ) {
      await selectSession(persistedSessionId);
      return;
    }

    // B-3 & UX 2.9: On cold boot (no valid persisted session), prioritize explicit
    // launch workspace (`options.launchCwd` / `init.session.cwd`) over older unrelated workspaces,
    // and prefer the most recent saved non-archived session in that workspace over an auto blank session.
    const explicitLaunchCwd = options.launchCwd
      ? normalizePath(options.launchCwd)
      : init.session?.cwd
        ? normalizePath(init.session.cwd)
        : null;

    if (explicitLaunchCwd) {
      await ensureWorkspaceKnown(explicitLaunchCwd, true);
    }

    const launchCwd = explicitLaunchCwd ?? (workspaces[0]?.rootPath ?? null);
    const savedInLaunch = sessions
      .filter(
        (s) =>
          !s.archived &&
          !s.ephemeral &&
          (!launchCwd || s.cwd === launchCwd) &&
          s.sessionId !== init.session?.session_id,
      )
      .sort((a, b) => b.updatedAtMs - a.updatedAtMs);
    const initRec = init.session
      ? sessions.find((s) => s.sessionId === init.session!.session_id)
      : undefined;
    const initWasAutoEphemeral = Boolean(
      init.session &&
        !init.session.name &&
        (!preExistingSessionIds.has(init.session.session_id) ||
          initRec?.ephemeral),
    );
    const initMatchesExplicitLaunch = Boolean(
      init.session &&
        (!options.launchCwd ||
          (init.session.cwd &&
            normalizePath(init.session.cwd) ===
              normalizePath(options.launchCwd))),
    );
    const firstNonArchived =
      sessions.find((s) => !s.archived && !s.ephemeral) ??
      sessions.find((s) => !s.archived);

    // If an explicit launchCwd was passed (e.g. MARE_CWD) and no saved/init session matches it yet,
    // open an ephemeral session in that workspace rather than jumping to an unrelated older workspace!
    if (
      !activeSessionId &&
      options.launchCwd &&
      explicitLaunchCwd &&
      savedInLaunch.length === 0 &&
      !initMatchesExplicitLaunch
    ) {
      await controller.session.createSession(explicitLaunchCwd);
      return;
    }

    const initialSessionId =
      activeSessionId ??
      (explicitLaunchCwd &&
      savedInLaunch.length > 0 &&
      (initWasAutoEphemeral || !initMatchesExplicitLaunch)
        ? savedInLaunch[0]!.sessionId
        : initMatchesExplicitLaunch
          ? init.session?.session_id
          : undefined) ??
      firstNonArchived?.sessionId ??
      sessions[0]?.sessionId ??
      null;

    if (initialSessionId) {
      await selectSession(initialSessionId);
    } else if (workspaces.length > 0) {
      activeWorkspaceId = workspaces[0]!.id;
      emit();
      void maybeAutoRefreshChanges(workspaces[0]!.rootPath);
    }
  };

  const connect = async (): Promise<InitializeResult> => {
    // Support clean StrictMode remount / disconnect-reconnect cycling
    if (disposed) {
      disposed = false;
      recovery.reactivate();
      bindListeners();
    } else if (!unsubState) {
      bindListeners();
    }

    const init = await client.connect();
    if (!disposed) {
      await bootstrapAfterConnect(init, false);
    }
    return init;
  };

  const disconnect = async (): Promise<void> => {
    cancelPendingRaf();
    clearTitleRefreshTimers();
    clearChangesDebounceTimers();
    createSessionInFlightByCwd.clear();
    cachedModelsGen = -1;
    cachedModelsList = null;
    cachedCommandsGen = -1;
    cachedCommandsList = null;
    autoTitlePluginSupportedGen = -1;
    autoTitlePluginSupported = null;
    autoTitleProbeInFlight = null;
    if (lastReportedBusy) {
      lastReportedBusy = false;
      desktop.setBusyState?.(false);
    }
    manualRenamedSessionIds.clear();
    titleSettledSessionIds.clear();
    initialPromptBySession.clear();
    titleRefreshRequestGenBySession.clear();
    createdEmptySessionIds.clear();
    initBlankSessionId = null;
    usedSessionIds.clear();
    unsubChangesWatch?.();
    unsubChangesWatch = null;
    watchedWorkspaceRoot = null;
    await client.disconnect();
  };

  const requireActiveSessionId = (): string => {
    if (!activeSessionId) {
      throw new Error("No active session selected");
    }
    return activeSessionId;
  };

  const controller: LiveMareAppController = {
    client,
    recovery,
    connect,
    disconnect,
    setChangesPanelOpen,
    getState: () => state,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    session: {
      listSessions,

      async createSession(cwd: string, opts?: { name?: string }) {
        const normalizedCwd = normalizePath(cwd);
        // Sol P1 #1: Per-normalized-cwd single-flight deduplication so rapid concurrent
        // `+` / `Cmd+N` clicks never spawn duplicate empty sessions.
        if (!opts?.name) {
          const inFlight = createSessionInFlightByCwd.get(normalizedCwd);
          if (inFlight) {
            return inFlight;
          }
        }

        const runCreate = async (): Promise<SessionSummary> => {
          // Reuse an existing known-empty session in the same workspace whenever
          // no explicit custom name was requested so repeated `+` / `Cmd+N` clicks
          // never spam duplicate empty "New session" entries.
          if (!opts?.name) {
            const reusable = findReusableEmptySession(normalizedCwd);
            if (reusable) {
              await ensureWorkspaceKnown(normalizedCwd, true);
              await selectSession(reusable.sessionId);
              return (
                sessions.find((s) => s.sessionId === reusable.sessionId) ??
                reusable
              );
            }
          }

          const myVersion = ++selectionVersion;
          await ensureWorkspaceKnown(normalizedCwd, true);

          // Always pass `subscribe: false` on `session.create`, then subscribe explicitly!
          // Include a stable `request_id` so retries remain idempotent across transient reconnects.
          const created = await client.call<WireSessionRecord>("session.create", {
            cwd: normalizedCwd,
            subscribe: false,
            request_id: makeIdempotentRequestId("session-create"),
            ...(opts?.name ? { name: opts.name } : {}),
          });
          const mapped = mapWireSession(created);
          const summary: SessionSummary = {
            ...mapped,
            ...(!opts?.name ? { ephemeral: true } : {}),
          };
          const otherEphemeralIds = !opts?.name
            ? sessions
                .filter(
                  (s) =>
                    s.sessionId !== summary.sessionId &&
                    s.ephemeral === true &&
                    isSessionKnownEmpty(s.sessionId) &&
                    !usedSessionIds.has(s.sessionId) &&
                    (conversations.get(s.sessionId)?.items.length ?? 0) === 0,
                )
                .map((s) => s.sessionId)
            : [];
          createdEmptySessionIds.add(summary.sessionId);
          sessions = [
            summary,
            ...sessions.filter((s) => s.sessionId !== summary.sessionId),
          ];
          conversations.set(
            summary.sessionId,
            createEmptyConversation(
              summary.sessionId,
              summary.cwd,
              summary.name ?? "New session",
              summary.sessionEpoch,
            ),
          );
          touchSessionLru(summary.sessionId);

          if (!disposed && selectionVersion === myVersion) {
            setActiveSessionId(summary.sessionId);
            activeWorkspaceId = summary.cwd;
          }
          emit();

          if (disposed || selectionVersion !== myVersion) return summary;

          // B-2 + C-1 + Sol #3: Keep at most ONE ephemeral placeholder session across workspaces,
          // ONLY when this create still owns the latest `selectionVersion`, and NEVER delete
          // the currently active session or any session with messages or an unsent draft!
          for (const staleId of otherEphemeralIds) {
            if (disposed || selectionVersion !== myVersion) break;
            if (
              staleId !== activeSessionId &&
              sessions.some((s) => s.sessionId === staleId) &&
              isSessionKnownEmpty(staleId) &&
              !usedSessionIds.has(staleId) &&
              (conversations.get(staleId)?.items.length ?? 0) === 0 &&
              !hasNonEmptySessionDraft(staleId)
            ) {
              try {
                await controller.session.deleteSession?.(staleId);
              } catch {
                // Best-effort cleanup of superseded ephemeral session
              }
            }
          }

          if (disposed || selectionVersion !== myVersion) return summary;

          await recovery.subscribe(summary.sessionId, SESSION_SUBSCRIBE_FILTER);
          if (disposed || selectionVersion !== myVersion) return summary;

          await Promise.all([
            attachUiBridge(summary.sessionId),
            refreshSessionMetadata(summary.sessionId),
            maybeAutoRefreshChanges(summary.cwd),
            syncAutoTitleOptions(summary.sessionId),
          ]);
          return summary;
        };

        if (!opts?.name) {
          const promise = runCreate().finally(() => {
            if (createSessionInFlightByCwd.get(normalizedCwd) === promise) {
              createSessionInFlightByCwd.delete(normalizedCwd);
            }
          });
          createSessionInFlightByCwd.set(normalizedCwd, promise);
          return promise;
        }
        return runCreate();
      },

      selectSession,

      async renameSession(
        sessionId: string,
        name: string,
      ): Promise<SessionSummary> {
        const trimmed = name.trim();
        const wasManual = manualRenamedSessionIds.has(sessionId);
        const wasSettled = titleSettledSessionIds.has(sessionId);
        manualRenamedSessionIds.add(sessionId);
        titleSettledSessionIds.add(sessionId);
        titleRefreshRequestGenBySession.set(
          sessionId,
          (titleRefreshRequestGenBySession.get(sessionId) ?? 0) + 1,
        );
        clearTitleRefreshTimers(sessionId);
        let updated: WireSessionRecord;
        try {
          updated = await client.call<WireSessionRecord>("session.update", {
            session_id: sessionId,
            name: trimmed,
          });
        } catch (err) {
          if (!wasManual) manualRenamedSessionIds.delete(sessionId);
          if (!wasSettled) titleSettledSessionIds.delete(sessionId);
          emitToast({
            tone: "error",
            message: formatUserError(err, "Failed to rename session."),
          });
          throw err;
        }
        const mapped = mapWireSession(updated);
        const existingSummary = sessions.find((s) => s.sessionId === sessionId);
        const merged: SessionSummary = {
          ...existingSummary,
          ...mapped,
          name: mapped.name ?? (trimmed || undefined),
          lastMessagePreview:
            existingSummary?.lastMessagePreview ?? mapped.lastMessagePreview,
          pendingApprovalCount: existingSummary?.pendingApprovalCount ?? 0,
          hasUnreadCompletion: existingSummary?.hasUnreadCompletion,
        };
        updateSessionSummary(sessionId, merged);

        const conv = conversations.get(sessionId);
        if (conv) {
          conversations.set(sessionId, {
            ...conv,
            title: merged.name ?? conv.title,
          });
        }
        emit();
        return merged;
      },

      async searchSessions(
        query: string,
        opts?: { limit?: number },
      ): Promise<SessionSearchHit[]> {
        const trimmed = query.trim();
        if (!trimmed) return [];
        const res = await client.call<WireSessionSearchResult>("session.search", {
          query: trimmed,
          limit: opts?.limit ?? 25,
        });
        if (!Array.isArray(res?.data)) return [];
        return res.data.map((hit) => ({
          sessionId: hit.session_id,
          title: hit.title ?? "",
          snippet: hit.snippet ?? "",
          ...(hit.item_id ? { itemId: hit.item_id } : {}),
          ...(typeof hit.updated_at_ms === "number"
            ? { updatedAtMs: hit.updated_at_ms }
            : {}),
          ...(typeof hit.archived === "boolean"
            ? { archived: hit.archived }
            : {}),
        }));
      },

      async closeSession(sessionId: string) {
        const summary = sessions.find((s) => s.sessionId === sessionId);
        await client.call("session.close", {
          session_id: sessionId,
          ...(summary?.sessionEpoch
            ? { expected_epoch: summary.sessionEpoch }
            : {}),
        });
        recovery.forgetSession(sessionId);
        updateSessionSummary(sessionId, { loaded: false, status: "idle" });
        emit();
      },

      async archiveSession(sessionId: string) {
        try {
          await client.call("session.archive", { session_id: sessionId });
        } catch (err) {
          emitToast({
            tone: "error",
            message: formatUserError(err, "Failed to archive session."),
          });
          throw err;
        }
        createdEmptySessionIds.delete(sessionId);
        clearTitleRefreshTimers(sessionId);
        updateSessionSummary(sessionId, { archived: true });
        if (activeSessionId === sessionId) {
          selectionVersion += 1;
          const fallback = sessions.find(
            (s) => s.sessionId !== sessionId && !s.archived,
          );
          setActiveSessionId(fallback?.sessionId ?? null);
          if (fallback) {
            void selectSession(fallback.sessionId);
          }
        }
        emit();
      },

      async unarchiveSession(sessionId: string) {
        try {
          await client.call("session.unarchive", { session_id: sessionId });
        } catch (err) {
          emitToast({
            tone: "error",
            message: formatUserError(err, "Failed to unarchive session."),
          });
          throw err;
        }
        updateSessionSummary(sessionId, { archived: false });
        emit();
      },

      async deleteSession(sessionId: string) {
        try {
          await client.call("session.delete", { session_id: sessionId });
        } catch (err) {
          // B-2: Treat RPC -32004 / "no session matches" (e.g. unsaved ephemeral session)
          // as idempotent success — silently remove locally without surfacing an error toast!
          if (!isSessionNotFoundRpcError(err)) {
            emitToast({
              tone: "error",
              message: formatUserError(err, "Failed to delete session."),
            });
            throw err;
          }
        }
        recovery.forgetSession(sessionId);
        sessionLruOrder.delete(sessionId);
        conversations.delete(sessionId);
        accumulatorsBySession.delete(sessionId);
        itemIndicesBySession.delete(sessionId);
        fieldGuardsBySession.delete(sessionId);
        pendingApprovalsBySession.delete(sessionId);
        createdEmptySessionIds.delete(sessionId);
        usedSessionIds.delete(sessionId);
        manualRenamedSessionIds.delete(sessionId);
        titleSettledSessionIds.delete(sessionId);
        initialPromptBySession.delete(sessionId);
        titleRefreshRequestGenBySession.delete(sessionId);
        clearTitleRefreshTimers(sessionId);
        sessions = sessions.filter((s) => s.sessionId !== sessionId);
        if (activeSessionId === sessionId) {
          selectionVersion += 1;
          const fallback = sessions.find((s) => !s.archived) ?? sessions[0];
          setActiveSessionId(fallback?.sessionId ?? null);
          if (fallback) {
            void selectSession(fallback.sessionId);
          }
        }
        emit();
      },

      async forkSession(
        sessionId: string,
        beforeItemIdOrOpts?: string | { beforeItemId?: string },
      ) {
        const beforeItemId =
          typeof beforeItemIdOrOpts === "string"
            ? beforeItemIdOrOpts
            : beforeItemIdOrOpts?.beforeItemId;
        const myVersion = ++selectionVersion;
        const summary = sessions.find((s) => s.sessionId === sessionId);
        let forked: WireSessionRecord;
        try {
          forked = await client.call<WireSessionRecord>("session.fork", {
            session_id: sessionId,
            subscribe: false,
            ...(summary?.sessionEpoch
              ? { expected_epoch: summary.sessionEpoch }
              : {}),
            ...(beforeItemId ? { before_item_id: beforeItemId } : {}),
          });
        } catch (err) {
          emitToast({
            tone: "error",
            message: formatUserError(err, "Failed to fork session."),
          });
          throw err;
        }
        const nextSummary = mapWireSession(forked);
        sessions = [
          nextSummary,
          ...sessions.filter((s) => s.sessionId !== nextSummary.sessionId),
        ];
        conversations.set(
          nextSummary.sessionId,
          createEmptyConversation(
            nextSummary.sessionId,
            nextSummary.cwd,
            nextSummary.name ?? "Forked session",
            nextSummary.sessionEpoch,
          ),
        );
        touchSessionLru(nextSummary.sessionId);

        if (!disposed && selectionVersion === myVersion) {
          setActiveSessionId(nextSummary.sessionId);
          activeWorkspaceId = nextSummary.cwd;
        }
        emit();

        if (disposed || selectionVersion !== myVersion) return nextSummary;

        await recovery.subscribe(
          nextSummary.sessionId,
          SESSION_SUBSCRIBE_FILTER,
        );
        await Promise.all([
          attachUiBridge(nextSummary.sessionId),
          refreshSessionMetadata(nextSummary.sessionId),
        ]);
        return nextSummary;
      },

      async rewindSession(
        sessionId: string,
        opts?: { beforeItemId?: string; restoreFiles?: boolean; summarize?: boolean },
      ) {
        const summary = sessions.find((s) => s.sessionId === sessionId);
        let rewound: WireSessionRecord;
        try {
          rewound = await client.call<WireSessionRecord>("session.rewind", {
            session_id: sessionId,
            ...(summary?.sessionEpoch
              ? { expected_epoch: summary.sessionEpoch }
              : {}),
            ...(opts?.beforeItemId ? { before_item_id: opts.beforeItemId } : {}),
            ...(opts?.restoreFiles !== undefined
              ? { restore_files: opts.restoreFiles }
              : {}),
            ...(opts?.summarize !== undefined ? { summarize: opts.summarize } : {}),
          });
        } catch (err) {
          emitToast({
            tone: "error",
            message: formatUserError(err, "Failed to rewind session."),
          });
          throw err;
        }
        const nextSummary = mapWireSession(rewound);
        updateSessionSummary(sessionId, nextSummary);
        await recovery.rebuild(sessionId);
        await maybeAutoRefreshChanges(nextSummary.cwd);
        return nextSummary;
      },

      async addWorkspace(rootPath: string) {
        const myVersion = ++selectionVersion;
        // Directory selection ONLY queries `workspace.get`; NEVER mutates trust automatically!
        const ws = await ensureWorkspaceKnown(rootPath, true);
        if (disposed || selectionVersion !== myVersion) return ws;

        activeWorkspaceId = ws.id;

        // Switch `activeSessionId` to this workspace's latest non-archived session, or `null`
        // (never leave a session from a different workspace active!).
        const wsSessions = sessions
          .filter((s) => s.cwd === ws.rootPath && !s.archived)
          .sort((a, b) => b.updatedAtMs - a.updatedAtMs);
        const latestInWorkspace = wsSessions[0] ?? null;

        if (latestInWorkspace) {
          await selectSession(latestInWorkspace.sessionId);
        } else {
          setActiveSessionId(null);
          emit();
          void maybeAutoRefreshChanges(ws.rootPath);
        }

        return ws;
      },

      async switchNewSessionDirectory(rawCwd: string): Promise<string | null> {
        const inferredHome =
          desktop.homeDir ??
          (() => {
            for (const ws of workspaces) {
              const match = /^(\/Users\/[^/]+|\/home\/[^/]+)/.exec(ws.rootPath);
              if (match?.[1]) return match[1];
            }
            return null;
          })();
        const targetCwd = expandHomeDirectory(rawCwd, inferredHome);
        if (!targetCwd) return null;

        await ensureWorkspaceKnown(targetCwd, true);

        const prevSessionId = activeSessionId;
        const canSafelyDeleteEmptySession = (sid: string | null): sid is string =>
          Boolean(sid) &&
          isSessionKnownEmpty(sid!) &&
          !usedSessionIds.has(sid!) &&
          (conversations.get(sid!)?.items.length ?? 0) === 0 &&
          !hasNonEmptySessionDraft(sid!);
        const prevWasEmpty = canSafelyDeleteEmptySession(prevSessionId);

        // Reuse an existing known-empty session in `targetCwd` if one already exists!
        const reusableTarget = findReusableEmptySession(targetCwd);
        if (reusableTarget) {
          if (reusableTarget.sessionId === prevSessionId) {
            activeWorkspaceId = targetCwd;
            emit();
            return prevSessionId;
          }
          await selectSession(reusableTarget.sessionId);
          // Sol P1 #1 + Sol #3: Re-verify emptiness & non-active status AFTER await so a prompt/draft
          // or concurrent switch back to `prevSessionId` is NEVER deleted!
          if (
            prevWasEmpty &&
            prevSessionId !== reusableTarget.sessionId &&
            prevSessionId !== activeSessionId &&
            sessions.some((s) => s.sessionId === prevSessionId) &&
            canSafelyDeleteEmptySession(prevSessionId)
          ) {
            try {
              await controller.session.deleteSession?.(prevSessionId);
            } catch {
              // Best-effort cleanup of abandoned empty session
            }
          }
          return reusableTarget.sessionId;
        }

        const created = await controller.session.createSession(targetCwd);

        // Sol P1 #1 + Sol #3: Re-verify emptiness & non-active status AFTER `await createSession`!
        if (
          prevWasEmpty &&
          prevSessionId !== created.sessionId &&
          prevSessionId !== activeSessionId &&
          sessions.some((s) => s.sessionId === prevSessionId) &&
          canSafelyDeleteEmptySession(prevSessionId)
        ) {
          try {
            await controller.session.deleteSession?.(prevSessionId);
          } catch {
            // Best-effort cleanup of abandoned empty session
          }
        }

        return created.sessionId;
      },

      async removeWorkspace(workspaceId: string) {
        workspaces = workspaces.filter((w) => w.id !== workspaceId);
        if (activeWorkspaceId === workspaceId) {
          selectionVersion += 1;
          activeWorkspaceId = workspaces[0]?.id ?? null;
          if (activeSessionId) {
            const activeSummary = sessions.find(
              (s) => s.sessionId === activeSessionId,
            );
            if (activeSummary && activeSummary.cwd === workspaceId) {
              setActiveSessionId(null);
            }
          }
        }
        emit();
      },

      async setWorkspaceTrust(cwd: string, trusted: boolean, save = true) {
        const normalized = normalizePath(cwd);
        await client.call("workspace.set_trust", {
          cwd: normalized,
          trusted,
          save,
        });
        workspaces = workspaces.map((w) =>
          w.rootPath === normalized ? { ...w, trusted } : w,
        );
        emit();
      },
    },

    composer: {
      async sendPrompt(
        input: string | ContentPart[],
        opts?: {
          whenBusy?: "queue" | "reject";
          effort?: EffortLevel;
          requestId?: string;
        },
      ) {
        const sid = requireActiveSessionId();
        createdEmptySessionIds.delete(sid);
        usedSessionIds.add(sid);
        if (!initialPromptBySession.has(sid)) {
          const promptText =
            typeof input === "string"
              ? input.trim()
              : input
                  .map((p) => (p.type === "text" ? (p.text ?? "") : ""))
                  .join(" ")
                  .trim();
          if (promptText) {
            initialPromptBySession.set(sid, promptText);
          }
        }
        const curSummary = sessions.find((s) => s.sessionId === sid);
        if (curSummary?.ephemeral) {
          updateSessionSummary(sid, { ephemeral: false });
          emit();
        }
        // Strict isolation: when the floating Side chat is open and currently focused on the host,
        // unfocus it (`/btw toggle`) before sending a main-thread prompt so Mare routes cleanly
        // to the main conversation without closing or polluting the side chat.
        const activeConv = conversations.get(sid);
        if (
          activeConv?.sideConversation &&
          activeConv.sideConversation.selected !== false
        ) {
          try {
            await client.call("commands.run", {
              session_id: sid,
              line: "/btw toggle",
            });
            const latest = conversations.get(sid);
            if (latest?.sideConversation) {
              conversations.set(sid, {
                ...latest,
                sideConversation: {
                  ...latest.sideConversation,
                  selected: false,
                },
              });
              emit();
            }
          } catch {
            // Proceed even if side chat already closed on host.
          }
        }
        const shouldPollFallbackTitle =
          isUntitledSession(sid) && !manualRenamedSessionIds.has(sid);
        await client.call("agent.prompt", {
          session_id: sid,
          input,
          when_busy: opts?.whenBusy ?? "queue",
          ...(opts?.effort ? { effort: opts.effort } : {}),
          ...(opts?.requestId ? { request_id: opts.requestId } : {}),
        });
        if (shouldPollFallbackTitle && !titleRefreshTimersBySession.has(sid)) {
          scheduleTitleRefresh(sid, [1200]);
        }
      },

      async steer(
        input: string | ContentPart[],
        opts?: { expectedTurnId?: string; requestId?: string },
      ) {
        const sid = requireActiveSessionId();
        const conv = conversations.get(sid);
        if (conv?.sideConversation && conv.sideConversation.selected !== false) {
          try {
            await client.call("commands.run", {
              session_id: sid,
              line: "/btw toggle",
            });
            const latest = conversations.get(sid);
            if (latest?.sideConversation) {
              conversations.set(sid, {
                ...latest,
                sideConversation: {
                  ...latest.sideConversation,
                  selected: false,
                },
              });
              emit();
            }
          } catch {
            // Proceed even if side chat already closed on host.
          }
        }
        const turnId = opts?.expectedTurnId ?? conv?.activeTurnId;
        await client.call("agent.steer", {
          session_id: sid,
          input,
          ...(turnId ? { expected_turn_id: turnId } : {}),
          ...(opts?.requestId ? { request_id: opts.requestId } : {}),
        });
      },

      async cancel(opts?: CancelOptions) {
        // Respect caller's pinned `sessionId`: bail out cleanly if the user switched sessions since clicking Stop.
        if (opts?.sessionId !== undefined) {
          if (!opts.sessionId || opts.sessionId !== activeSessionId) {
            return;
          }
        }
        const sid = opts?.sessionId ?? requireActiveSessionId();
        const conv = conversations.get(sid);
        const summary = sessions.find((s) => s.sessionId === sid);
        // CRITICAL: Always pass `clear_queue: false` by default so Stop preserves queued user messages!
        const clearQueue = opts?.clearQueue ?? false;

        // If caller explicitly pinned `turnId`, NEVER silently fall back to an unrelated active turn!
        const hasPinnedTurnId =
          opts !== undefined && "turnId" in opts && opts.turnId !== undefined;
        if (hasPinnedTurnId && !opts.turnId) {
          return;
        }
        const turnId = hasPinnedTurnId ? opts.turnId : conv?.activeTurnId;

        // Preserve string `SessionEpoch` verbatim (never coerce `"ep-42"` or `"007"` to integer).
        const hasPinnedEpoch =
          opts !== undefined &&
          "expectedEpoch" in opts &&
          opts.expectedEpoch !== undefined;
        const rawEpoch = hasPinnedEpoch
          ? opts.expectedEpoch
          : (conv?.sessionEpoch ?? summary?.sessionEpoch);
        const expectedEpoch =
          rawEpoch !== undefined && rawEpoch !== null
            ? typeof rawEpoch === "string"
              ? rawEpoch.length > 0
                ? rawEpoch
                : undefined
              : String(rawEpoch)
            : undefined;

        const existingConv = conversations.get(sid);
        if (existingConv && !existingConv.stopping) {
          conversations.set(sid, { ...existingConv, stopping: true });
          emit();
        }

        try {
          await client.call("agent.cancel", {
            session_id: sid,
            clear_queue: clearQueue,
            ...(turnId ? { turn_id: turnId } : {}),
            ...(expectedEpoch ? { expected_epoch: expectedEpoch } : {}),
            ...(opts?.mode ? { mode: opts.mode } : {}),
            ...(opts?.reason ? { reason: opts.reason } : {}),
          });
        } catch (err) {
          const cur = conversations.get(sid);
          if (cur?.stopping) {
            conversations.set(sid, { ...cur, stopping: false });
            emit();
          }
          emitToast({
            tone: "error",
            message: formatUserError(err, "Failed to stop turn."),
          });
          throw err;
        } finally {
          const cur = conversations.get(sid);
          if (
            cur?.stopping &&
            cur.status !== "running" &&
            cur.status !== "awaiting_approval"
          ) {
            conversations.set(sid, { ...cur, stopping: false });
            emit();
          }
        }
      },

      async updateQueued(
        inputId: string,
        patch: { text?: string; lane?: QueuedInputLane },
      ) {
        const sid = requireActiveSessionId();
        const queueGuard = captureFieldGuard(sid, "queue");

        try {
          await client.call("agent.update_queued", {
            session_id: sid,
            input_id: inputId,
            ...(patch.text !== undefined ? { input: patch.text } : {}),
            ...(patch.lane !== undefined ? { lane: patch.lane } : {}),
          });
        } catch (err) {
          emitToast({
            tone: "error",
            message: formatUserError(err, "Failed to update queued message."),
          });
          throw err;
        }
        // Optimistically update local queue ONLY if no authoritative `queue/changed`
        // (or newer committed queue RPC / epoch / generation change) happened while in flight.
        if (!canCommitField(sid, "queue", queueGuard)) {
          return;
        }
        const conv = conversations.get(sid);
        if (conv) {
          conversations.set(sid, {
            ...conv,
            queuedInputs: conv.queuedInputs.map((q) =>
              q.inputId === inputId
                ? {
                    ...q,
                    text: patch.text ?? q.text,
                    lane: patch.lane ?? q.lane,
                  }
                : q,
            ),
          });
          markFieldCommitted(sid, "queue", queueGuard);
          emit();
        }
      },

      async deleteQueued(inputId: string) {
        const sid = requireActiveSessionId();
        const queueGuard = captureFieldGuard(sid, "queue");

        try {
          await client.call("agent.delete_queued", {
            session_id: sid,
            input_id: inputId,
          });
        } catch (err) {
          emitToast({
            tone: "error",
            message: formatUserError(err, "Failed to remove queued message."),
          });
          throw err;
        }
        if (!canCommitField(sid, "queue", queueGuard)) {
          return;
        }
        const conv = conversations.get(sid);
        if (conv) {
          conversations.set(sid, {
            ...conv,
            queuedInputs: conv.queuedInputs.filter((q) => q.inputId !== inputId),
          });
          markFieldCommitted(sid, "queue", queueGuard);
          emit();
        }
      },

      async setModel(modelRef: string) {
        const sid = requireActiveSessionId();
        const modelGuard = captureFieldGuard(sid, "model");

        try {
          await client.call("llm.set_model", {
            session_id: sid,
            ref: modelRef,
          });
        } catch (err) {
          emitToast({
            tone: "error",
            message: formatUserError(err, "Failed to switch model."),
          });
          throw err;
        }
        if (canCommitField(sid, "model", modelGuard)) {
          const conv = conversations.get(sid);
          if (conv) {
            conversations.set(sid, { ...conv, currentModelRef: modelRef });
            markFieldCommitted(sid, "model", modelGuard);
            emit();
          }
        }
        await refreshSessionMetadata(sid);
      },

      async setEffort(effort: EffortLevel) {
        const sid = requireActiveSessionId();
        const effortGuard = captureFieldGuard(sid, "effort");

        try {
          await client.call("llm.set_effort", {
            session_id: sid,
            effort,
            target: "session",
          });
        } catch (err) {
          emitToast({
            tone: "error",
            message: formatUserError(err, "Failed to update reasoning effort."),
          });
          throw err;
        }
        if (canCommitField(sid, "effort", effortGuard)) {
          const conv = conversations.get(sid);
          if (conv) {
            conversations.set(sid, { ...conv, currentEffort: effort });
            markFieldCommitted(sid, "effort", effortGuard);
            emit();
          }
        }
      },

      async setPermissionMode(
        modeName: string,
        opts?: { confirm?: boolean },
      ) {
        const sid = requireActiveSessionId();
        const permsGuard = captureFieldGuard(sid, "permissions");

        let res: WirePermissionGetResult;
        try {
          res = await client.call<WirePermissionGetResult>("permissions.set", {
            session_id: sid,
            name: modeName,
            ...(opts?.confirm !== undefined ? { confirm: opts.confirm } : {}),
          });
        } catch (err) {
          emitToast({
            tone: "error",
            message: formatUserError(err, "Failed to change permission mode."),
          });
          throw err;
        }
        if (canCommitField(sid, "permissions", permsGuard)) {
          const conv = conversations.get(sid);
          if (conv) {
            const activePreset = res?.preset ?? modeName;
            conversations.set(sid, {
              ...conv,
              currentPermissionMode: activePreset,
              permissionModes: conv.permissionModes.map((m) => ({
                ...m,
                current: m.name === activePreset,
              })),
            });
            markFieldCommitted(sid, "permissions", permsGuard);
            emit();
          }
        }
      },

      async uploadAttachment(file: File): Promise<AttachmentItem> {
        const dataBase64 = await readFileAsBase64(file);
        const kind = file.type.startsWith("image/") ? "image" : "file";
        const previewUrl =
          kind === "image" && dataBase64
            ? `data:${file.type || "image/png"};base64,${dataBase64}`
            : undefined;
        return {
          id: `att-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
          kind,
          name: file.name,
          mime: file.type || "application/octet-stream",
          size: file.size,
          dataBase64,
          previewUrl,
        };
      },

      async compactSession(): Promise<CompactSessionResult> {
        const sid = requireActiveSessionId();
        const res = await client.call<WireCompactRunResult>("compact.run", {
          session_id: sid,
          reason: "manual",
        });
        await refreshSessionUsage(sid);
        return {
          status: res.status,
          tokensBefore: res.tokens_before,
          tokensAfter: res.tokens_after,
        };
      },

      async runSlashCommand(
        line: string,
        opts?: RunSlashCommandOptions,
      ): Promise<RunSlashCommandResult> {
        const trimmed = line.trim();
        const match = /^\/([^\s]+)(?:\s+([\s\S]*))?$/.exec(trimmed);
        if (!match) {
          return { handled: false };
        }
        const token = match[1]!;
        const rest = match[2] ?? "";
        const sid = requireActiveSessionId();
        const availableCommands =
          conversations.get(sid)?.slashCommands ?? cachedCommandsList ?? [];

        const findSkillShorthand = (): string | null => {
          if (token.includes("/") || token.includes(":")) return null;
          const targetName = `skill:${token.toLowerCase()}`;
          const skillCmd = availableCommands.find(
            (cmd) => cmd.name.toLowerCase() === targetName,
          );
          if (!skillCmd) return null;
          return rest ? `/${skillCmd.name} ${rest}` : `/${skillCmd.name}`;
        };

        let resolvedLine: string | null = null;
        let getMatchSupported = true;
        try {
          const matched = await client.call<WireCommandMatchResult | null>(
            "commands.get_match",
            { line: trimmed },
          );
          if (
            matched &&
            typeof matched === "object" &&
            typeof matched.name === "string"
          ) {
            resolvedLine = trimmed;
          } else if (matched !== null && matched !== undefined) {
            // Mock or non-standard host returned a placeholder object instead of null / ResolvedCommand.
            getMatchSupported = false;
          }
        } catch {
          getMatchSupported = false;
        }

        if (!resolvedLine) {
          const shorthand = findSkillShorthand();
          if (shorthand) {
            resolvedLine = shorthand;
          } else if (!getMatchSupported) {
            if (token.includes("/")) {
              return { handled: false };
            }
            const exact = availableCommands.find(
              (cmd) => cmd.name.toLowerCase() === token.toLowerCase(),
            );
            if (exact) {
              resolvedLine = trimmed;
            } else if (
              availableCommands.length === 0 &&
              (KNOWN_MARE_BUILTIN_COMMANDS.has(token.toLowerCase()) ||
                token.toLowerCase() === "reload")
            ) {
              resolvedLine = trimmed;
            }
          }
        }

        if (!resolvedLine) {
          return { handled: false };
        }

        createdEmptySessionIds.delete(sid);
        usedSessionIds.add(sid);
        const curSummary = sessions.find((s) => s.sessionId === sid);
        if (curSummary?.ephemeral) {
          updateSessionSummary(sid, { ephemeral: false });
          emit();
        }

        // Seed pending turn (or open empty side chat) when invoking /btw or /side.
        const sideCmdMatch = /^\/(?:btw|side)(?:\s+([\s\S]*))?$/i.exec(resolvedLine);
        if (sideCmdMatch) {
          const sideArg = (sideCmdMatch[1] ?? "").trim();
          const curConv = conversations.get(sid);
          if (curConv && !/^(?:close|clear|stop|cancel|toggle)$/i.test(sideArg)) {
            const existing = curConv.sideConversation;
            if (sideArg) {
              const pendingTurn: SideConversationTurn = {
                turnId: "",
                prompt: sideArg,
                reasoning: "",
                answer: "",
                status: "streaming",
              };
              conversations.set(sid, {
                ...curConv,
                sideConversation: {
                  id: existing?.id ?? "",
                  sessionId: sid,
                  ...(existing?.model ? { model: existing.model } : {}),
                  selected: true,
                  turns: [...(existing?.turns ?? []), pendingTurn],
                  status: "streaming",
                },
              });
            } else {
              conversations.set(sid, {
                ...curConv,
                sideConversation: {
                  id: existing?.id ?? "",
                  sessionId: sid,
                  ...(existing?.model ? { model: existing.model } : {}),
                  selected: true,
                  turns: existing?.turns ?? [],
                  status: existing?.status ?? "open",
                },
              });
            }
            emit();
          }
        }

        const wireInput: Record<string, unknown> = {};
        if (typeof opts?.draftText === "string") {
          wireInput.draft_text = opts.draftText;
        }
        if (Array.isArray(opts?.content)) {
          const validContent = opts.content.filter(
            (part): part is Record<string, unknown> =>
              Boolean(part) &&
              typeof part === "object" &&
              !Array.isArray(part) &&
              typeof (part as Record<string, unknown>).type === "string" &&
              ((part as Record<string, unknown>).type as string).length > 0,
          );
          if (validContent.length > 0) {
            wireInput.content = validContent;
          }
        }
        if (Array.isArray(opts?.images)) {
          const normalizedImages: Array<{
            type: "image";
            mime: string;
            data: string;
            path?: string;
          }> = [];
          for (const rawImg of opts.images) {
            if (!rawImg || typeof rawImg !== "object" || Array.isArray(rawImg)) {
              continue;
            }
            const img = rawImg as Record<string, unknown>;
            if (
              typeof img.mime === "string" &&
              img.mime.length > 0 &&
              typeof img.data === "string" &&
              img.data.length > 0
            ) {
              normalizedImages.push({
                type: "image",
                mime: img.mime,
                data: img.data,
                ...(typeof img.path === "string" && img.path.length > 0
                  ? { path: img.path }
                  : {}),
              });
            }
          }
          if (normalizedImages.length > 0) {
            wireInput.images = normalizedImages;
          }
        }
        if (opts?.delivery !== undefined) {
          wireInput.delivery = opts.delivery;
        }

        try {
          const runRes = await client.call<WireCommandsRunResult>(
            "commands.run",
            {
              session_id: sid,
              line: resolvedLine,
              ...(Object.keys(wireInput).length > 0 ? { input: wireInput } : {}),
            },
          );

          if (/^\/reload(?:\s|$)/i.test(resolvedLine)) {
            cachedCommandsGen = -1;
            cachedCommandsList = null;
            cachedModelsGen = -1;
            cachedModelsList = null;
            void refreshSessionMetadata(sid);
          }

          const rawResult =
            runRes && typeof runRes === "object" && "result" in runRes
              ? (runRes.result as Record<string, unknown> | null | undefined)
              : undefined;
          const switchedSessionId =
            rawResult && typeof rawResult === "object"
              ? typeof rawResult.session_id === "string"
                ? rawResult.session_id
                : rawResult.session &&
                    typeof rawResult.session === "object" &&
                    typeof (rawResult.session as Record<string, unknown>)
                      .session_id === "string"
                  ? ((rawResult.session as Record<string, unknown>)
                      .session_id as string)
                  : undefined
              : undefined;

          if (switchedSessionId) {
            await listSessions().catch(() => {});
            if (switchedSessionId !== activeSessionId) {
              await selectSession(switchedSessionId).catch(() => {});
            }
            return { handled: true, switchedSessionId };
          }

          return { handled: true };
        } catch (err) {
          const errMsg = formatUserError(
            err,
            `Failed to run ${resolvedLine}.`,
          );
          emitToast({ tone: "error", message: errMsg });
          return { handled: true, error: errMsg };
        }
      },

      async closeUiOverlay(id?: string): Promise<void> {
        const sid = activeSessionId;
        if (!sid) return;
        const cur = conversations.get(sid);
        const openingId = id ?? cur?.activeUiOverlay?.id;
        if (cur?.activeUiOverlay) {
          conversations.set(sid, {
            ...cur,
            activeUiOverlay: null,
          });
          emit();
        }
        try {
          await client.call("ui.close_overlay", {
            session_id: sid,
            ...(openingId ? { opening_id: openingId } : {}),
          });
        } catch {
          // Ignore if overlay is already closed or host does not support ui.close_overlay.
        }
      },

      async sendSidePrompt(
        text: string,
      ): Promise<{ ok: boolean; error?: string }> {
        const trimmed = text.trim();
        if (!trimmed) {
          return { ok: false };
        }
        const sid = requireActiveSessionId();
        const conv = conversations.get(sid);
        if (!conv?.sideConversation) {
          const res = await controller.composer.runSlashCommand?.(
            `/btw ${trimmed}`,
          );
          return res?.error ? { ok: false, error: res.error } : { ok: true };
        }

        if (conv.sideConversation.selected === false) {
          try {
            await client.call("commands.run", {
              session_id: sid,
              line: "/btw toggle",
            });
            const latest = conversations.get(sid);
            if (latest?.sideConversation) {
              conversations.set(sid, {
                ...latest,
                sideConversation: {
                  ...latest.sideConversation,
                  selected: true,
                },
              });
              emit();
            }
          } catch (err) {
            const errMsg = formatUserError(err, "Failed to focus side chat.");
            emitToast({ tone: "error", message: errMsg });
            return { ok: false, error: errMsg };
          }
        }

        const pendingTurn: SideConversationTurn = {
          turnId: "",
          prompt: trimmed,
          reasoning: "",
          answer: "",
          status: "streaming",
        };
        const beforeSend = conversations.get(sid);
        const pendingIndex = beforeSend?.sideConversation?.turns.length ?? 0;
        if (beforeSend?.sideConversation) {
          conversations.set(sid, {
            ...beforeSend,
            sideConversation: {
              ...beforeSend.sideConversation,
              selected: true,
              turns: [...beforeSend.sideConversation.turns, pendingTurn],
              status: "streaming",
            },
          });
          emit();
        }

        try {
          const res = await client.call<{ status?: string; turn_id?: string }>(
            "agent.prompt",
            {
              session_id: sid,
              input: trimmed,
            },
          );
          if (typeof res?.turn_id === "string" && res.turn_id.length > 0) {
            const afterSend = conversations.get(sid);
            if (afterSend?.sideConversation) {
              const updatedTurns = afterSend.sideConversation.turns.map(
                (turn, i) =>
                  i === pendingIndex && turn.turnId === ""
                    ? { ...turn, turnId: res.turn_id! }
                    : turn,
              );
              conversations.set(sid, {
                ...afterSend,
                sideConversation: {
                  ...afterSend.sideConversation,
                  turns: updatedTurns,
                },
              });
              emit();
            }
          }
          return { ok: true };
        } catch (err) {
          const errMsg = formatUserError(
            err,
            "Failed to send side chat question.",
          );
          const afterErr = conversations.get(sid);
          if (afterErr?.sideConversation) {
            const updatedTurns = afterErr.sideConversation.turns.map((turn, i) =>
              i === pendingIndex && turn.status === "streaming"
                ? { ...turn, status: "error" as const, error: errMsg }
                : turn,
            );
            conversations.set(sid, {
              ...afterErr,
              sideConversation: {
                ...afterErr.sideConversation,
                turns: updatedTurns,
                status: "error",
              },
            });
            emit();
          }
          emitToast({ tone: "error", message: errMsg });
          return { ok: false, error: errMsg };
        }
      },

      async cancelSideTurn(): Promise<void> {
        const sid = activeSessionId;
        if (!sid) return;
        const conv = conversations.get(sid);
        const turns = conv?.sideConversation?.turns ?? [];
        const streamingTurn = [...turns]
          .reverse()
          .find((t) => t.status === "streaming" && t.turnId.length > 0);
        if (!streamingTurn) return;
        try {
          await client.call("agent.cancel", {
            session_id: sid,
            turn_id: streamingTurn.turnId,
          });
        } catch {
          // Ignore if turn already settled.
        }
      },

      async clearSideConversation(): Promise<void> {
        const sid = activeSessionId;
        if (!sid) return;
        const cur = conversations.get(sid);
        if (cur?.sideConversation) {
          conversations.set(sid, {
            ...cur,
            sideConversation: {
              ...cur.sideConversation,
              id: "",
              selected: true,
              turns: [],
              status: "open",
            },
          });
          emit();
        }
        try {
          await client.call("commands.run", {
            session_id: sid,
            line: "/btw close",
          });
          await client.call("commands.run", {
            session_id: sid,
            line: "/btw",
          });
        } catch {
          // Best-effort reset on host.
        }
      },

      async closeSideConversation(): Promise<void> {
        const sid = activeSessionId;
        if (sid) {
          const cur = conversations.get(sid);
          if (cur?.sideConversation) {
            conversations.set(sid, {
              ...cur,
              sideConversation: null,
            });
            emit();
          }
        }
        try {
          await controller.composer.runSlashCommand?.("/btw close");
        } catch {
          // Best-effort close on host.
        }
      },
    },

    interactions: {
      async resolveInteraction(
        requestId: JsonRpcId,
        reply: InteractionReply,
        opts?: InteractionReplyOptions,
      ) {
        const expectedGen =
          reply.connectionGeneration ?? opts?.connectionGeneration;

        const entry = trackedInteractions.find(
          (t) => t.interaction.requestId === requestId,
        );
        if (!entry) {
          throw new Error(
            `Interaction ${String(requestId)} is no longer active or already resolved`,
          );
        }

        // Enforce caller-supplied expected generation strictly so a stale gen-1 reply can NEVER
        // resolve or mutate gen-2's reused requestId (e.g. `mare-1`)!
        if (expectedGen !== undefined && entry.generation !== expectedGen) {
          throw new Error(
            `Cannot reply to stale interaction ${String(requestId)} from connection generation ${expectedGen} (active interaction belongs to generation ${entry.generation})`,
          );
        }

        const currentGen = client.getConnectionGeneration();
        if (entry.generation !== currentGen) {
          // Prune ONLY this stale (requestId, generation) entry and reject caller
          const staleGen = entry.generation;
          trackedInteractions = trackedInteractions.filter(
            (t) =>
              !(
                t.interaction.requestId === requestId &&
                t.generation === staleGen
              ),
          );
          if (entry.interaction.kind === "approval" && entry.interaction.sessionId) {
            settlePendingApproval(entry.interaction.sessionId, {
              approvalId: entry.interaction.approvalId,
              toolCallId: entry.interaction.toolCallId,
              requestId: entry.interaction.requestId,
            });
            recomputeApprovalStatusForSession(entry.interaction.sessionId);
          }
          recomputePendingApprovalCounts();
          emit();
          throw new Error(
            `Cannot reply to stale interaction ${String(requestId)} from connection generation ${staleGen} (current: ${currentGen})`,
          );
        }

        const targetGen = entry.generation;
        const wireResult = interactionReplyToWireResult(reply);

        // Keep interaction card in state until reply send succeeds; surface error on failure
        // strictly matching BOTH `(requestId, targetGen)`!
        try {
          const sent = await client.replyForGeneration(
            targetGen,
            requestId,
            wireResult,
          );
          if (!sent) {
            trackedInteractions = trackedInteractions.filter(
              (t) =>
                !(
                  t.interaction.requestId === requestId &&
                  t.generation === targetGen
                ),
            );
            if (entry.interaction.kind === "approval" && entry.interaction.sessionId) {
              settlePendingApproval(entry.interaction.sessionId, {
                approvalId: entry.interaction.approvalId,
                toolCallId: entry.interaction.toolCallId,
                requestId: entry.interaction.requestId,
              });
              recomputeApprovalStatusForSession(entry.interaction.sessionId);
            }
            recomputePendingApprovalCounts();
            emit();
            throw new Error(
              `Interaction ${String(requestId)} was cancelled or invalidated before reply could be sent`,
            );
          }

          trackedInteractions = trackedInteractions.filter(
            (t) =>
              !(
                t.interaction.requestId === requestId &&
                t.generation === targetGen
              ),
          );
          if (entry.interaction.kind === "approval" && entry.interaction.sessionId) {
            settlePendingApproval(entry.interaction.sessionId, {
              approvalId: entry.interaction.approvalId,
              toolCallId: entry.interaction.toolCallId,
              requestId: entry.interaction.requestId,
            });
            recomputeApprovalStatusForSession(entry.interaction.sessionId);
          }
          recomputePendingApprovalCounts();
          emit();
        } catch (err) {
          // If the EXACT `(requestId, targetGen)` entry is still present (transport send failed),
          // keep the card & attach error without ever touching a newer generation's reused ID.
          const stillPresent = trackedInteractions.some(
            (t) =>
              t.interaction.requestId === requestId &&
              t.generation === targetGen,
          );
          if (stillPresent) {
            const msg = err instanceof Error ? err.message : String(err);
            trackedInteractions = trackedInteractions.map((t) =>
              t.interaction.requestId === requestId && t.generation === targetGen
                ? {
                    ...t,
                    error: msg,
                    interaction: { ...t.interaction, replyError: msg },
                  }
                : t,
            );
            connectionError = msg;
            emit();
          }
          throw err;
        }
      },
    },

    changes: desktop.changes,
    refreshChanges,

    fs: {
      async listDir(dirPath: string): Promise<WorkspaceFsEntry[]> {
        const base = normalizePath(dirPath);
        // Mare RPC `fs.list` is strictly authoritative so session-level read deny policies
        // are always enforced; `desktop.fs.listDir` may ONLY enrich `isSymlink` metadata
        // on entries already permitted by Mare!
        const res = await client.call<WireFsListResult>("fs.list", {
          path: base,
        });
        if (!Array.isArray(res?.data)) return [];
        let symlinkByName: Map<string, boolean> | null = null;
        if (desktop.fs?.listDir) {
          try {
            const localEntries = await desktop.fs.listDir(base);
            symlinkByName = new Map();
            for (const le of localEntries) {
              if (le.isSymlink) {
                symlinkByName.set(le.name, true);
              }
            }
          } catch {
            // Best-effort symlink enrichment only
          }
        }
        return res.data.map((entry) => ({
          name: entry.file_name,
          path:
            base === "/"
              ? `/${entry.file_name}`
              : `${base}/${entry.file_name}`,
          isFile: Boolean(entry.is_file),
          isDirectory: Boolean(entry.is_directory),
          ...(symlinkByName?.get(entry.file_name) ? { isSymlink: true } : {}),
        }));
      },
      async readFile(
        filePath: string,
        opts?: { maxBytes?: number },
      ): Promise<WorkspaceFsReadResult> {
        const res = await client.call<WireFsReadResult>("fs.read", {
          path: filePath,
          ...(opts?.maxBytes !== undefined ? { max_bytes: opts.maxBytes } : {}),
        });
        const base64 = res?.data_base64 ?? "";
        const decoded = decodeWorkspaceFileContent(base64);
        return {
          content: decoded.content,
          base64,
          isBinary: decoded.isBinary,
          size: decoded.size,
        };
      },
      async statFile(filePath: string): Promise<WorkspaceFsStatResult> {
        const res = await client.call<WireFsStatResult>("fs.stat", {
          path: filePath,
        });
        return {
          isFile: Boolean(res.is_file),
          isDirectory: Boolean(res.is_directory),
          size: res.size,
          modifiedAtMs: res.modified_at_ms,
        };
      },
      ...(desktop.fs?.searchFiles
        ? {
            searchFiles: async (
              dirPath: string,
              query: string,
              opts?: { limit?: number },
            ) => {
              const base = normalizePath(dirPath);
              const rawMatches = await desktop.fs!.searchFiles!(
                base,
                query,
                opts,
              );
              if (rawMatches.length === 0) return [];
              // Policy enforcement: verify every matched file path is readable via Mare RPC
              // `fs.read` before surfacing any snippet so session-level deny policies hold!
              const toAbsPath = (p: string) =>
                p.startsWith("/")
                  ? normalizePath(p)
                  : base === "/"
                    ? `/${p.replace(/^\.?\//, "")}`
                    : `${base}/${p.replace(/^\.?\//, "")}`;
              const uniquePaths = Array.from(
                new Set(rawMatches.map((m) => toAbsPath(m.path))),
              );
              const allowedPaths = new Set<string>();
              await Promise.allSettled(
                uniquePaths.map(async (absPath) => {
                  await client.call<WireFsReadResult>("fs.read", {
                    path: absPath,
                    max_bytes: 1,
                  });
                  allowedPaths.add(absPath);
                }),
              );
              return rawMatches.filter((m) =>
                allowedPaths.has(toAbsPath(m.path)),
              );
            },
          }
        : {}),
    } satisfies WorkspaceFsSource,

    config: {
      async loadMareSettings(
        sessionId?: string | null,
      ): Promise<MareRuntimeSnapshot> {
        const targetSessionId =
          sessionId !== undefined ? sessionId : activeSessionId;
        const curatedPluginKeys = [
          "plugins.compact.auto",
          "plugins.compact.threshold_ratio",
          "plugins.permissions.network",
          "plugins.permissions.dangerous.enabled",
          "plugins.mcp.enabled",
        ];

        const [
          configRes,
          optionsRes,
          pluginOptionsRes,
          providersRes,
          mcpRes,
          pluginsRes,
          flagsRes,
          statusRes,
        ] = await Promise.allSettled([
          client.call<WireConfigDescribeResult>("config.describe", {}),
          targetSessionId
            ? client.call<Record<string, unknown>>("options.get", {
                session_id: targetSessionId,
                describe: true,
              })
            : Promise.resolve(null),
          targetSessionId
            ? client.call<Record<string, unknown>>("options.get", {
                session_id: targetSessionId,
                keys: curatedPluginKeys,
                describe: true,
              })
            : Promise.resolve(null),
          client.call<WireListProvidersResult>("llm.list_providers", {}),
          client.call<WireMcpListServersResult>("mcp.list_servers", {}),
          client.call<WirePluginsListResult>("plugins.list", {}),
          client.call<WireFlagsListResult>("flags.list", {}),
          client.call<WireStatusGetResult>("status.get", {}),
        ]);

        const errors: Partial<Record<MareRuntimeErrorSlot, string>> = {};
        const optionsByKey = new Map<string, MareOptionDescriptor>();
        let warnings: string[] = [];

        if (configRes.status === "fulfilled" && configRes.value) {
          const gen = client.getConnectionGeneration();
          const hasAutoTitle = hasAutoTitlePluginOptions(
            configRes.value.options,
          );
          if (!disposed && client.getConnectionGeneration() === gen) {
            autoTitlePluginSupportedGen = gen;
            autoTitlePluginSupported = hasAutoTitle;
          }
          if (
            configRes.value.options &&
            typeof configRes.value.options === "object"
          ) {
            for (const [key, desc] of Object.entries(configRes.value.options)) {
              optionsByKey.set(
                key,
                mapWireOptionDescriptor(key, desc, undefined, false),
              );
            }
          }
          if (Array.isArray(configRes.value.warnings)) {
            warnings = configRes.value.warnings.filter(
              (w): w is string => typeof w === "string",
            );
          }
          if (hasAutoTitle && targetSessionId) {
            try {
              const autoTitleRes = await client.call<Record<string, unknown>>(
                "options.get",
                {
                  session_id: targetSessionId,
                  keys: [
                    AUTO_TITLE_ENABLED_OPTION_KEY,
                    AUTO_TITLE_MODEL_OPTION_KEY,
                  ],
                  describe: true,
                },
              );
              if (autoTitleRes && typeof autoTitleRes === "object") {
                for (const [key, desc] of Object.entries(autoTitleRes)) {
                  const existing = optionsByKey.get(key);
                  optionsByKey.set(
                    key,
                    mapWireOptionDescriptor(key, desc, existing, true),
                  );
                }
              }
            } catch {
              // Keep config.describe descriptors if session-scoped lookup fails
            }
          }
        } else if (configRes.status === "rejected") {
          errors.config = formatRpcError(configRes.reason);
        }

        if (
          targetSessionId &&
          optionsRes.status === "fulfilled" &&
          optionsRes.value &&
          typeof optionsRes.value === "object"
        ) {
          for (const [key, desc] of Object.entries(optionsRes.value)) {
            const existing = optionsByKey.get(key);
            optionsByKey.set(
              key,
              mapWireOptionDescriptor(key, desc, existing, true),
            );
          }
        } else if (targetSessionId && optionsRes.status === "rejected") {
          errors.options = formatRpcError(optionsRes.reason);
        }

        if (
          targetSessionId &&
          pluginOptionsRes.status === "fulfilled" &&
          pluginOptionsRes.value &&
          typeof pluginOptionsRes.value === "object"
        ) {
          for (const [key, desc] of Object.entries(pluginOptionsRes.value)) {
            const existing = optionsByKey.get(key);
            optionsByKey.set(
              key,
              mapWireOptionDescriptor(key, desc, existing, true),
            );
          }
        }

        const options = Array.from(optionsByKey.values()).sort((a, b) =>
          a.key.localeCompare(b.key),
        );

        let providers: MareProviderInfo[] = [];
        if (
          providersRes.status === "fulfilled" &&
          Array.isArray(providersRes.value?.data)
        ) {
          providers = providersRes.value.data.map((p) => ({
            provider: p.provider,
            label: p.label,
            loggedIn: Boolean(p.logged_in),
            state: p.state ?? "registered",
            method: p.method,
            account: p.account,
            hint: p.hint,
            origin: p.origin,
            plugin: p.plugin,
            reason: p.reason,
            source: p.source,
            wire: p.wire,
            noKey: p.no_key,
          }));
        } else if (providersRes.status === "rejected") {
          errors.providers = formatRpcError(providersRes.reason);
        }

        let mcpServers: MareMcpServerInfo[] = [];
        let mcpErrors: string[] = [];
        if (mcpRes.status === "fulfilled" && mcpRes.value) {
          if (Array.isArray(mcpRes.value.data)) {
            mcpServers = mcpRes.value.data.map(mapWireMcpServer);
          }
          if (Array.isArray(mcpRes.value.errors)) {
            mcpErrors = mcpRes.value.errors.filter(
              (e): e is string => typeof e === "string",
            );
          }
        } else if (mcpRes.status === "rejected") {
          errors.mcp = formatRpcError(mcpRes.reason);
        }

        let plugins: MarePluginInfo[] = [];
        let pluginDiagnostics: MarePluginDiagnostic[] = [];
        if (pluginsRes.status === "fulfilled" && pluginsRes.value) {
          if (Array.isArray(pluginsRes.value.data)) {
            plugins = pluginsRes.value.data.map((pl) => ({
              name: pl.name,
              display: pl.display ?? pl.name,
              scope: pl.scope ?? "user",
              url: pl.url ?? "",
              dir: pl.dir ?? "",
              local: Boolean(pl.local),
              installed: Boolean(pl.installed),
              disabled: Boolean(pl.disabled),
              dirty: Boolean(pl.dirty),
              problem: pl.problem,
            }));
          }
          if (Array.isArray(pluginsRes.value.diagnostics)) {
            pluginDiagnostics = pluginsRes.value.diagnostics;
          }
        } else if (pluginsRes.status === "rejected") {
          errors.plugins = formatRpcError(pluginsRes.reason);
        }

        let flags: MareFlagInfo[] = [];
        if (
          flagsRes.status === "fulfilled" &&
          Array.isArray(flagsRes.value?.data)
        ) {
          flags = flagsRes.value.data.map((f) => ({
            name: f.name,
            type: f.type ?? "string",
            description: f.description,
            defaultValue: f.default,
            value: f.value,
            source: f.source,
          }));
        } else if (flagsRes.status === "rejected") {
          errors.flags = formatRpcError(flagsRes.reason);
        }

        const initInfo = client.getInitializeResult();
        let status: MareEngineStatus | null = null;
        if (statusRes.status === "fulfilled" && statusRes.value) {
          status = {
            serverName: initInfo?.server?.name,
            serverVersion: initInfo?.server?.version,
            protocolVersion: initInfo?.protocol_version,
            state: statusRes.value.state ?? "idle",
            message: statusRes.value.message,
            cwd: statusRes.value.cwd,
            model: statusRes.value.model,
            pid: statusRes.value.pid,
            seq: statusRes.value.seq,
            sessionId: statusRes.value.session?.session_id,
          };
        } else {
          if (statusRes.status === "rejected") {
            errors.status = formatRpcError(statusRes.reason);
          }
          if (initInfo?.server) {
            status = {
              serverName: initInfo.server.name,
              serverVersion: initInfo.server.version,
              protocolVersion: initInfo.protocol_version,
              state: connectionState,
            };
          }
        }

        return {
          loadedAtMs: Date.now(),
          sessionId: targetSessionId ?? null,
          options,
          warnings,
          providers,
          mcpServers,
          mcpErrors,
          plugins,
          pluginDiagnostics,
          flags,
          status,
          errors,
        };
      },

      async setMareOption(
        key: string,
        value: unknown,
        sessionId?: string | null,
      ): Promise<MareSetOptionResult> {
        const targetSessionId =
          sessionId !== undefined ? sessionId : activeSessionId;
        if (!targetSessionId) {
          return { ok: false, error: "No active session selected." };
        }
        try {
          await client.call("options.set", {
            session_id: targetSessionId,
            values: { [key]: value },
          });
          await refreshSessionMetadata(targetSessionId);
          const snapshot = await controller.config!.loadMareSettings(
            targetSessionId,
          );
          return { ok: true, snapshot };
        } catch (err) {
          return { ok: false, error: formatRpcError(err) };
        }
      },

      async reconnectMcpServer(name: string): Promise<MareMcpServerInfo> {
        // Exact wire schema param is `{ server: string }` (`mare-rpc-schema.json`).
        const res = await client.call<WireMcpServerRecord>("mcp.reconnect", {
          server: name,
        });
        return mapWireMcpServer(res);
      },

      async loginProviderApiKey(
        provider: string,
        apiKey: string,
        sessionId?: string | null,
      ): Promise<MareSetOptionResult> {
        const trimmedKey = apiKey.trim();
        if (!trimmedKey) {
          return { ok: false, error: "API key cannot be empty." };
        }
        try {
          await client.call("llm.login", {
            provider,
            method: "api_key",
            key: trimmedKey,
          });
          cachedModelsGen = -1;
          cachedModelsList = null;
          const targetSessionId =
            sessionId !== undefined ? sessionId : activeSessionId;
          if (targetSessionId) {
            await refreshSessionMetadata(targetSessionId);
          }
          const snapshot = await controller.config!.loadMareSettings(
            targetSessionId,
          );
          return { ok: true, snapshot };
        } catch (err) {
          return { ok: false, error: formatRpcError(err) };
        }
      },

      async logoutProvider(
        provider: string,
        sessionId?: string | null,
      ): Promise<MareSetOptionResult> {
        try {
          await client.call("llm.logout", { provider });
          cachedModelsGen = -1;
          cachedModelsList = null;
          const targetSessionId =
            sessionId !== undefined ? sessionId : activeSessionId;
          if (targetSessionId) {
            await refreshSessionMetadata(targetSessionId);
          }
          const snapshot = await controller.config!.loadMareSettings(
            targetSessionId,
          );
          return { ok: true, snapshot };
        } catch (err) {
          return { ok: false, error: formatRpcError(err) };
        }
      },
    } satisfies MareConfigActions,

    subagents: {
      async listSubagents(sessionId: string): Promise<SubagentSummary[]> {
        if (!client.hasMethod("subagent.list")) return [];
        const res = await client.call<WireSubagentListResult>("subagent.list", {
          session_id: sessionId,
        });
        const list: SubagentSummary[] = [];
        for (const item of res?.data ?? []) {
          const mapped = mapWireSubagentRecord(item);
          if (mapped) list.push(mapped);
        }
        const existing = conversations.get(sessionId);
        if (existing) {
          conversations.set(sessionId, { ...existing, subagents: list });
          emit();
        }
        return list;
      },

      async getTranscript(
        sessionId: string,
        subagentId: string,
      ): Promise<SubagentTranscriptSnapshot> {
        const epoch =
          conversations.get(sessionId)?.sessionEpoch ??
          sessions.find((s) => s.sessionId === sessionId)?.sessionEpoch;
        const res = await client.call<WireSubagentTranscriptResult>(
          "subagent.get_transcript",
          {
            session_id: sessionId,
            subagent_id: subagentId,
            ...(epoch ? { expected_epoch: epoch } : {}),
          },
        );
        return parseSubagentTranscriptSnapshot(res);
      },

      async steerSubagent(
        sessionId: string,
        subagentId: string,
        text: string,
      ): Promise<void> {
        const trimmed = text.trim();
        if (!trimmed) return;
        const epoch =
          conversations.get(sessionId)?.sessionEpoch ??
          sessions.find((s) => s.sessionId === sessionId)?.sessionEpoch;
        await client.call("subagent.steer", {
          session_id: sessionId,
          subagent_id: subagentId,
          text: trimmed,
          ...(epoch ? { expected_epoch: epoch } : {}),
        });
      },

      async cancelSubagent(
        sessionId: string,
        subagentId: string,
      ): Promise<void> {
        const epoch =
          conversations.get(sessionId)?.sessionEpoch ??
          sessions.find((s) => s.sessionId === sessionId)?.sessionEpoch;
        await client.call("subagent.cancel", {
          session_id: sessionId,
          subagent_id: subagentId,
          ...(epoch ? { expected_epoch: epoch } : {}),
        });
      },

      async resumeSubagent(
        sessionId: string,
        subagentId: string,
        prompt: string,
      ): Promise<SubagentSummary | null> {
        const trimmed = prompt.trim();
        if (!trimmed) return null;
        const epoch =
          conversations.get(sessionId)?.sessionEpoch ??
          sessions.find((s) => s.sessionId === sessionId)?.sessionEpoch;
        const raw = await client.call<unknown>("subagent.resume", {
          session_id: sessionId,
          subagent_id: subagentId,
          prompt: trimmed,
          ...(epoch ? { expected_epoch: epoch } : {}),
        });
        const mapped = mapWireSubagentRecord(raw);
        if (mapped) {
          const existing = conversations.get(sessionId);
          if (existing) {
            const nextList = [
              mapped,
              ...(existing.subagents ?? []).filter(
                (s) => s.subagentId !== mapped.subagentId,
              ),
            ];
            conversations.set(sessionId, { ...existing, subagents: nextList });
            emit();
          }
        }
        return mapped;
      },
    } satisfies SubagentActions,

    setThemePreference(preference: ThemePreference) {
      desktop.theme.setPreference(preference);
      emit();
    },

    desktop,

    dispose() {
      disposed = true;
      cancelPendingRaf();
      clearTitleRefreshTimers();
      clearChangesDebounceTimers();
      createSessionInFlightByCwd.clear();
      cachedModelsGen = -1;
      cachedModelsList = null;
      cachedCommandsGen = -1;
      cachedCommandsList = null;
      if (lastReportedBusy) {
        lastReportedBusy = false;
        desktop.setBusyState?.(false);
      }
      manualRenamedSessionIds.clear();
      titleSettledSessionIds.clear();
      initialPromptBySession.clear();
      createdEmptySessionIds.clear();
      usedSessionIds.clear();
      unbindListeners();
      unsubChangesWatch?.();
      unsubChangesWatch = null;
      watchedWorkspaceRoot = null;
      recovery.dispose();
      if (!options.client) {
        void client.disconnect();
      }
    },
  };

  if (options.autoConnect !== false) {
    void connect().catch(() => {
      // Connection error state is reflected via onStateChange -> state.connectionState/connectionError
    });
  }

  return controller;
}

import type {
  AttachmentItem,
  ComposerActions,
  ComposerDraft,
  ContentPart,
  ConversationView,
} from "@mare-gui/contracts";

/** Maximum allowed size for a single pasted/attached image (10 MiB). */
export const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;

/** Maximum total encoded base64 payload across all attachments in one prompt (24 MiB). */
export const MAX_TOTAL_ATTACHMENT_PAYLOAD_BYTES = 24 * 1024 * 1024;

/** Maximum number of failed/stashed drafts preserved per session. */
export const MAX_SAVED_DRAFTS_PER_SESSION = 5;

export const TOTAL_ATTACHMENT_LIMIT_ERROR =
  "Total attachment size exceeds the 24 MiB per-message limit.";

export const WEB_NON_IMAGE_ATTACHMENT_NOTICE =
  "In Web mode, use @path to reference workspace files; images can be pasted or attached directly.";

const DEFAULT_SESSION_KEY = "__default__";

export const PERSISTED_DRAFTS_STORAGE_KEY = "mare-gui.drafts.v1";
export const MAX_PERSISTED_DRAFT_SESSIONS = 50;
export const MAX_PERSISTED_DRAFT_BYTES = 64 * 1024;
export const DRAFT_PERSIST_DEBOUNCE_MS = 250;

export interface StoredSessionDraft extends ComposerDraft {
  pendingRequestId?: string;
}

export interface PersistedDraftRecord {
  text: string;
  updatedAtMs: number;
}

export interface PromptHistoryState {
  /** `-1` when editing live draft; `0..history.length-1` when browsing past user prompts. */
  index: number;
  /** Live draft captured before entering prompt history so ArrowDown past latest restores it. */
  liveDraft: string;
}

export interface SavedComposerDraft {
  id: string;
  kind: "failed" | "stashed";
  text: string;
  attachments: AttachmentItem[];
  errorMessage?: string;
  requestId?: string;
  createdAtMs: number;
}

export interface RestoreSavedDraftResult {
  restored: SavedComposerDraft | null;
  savedDrafts: SavedComposerDraft[];
  stashed?: SavedComposerDraft;
}

const draftMap = new Map<string, StoredSessionDraft>();
const draftUpdatedAtMap = new Map<string, number>();
const revisionMap = new Map<string, number>();
const savedDraftsMap = new Map<string, SavedComposerDraft[]>();

let persistedDraftsHydrated = false;
let persistTimer: ReturnType<typeof setTimeout> | null = null;
let beforeUnloadRegistered = false;

function getDraftStorage(): Storage | null {
  try {
    if (typeof window !== "undefined" && window.localStorage) {
      return window.localStorage;
    }
    if (typeof globalThis !== "undefined" && "localStorage" in globalThis) {
      return (globalThis as { localStorage?: Storage }).localStorage ?? null;
    }
  } catch {
    // Ignore storage access errors in restricted/private environments.
  }
  return null;
}

function measureUtf8Bytes(text: string): number {
  if (typeof TextEncoder !== "undefined") {
    return new TextEncoder().encode(text).byteLength;
  }
  return text.length * 2;
}

function truncateToMaxUtf8Bytes(text: string, maxBytes: number): string {
  if (measureUtf8Bytes(text) <= maxBytes) return text;
  let low = 0;
  let high = text.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (measureUtf8Bytes(text.slice(0, mid)) <= maxBytes) {
      low = mid;
    } else {
      high = mid - 1;
    }
  }
  return text.slice(0, low);
}

function ensureBeforeUnloadFlush(): void {
  if (beforeUnloadRegistered || typeof window === "undefined") return;
  if (typeof window.addEventListener !== "function") return;
  beforeUnloadRegistered = true;
  window.addEventListener("pagehide", flushPersistedDrafts);
  window.addEventListener("beforeunload", flushPersistedDrafts);
}

function hydratePersistedDrafts(): void {
  if (persistedDraftsHydrated) return;
  persistedDraftsHydrated = true;
  ensureBeforeUnloadFlush();
  const storage = getDraftStorage();
  if (!storage) return;
  try {
    const raw = storage.getItem(PERSISTED_DRAFTS_STORAGE_KEY);
    if (!raw) return;
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
    const entries = Object.entries(parsed as Record<string, unknown>);
    const valid: Array<[string, PersistedDraftRecord]> = [];
    for (const [key, value] of entries) {
      if (!key || !value || typeof value !== "object") continue;
      const rec = value as { text?: unknown; updatedAtMs?: unknown };
      if (typeof rec.text !== "string" || rec.text.length === 0) continue;
      const updatedAtMs =
        typeof rec.updatedAtMs === "number" && Number.isFinite(rec.updatedAtMs)
          ? rec.updatedAtMs
          : 0;
      valid.push([
        key,
        {
          text: truncateToMaxUtf8Bytes(rec.text, MAX_PERSISTED_DRAFT_BYTES),
          updatedAtMs,
        },
      ]);
    }
    valid.sort((a, b) => b[1].updatedAtMs - a[1].updatedAtMs);
    for (const [key, rec] of valid.slice(0, MAX_PERSISTED_DRAFT_SESSIONS)) {
      if (!draftMap.has(key)) {
        draftMap.set(key, { text: rec.text, attachments: [] });
        draftUpdatedAtMap.set(key, rec.updatedAtMs);
      }
    }
  } catch {
    // Ignore corrupt localStorage payload.
  }
}

export function flushPersistedDrafts(): void {
  if (persistTimer !== null) {
    clearTimeout(persistTimer);
    persistTimer = null;
  }
  const storage = getDraftStorage();
  if (!storage) return;
  try {
    const records: Array<[string, PersistedDraftRecord]> = [];
    for (const [key, draft] of draftMap.entries()) {
      if (!draft.text || draft.text.length === 0) continue;
      const text = truncateToMaxUtf8Bytes(draft.text, MAX_PERSISTED_DRAFT_BYTES);
      if (!text) continue;
      records.push([
        key,
        {
          text,
          updatedAtMs: draftUpdatedAtMap.get(key) ?? Date.now(),
        },
      ]);
    }
    records.sort((a, b) => b[1].updatedAtMs - a[1].updatedAtMs);
    const trimmed = records.slice(0, MAX_PERSISTED_DRAFT_SESSIONS);
    if (trimmed.length === 0) {
      storage.removeItem(PERSISTED_DRAFTS_STORAGE_KEY);
      return;
    }
    const payload: Record<string, PersistedDraftRecord> = {};
    for (const [key, rec] of trimmed) {
      payload[key] = rec;
    }
    storage.setItem(PERSISTED_DRAFTS_STORAGE_KEY, JSON.stringify(payload));
  } catch {
    // Ignore quota / storage errors.
  }
}

function schedulePersistDrafts(): void {
  ensureBeforeUnloadFlush();
  if (persistTimer !== null) {
    clearTimeout(persistTimer);
  }
  persistTimer = setTimeout(() => {
    persistTimer = null;
    flushPersistedDrafts();
  }, DRAFT_PERSIST_DEBOUNCE_MS);
}

/**
 * Reset in-memory draft caches so tests can simulate a cold `Cmd+R` reload from `localStorage`.
 */
export function resetDraftMemoryForTest(): void {
  if (persistTimer !== null) {
    clearTimeout(persistTimer);
    persistTimer = null;
  }
  draftMap.clear();
  draftUpdatedAtMap.clear();
  persistedDraftsHydrated = false;
}

function sessionKey(sessionId: string | null | undefined): string {
  return sessionId ?? DEFAULT_SESSION_KEY;
}

function createSavedDraftId(): string {
  if (
    typeof crypto !== "undefined" &&
    typeof crypto.randomUUID === "function"
  ) {
    return `draft-${crypto.randomUUID()}`;
  }
  return `draft-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

function cloneSavedDraft(entry: SavedComposerDraft): SavedComposerDraft {
  return {
    ...entry,
    attachments: [...entry.attachments],
  };
}

function attachmentsEqual(a: AttachmentItem[], b: AttachmentItem[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    const left = a[i];
    const right = b[i];
    if (!left || !right || left.id !== right.id || left.path !== right.path) {
      return false;
    }
  }
  return true;
}

export function getSessionDraftRevision(
  sessionId: string | null | undefined,
): number {
  return revisionMap.get(sessionKey(sessionId)) ?? 0;
}

function bumpSessionDraftRevision(sessionId: string | null | undefined): number {
  const key = sessionKey(sessionId);
  const next = (revisionMap.get(key) ?? 0) + 1;
  revisionMap.set(key, next);
  return next;
}

export function createPromptRequestId(): string {
  if (
    typeof crypto !== "undefined" &&
    typeof crypto.randomUUID === "function"
  ) {
    return `req-${crypto.randomUUID()}`;
  }
  return `req-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

export function getSessionDraft(
  sessionId: string | null | undefined,
): StoredSessionDraft {
  hydratePersistedDrafts();
  const key = sessionKey(sessionId);
  const existing = draftMap.get(key);
  if (existing) {
    return {
      text: existing.text,
      attachments: [...existing.attachments],
      pendingRequestId: existing.pendingRequestId,
    };
  }
  return { text: "", attachments: [] };
}

export function saveSessionDraft(
  sessionId: string | null | undefined,
  draft: StoredSessionDraft,
): number {
  hydratePersistedDrafts();
  const key = sessionKey(sessionId);
  const prev = draftMap.get(key);
  const prevText = prev?.text ?? "";
  const prevAtts = prev?.attachments ?? [];
  const changed =
    prevText !== draft.text || !attachmentsEqual(prevAtts, draft.attachments);
  const textChanged = prevText !== draft.text;

  if (!draft.text && draft.attachments.length === 0) {
    if (prev) {
      draftMap.delete(key);
      draftUpdatedAtMap.delete(key);
    }
    if (textChanged) {
      schedulePersistDrafts();
    }
    return changed
      ? bumpSessionDraftRevision(sessionId)
      : getSessionDraftRevision(sessionId);
  }

  draftMap.set(key, {
    text: draft.text,
    attachments: [...draft.attachments],
    ...(draft.pendingRequestId
      ? { pendingRequestId: draft.pendingRequestId }
      : {}),
  });
  if (draft.text.length > 0) {
    if (textChanged || !draftUpdatedAtMap.has(key)) {
      draftUpdatedAtMap.set(key, Date.now());
    }
  } else {
    draftUpdatedAtMap.delete(key);
  }
  if (textChanged) {
    schedulePersistDrafts();
  }

  return changed
    ? bumpSessionDraftRevision(sessionId)
    : getSessionDraftRevision(sessionId);
}

/**
 * Clear a session's stored draft and unconditionally advance its revision so
 * any in-flight submit can detect subsequent edits or clears accurately.
 * Intentionally does NOT clear preserved failed/stashed drafts!
 */
export function clearSessionDraft(sessionId: string | null | undefined): number {
  hydratePersistedDrafts();
  const key = sessionKey(sessionId);
  const hadPersistedText = Boolean(draftMap.get(key)?.text);
  draftMap.delete(key);
  draftUpdatedAtMap.delete(key);
  if (hadPersistedText) {
    // Flush immediately on send/clear so a reload right after send never resurrects a sent draft.
    flushPersistedDrafts();
  }
  return bumpSessionDraftRevision(sessionId);
}

/**
 * Retrieve all preserved failed/stashed drafts for a session (newest first).
 */
export function getSavedDrafts(
  sessionId: string | null | undefined,
): SavedComposerDraft[] {
  const list = savedDraftsMap.get(sessionKey(sessionId));
  return list ? list.map(cloneSavedDraft) : [];
}

/**
 * Add a failed or stashed draft to a session's preserved draft list (capped at
 * `MAX_SAVED_DRAFTS_PER_SESSION`, newest first).
 */
export function addSavedDraft(
  sessionId: string | null | undefined,
  input: Omit<SavedComposerDraft, "id" | "createdAtMs"> & {
    id?: string;
    createdAtMs?: number;
  },
): SavedComposerDraft {
  const key = sessionKey(sessionId);
  const entry: SavedComposerDraft = {
    id: input.id ?? createSavedDraftId(),
    kind: input.kind,
    text: input.text,
    attachments: [...input.attachments],
    ...(input.errorMessage ? { errorMessage: input.errorMessage } : {}),
    ...(input.requestId ? { requestId: input.requestId } : {}),
    createdAtMs: input.createdAtMs ?? Date.now(),
  };

  const existing = savedDraftsMap.get(key) ?? [];
  const next = [entry, ...existing].slice(0, MAX_SAVED_DRAFTS_PER_SESSION);
  savedDraftsMap.set(key, next);
  return cloneSavedDraft(entry);
}

/**
 * Explicitly remove a single preserved draft entry by ID.
 */
export function dismissSavedDraft(
  sessionId: string | null | undefined,
  draftId: string,
): SavedComposerDraft[] {
  const key = sessionKey(sessionId);
  const existing = savedDraftsMap.get(key);
  if (!existing) return [];
  const next = existing.filter((d) => d.id !== draftId);
  if (next.length === 0) {
    savedDraftsMap.delete(key);
    return [];
  }
  savedDraftsMap.set(key, next);
  return next.map(cloneSavedDraft);
}

/**
 * Remove all preserved drafts for a session (used primarily for test teardown).
 */
export function clearSavedDrafts(sessionId: string | null | undefined): void {
  savedDraftsMap.delete(sessionKey(sessionId));
}

/**
 * Restore a preserved draft into the session's active editor draft.
 * - If the current live draft is empty, removes the target from the saved list and loads it.
 * - If the current live draft is non-empty (has text or attachments), stashes the live draft
 *   (`kind: "stashed"`) into the preserved list while loading the target so ZERO user input is lost.
 */
export function restoreSavedDraft(
  sessionId: string | null | undefined,
  draftId: string,
  currentLiveDraft: StoredSessionDraft,
): RestoreSavedDraftResult {
  const key = sessionKey(sessionId);
  const existing = savedDraftsMap.get(key) ?? [];
  const target = existing.find((d) => d.id === draftId);
  if (!target) {
    return {
      restored: null,
      savedDrafts: existing.map(cloneSavedDraft),
    };
  }

  const remaining = existing.filter((d) => d.id !== draftId);
  const hasLiveContent =
    currentLiveDraft.text.trim().length > 0 ||
    currentLiveDraft.attachments.length > 0;

  let stashed: SavedComposerDraft | undefined;
  let nextSaved = remaining;

  if (hasLiveContent) {
    stashed = {
      id: createSavedDraftId(),
      kind: "stashed",
      text: currentLiveDraft.text,
      attachments: [...currentLiveDraft.attachments],
      ...(currentLiveDraft.pendingRequestId
        ? { requestId: currentLiveDraft.pendingRequestId }
        : {}),
      createdAtMs: Date.now(),
    };
    nextSaved = [stashed, ...remaining].slice(0, MAX_SAVED_DRAFTS_PER_SESSION);
  }

  if (nextSaved.length === 0) {
    savedDraftsMap.delete(key);
  } else {
    savedDraftsMap.set(key, nextSaved);
  }

  saveSessionDraft(sessionId, {
    text: target.text,
    attachments: [...target.attachments],
    pendingRequestId: target.requestId,
  });

  return {
    restored: cloneSavedDraft(target),
    savedDrafts: nextSaved.map(cloneSavedDraft),
    ...(stashed ? { stashed: cloneSavedDraft(stashed) } : {}),
  };
}

export function formatByteSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/**
 * Compute total encoded base64 payload bytes across image attachments in a prompt.
 */
export function estimateAttachmentsEncodedBytes(
  attachments: AttachmentItem[],
): number {
  let total = 0;
  for (const att of attachments) {
    if (att.kind === "image") {
      if (typeof att.dataBase64 === "string") {
        total += att.dataBase64.length;
      } else if (att.size > 0) {
        total += Math.ceil((att.size * 4) / 3);
      }
    }
  }
  return total;
}

function readFileAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === "string") {
        resolve(reader.result);
      } else {
        reject(new Error(`Failed to read ${file.name}`));
      }
    };
    reader.onerror = () =>
      reject(reader.error ?? new Error(`Failed to read ${file.name}`));
    reader.readAsDataURL(file);
  });
}

/**
 * Resolve a real local filesystem path from Electron preload's `webUtils.getPathForFile`
 * (`window.mareDesktop.getPathForFile(file)`). Never fabricates a path from bare `file.name`
 * or deprecated Electron `File.path`.
 */
export function resolveNativeFilePath(file: File): string | null {
  if (typeof window === "undefined") return null;
  const desktop = (
    window as Window & {
      mareDesktop?: {
        getPathForFile?: (file: File) => string | null | undefined;
      };
    }
  ).mareDesktop;
  if (typeof desktop?.getPathForFile !== "function") {
    return null;
  }
  try {
    const nativePath = desktop.getPathForFile(file);
    if (typeof nativePath === "string") {
      const trimmed = nativePath.trim();
      if (trimmed.length > 0 && (trimmed.includes("/") || trimmed.includes("\\"))) {
        return trimmed;
      }
    }
  } catch {
    // ignore preload helper failure
  }
  return null;
}

export async function processAttachedFile(
  file: File,
  actions: ComposerActions,
): Promise<AttachmentItem> {
  const isImage = file.type.startsWith("image/");

  if (!isImage) {
    const nativePath = resolveNativeFilePath(file);
    if (!nativePath) {
      throw new Error(WEB_NON_IMAGE_ATTACHMENT_NOTICE);
    }

    return {
      id: `file-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      kind: "file",
      name: file.name || basenameFromPath(nativePath),
      mime: file.type || "text/plain",
      size: file.size,
      path: nativePath,
    };
  }

  if (file.size > MAX_ATTACHMENT_BYTES) {
    throw new Error(
      `"${file.name}" (${formatByteSize(file.size)}) exceeds the ${formatByteSize(MAX_ATTACHMENT_BYTES)} limit.`,
    );
  }

  let uploaded: AttachmentItem | null = null;
  try {
    uploaded = await actions.uploadAttachment(file);
  } catch {
    // Fall back to local client-side encoding when upload handler is unavailable.
    uploaded = null;
  }

  let dataBase64 = uploaded?.dataBase64;
  let previewUrl = uploaded?.previewUrl;

  if (!dataBase64 || !previewUrl) {
    const dataUrl = await readFileAsDataUrl(file);
    const commaIdx = dataUrl.indexOf(",");
    if (!dataBase64 && commaIdx >= 0) {
      dataBase64 = dataUrl.slice(commaIdx + 1);
    }
    if (!previewUrl) {
      previewUrl = dataUrl;
    }
  }

  return {
    id:
      uploaded?.id ??
      `img-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    kind: "image",
    name: uploaded?.name || file.name || "pasted-image.png",
    mime: uploaded?.mime || file.type || "image/png",
    size: uploaded?.size ?? file.size,
    dataBase64,
    previewUrl,
    path: uploaded?.path,
  };
}

export function createFileReferenceAttachment(filePath: string): AttachmentItem {
  const normalized = filePath.trim();
  const baseName = normalized.split("/").filter(Boolean).pop() ?? normalized;
  return {
    id: `ref-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    kind: "file",
    name: baseName,
    mime: "text/plain",
    size: 0,
    path: normalized,
  };
}

/**
 * Convert plain text + attached images/files into either a plain string (when no
 * attachments exist) or a `ContentPart[]` matching mare 1.0.0 RPC contracts.
 */
export function buildPromptPayload(
  text: string,
  attachments: AttachmentItem[],
): string | ContentPart[] {
  const trimmed = text.trim();
  if (attachments.length === 0) {
    return trimmed;
  }

  const parts: ContentPart[] = [];
  if (trimmed.length > 0) {
    parts.push({ type: "text", text: trimmed });
  }

  for (const att of attachments) {
    if (att.kind === "image") {
      parts.push({
        type: "image",
        mime: att.mime,
        data: att.dataBase64,
        name: att.name,
        ...(att.path ? { path: att.path } : {}),
      });
    } else if (att.path) {
      parts.push({
        type: "file",
        path: att.path,
        name: att.name,
        mime: att.mime,
      });
    }
  }

  return parts;
}

/**
 * Extract recently referenced file paths from the current conversation, merged with
 * optional workspace directory files so `@` mentions work on brand-new/empty sessions too.
 */
export function collectMentionCandidates(
  conversation: ConversationView | null,
  workspaceFiles: string[] = [],
): string[] {
  const seen = new Set<string>();
  const ordered: string[] = [];

  const pushPath = (raw: unknown) => {
    if (typeof raw !== "string") return;
    const trimmed = raw.trim();
    if (!trimmed || seen.has(trimmed)) return;
    seen.add(trimmed);
    ordered.push(trimmed);
  };

  if (conversation) {
    for (let i = conversation.items.length - 1; i >= 0; i -= 1) {
      const item = conversation.items[i];
      if (!item) continue;
      if (item.kind === "tool") {
        pushPath(item.tool.details?.path);
        pushPath(item.tool.details?.diff?.path);
        if (item.tool.details?.diffs) {
          for (const d of item.tool.details.diffs) {
            pushPath(d.path);
          }
        }
        if (item.tool.parsedArguments) {
          pushPath(item.tool.parsedArguments.path);
          pushPath(item.tool.parsedArguments.file_path);
          pushPath(item.tool.parsedArguments.filePath);
        }
      } else if (item.kind === "user" && item.parts) {
        for (const p of item.parts) {
          if (p.type === "file") {
            pushPath(p.path ?? p.name);
          }
        }
      }
    }
  }

  for (const filePath of workspaceFiles) {
    pushPath(filePath);
  }

  return ordered;
}

/**
 * Extract chronological user prompt texts from the active conversation (oldest -> newest),
 * collapsing consecutive identical entries for clean `ArrowUp` / `ArrowDown` recall.
 */
export function collectUserPromptHistory(
  conversation: ConversationView | null,
): string[] {
  if (!conversation) return [];
  const prompts: string[] = [];
  for (const item of conversation.items) {
    if (item.kind !== "user") continue;
    const text = item.text.trim();
    if (!text) continue;
    if (prompts[prompts.length - 1] !== text) {
      prompts.push(text);
    }
  }
  return prompts;
}

/**
 * Pure state transition for `ArrowUp` / `ArrowDown` prompt history browsing.
 * Restores `liveDraft` when pressing `ArrowDown` past the most recent entry.
 */
export function stepPromptHistory(
  state: PromptHistoryState,
  direction: "up" | "down",
  history: string[],
  currentText: string,
): { nextState: PromptHistoryState; nextText: string; handled: boolean } {
  if (history.length === 0) {
    return { nextState: state, nextText: currentText, handled: false };
  }

  if (direction === "up") {
    if (state.index < 0) {
      const nextIndex = history.length - 1;
      return {
        nextState: { index: nextIndex, liveDraft: currentText },
        nextText: history[nextIndex] ?? currentText,
        handled: true,
      };
    }
    const nextIndex = Math.max(0, state.index - 1);
    return {
      nextState: { ...state, index: nextIndex },
      nextText: history[nextIndex] ?? currentText,
      handled: true,
    };
  }

  // direction === "down"
  if (state.index < 0) {
    return { nextState: state, nextText: currentText, handled: false };
  }
  if (state.index >= history.length - 1) {
    return {
      nextState: { index: -1, liveDraft: "" },
      nextText: state.liveDraft,
      handled: true,
    };
  }
  const nextIndex = state.index + 1;
  return {
    nextState: { ...state, index: nextIndex },
    nextText: history[nextIndex] ?? currentText,
    handled: true,
  };
}

export function basenameFromPath(path: string | null | undefined): string {
  if (!path) return "";
  const cleaned = path.replace(/\/+$/, "");
  const parts = cleaned.split("/").filter(Boolean);
  return parts[parts.length - 1] ?? path;
}

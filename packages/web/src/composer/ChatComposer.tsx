import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type DragEvent,
} from "react";
import {
  AlertCircle,
  Archive,
  ArrowLeftRight,
  CornerDownLeft,
  Loader2,
  RotateCcw,
  Terminal,
  Upload,
  X,
} from "lucide-react";
import { AnimatePresence } from "motion/react";
import { Tooltip, TooltipProvider } from "../primitives/index.js";
import {
  useOptionalMareApp,
  useOptionalMareSelector,
} from "../layout/useOptionalMare.js";
import type {
  AttachmentItem,
  CancelOptions,
  ComposerActions,
  ConnectionState,
  ConversationView,
  InteractionReply,
  JsonRpcId,
  PendingInteraction,
  PermissionModeInfo,
  SessionEpoch,
  SlashCommandInfo,
  WorkspaceFsSource,
} from "@mare-gui/contracts";
import "./composer.css";
import { AttachmentTiles } from "./AttachmentTiles.js";
import { ComposerBar } from "./ComposerBar.js";
import {
  ComposerEditor,
  type ComposerEditorHandle,
  type MentionTriggerState,
  type SlashTriggerState,
} from "./ComposerEditor.js";
import {
  MAX_TOTAL_ATTACHMENT_PAYLOAD_BYTES,
  TOTAL_ATTACHMENT_LIMIT_ERROR,
  addSavedDraft,
  buildPromptPayload,
  clearSessionDraft,
  collectMentionCandidates,
  collectUserPromptHistory,
  createFileReferenceAttachment,
  createPromptRequestId,
  dismissSavedDraft,
  estimateAttachmentsEncodedBytes,
  getSavedDrafts,
  getSessionDraft,
  getSessionDraftRevision,
  processAttachedFile,
  restoreSavedDraft,
  saveSessionDraft,
  stepPromptHistory,
  type PromptHistoryState,
  type SavedComposerDraft,
} from "./draftStore.js";
import {
  FileMentionPopover,
  type MentionOption,
} from "./FileMentionPopover.js";
import {
  formatPermissionLabel,
  isBypassPermissionMode,
  resolveNextSafePermissionMode,
} from "./PermissionModeSelector.js";
import { QueuedMessages } from "./QueuedMessages.js";
import { SlashCommandPopover } from "./SlashCommandPopover.js";
import {
  WorkspaceDirectoryPicker,
  type ComposerWorkspacePickerProps,
} from "./WorkspaceDirectoryPicker.js";

/** Ringed-square Stop icon (16×16 circle 1.6px stroke + centered 5×5 square). */
function RingedStopIcon({ className = "h-4 w-4" }: { className?: string }) {
  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 16 16"
      fill="none"
      aria-hidden="true"
      className={className}
    >
      <circle
        cx="8"
        cy="8"
        r="6.6"
        stroke="currentColor"
        strokeWidth="1.6"
      />
      <rect x="5.5" y="5.5" width="5" height="5" rx="0.9" fill="currentColor" />
    </svg>
  );
}

export interface ComposerDockProps {
  conversation: ConversationView | null;
  pendingInteractions: PendingInteraction[];
  actions: ComposerActions;
  onResolveInteraction: (
    requestId: JsonRpcId,
    reply: InteractionReply,
  ) => Promise<void>;
  /** Optional git branch metadata (kept compatible with App.tsx). */
  branch?: string;
  /** Optional handler to open the native Add folder / workspace picker from the `+` menu. */
  onAddWorkspace?: () => void;
  /** Optional working directory pill shown above the composer on new/empty sessions. */
  workspacePicker?: ComposerWorkspacePickerProps;
  /** Optional explicit connection state override (falls back to MareAppController when mounted inside provider). */
  connectionState?: ConnectionState;
  /** Optional explicit workspace filesystem source for `@` file mentions on empty sessions. */
  fs?: WorkspaceFsSource;
}

export type ChatComposerProps = ComposerDockProps;

const IGNORED_MENTION_DIRS = new Set([
  ".git",
  "node_modules",
  "dist",
  "build",
  ".next",
  "target",
  ".turbo",
  ".cache",
  "__pycache__",
]);

function isMacPlatform(): boolean {
  if (typeof navigator === "undefined") return false;
  return /mac|iphone|ipad|ipod/i.test(navigator.platform || navigator.userAgent);
}

function isEditableOrInteractiveOverlay(el: Element | null): boolean {
  if (!el || !(el instanceof HTMLElement)) return false;
  if (el === document.body || el === document.documentElement) return false;
  const tag = el.tagName;
  if (
    tag === "INPUT" ||
    tag === "TEXTAREA" ||
    tag === "SELECT" ||
    el.isContentEditable
  ) {
    return true;
  }
  return Boolean(
    el.closest(
      'input, textarea, select, [contenteditable="true"], [role="textbox"], [role="dialog"], [aria-modal="true"], [role="menu"], [role="listbox"], .xterm',
    ),
  );
}

export const MARE_INSERT_COMPOSER_TEXT_EVENT = "mare:insert-composer-text";
export const MARE_SET_EDITOR_EVENT = "mare:ui-set-editor";
export const PERMISSION_MODE_TOAST_ID = "permission-mode";
export const PERMISSION_MODE_TOAST_DURATION_MS = 1600;

export interface InsertComposerTextDetail {
  text: string;
  focus?: boolean;
}

export interface SetEditorEventDetail {
  sessionId?: string;
  text: string;
  keepDraft?: boolean;
  prepend?: boolean;
}

/**
 * Computes the updated composer draft text for a `ui.set_editor` event.
 */
export function applySetEditorText(
  currentText: string,
  detail: Pick<SetEditorEventDetail, "text" | "keepDraft" | "prepend">,
): string {
  if (detail.prepend) {
    return currentText.length > 0 ? `${detail.text}${currentText}` : detail.text;
  }
  if (detail.keepDraft && currentText.trim().length > 0) {
    return currentText;
  }
  return detail.text;
}

export interface LeadingSlashDispatchParams {
  currentText: string;
  attachments: AttachmentItem[];
  steer: boolean;
  canSteer: boolean;
  actions: Pick<ComposerActions, "runSlashCommand">;
}

export type LeadingSlashDispatchResult =
  | { kind: "fallthrough" }
  | { kind: "handled"; switchedSessionId?: string }
  | { kind: "error"; error: string };

/**
 * Attempts to dispatch a leading `/` composer submission via `actions.runSlashCommand`.
 * Returns `fallthrough` for non-slash text or when the host reports `{ handled: false }`
 * (e.g. pasted POSIX file paths like `/Users/alice/file.ts`), `error` when the command
 * fails (preserving the user's draft), or `handled` on success.
 */
export async function tryRunLeadingSlashCommand({
  currentText,
  attachments,
  steer,
  canSteer,
  actions,
}: LeadingSlashDispatchParams): Promise<LeadingSlashDispatchResult> {
  const trimmed = currentText.trim();
  if (
    !trimmed.startsWith("/") ||
    typeof actions.runSlashCommand !== "function"
  ) {
    return { kind: "fallthrough" };
  }

  const payload = buildPromptPayload(currentText, attachments);
  const content =
    Array.isArray(payload) && payload.length > 0 ? payload : undefined;
  const images = attachments
    .filter((a) => a.kind === "image" && Boolean(a.mime) && Boolean(a.dataBase64))
    .map((a) => ({
      type: "image" as const,
      mime: a.mime,
      data: a.dataBase64!,
      ...(a.path ? { path: a.path } : {}),
    }));
  const delivery = steer && canSteer ? "steer" : "prompt";

  try {
    const result = await actions.runSlashCommand(trimmed, {
      draftText: currentText,
      ...(content ? { content } : {}),
      ...(images.length > 0 ? { images } : {}),
      delivery,
    });
    if (result && typeof result === "object" && "handled" in result) {
      if (!result.handled) {
        return { kind: "fallthrough" };
      }
      if (result.error) {
        return { kind: "error", error: result.error };
      }
      return {
        kind: "handled",
        switchedSessionId: result.switchedSessionId,
      };
    }
    return { kind: "handled" };
  } catch (err) {
    return {
      kind: "error",
      error: err instanceof Error ? err.message : `Failed to run ${trimmed}`,
    };
  }
}

/**
 * Cleanly append external text (e.g. `@src/calc.py:L4-L12 ` from DiffPanel / FilesPreviewView)
 * onto the current composer draft without mangling existing spacing.
 */
export function mergeInsertedComposerText(
  currentText: string,
  snippet: string,
): string {
  if (!snippet) return currentText;
  if (currentText.trim().length === 0) return snippet;
  if (/\s$/.test(currentText) || /^\s/.test(snippet)) {
    return `${currentText}${snippet}`;
  }
  return `${currentText} ${snippet}`;
}

export function buildPermissionModeToastDetail(mode: PermissionModeInfo): {
  id: string;
  tone: "info";
  message: string;
  durationMs: number;
} {
  return {
    id: PERMISSION_MODE_TOAST_ID,
    tone: "info",
    message: `Permission mode: ${formatPermissionLabel(mode)}`,
    durationMs: PERMISSION_MODE_TOAST_DURATION_MS,
  };
}

function toRelativeWorkspacePath(fullPath: string, root: string): string {
  const cleanRoot = root.replace(/[\\/]+$/, "");
  if (
    fullPath.startsWith(`${cleanRoot}/`) ||
    fullPath.startsWith(`${cleanRoot}\\`)
  ) {
    return fullPath.slice(cleanRoot.length + 1);
  }
  return fullPath;
}

function runWithOptionalViewTransition(apply: () => void): void {
  if (typeof document === "undefined") {
    apply();
    return;
  }
  const docWithVt = document as Document & {
    startViewTransition?: (cb: () => void) => unknown;
  };
  if (typeof docWithVt.startViewTransition === "function") {
    docWithVt.startViewTransition(apply);
  } else {
    apply();
  }
}

function summarizeSavedDraft(entry: SavedComposerDraft): string {
  const firstLine = entry.text.trim().split("\n")[0] ?? "";
  const attCount = entry.attachments.length;
  if (firstLine && attCount > 0) {
    return `${firstLine} (+${attCount} ${attCount === 1 ? "attachment" : "attachments"})`;
  }
  if (firstLine) return firstLine;
  if (attCount > 0) {
    return `${attCount} ${attCount === 1 ? "attachment" : "attachments"}`;
  }
  return "Saved draft";
}

export interface ComposerTurnState {
  /** True when an active turn can be cancelled (including while awaiting approval). */
  isStoppable: boolean;
  /** True when the turn is actively streaming/executing and can accept mid-turn steer input. */
  canSteer: boolean;
}

export function resolveComposerTurnState(
  conversation: Pick<ConversationView, "status" | "activeTurnId"> | null | undefined,
): ComposerTurnState {
  const status = conversation?.status;
  const hasActiveTurn = Boolean(conversation?.activeTurnId?.trim());
  const canSteer = status === "running";
  const isStoppable =
    status === "running" ||
    status === "awaiting_approval" ||
    (status !== "error" && hasActiveTurn);
  return { isStoppable, canSteer };
}

function normalizeExpectedEpoch(
  epoch?: SessionEpoch | number | null,
): SessionEpoch | number | undefined {
  if (typeof epoch === "string") {
    return epoch.trim().length > 0 ? epoch : undefined;
  }
  if (typeof epoch === "number") {
    return Number.isFinite(epoch) ? epoch : undefined;
  }
  return undefined;
}

export type TurnScopedCancelOptions = CancelOptions & {
  sessionId?: string;
  turnId?: string;
  expectedEpoch?: SessionEpoch | number;
};

export function buildTurnCancelOptions(
  conversation:
    | {
        sessionId?: string | null;
        activeTurnId?: string | null;
        sessionEpoch?: SessionEpoch | number | null;
      }
    | null
    | undefined,
): TurnScopedCancelOptions {
  const opts: TurnScopedCancelOptions = { clearQueue: false };
  const sessionId = conversation?.sessionId?.trim();
  if (sessionId) {
    opts.sessionId = sessionId;
  }
  const turnId = conversation?.activeTurnId?.trim();
  if (turnId) {
    opts.turnId = turnId;
  }
  const expectedEpoch = normalizeExpectedEpoch(conversation?.sessionEpoch);
  if (expectedEpoch !== undefined) {
    opts.expectedEpoch = expectedEpoch;
  }
  return opts;
}

export function ChatComposer({
  conversation,
  pendingInteractions,
  actions,
  branch,
  onAddWorkspace,
  workspacePicker,
  connectionState: propConnectionState,
  fs: propFs,
}: ComposerDockProps) {
  const controller = useOptionalMareApp();
  const storeConnectionState = useOptionalMareSelector(
    controller,
    (s) => s.connectionState,
    "ready",
  );
  const effectiveConnectionState = propConnectionState ?? storeConnectionState;
  const isConnected = effectiveConnectionState === "ready";
  const effectiveFs = propFs ?? controller?.fs;

  const sessionId = conversation?.sessionId ?? null;
  const { isStoppable, canSteer } = resolveComposerTurnState(conversation);
  const queuedInputs = conversation?.queuedInputs ?? [];
  const activePermissionMode =
    conversation?.permissionModes?.find(
      (m) => m.name === conversation?.currentPermissionMode,
    ) ?? conversation?.permissionModes?.find((m) => m.current);
  const isBypassMode = isBypassPermissionMode(
    activePermissionMode ?? conversation?.currentPermissionMode,
  );
  const workspaceRoot =
    conversation?.cwd ?? workspacePicker?.currentPath ?? null;

  const dockRef = useRef<HTMLDivElement>(null);
  const editorRef = useRef<ComposerEditorHandle>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  // Always points to the currently active session so async callbacks can detect session switches.
  const activeSessionIdRef = useRef<string | null>(sessionId);
  activeSessionIdRef.current = sessionId;

  const initialDraft = useMemo(() => getSessionDraft(sessionId), [sessionId]);
  const [draftText, setDraftText] = useState(initialDraft.text);
  const [attachments, setAttachments] = useState<AttachmentItem[]>(
    initialDraft.attachments,
  );
  const [isDragOver, setIsDragOver] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [localStopping, setLocalStopping] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [savedDrafts, setSavedDraftsState] = useState<SavedComposerDraft[]>(
    () => getSavedDrafts(sessionId),
  );

  const isStopping =
    localStopping ||
    Boolean((conversation as { stopping?: boolean } | null)?.stopping);

  // Stable requestId per submission attempt (retained on rollback until edited/cleared).
  const pendingRequestIdRef = useRef<string | undefined>(
    initialDraft.pendingRequestId,
  );

  // Prompt history browsing cursor (`ArrowUp` / `ArrowDown`).
  const historyStateRef = useRef<PromptHistoryState>({
    index: -1,
    liveDraft: "",
  });

  // `@` mention, `/` slash command, chin & workspace picker popover states
  const [mentionTrigger, setMentionTrigger] =
    useState<MentionTriggerState | null>(null);
  const [mentionIndex, setMentionIndex] = useState(0);
  const [slashTrigger, setSlashTrigger] = useState<SlashTriggerState | null>(
    null,
  );
  const [slashIndex, setSlashIndex] = useState(0);
  const [chinPopoverOpen, setChinPopoverOpen] = useState(false);
  const [workspacePickerOpen, setWorkspacePickerOpen] = useState(false);

  // Lazily populated workspace file list so `@` mentions work on brand-new/empty sessions.
  const [workspaceFiles, setWorkspaceFiles] = useState<string[]>([]);
  const loadedMentionRootRef = useRef<string | null>(null);

  const focusEditorSoon = useCallback(() => {
    if (typeof requestAnimationFrame === "function") {
      requestAnimationFrame(() => {
        editorRef.current?.focus();
      });
    } else {
      editorRef.current?.focus();
    }
  }, []);

  // Reset local stopping indicator once the turn is no longer stoppable.
  useEffect(() => {
    if (!isStoppable) {
      setLocalStopping(false);
    }
  }, [isStoppable]);

  // Single combined effect: when sessionId changes, restore the new session's draft
  // and return early so the old session's state is NEVER written under the new sessionId.
  const prevSessionRef = useRef<string | null>(sessionId);
  useEffect(() => {
    if (prevSessionRef.current !== sessionId) {
      prevSessionRef.current = sessionId;
      const restored = getSessionDraft(sessionId);
      pendingRequestIdRef.current = restored.pendingRequestId;
      historyStateRef.current = { index: -1, liveDraft: "" };
      setDraftText(restored.text);
      setAttachments(restored.attachments);
      setSavedDraftsState(getSavedDrafts(sessionId));
      setMentionTrigger(null);
      setMentionIndex(0);
      setSlashTrigger(null);
      setSlashIndex(0);
      setLocalStopping(false);
      setErrorMessage(null);
      if (pendingInteractions.length === 0) {
        focusEditorSoon();
      }
      return;
    }
    saveSessionDraft(sessionId, {
      text: draftText,
      attachments,
      pendingRequestId: pendingRequestIdRef.current,
    });
  }, [sessionId, draftText, attachments, pendingInteractions.length, focusEditorSoon]);

  // Auto-focus composer whenever an interaction card (approval/question) dismisses.
  const prevInteractionCountRef = useRef(pendingInteractions.length);
  useEffect(() => {
    const prev = prevInteractionCountRef.current;
    prevInteractionCountRef.current = pendingInteractions.length;
    if (prev > 0 && pendingInteractions.length === 0) {
      focusEditorSoon();
    }
  }, [pendingInteractions.length, focusEditorSoon]);

  const handleDraftTextChange = useCallback((nextText: string) => {
    // Editing the draft invalidates any rolled-back requestId and exits history browsing.
    pendingRequestIdRef.current = undefined;
    historyStateRef.current = { index: -1, liveDraft: "" };
    setDraftText(nextText);
  }, []);

  // Global ⌘U / Ctrl+U shortcut to trigger file/photo attachment picker
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return;
      if (
        (event.metaKey || event.ctrlKey) &&
        !event.altKey &&
        !event.shiftKey &&
        event.key.toLowerCase() === "u"
      ) {
        event.preventDefault();
        fileInputRef.current?.click();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  // Safe type-to-focus: when focus is on body/canvas (never inside inputs, dialogs, menus, or xterm),
  // pressing a printable character focuses the composer so cold-start keystrokes are never dropped.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return;
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      if (event.isComposing || event.keyCode === 229) return;
      if (event.key.length !== 1 || event.key === " ") return;
      if (pendingInteractions.length > 0) return;
      if (editorRef.current?.isFocused()) return;
      if (isEditableOrInteractiveOverlay(document.activeElement)) return;
      editorRef.current?.focus();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [pendingInteractions.length]);

  // Prevent browser navigation when files are dragged/dropped anywhere outside the composer surface.
  useEffect(() => {
    const preventOutsideFileNavigation = (event: globalThis.DragEvent) => {
      if (!event.dataTransfer?.types?.includes("Files")) return;
      const target = event.target as Node | null;
      if (dockRef.current && target && dockRef.current.contains(target)) {
        return;
      }
      event.preventDefault();
      if (event.dataTransfer) {
        event.dataTransfer.dropEffect = "none";
      }
    };
    window.addEventListener("dragover", preventOutsideFileNavigation);
    window.addEventListener("drop", preventOutsideFileNavigation);
    return () => {
      window.removeEventListener("dragover", preventOutsideFileNavigation);
      window.removeEventListener("drop", preventOutsideFileNavigation);
    };
  }, []);

  // Listen for `mare:insert-composer-text` events (e.g. `Ask` buttons in DiffPanel / FilesPreviewView).
  useEffect(() => {
    const onInsertComposerText = (event: Event) => {
      const detail = (event as CustomEvent<InsertComposerTextDetail | null>)
        .detail;
      if (!detail || typeof detail.text !== "string" || !detail.text) return;
      pendingRequestIdRef.current = undefined;
      historyStateRef.current = { index: -1, liveDraft: "" };
      const current = editorRef.current?.getText() ?? "";
      const nextText = mergeInsertedComposerText(current, detail.text);
      setDraftText(nextText);
      editorRef.current?.setText(nextText);
      if (detail.focus !== false) {
        focusEditorSoon();
      }
    };
    window.addEventListener(
      MARE_INSERT_COMPOSER_TEXT_EVENT,
      onInsertComposerText,
    );
    return () =>
      window.removeEventListener(
        MARE_INSERT_COMPOSER_TEXT_EVENT,
        onInsertComposerText,
      );
  }, [focusEditorSoon]);

  // Listen for `mare:ui-set-editor` events (from Mare `ui.set_editor` notifications, e.g. `/btw`, `/undo`, `/rewind`).
  useEffect(() => {
    const onSetEditor = (event: Event) => {
      const detail = (event as CustomEvent<SetEditorEventDetail | null>).detail;
      if (!detail || typeof detail.text !== "string") return;
      if (
        detail.sessionId &&
        activeSessionIdRef.current &&
        detail.sessionId !== activeSessionIdRef.current
      ) {
        return;
      }
      const current = editorRef.current?.getText() ?? "";
      const nextText = applySetEditorText(current, detail);
      pendingRequestIdRef.current = undefined;
      historyStateRef.current = { index: -1, liveDraft: "" };
      setDraftText(nextText);
      editorRef.current?.setText(nextText);
      focusEditorSoon();
    };
    window.addEventListener(MARE_SET_EDITOR_EVENT, onSetEditor);
    return () => window.removeEventListener(MARE_SET_EDITOR_EVENT, onSetEditor);
  }, [focusEditorSoon]);

  const handleInsertSlashText = useCallback((snippet: string) => {
    pendingRequestIdRef.current = undefined;
    historyStateRef.current = { index: -1, liveDraft: "" };
    const current = editorRef.current?.getText() ?? "";
    const nextText =
      current.trim().length === 0 ? snippet : `${current.trimEnd()} ${snippet}`;
    setDraftText(nextText);
    editorRef.current?.setText(nextText);
    editorRef.current?.focus();
  }, []);

  const handleCyclePermissionMode = useCallback(() => {
    const modes = conversation?.permissionModes ?? [];
    const nextMode = resolveNextSafePermissionMode(
      modes,
      conversation?.currentPermissionMode,
    );
    if (!nextMode) return;
    void actions.setPermissionMode(nextMode.name);
    if (typeof window !== "undefined") {
      window.dispatchEvent(
        new CustomEvent("mare:toast", {
          detail: buildPermissionModeToastDetail(nextMode),
        }),
      );
    }
  }, [
    conversation?.permissionModes,
    conversation?.currentPermissionMode,
    actions,
  ]);

  const userPromptHistory = useMemo(
    () => collectUserPromptHistory(conversation),
    [conversation],
  );

  const handleHistoryNavigate = useCallback(
    (
      direction: "up" | "down",
      boundary: { atStart: boolean; atEnd: boolean },
    ): boolean => {
      if (userPromptHistory.length === 0) return false;
      const currentText = editorRef.current?.getText() ?? draftText;
      const isBrowsing = historyStateRef.current.index >= 0;

      if (direction === "up") {
        // Enter history only when input is empty (or already browsing at top line).
        if (!isBrowsing && currentText.length > 0) return false;
        if (isBrowsing && !boundary.atStart) return false;
      } else {
        if (!isBrowsing || !boundary.atEnd) return false;
      }

      const result = stepPromptHistory(
        historyStateRef.current,
        direction,
        userPromptHistory,
        currentText,
      );
      if (!result.handled) return false;

      historyStateRef.current = result.nextState;
      pendingRequestIdRef.current = undefined;
      setDraftText(result.nextText);
      editorRef.current?.setText(result.nextText);
      editorRef.current?.focus();
      return true;
    },
    [userPromptHistory, draftText],
  );

  const slashCommands = useMemo(
    () => (conversation?.slashCommands ?? []).filter((cmd) => !cmd.localOnly),
    [conversation?.slashCommands],
  );

  // Broadcast popover-open state so floating conversation controls (e.g. scroll-to-bottom)
  // can cleanly yield z-index / visibility when any composer popover is open.
  const anyPopoverOpen = Boolean(
    mentionTrigger ||
      (slashTrigger && slashCommands.length > 0) ||
      chinPopoverOpen ||
      workspacePickerOpen,
  );

  useEffect(() => {
    if (typeof document === "undefined") return;
    if (anyPopoverOpen) {
      document.documentElement.dataset.composerPopoverOpen = "true";
    } else {
      delete document.documentElement.dataset.composerPopoverOpen;
    }
    window.dispatchEvent(
      new CustomEvent("mare:composer-popover", {
        detail: { open: anyPopoverOpen },
      }),
    );
    return () => {
      delete document.documentElement.dataset.composerPopoverOpen;
    };
  }, [anyPopoverOpen]);

  const filteredSlashCommands = useMemo(() => {
    if (!slashTrigger || slashCommands.length === 0) return [];
    const q = slashTrigger.query.trim().toLowerCase();
    if (!q) return slashCommands;
    return slashCommands.filter((cmd) => {
      const cleanName = cmd.name.replace(/^\/+/, "").toLowerCase();
      return (
        cleanName.includes(q) ||
        (cmd.description?.toLowerCase().includes(q) ?? false)
      );
    });
  }, [slashTrigger, slashCommands]);

  useEffect(() => {
    if (slashIndex >= filteredSlashCommands.length) {
      setSlashIndex(0);
    }
  }, [filteredSlashCommands.length, slashIndex]);

  const handleSelectSlashCommand = useCallback(
    async (cmd: SlashCommandInfo) => {
      if (!slashTrigger) return;
      const cleanName = cmd.name.replace(/^\/+/, "");
      const line = `/${cleanName}`;
      setSlashTrigger(null);
      setSlashIndex(0);

      if (cmd.autoExecute && !cmd.args && actions.runSlashCommand) {
        pendingRequestIdRef.current = undefined;
        setDraftText("");
        editorRef.current?.clear();
        try {
          const res = await actions.runSlashCommand(line);
          if (res && typeof res === "object" && "error" in res && res.error) {
            setErrorMessage(res.error);
          }
        } catch (err) {
          setErrorMessage(
            err instanceof Error ? err.message : `Failed to run ${line}`,
          );
        }
        return;
      }

      pendingRequestIdRef.current = undefined;
      editorRef.current?.replaceRange(
        slashTrigger.from,
        slashTrigger.to,
        `${line} `,
      );
    },
    [slashTrigger, actions],
  );

  const handleSlashKeyDown = useCallback(
    (event: KeyboardEvent): boolean => {
      if (!slashTrigger || slashCommands.length === 0) return false;

      if (event.key === "Escape") {
        setSlashTrigger(null);
        return true;
      }

      if (filteredSlashCommands.length === 0) return false;

      if (event.key === "ArrowDown") {
        setSlashIndex((idx) => (idx + 1) % filteredSlashCommands.length);
        return true;
      }
      if (event.key === "ArrowUp") {
        setSlashIndex(
          (idx) =>
            (idx - 1 + filteredSlashCommands.length) %
            filteredSlashCommands.length,
        );
        return true;
      }
      if (event.key === "Enter" || event.key === "Tab") {
        const chosen =
          filteredSlashCommands[slashIndex] ?? filteredSlashCommands[0];
        if (chosen) {
          void handleSelectSlashCommand(chosen);
          return true;
        }
      }
      return false;
    },
    [
      slashTrigger,
      slashCommands.length,
      filteredSlashCommands,
      slashIndex,
      handleSelectSlashCommand,
    ],
  );

  // Reset cached workspace mention list whenever workspaceRoot changes.
  useEffect(() => {
    if (loadedMentionRootRef.current !== workspaceRoot) {
      loadedMentionRootRef.current = null;
      setWorkspaceFiles([]);
    }
  }, [workspaceRoot]);

  // Lazily fetch workspace directory entries when `@` is triggered on an empty/new session.
  useEffect(() => {
    if (!mentionTrigger || !workspaceRoot || !effectiveFs?.listDir) return;
    if (loadedMentionRootRef.current === workspaceRoot) return;
    let cancelled = false;
    loadedMentionRootRef.current = workspaceRoot;

    void (async () => {
      try {
        const rootEntries = await effectiveFs.listDir(workspaceRoot);
        if (cancelled) return;
        const collected: string[] = [];
        const subdirs: string[] = [];

        for (const entry of rootEntries) {
          if (!entry.name || IGNORED_MENTION_DIRS.has(entry.name)) continue;
          if (entry.isFile) {
            collected.push(toRelativeWorkspacePath(entry.path, workspaceRoot));
          } else if (entry.isDirectory && !entry.name.startsWith(".")) {
            subdirs.push(entry.path);
          }
        }

        // Probe up to 6 top-level directories one level deep for instant `@` suggestions.
        const childBatches = await Promise.allSettled(
          subdirs.slice(0, 6).map((dir) => effectiveFs.listDir(dir)),
        );
        if (cancelled) return;

        for (const batch of childBatches) {
          if (batch.status !== "fulfilled") continue;
          for (const entry of batch.value) {
            if (!entry.name || IGNORED_MENTION_DIRS.has(entry.name)) continue;
            if (entry.isFile) {
              collected.push(
                toRelativeWorkspacePath(entry.path, workspaceRoot),
              );
            }
          }
        }

        collected.sort((a, b) => a.localeCompare(b));
        setWorkspaceFiles(collected.slice(0, 120));
      } catch {
        if (!cancelled) {
          loadedMentionRootRef.current = null;
        }
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [mentionTrigger, workspaceRoot, effectiveFs]);

  const mentionCandidates = useMemo(
    () => collectMentionCandidates(conversation, workspaceFiles),
    [conversation, workspaceFiles],
  );

  const mentionOptions = useMemo<MentionOption[]>(() => {
    if (!mentionTrigger) return [];
    const q = mentionTrigger.query.trim().toLowerCase();
    const matched = q
      ? mentionCandidates.filter((p) => p.toLowerCase().includes(q))
      : mentionCandidates;

    const opts: MentionOption[] = matched.slice(0, 8).map((path) => ({ path }));
    if (
      mentionTrigger.query.trim().length > 0 &&
      !matched.some((p) => p.toLowerCase() === q)
    ) {
      opts.push({ path: mentionTrigger.query.trim(), isCustom: true });
    }
    return opts;
  }, [mentionTrigger, mentionCandidates]);

  useEffect(() => {
    if (mentionIndex >= mentionOptions.length) {
      setMentionIndex(0);
    }
  }, [mentionOptions.length, mentionIndex]);

  const handleSelectMention = useCallback(
    (filePath: string) => {
      if (!mentionTrigger) return;
      pendingRequestIdRef.current = undefined;
      editorRef.current?.replaceRange(
        mentionTrigger.from,
        mentionTrigger.to,
        `@${filePath} `,
      );
      setAttachments((prev) => {
        if (prev.some((a) => a.kind === "file" && a.path === filePath)) {
          return prev;
        }
        return [...prev, createFileReferenceAttachment(filePath)];
      });
      setMentionTrigger(null);
      setMentionIndex(0);
    },
    [mentionTrigger],
  );

  const handleMentionKeyDown = useCallback(
    (event: KeyboardEvent): boolean => {
      if (!mentionTrigger) return false;

      if (event.key === "Escape") {
        setMentionTrigger(null);
        return true;
      }

      if (mentionOptions.length === 0) return false;

      if (event.key === "ArrowDown") {
        setMentionIndex((idx) => (idx + 1) % mentionOptions.length);
        return true;
      }
      if (event.key === "ArrowUp") {
        setMentionIndex(
          (idx) => (idx - 1 + mentionOptions.length) % mentionOptions.length,
        );
        return true;
      }
      if (event.key === "Enter" || event.key === "Tab") {
        const chosen = mentionOptions[mentionIndex] ?? mentionOptions[0];
        if (chosen) {
          handleSelectMention(chosen.path);
          return true;
        }
      }
      return false;
    },
    [mentionTrigger, mentionOptions, mentionIndex, handleSelectMention],
  );

  const handleAddFiles = useCallback(
    async (files: File[]) => {
      if (files.length === 0) return;
      const targetSessionId = activeSessionIdRef.current;
      setErrorMessage(null);
      const added: AttachmentItem[] = [];
      const errors: string[] = [];

      // Start from the current session's stored attachments to enforce the 24 MiB total budget.
      let runningEncodedBytes = estimateAttachmentsEncodedBytes(
        getSessionDraft(targetSessionId).attachments,
      );

      for (const file of files) {
        try {
          const item = await processAttachedFile(file, actions);
          const itemBytes = estimateAttachmentsEncodedBytes([item]);
          if (
            itemBytes > 0 &&
            runningEncodedBytes + itemBytes > MAX_TOTAL_ATTACHMENT_PAYLOAD_BYTES
          ) {
            errors.push(TOTAL_ATTACHMENT_LIMIT_ERROR);
            continue;
          }
          runningEncodedBytes += itemBytes;
          added.push(item);
        } catch (err) {
          errors.push(
            err instanceof Error ? err.message : `Failed to attach ${file.name}`,
          );
        }
      }

      // If the user switched sessions while files were being read asynchronously,
      // persist loaded attachments under the originating session without mutating the live session.
      if (activeSessionIdRef.current !== targetSessionId) {
        if (added.length > 0) {
          const existing = getSessionDraft(targetSessionId);
          saveSessionDraft(targetSessionId, {
            text: existing.text,
            attachments: [...existing.attachments, ...added],
            pendingRequestId: undefined,
          });
        }
        return;
      }

      if (added.length > 0) {
        pendingRequestIdRef.current = undefined;
        runWithOptionalViewTransition(() =>
          setAttachments((prev) => [...prev, ...added]),
        );
      }
      if (errors.length > 0) {
        setErrorMessage(errors[0] ?? "Attachment failed");
      }
    },
    [actions],
  );

  const handleRemoveAttachment = useCallback((id: string) => {
    pendingRequestIdRef.current = undefined;
    runWithOptionalViewTransition(() =>
      setAttachments((prev) => prev.filter((a) => a.id !== id)),
    );
  }, []);

  /**
   * Non-destructive restore: if the editor currently holds content, stashes it into
   * `savedDrafts` while loading the chosen saved draft into the editor.
   */
  const handleRestoreSavedDraft = useCallback(
    (draftId: string) => {
      const targetSessionId = activeSessionIdRef.current;
      const liveText = editorRef.current?.getText() ?? draftText;
      const result = restoreSavedDraft(targetSessionId, draftId, {
        text: liveText,
        attachments,
        pendingRequestId: pendingRequestIdRef.current,
      });

      setSavedDraftsState(result.savedDrafts);
      if (!result.restored) return;

      pendingRequestIdRef.current = result.restored.requestId;
      setDraftText(result.restored.text);
      setAttachments(result.restored.attachments);
      editorRef.current?.setText(result.restored.text);
      editorRef.current?.focus();
      setErrorMessage(null);
    },
    [draftText, attachments],
  );

  const handleDismissSavedDraft = useCallback((draftId: string) => {
    const next = dismissSavedDraft(activeSessionIdRef.current, draftId);
    setSavedDraftsState(next);
  }, []);

  const hasDraft = draftText.trim().length > 0 || attachments.length > 0;
  const isBashMode = draftText.startsWith("!");

  const submitPayload = useCallback(
    async (opts: { steer?: boolean }) => {
      const targetSessionId = activeSessionIdRef.current;
      const currentText = editorRef.current?.getText() ?? draftText;
      const trimmed = currentText.trim();
      if (!trimmed && attachments.length === 0) return;
      if (isSubmitting || !isConnected) return;

      // Enforce total serialized attachment payload limit before clearing or sending.
      if (
        estimateAttachmentsEncodedBytes(attachments) >
        MAX_TOTAL_ATTACHMENT_PAYLOAD_BYTES
      ) {
        setErrorMessage(TOTAL_ATTACHMENT_LIMIT_ERROR);
        return;
      }

      // Route leading `/` submissions through Mare `commands.run` first so `/btw`,
      // `/compact`, `/clear`, `/name`, `/zot`, `/help`, etc. execute natively while
      // non-command paths (e.g. `/Users/alice/file.ts`) fall through to `sendPrompt`.
      if (trimmed.startsWith("/") && typeof actions.runSlashCommand === "function") {
        setErrorMessage(null);
        setIsSubmitting(true);
        const slashOutcome = await tryRunLeadingSlashCommand({
          currentText,
          attachments,
          steer: Boolean(opts.steer),
          canSteer,
          actions,
        });

        if (slashOutcome.kind === "handled") {
          pendingRequestIdRef.current = undefined;
          historyStateRef.current = { index: -1, liveDraft: "" };
          clearSessionDraft(targetSessionId);
          if (activeSessionIdRef.current === targetSessionId) {
            setDraftText("");
            setAttachments([]);
            editorRef.current?.clear();
          }
          setIsSubmitting(false);
          return;
        }

        if (slashOutcome.kind === "error") {
          // Keep user's draft and attachments intact on command error.
          if (activeSessionIdRef.current === targetSessionId) {
            setErrorMessage(slashOutcome.error);
          }
          setIsSubmitting(false);
          return;
        }
        // slashOutcome.kind === "fallthrough" -> continue to normal sendPrompt/steer
      }

      const payload = buildPromptPayload(currentText, attachments);
      const failedRequestId =
        pendingRequestIdRef.current ?? createPromptRequestId();
      const targetTurnId = conversation?.activeTurnId;
      const targetEffort = conversation?.currentEffort;

      const failedText = currentText;
      const failedAttachments = [...attachments];

      // IMPORTANT: Submitting a new message NEVER clears existing failed/stashed drafts!
      pendingRequestIdRef.current = undefined;
      historyStateRef.current = { index: -1, liveDraft: "" };
      setDraftText("");
      setAttachments([]);
      const postSubmitRevision = clearSessionDraft(targetSessionId);
      editorRef.current?.clear();
      setErrorMessage(null);
      setIsSubmitting(true);

      try {
        if (opts.steer && canSteer) {
          await actions.steer(payload, {
            expectedTurnId: targetTurnId,
            requestId: failedRequestId,
          });
        } else {
          await actions.sendPrompt(payload, {
            whenBusy: "queue",
            effort: targetEffort,
            requestId: failedRequestId,
          });
        }
      } catch (err) {
        const failureText =
          err instanceof Error ? err.message : "Failed to send message";

        // Check whether the target session's draft is still untouched & empty at postSubmitRevision.
        const currentRevision = getSessionDraftRevision(targetSessionId);
        const storedAfterSubmit = getSessionDraft(targetSessionId);
        const liveMatchesTarget =
          activeSessionIdRef.current === targetSessionId;
        const liveTextNow = liveMatchesTarget
          ? (editorRef.current?.getText() ?? "")
          : "";
        const isStillUntouchedAndEmpty =
          currentRevision === postSubmitRevision &&
          !storedAfterSubmit.text &&
          storedAfterSubmit.attachments.length === 0 &&
          (!liveMatchesTarget || !liveTextNow);

        if (isStillUntouchedAndEmpty) {
          saveSessionDraft(targetSessionId, {
            text: failedText,
            attachments: failedAttachments,
            pendingRequestId: failedRequestId,
          });
          if (liveMatchesTarget) {
            pendingRequestIdRef.current = failedRequestId;
            setDraftText(failedText);
            setAttachments(failedAttachments);
            editorRef.current?.setText(failedText);
            setErrorMessage(failureText);
          }
        } else {
          // User already typed a newer draft — NEVER overwrite it!
          // Append to the session's preserved drafts list so both drafts survive.
          addSavedDraft(targetSessionId, {
            kind: "failed",
            text: failedText,
            attachments: failedAttachments,
            requestId: failedRequestId,
            errorMessage: failureText,
          });
          if (liveMatchesTarget) {
            setSavedDraftsState(getSavedDrafts(targetSessionId));
          }
        }
      } finally {
        setIsSubmitting(false);
      }
    },
    [
      draftText,
      attachments,
      isSubmitting,
      isConnected,
      canSteer,
      actions,
      conversation?.activeTurnId,
      conversation?.currentEffort,
    ],
  );

  const handleStop = useCallback(() => {
    if (!isStoppable || isStopping) return;
    setLocalStopping(true);
    // Explicitly preserve queued messages and scope cancellation to the visible session, turn & epoch.
    void Promise.resolve(
      actions.cancel(
        buildTurnCancelOptions({
          sessionId: conversation?.sessionId,
          activeTurnId: conversation?.activeTurnId,
          sessionEpoch: conversation?.sessionEpoch,
        }),
      ),
    ).catch(() => {
      setLocalStopping(false);
    });
  }, [
    isStoppable,
    isStopping,
    actions,
    conversation?.sessionId,
    conversation?.activeTurnId,
    conversation?.sessionEpoch,
  ]);

  // Global Cmd+. (macOS) / Ctrl+. (other platforms) shortcut to stop an active turn.
  useEffect(() => {
    if (!isStoppable || isStopping) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return;
      const primaryMod = isMacPlatform()
        ? event.metaKey && !event.ctrlKey
        : event.ctrlKey && !event.metaKey;
      if (primaryMod && !event.altKey && !event.shiftKey && event.key === ".") {
        event.preventDefault();
        handleStop();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [isStoppable, isStopping, handleStop]);

  // Escape in an empty focused editor stops the active turn when no popover/approval is open.
  const handleEscapeEmpty = useCallback((): boolean => {
    if (
      !isStoppable ||
      isStopping ||
      anyPopoverOpen ||
      pendingInteractions.length > 0
    ) {
      return false;
    }
    handleStop();
    return true;
  }, [
    isStoppable,
    isStopping,
    anyPopoverOpen,
    pendingInteractions.length,
    handleStop,
  ]);

  const handleDragOver = (event: DragEvent<HTMLDivElement>) => {
    if (!event.dataTransfer.types.includes("Files")) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "copy";
    if (!isDragOver) setIsDragOver(true);
  };

  const handleDragLeave = (event: DragEvent<HTMLDivElement>) => {
    if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
      setIsDragOver(false);
    }
  };

  const handleDrop = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    setIsDragOver(false);
    const files = Array.from(event.dataTransfer.files ?? []);
    if (files.length > 0) {
      void handleAddFiles(files);
    }
  };

  const disconnectedTooltip =
    effectiveConnectionState === "connecting"
      ? "Connecting to Mare…"
      : "Disconnected — reconnecting to Mare…";

  return (
    <div
      ref={dockRef}
      data-cds="ChatComposerDock"
      data-composer-popover-open={anyPopoverOpen ? "true" : "false"}
      className="relative mx-auto w-full max-w-[var(--cds-transcript-max-width,var(--mare-composer-max-w,780px))] px-6 pt-0 pb-2"
    >
      {/* Working directory pill above top-left of composer on new/empty sessions */}
      {workspacePicker && (
        <WorkspaceDirectoryPicker
          {...workspacePicker}
          onDirectorySelected={focusEditorSoon}
          onOpenChange={setWorkspacePickerOpen}
        />
      )}

      {/* Tucked single-line queued messages strip directly above input card */}
      <AnimatePresence initial={false}>
        {queuedInputs.length > 0 && (
          <QueuedMessages
            key="queued-messages"
            items={queuedInputs}
            actions={actions}
          />
        )}
      </AnimatePresence>

      {/* Single-row elevated input box (38px single-line) */}
      <div
        data-cds="ChatComposer"
        data-drag-over={isDragOver ? "true" : "false"}
        data-bypass-mode={isBypassMode ? "true" : "false"}
        onDragOver={handleDragOver}
        onDragLeave={handleDragLeave}
        onDrop={handleDrop}
        className="mare-composer-surface relative z-10 flex flex-col gap-1.5 py-[7px] pr-[10px] pl-[14px]"
      >
        {/* Lightweight `@` file mention popover */}
        {mentionTrigger && (
          <FileMentionPopover
            query={mentionTrigger.query}
            options={mentionOptions}
            selectedIndex={mentionIndex}
            onSelect={handleSelectMention}
            onHoverIndex={setMentionIndex}
            onDismiss={() => setMentionTrigger(null)}
          />
        )}

        {/* Inline `/` slash command popover */}
        {!mentionTrigger && slashTrigger && slashCommands.length > 0 && (
          <SlashCommandPopover
            query={slashTrigger.query}
            commands={filteredSlashCommands}
            selectedIndex={slashIndex}
            onSelect={(cmd) => void handleSelectSlashCommand(cmd)}
            onHoverIndex={setSlashIndex}
            onDismiss={() => setSlashTrigger(null)}
          />
        )}

        {/* Drag-and-drop overlay hint */}
        {isDragOver && (
          <div className="pointer-events-none absolute inset-0 z-30 flex items-center justify-center rounded-[inherit] bg-[color-mix(in_srgb,var(--cds-surface-3,#ffffff)_88%,transparent)] backdrop-blur-[1px]">
            <div className="flex items-center gap-2 rounded-full border border-[var(--cds-fill-accent)] bg-[var(--cds-surface-3)] px-3.5 py-1.5 text-xs font-medium text-[var(--cds-text-primary)] shadow-xs">
              <Upload className="h-3.5 w-3.5 text-[var(--cds-fill-accent)]" />
              Drop images or files to attach
            </div>
          </div>
        )}

        {/* Preserved failed & stashed drafts — each independently restorable/swappable or dismissible */}
        {savedDrafts.length > 0 && (
          <div className="flex flex-col gap-1">
            {savedDrafts.map((entry) => {
              const isFailed = entry.kind === "failed";
              const preview = summarizeSavedDraft(entry);
              return (
                <div
                  key={entry.id}
                  className={`flex flex-wrap items-center justify-between gap-2 rounded-[var(--cds-radius,6px)] border px-2.5 py-1.5 text-xs ${
                    isFailed
                      ? "border-[var(--cds-border-danger)] bg-[var(--cds-bg-danger)] text-[var(--cds-text-danger)]"
                      : "border-[var(--cds-border)] bg-[var(--cds-surface-2)] text-[var(--cds-text-secondary)]"
                  }`}
                >
                  <span className="flex min-w-0 flex-1 items-center gap-1.5">
                    {isFailed ? (
                      <AlertCircle className="h-3.5 w-3.5 shrink-0" />
                    ) : (
                      <Archive className="h-3.5 w-3.5 shrink-0 opacity-75" />
                    )}
                    <span className="truncate">
                      {isFailed
                        ? `${entry.errorMessage ?? "Failed to send"}: ${preview}`
                        : `Saved draft: ${preview}`}
                    </span>
                  </span>
                  <div className="flex shrink-0 items-center gap-1.5">
                    <button
                      type="button"
                      onClick={() => handleRestoreSavedDraft(entry.id)}
                      className="inline-flex h-[22px] items-center gap-1 rounded-[5px] bg-[var(--cds-surface-3)] px-2 text-[11px] font-medium text-[var(--cds-text-primary)] shadow-xs transition hover:bg-[var(--cds-fill-ghost-hover)]"
                    >
                      {hasDraft ? (
                        <>
                          <ArrowLeftRight className="h-3 w-3" />
                          <span>Swap into editor</span>
                        </>
                      ) : (
                        <>
                          <RotateCcw className="h-3 w-3" />
                          <span>Restore</span>
                        </>
                      )}
                    </button>
                    <button
                      type="button"
                      aria-label={
                        isFailed
                          ? "Dismiss failed message"
                          : "Dismiss saved draft"
                      }
                      onClick={() => handleDismissSavedDraft(entry.id)}
                      className="rounded p-0.5 opacity-75 transition hover:opacity-100"
                    >
                      <X className="h-3.5 w-3.5" />
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        )}

        {/* Inline error / web attachment notice */}
        {errorMessage && (
          <div className="flex items-center justify-between gap-2 rounded-[var(--cds-radius,6px)] border border-[var(--cds-border-danger)] bg-[var(--cds-bg-danger)] px-2.5 py-1.5 text-xs text-[var(--cds-text-danger)]">
            <span className="flex items-center gap-1.5">
              <AlertCircle className="h-3.5 w-3.5 shrink-0" />
              <span>{errorMessage}</span>
            </span>
            <button
              type="button"
              aria-label="Dismiss error"
              onClick={() => setErrorMessage(null)}
              className="rounded p-0.5 opacity-75 transition hover:opacity-100"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        )}

        {/* Bash mode indicator */}
        {isBashMode && (
          <div className="inline-flex w-fit items-center gap-1 rounded-[5px] bg-[var(--cds-alpha-1)] px-1.5 py-0.5 font-mono text-[11px] font-medium text-[var(--cds-text-secondary)]">
            <Terminal className="h-3 w-3 text-[var(--cds-clay)]" />
            Shell command
          </div>
        )}

        {/* Removable attachment tiles (ONLY rendered when attachments exist) */}
        <AttachmentTiles
          attachments={attachments}
          onRemove={handleRemoveAttachment}
        />

        {/* Hidden native file input */}
        <input
          ref={fileInputRef}
          type="file"
          multiple
          className="hidden"
          onChange={(e) => {
            const files = Array.from(e.target.files ?? []);
            e.target.value = "";
            if (files.length > 0) {
              void handleAddFiles(files);
            }
          }}
        />

        {/* Single horizontal row: TipTap editor on left + quiet ↵ Send / Stop icon on right */}
        <TooltipProvider delay={260}>
          <div className="flex items-end gap-2">
            <div className="min-w-0 flex-1">
              <ComposerEditor
                ref={editorRef}
                sessionId={sessionId}
                initialText={initialDraft.text}
                bashMode={isBashMode}
                onTextChange={handleDraftTextChange}
                onSubmit={(opts) => void submitPayload(opts)}
                onPasteFiles={(files) => void handleAddFiles(files)}
                onMentionTriggerChange={setMentionTrigger}
                onMentionKeyDown={handleMentionKeyDown}
                onSlashTriggerChange={setSlashTrigger}
                onSlashKeyDown={handleSlashKeyDown}
                onCyclePermissionMode={handleCyclePermissionMode}
                onHistoryNavigate={handleHistoryNavigate}
                onEscapeEmpty={handleEscapeEmpty}
              />
            </div>

            <div className="flex shrink-0 items-center gap-1">
              {canSteer && hasDraft && (
                <Tooltip
                  content={
                    isConnected
                      ? "Steer active turn immediately"
                      : disconnectedTooltip
                  }
                  shortcut={isConnected ? "⌘↵" : undefined}
                  side="top"
                >
                  <button
                    type="button"
                    disabled={isSubmitting || !isConnected}
                    onClick={() => void submitPayload({ steer: true })}
                    className="inline-flex h-[24px] items-center rounded-[var(--cds-radius,6px)] px-2 text-[12px] font-medium text-[var(--cds-text-secondary)] transition-colors hover:bg-[var(--cds-fill-ghost-hover)] hover:text-[var(--cds-text-primary)] disabled:opacity-40"
                  >
                    Steer
                  </button>
                </Tooltip>
              )}

              {isStoppable && !hasDraft ? (
                isStopping ? (
                  <span
                    role="status"
                    aria-live="polite"
                    className="inline-flex h-[24px] items-center gap-1 rounded-[var(--cds-radius,6px)] px-1.5 text-[11.5px] font-normal text-[var(--cds-text-muted)]"
                  >
                    <Loader2 className="h-3 w-3 animate-spin" />
                    <span>Stopping…</span>
                  </span>
                ) : (
                  <Tooltip
                    content="Stop current turn (preserves queued messages)"
                    shortcut={isMacPlatform() ? "⌘." : "Ctrl+."}
                    side="top"
                  >
                    <button
                      type="button"
                      onClick={handleStop}
                      aria-label="Stop active turn"
                      className="inline-flex h-[24px] w-[24px] items-center justify-center rounded-[var(--cds-radius,6px)] text-[var(--cds-text-secondary)] transition-colors hover:bg-[var(--cds-fill-ghost-hover)] hover:text-[var(--cds-text-primary)] active:scale-95"
                    >
                      <RingedStopIcon className="h-4 w-4" />
                    </button>
                  </Tooltip>
                )
              ) : (
                <>
                  <Tooltip
                    content={
                      !isConnected
                        ? disconnectedTooltip
                        : isStoppable
                          ? "Queue follow-up message"
                          : "Send message"
                    }
                    shortcut={isConnected ? "↵" : undefined}
                    side="top"
                  >
                    <button
                      type="button"
                      disabled={!hasDraft || isSubmitting || !isConnected}
                      onClick={() => void submitPayload({ steer: false })}
                      aria-label={
                        !isConnected
                          ? disconnectedTooltip
                          : isStoppable
                            ? "Queue follow-up message"
                            : "Send message"
                      }
                      className={`inline-flex h-[24px] w-[24px] items-center justify-center rounded-[var(--cds-radius,6px)] transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--cds-fill-accent)] ${
                        hasDraft && !isSubmitting && isConnected
                          ? "text-[var(--cds-text-primary)] hover:bg-[var(--cds-fill-ghost-hover)] active:scale-95"
                          : "cursor-default text-[var(--cds-text-muted)] opacity-55"
                      }`}
                    >
                      <CornerDownLeft
                        className="h-[15px] w-[15px]"
                        strokeWidth={1.75}
                      />
                    </button>
                  </Tooltip>

                  {isStoppable &&
                    (isStopping ? (
                      <span
                        role="status"
                        aria-live="polite"
                        className="inline-flex h-[24px] items-center gap-1 rounded-[var(--cds-radius,6px)] px-1.5 text-[11.5px] font-normal text-[var(--cds-text-muted)]"
                      >
                        <Loader2 className="h-3 w-3 animate-spin" />
                        <span>Stopping…</span>
                      </span>
                    ) : (
                      <Tooltip
                        content="Stop current turn (preserves queued messages)"
                        shortcut={isMacPlatform() ? "⌘." : "Ctrl+."}
                        side="top"
                      >
                        <button
                          type="button"
                          onClick={handleStop}
                          aria-label="Stop active turn"
                          className="inline-flex h-[24px] w-[24px] items-center justify-center rounded-[var(--cds-radius,6px)] text-[var(--cds-text-secondary)] transition-colors hover:bg-[var(--cds-fill-ghost-hover)] hover:text-[var(--cds-text-primary)] active:scale-95"
                        >
                          <RingedStopIcon className="h-4 w-4" />
                        </button>
                      </Tooltip>
                    ))}
                </>
              )}
            </div>
          </div>
        </TooltipProvider>
      </div>

      {/* ALL controls on ONE sleek borderless row below the input box */}
      <ComposerBar
        conversation={conversation}
        branch={branch}
        actions={actions}
        onAttachClick={() => fileInputRef.current?.click()}
        onAddWorkspace={onAddWorkspace}
        onInsertSlashText={handleInsertSlashText}
        onNotify={(msg) => setErrorMessage(msg)}
        onPopoverOpenChange={setChinPopoverOpen}
      />
    </div>
  );
}

/**
 * Primary slot component mounted by `App.tsx`.
 */
export function ComposerDock(props: ComposerDockProps) {
  return <ChatComposer {...props} />;
}

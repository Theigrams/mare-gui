import {
  Suspense,
  lazy,
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type {
  ComposerWorkspacePickerProps,
  ConversationView,
  DesktopBridge,
  MareAppController,
  PendingInteraction,
  RightPanelView,
  WorkspaceRef,
} from "@mare-gui/contracts";
import type { ExtendedSessionActions } from "../store/index.js";
import { CommandPalette } from "../command-palette/index.js";
import { ComposerDock } from "../composer/index.js";
import {
  ConversationPane,
  resolveForkBeforeItemId,
} from "../conversation/index.js";
import {
  InteractionDock,
  SideConversationCard,
  UiOverlayDialog,
} from "../interactions/index.js";
import { AppShell } from "../layout/index.js";
import {
  SettingsDialog,
  triggerAttentionCue,
  useUserPreferences,
  type TranscriptViewMode,
  type UserPreferences,
} from "../settings/index.js";
import { SessionSidebar } from "../sidebar/index.js";
import { createLiveAppController, emitToast, formatUserError } from "../store/index.js";
import {
  MareAppProvider,
  shallowEqual,
  useMareApp,
  useMareSelector,
} from "./AppContext.js";
import {
  applyResolvedTheme,
  inferHomeDirFromPath,
  resolveDesktopBridge,
  resolveWorkspaceFilePath,
} from "./desktopBridge.js";

const LazyWorkspaceChangesPanel = lazy(() =>
  import("../diff-panel/index.js").then((mod) => ({
    default: mod.WorkspaceChangesPanel,
  })),
);

const LazyWorkspaceRightPane = lazy(() =>
  import("../preview/index.js").then((mod) => ({
    default: mod.WorkspaceRightPane,
  })),
);

function isFixtureMode(): boolean {
  if (import.meta.env.VITE_MARE_MODE === "fixtures") return true;
  if (typeof window !== "undefined") {
    const params = new URLSearchParams(window.location.search);
    if (params.get("mode") === "fixtures") return true;
  }
  return false;
}

function hasUnarchive(
  session: unknown,
): session is Pick<ExtendedSessionActions, "unarchiveSession"> {
  return (
    typeof session === "object" &&
    session !== null &&
    typeof (session as Partial<ExtendedSessionActions>).unarchiveSession ===
      "function"
  );
}

/**
 * Equality comparator for `ComposerDock`'s `conversation` slice.
 * Treats assistant/reasoning streaming text deltas as equal so the composer
 * skips re-renders on every token while still updating immediately when status,
 * turn, queue, models, effort, permissions, usage, or file-mention tool/user items change.
 */
function isComposerConversationEqual(
  a: ConversationView | null,
  b: ConversationView | null,
): boolean {
  if (Object.is(a, b)) return true;
  if (!a || !b) return false;
  if (
    a.sessionId !== b.sessionId ||
    a.sessionEpoch !== b.sessionEpoch ||
    a.cwd !== b.cwd ||
    a.title !== b.title ||
    a.status !== b.status ||
    a.activeTurnId !== b.activeTurnId ||
    a.queuedInputs !== b.queuedInputs ||
    a.models !== b.models ||
    a.currentModelRef !== b.currentModelRef ||
    a.currentEffort !== b.currentEffort ||
    a.permissionModes !== b.permissionModes ||
    a.currentPermissionMode !== b.currentPermissionMode ||
    a.slashCommands !== b.slashCommands ||
    a.usage !== b.usage ||
    a.isLoading !== b.isLoading ||
    a.stopping !== b.stopping ||
    a.interruptedByUser !== b.interruptedByUser ||
    a.failedTurn !== b.failedTurn ||
    a.errorMessage !== b.errorMessage
  ) {
    return false;
  }
  if (a.items === b.items) return true;
  if (a.items.length !== b.items.length) return false;
  for (let i = 0; i < a.items.length; i++) {
    const prev = a.items[i];
    const next = b.items[i];
    if (prev === next) continue;
    if (!prev || !next) return false;
    // Composer file-mention suggestions only read `tool` and `user` items;
    // streaming `assistant`/`reasoning` text deltas do not affect composer state.
    if (
      (prev.kind !== "assistant" && prev.kind !== "reasoning") ||
      prev.kind !== next.kind
    ) {
      return false;
    }
  }
  return true;
}

function isComposerSliceEqual(
  a: {
    conversation: ConversationView | null;
    pendingInteractions: PendingInteraction[];
    workspaces: WorkspaceRef[];
    activeWorkspaceId: string | null;
  },
  b: {
    conversation: ConversationView | null;
    pendingInteractions: PendingInteraction[];
    workspaces: WorkspaceRef[];
    activeWorkspaceId: string | null;
  },
): boolean {
  return (
    Object.is(a.pendingInteractions, b.pendingInteractions) &&
    Object.is(a.workspaces, b.workspaces) &&
    Object.is(a.activeWorkspaceId, b.activeWorkspaceId) &&
    isComposerConversationEqual(a.conversation, b.conversation)
  );
}

const SidebarSlot = memo(function SidebarSlot({
  controller,
  onAddWorkspace,
  onRenameSession,
  onOpenSettings,
  onOpenCommandPalette,
}: {
  controller: MareAppController;
  onAddWorkspace: () => void;
  onRenameSession?: (id: string, name: string) => Promise<unknown> | void;
  onOpenSettings: () => void;
  onOpenCommandPalette: () => void;
}) {
  const slice = useMareSelector(
    controller,
    (s) => ({
      workspaces: s.workspaces,
      activeWorkspaceId: s.activeWorkspaceId,
      sessions: s.sessions,
      activeSessionId: s.activeSessionId,
    }),
    shallowEqual,
  );
  const sessionActions = controller.session;
  const unarchiveSession = hasUnarchive(sessionActions)
    ? (id: string) => sessionActions.unarchiveSession(id)
    : undefined;

  return (
    <SessionSidebar
      workspaces={slice.workspaces}
      activeWorkspaceId={slice.activeWorkspaceId}
      sessions={slice.sessions}
      activeSessionId={slice.activeSessionId}
      onSelectSession={(id) => void sessionActions.selectSession(id)}
      onCreateSession={(cwd) => void sessionActions.createSession(cwd)}
      onAddWorkspace={onAddWorkspace}
      onSetWorkspaceTrust={(cwd, trusted) =>
        void sessionActions.setWorkspaceTrust(cwd, trusted)
      }
      onRenameSession={onRenameSession}
      onOpenSettings={onOpenSettings}
      onOpenCommandPalette={onOpenCommandPalette}
      onForkSession={
        sessionActions.forkSession
          ? (id) => sessionActions.forkSession?.(id)
          : undefined
      }
      onArchiveSession={
        sessionActions.archiveSession
          ? (id) => sessionActions.archiveSession?.(id)
          : undefined
      }
      onUnarchiveSession={unarchiveSession}
      onDeleteSession={
        sessionActions.deleteSession
          ? (id) => sessionActions.deleteSession?.(id)
          : undefined
      }
    />
  );
});

const ConversationSlot = memo(function ConversationSlot({
  controller,
  transcriptView,
  jumpToItemId,
  onJumpHandled,
  onOpenFile,
  onFork,
  onRewind,
}: {
  controller: MareAppController;
  transcriptView: TranscriptViewMode;
  jumpToItemId: string | null;
  onJumpHandled: () => void;
  onOpenFile: (filePath: string, line?: number) => void;
  onFork?: (item: { id: string; mareItemId?: string }) => Promise<unknown> | void;
  onRewind?: (
    beforeItemId: string,
    opts: { restoreFiles: boolean },
  ) => Promise<void> | void;
}) {
  const conversation = useMareSelector(controller, (s) => s.conversation);
  const handleOpenExternal = useCallback(
    (url: string) => void controller.desktop.openExternal(url),
    [controller],
  );
  const handleSendPrompt = useCallback(
    (prompt: string) =>
      controller.composer.sendPrompt(prompt).catch((err) => {
        emitToast({
          tone: "error",
          message: formatUserError(err, "Failed to send message."),
        });
      }),
    [controller],
  );
  const handleRetryTurn = useCallback(() => {
    const items = controller.getState().conversation?.items ?? [];
    for (let i = items.length - 1; i >= 0; i -= 1) {
      const item = items[i];
      if (item && item.kind === "user" && item.text.trim().length > 0) {
        void controller.composer.sendPrompt(item.text).catch((err) => {
          emitToast({
            tone: "error",
            message: formatUserError(err, "Failed to retry turn."),
          });
        });
        return;
      }
    }
  }, [controller]);
  return (
    <ConversationPane
      conversation={conversation}
      isLoading={conversation?.isLoading}
      transcriptView={transcriptView}
      jumpToItemId={jumpToItemId}
      onJumpHandled={onJumpHandled}
      onOpenFile={onOpenFile}
      onOpenExternal={handleOpenExternal}
      onSendPrompt={handleSendPrompt}
      onRetryTurn={handleRetryTurn}
      onFork={onFork}
      onRewind={onRewind}
    />
  );
});

const InteractionSlot = memo(function InteractionSlot({
  controller,
}: {
  controller: MareAppController;
}) {
  const slice = useMareSelector(
    controller,
    (s) => ({
      pendingInteractions: s.pendingInteractions,
      connectionGeneration: s.connectionGeneration,
    }),
    shallowEqual,
  );
  const handleResolve = useCallback(
    (id: Parameters<MareAppController["interactions"]["resolveInteraction"]>[0], reply: Parameters<MareAppController["interactions"]["resolveInteraction"]>[1]) =>
      controller.interactions.resolveInteraction(id, reply, {
        connectionGeneration: reply.connectionGeneration,
      }),
    [controller],
  );
  return (
    <InteractionDock
      interactions={slice.pendingInteractions}
      connectionGeneration={slice.connectionGeneration}
      onResolve={handleResolve}
    />
  );
});

const SideConversationSlot = memo(function SideConversationSlot({
  controller,
  onOpenFile,
}: {
  controller: MareAppController;
  onOpenFile: (filePath: string, line?: number) => void;
}) {
  const slice = useMareSelector(
    controller,
    (s) => ({
      sideConversation: s.conversation?.sideConversation ?? null,
      cwd: s.conversation?.cwd ?? null,
    }),
    shallowEqual,
  );
  const handleSendFollowUp = useCallback(
    (text: string) => controller.composer.sendSidePrompt?.(text),
    [controller],
  );
  const handleCancelTurn = useCallback(
    () => controller.composer.cancelSideTurn?.(),
    [controller],
  );
  const handleClear = useCallback(
    () => controller.composer.clearSideConversation?.(),
    [controller],
  );
  const handleClose = useCallback(() => {
    void controller.composer.closeSideConversation?.();
  }, [controller]);
  const handleOpenExternal = useCallback(
    (url: string) => void controller.desktop.openExternal(url),
    [controller],
  );
  if (!slice.sideConversation) return null;
  return (
    <SideConversationCard
      sideConversation={slice.sideConversation}
      workspaceRoot={slice.cwd}
      onSendFollowUp={handleSendFollowUp}
      onCancelTurn={handleCancelTurn}
      onClear={handleClear}
      onClose={handleClose}
      onOpenFile={onOpenFile}
      onOpenExternal={handleOpenExternal}
    />
  );
});

const UiOverlaySlot = memo(function UiOverlaySlot({
  controller,
  onOpenFile,
}: {
  controller: MareAppController;
  onOpenFile: (filePath: string, line?: number) => void;
}) {
  const slice = useMareSelector(
    controller,
    (s) => ({
      overlay: s.conversation?.activeUiOverlay ?? null,
      cwd: s.conversation?.cwd ?? null,
    }),
    shallowEqual,
  );
  const handleClose = useCallback(
    (id?: string) => {
      void controller.composer.closeUiOverlay?.(id);
    },
    [controller],
  );
  const handleOpenExternal = useCallback(
    (url: string) => void controller.desktop.openExternal(url),
    [controller],
  );
  return (
    <UiOverlayDialog
      overlay={slice.overlay}
      workspaceRoot={slice.cwd}
      onClose={handleClose}
      onOpenFile={onOpenFile}
      onOpenExternal={handleOpenExternal}
    />
  );
});

const ComposerSlot = memo(function ComposerSlot({
  controller,
  onAddWorkspace,
  branch,
}: {
  controller: MareAppController;
  onAddWorkspace: () => void;
  branch?: string;
}) {
  const slice = useMareSelector(
    controller,
    (s) => ({
      conversation: s.conversation,
      pendingInteractions: s.pendingInteractions,
      workspaces: s.workspaces,
      activeWorkspaceId: s.activeWorkspaceId,
    }),
    isComposerSliceEqual,
  );
  const handleResolveInteraction = useCallback(
    (id: Parameters<MareAppController["interactions"]["resolveInteraction"]>[0], reply: Parameters<MareAppController["interactions"]["resolveInteraction"]>[1]) =>
      controller.interactions.resolveInteraction(id, reply, {
        connectionGeneration: reply.connectionGeneration,
      }),
    [controller],
  );
  const handleSelectDirectory = useCallback(
    async (dir: string) => {
      await controller.session.switchNewSessionDirectory?.(dir);
    },
    [controller],
  );
  const handlePickNativeDirectory = useMemo(
    () =>
      controller.desktop.isElectron
        ? () => controller.desktop.pickDirectory()
        : undefined,
    [controller],
  );
  const isEmptySession =
    !slice.conversation || slice.conversation.items.length === 0;
  const currentPath =
    slice.conversation?.cwd ??
    slice.activeWorkspaceId ??
    slice.workspaces[0]?.rootPath ??
    null;
  const workspacePicker = useMemo<ComposerWorkspacePickerProps>(
    () => ({
      visible: isEmptySession,
      currentPath,
      workspaces: slice.workspaces,
      onSelectDirectory: handleSelectDirectory,
      onPickNativeDirectory: handlePickNativeDirectory,
    }),
    [
      isEmptySession,
      currentPath,
      slice.workspaces,
      handleSelectDirectory,
      handlePickNativeDirectory,
    ],
  );
  return (
    <ComposerDock
      conversation={slice.conversation}
      pendingInteractions={slice.pendingInteractions}
      actions={controller.composer}
      onResolveInteraction={handleResolveInteraction}
      onAddWorkspace={onAddWorkspace}
      branch={branch}
      workspacePicker={workspacePicker}
    />
  );
});

const RightPaneSlot = memo(function RightPaneSlot({
  controller,
  activeView,
  onSelectView,
  onClose,
  activeWorkspaceRoot,
  requestedFile,
  onOpenFile,
  onOpenInEditor,
}: {
  controller: MareAppController;
  activeView: RightPanelView;
  onSelectView: (view: RightPanelView) => void;
  onClose: () => void;
  activeWorkspaceRoot: string | null;
  requestedFile: { path: string; line?: number; nonce: number } | null;
  onOpenFile: (filePath: string, line?: number) => void;
  onOpenInEditor: (filePath: string, line?: number) => void;
}) {
  // Subscribe to `conversation` for Overview and Preview (so WebPreviewView keeps
  // live localhost URL suggestions), while skipping streaming delta re-renders on
  // Changes / Files / Terminal tabs.
  const needsConversation =
    activeView === "overview" || activeView === "preview";
  const slice = useMareSelector(
    controller,
    (s) => ({
      changesSnapshot: s.changesSnapshot,
      changesLoading: s.changesLoading,
      conversation: needsConversation ? s.conversation : null,
      runningSubagentCount:
        s.conversation?.subagents?.filter((sub) => sub.status === "running")
          .length ?? 0,
    }),
    shallowEqual,
  );
  const handleRefreshChanges = useCallback(
    () => void controller.refreshChanges(),
    [controller],
  );
  const handleOpenExternal = useCallback(
    (url: string) => void controller.desktop.openExternal(url),
    [controller],
  );

  return (
    <Suspense
      fallback={
        <div className="flex h-full items-center justify-center text-xs text-[var(--cds-text-muted)]">
          Loading workspace view…
        </div>
      }
    >
      <LazyWorkspaceRightPane
        activeView={activeView}
        onSelectView={onSelectView}
        onClose={onClose}
        changesCount={slice.changesSnapshot?.files.length ?? 0}
        runningSubagentCount={slice.runningSubagentCount}
        changesContent={
          <Suspense
            fallback={
              <div className="flex h-full items-center justify-center text-xs text-[var(--cds-text-muted)]">
                Loading changes…
              </div>
            }
          >
            <LazyWorkspaceChangesPanel
              snapshot={slice.changesSnapshot}
              loading={slice.changesLoading}
              changesSource={controller.changes}
              onRefresh={handleRefreshChanges}
              onOpenFile={onOpenFile}
              embedded
            />
          </Suspense>
        }
        workspaceRoot={activeWorkspaceRoot}
        fs={controller.fs ?? controller.desktop.fs}
        terminal={controller.desktop.terminal}
        conversation={slice.conversation}
        subagentActions={controller.subagents}
        requestedFile={requestedFile}
        onOpenFile={onOpenFile}
        onOpenInEditor={onOpenInEditor}
        onOpenExternal={handleOpenExternal}
        onCompactSession={controller.composer.compactSession}
      />
    </Suspense>
  );
});

const SettingsSlot = memo(function SettingsSlot({
  controller,
  open,
  onOpenChange,
  preferences,
  onUpdatePreferences,
}: {
  controller: MareAppController;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  preferences: UserPreferences;
  onUpdatePreferences: (patch: Partial<UserPreferences>) => void;
}) {
  // Fine-grained subscription: none of these fields change during streaming text deltas,
  // and live Mare RPCs are fetched lazily inside SettingsDialog only while `open === true`.
  const slice = useMareSelector(
    controller,
    (s) => ({
      themePreference: s.themePreference,
      connectionState: s.connectionState,
      activeSessionId: s.activeSessionId,
      models: s.conversation?.models,
      currentModelRef: s.conversation?.currentModelRef,
      currentEffort: s.conversation?.currentEffort,
      permissionModes: s.conversation?.permissionModes,
      currentPermissionMode: s.conversation?.currentPermissionMode,
    }),
    shallowEqual,
  );
  const handleChangeTheme = useCallback(
    (pref: Parameters<MareAppController["setThemePreference"]>[0]) =>
      controller.setThemePreference(pref),
    [controller],
  );
  const handleSetModel = useCallback(
    (modelRef: string) => controller.composer.setModel(modelRef),
    [controller],
  );
  const handleSetEffort = useCallback(
    (effort: Parameters<MareAppController["composer"]["setEffort"]>[0]) =>
      controller.composer.setEffort(effort),
    [controller],
  );
  const handleSetPermissionMode = useCallback(
    (modeName: string) => controller.composer.setPermissionMode(modeName),
    [controller],
  );
  const handleOpenMareConfig = useMemo(
    () =>
      controller.desktop.openMareConfig
        ? () => controller.desktop.openMareConfig!()
        : undefined,
    [controller],
  );
  return (
    <SettingsDialog
      open={open}
      onOpenChange={onOpenChange}
      themePreference={slice.themePreference}
      onChangeTheme={handleChangeTheme}
      preferences={preferences}
      onUpdatePreferences={onUpdatePreferences}
      platform={controller.desktop.platform}
      connectionState={slice.connectionState}
      activeSessionId={slice.activeSessionId}
      models={slice.models}
      currentModelRef={slice.currentModelRef}
      currentEffort={slice.currentEffort}
      permissionModes={slice.permissionModes}
      currentPermissionMode={slice.currentPermissionMode}
      onSetModel={handleSetModel}
      onSetEffort={handleSetEffort}
      onSetPermissionMode={handleSetPermissionMode}
      mareConfig={controller.config}
      onOpenMareConfig={handleOpenMareConfig}
    />
  );
});

const CommandPaletteSlot = memo(function CommandPaletteSlot({
  controller,
  open,
  onOpenChange,
  onJumpToItem,
  onSelectRightView,
  onOpenSettings,
  onAddWorkspace,
}: {
  controller: MareAppController;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onJumpToItem: (itemId: string) => void;
  onSelectRightView: (view: RightPanelView | null) => void;
  onOpenSettings: () => void;
  onAddWorkspace: () => void;
}) {
  const slice = useMareSelector(
    controller,
    (s) => ({
      sessions: s.sessions,
      workspaces: s.workspaces,
      activeSessionId: s.activeSessionId,
      activeWorkspaceId: s.activeWorkspaceId,
      slashCommands: s.conversation?.slashCommands,
    }),
    shallowEqual,
  );
  const sessionActions = controller.session;
  return (
    <CommandPalette
      open={open}
      onOpenChange={onOpenChange}
      sessions={slice.sessions}
      workspaces={slice.workspaces}
      activeSessionId={slice.activeSessionId}
      activeWorkspaceId={slice.activeWorkspaceId}
      slashCommands={slice.slashCommands}
      onSelectSession={(id) => void sessionActions.selectSession(id)}
      onCreateSession={(cwd) => void sessionActions.createSession(cwd)}
      onJumpToItem={onJumpToItem}
      onSearchSessions={sessionActions.searchSessions}
      onRunSlashCommand={
        controller.composer.runSlashCommand
          ? (line) => void controller.composer.runSlashCommand?.(line)
          : undefined
      }
      onSelectRightView={onSelectRightView}
      onOpenSettings={onOpenSettings}
      onAddWorkspace={onAddWorkspace}
      platform={controller.desktop.platform}
    />
  );
});

function MareWorkspaceView() {
  const controller = useMareApp();
  // Top-level shell subscribes ONLY to shell-level metadata so rapid `item/delta`
  // text streaming never triggers full-app / chrome / sidebar re-renders.
  const shell = useMareSelector(
    controller,
    (s) => ({
      title: s.conversation?.title ?? "mare",
      conversationCwd: s.conversation?.cwd ?? null,
      activeSessionId: s.activeSessionId,
      activeWorkspaceId: s.activeWorkspaceId,
      workspaces: s.workspaces,
      connectionState: s.connectionState,
      connectionError: s.connectionError,
      resolvedTheme: s.resolvedTheme,
      themePreference: s.themePreference,
      changesCount: s.changesSnapshot?.files.length ?? 0,
      lastAttentionEvent: s.lastAttentionEvent ?? null,
    }),
    shallowEqual,
  );
  const { preferences, updatePreferences } = useUserPreferences();
  const [isSidebarOpen, setIsSidebarOpen] = useState(true);
  const [activeRightView, setActiveRightView] = useState<RightPanelView | null>(
    null,
  );
  const [isSettingsOpen, setIsSettingsOpen] = useState(false);
  const [isCommandPaletteOpen, setIsCommandPaletteOpen] = useState(false);
  const [jumpToItemId, setJumpToItemId] = useState<string | null>(null);
  const [transcriptViewBySession, setTranscriptViewBySession] = useState<
    Record<string, TranscriptViewMode>
  >({});
  const [requestedFile, setRequestedFile] = useState<{
    path: string;
    line?: number;
    nonce: number;
  } | null>(null);

  const lastAttentionIdRef = useRef<number | null>(
    shell.lastAttentionEvent?.id ?? null,
  );

  useEffect(() => {
    applyResolvedTheme(shell.resolvedTheme);
  }, [shell.resolvedTheme]);

  // Fire synthesized sound cue / OS notification once per new attention event.
  useEffect(() => {
    const ev = shell.lastAttentionEvent;
    if (!ev) return;
    if (lastAttentionIdRef.current === ev.id) return;
    lastAttentionIdRef.current = ev.id;
    triggerAttentionCue(ev, preferences);
  }, [shell.lastAttentionEvent, preferences]);

  // F-2: Open right pane to Terminal when a Markdown shell code block fires `mare:run-in-terminal`.
  // `desktopBridge.ts` eagerly queues the command so `TerminalView` runs it once mounted.
  useEffect(() => {
    if (typeof window === "undefined") return;
    const handleRunInTerminal = (ev: Event) => {
      const detail = (ev as CustomEvent<{ command?: unknown }>).detail;
      if (typeof detail?.command !== "string" || !detail.command.trim()) return;
      setActiveRightView("terminal");
    };
    window.addEventListener("mare:run-in-terminal", handleRunInTerminal);
    return () => {
      window.removeEventListener("mare:run-in-terminal", handleRunInTerminal);
    };
  }, []);

  // Notify controller of Changes tab visibility (which refreshes once on open)
  // and refresh on window focus while the Changes panel is open (B-10).
  useEffect(() => {
    const changesOpen = activeRightView === "changes";
    controller.setChangesPanelOpen?.(changesOpen);
    if (!changesOpen || typeof window === "undefined") return;
    const handleWindowFocus = () => {
      void controller.refreshChanges();
    };
    window.addEventListener("focus", handleWindowFocus);
    return () => {
      window.removeEventListener("focus", handleWindowFocus);
    };
  }, [controller, activeRightView]);

  const activeWorkspace = useMemo(() => {
    const targetCwd = shell.conversationCwd ?? shell.activeWorkspaceId;
    if (!targetCwd) return shell.workspaces[0] ?? null;
    return (
      shell.workspaces.find(
        (w) => w.id === targetCwd || w.rootPath === targetCwd,
      ) ?? null
    );
  }, [shell.workspaces, shell.activeWorkspaceId, shell.conversationCwd]);

  const activeWorkspaceRoot =
    shell.conversationCwd ?? activeWorkspace?.rootPath ?? null;

  const handleAddWorkspace = useCallback(async () => {
    const picked = await controller.desktop.pickDirectory();
    if (!picked) return;
    await controller.session.addWorkspace(picked);
  }, [controller]);

  const handleAddWorkspaceVoid = useCallback(() => {
    void handleAddWorkspace();
  }, [handleAddWorkspace]);

  const handleNewSession = useCallback(() => {
    const targetCwd =
      activeWorkspace?.rootPath ??
      shell.conversationCwd ??
      shell.workspaces[0]?.rootPath;
    if (targetCwd) {
      void controller.session.createSession(targetCwd);
    }
  }, [
    activeWorkspace?.rootPath,
    shell.conversationCwd,
    shell.workspaces,
    controller,
  ]);

  const inferredHomeDir = useMemo(() => {
    if (controller.desktop.homeDir) return controller.desktop.homeDir;
    const fromActive = inferHomeDirFromPath(activeWorkspaceRoot);
    if (fromActive) return fromActive;
    for (const ws of shell.workspaces) {
      const candidate = inferHomeDirFromPath(ws.rootPath);
      if (candidate) return candidate;
    }
    return null;
  }, [controller.desktop.homeDir, activeWorkspaceRoot, shell.workspaces]);

  const resolveTargetFilePath = useCallback(
    (rawFilePath: string): string => {
      let cleaned = rawFilePath.trim();
      if (/^file:\/\//i.test(cleaned)) {
        cleaned = cleaned.replace(/^file:\/\//i, "");
        try {
          cleaned = decodeURIComponent(cleaned);
        } catch {
          // keep as-is on malformed percent-encoding
        }
        if (/^\/[A-Za-z]:[\\/]/.test(cleaned)) {
          cleaned = cleaned.slice(1);
        }
      }
      return resolveWorkspaceFilePath(
        activeWorkspaceRoot,
        cleaned,
        inferredHomeDir,
      );
    },
    [activeWorkspaceRoot, inferredHomeDir],
  );

  const handleOpenFile = useCallback(
    (filePath: string, line?: number) => {
      const resolved = resolveTargetFilePath(filePath);
      if (!resolved) return;
      setActiveRightView("files");
      setRequestedFile({ path: resolved, line, nonce: Date.now() });
    },
    [resolveTargetFilePath],
  );

  const handleOpenInExternalEditor = useCallback(
    (filePath: string, line?: number) => {
      const resolved = resolveTargetFilePath(filePath);
      if (!resolved) return;
      void controller.desktop.openInEditor(resolved, { line });
    },
    [controller, resolveTargetFilePath],
  );

  const sessionActions = controller.session;

  const handleRenameSession = useMemo(
    () =>
      sessionActions.renameSession
        ? (id: string, name: string) =>
            sessionActions.renameSession!(id, name).then(() => undefined)
        : undefined,
    [sessionActions],
  );

  const handleForkFromConversation = useMemo(
    () =>
      sessionActions.forkSession && shell.activeSessionId
        ? (item: { id: string; mareItemId?: string }) => {
            const beforeItemId = resolveForkBeforeItemId(item);
            if (shell.activeSessionId && beforeItemId) {
              return sessionActions.forkSession!(
                shell.activeSessionId,
                beforeItemId,
              );
            }
            return undefined;
          }
        : undefined,
    [sessionActions, shell.activeSessionId],
  );

  const handleRewindFromConversation = useMemo(
    () =>
      sessionActions.rewindSession && shell.activeSessionId
        ? (beforeItemId: string, opts: { restoreFiles: boolean }) => {
            if (!shell.activeSessionId) return Promise.resolve();
            return sessionActions
              .rewindSession!(shell.activeSessionId, {
                beforeItemId,
                restoreFiles: opts.restoreFiles,
              })
              .then(() => undefined);
          }
        : undefined,
    [sessionActions, shell.activeSessionId],
  );

  const activeTranscriptView: TranscriptViewMode =
    (shell.activeSessionId
      ? transcriptViewBySession[shell.activeSessionId]
      : undefined) ?? preferences.defaultTranscriptView;

  const handleChangeTranscriptView = useCallback(
    (mode: TranscriptViewMode) => {
      if (shell.activeSessionId) {
        const sid = shell.activeSessionId;
        setTranscriptViewBySession((prev) => ({ ...prev, [sid]: mode }));
      } else {
        updatePreferences({ defaultTranscriptView: mode });
      }
    },
    [shell.activeSessionId, updatePreferences],
  );

  const handleMakeTranscriptViewDefault = useCallback(
    (mode: TranscriptViewMode) => {
      updatePreferences({ defaultTranscriptView: mode });
      if (shell.activeSessionId) {
        const sid = shell.activeSessionId;
        setTranscriptViewBySession((prev) => {
          if (!(sid in prev)) return prev;
          const next = { ...prev };
          delete next[sid];
          return next;
        });
      }
    },
    [shell.activeSessionId, updatePreferences],
  );

  const handleOpenSettings = useCallback(() => setIsSettingsOpen(true), []);
  const handleOpenCommandPalette = useCallback(
    () => setIsCommandPaletteOpen(true),
    [],
  );
  const handleJumpHandled = useCallback(() => setJumpToItemId(null), []);
  const handleCloseRightPane = useCallback(() => setActiveRightView(null), []);

  return (
    <>
      <AppShell
        title={shell.title}
        activeSessionId={shell.activeSessionId}
        activeWorkspace={activeWorkspace}
        connectionState={shell.connectionState}
        connectionError={shell.connectionError}
        isSidebarOpen={isSidebarOpen}
        onToggleSidebar={() => setIsSidebarOpen((open) => !open)}
        activeRightView={activeRightView}
        onSelectRightView={setActiveRightView}
        isRightPanelOpen={activeRightView !== null}
        onToggleRightPanel={() =>
          setActiveRightView((view) => (view === "changes" ? null : "changes"))
        }
        onRenameSession={handleRenameSession}
        onOpenSettings={handleOpenSettings}
        onOpenCommandPalette={handleOpenCommandPalette}
        sidebarHoverPeek={preferences.sidebarHoverPeek}
        resolvedTheme={shell.resolvedTheme}
        themePreference={shell.themePreference}
        onChangeTheme={(pref) => controller.setThemePreference(pref)}
        transcriptView={activeTranscriptView}
        onChangeTranscriptView={handleChangeTranscriptView}
        onMakeTranscriptViewDefault={handleMakeTranscriptViewDefault}
        platform={controller.desktop.platform}
        isElectron={controller.desktop.isElectron}
        windowControls={controller.desktop.windowControls}
        changesCount={shell.changesCount}
        onNewSession={handleNewSession}
        sidebar={
          <SidebarSlot
            controller={controller}
            onAddWorkspace={handleAddWorkspaceVoid}
            onRenameSession={handleRenameSession}
            onOpenSettings={handleOpenSettings}
            onOpenCommandPalette={handleOpenCommandPalette}
          />
        }
        conversation={
          <ConversationSlot
            controller={controller}
            transcriptView={activeTranscriptView}
            jumpToItemId={jumpToItemId}
            onJumpHandled={handleJumpHandled}
            onOpenFile={handleOpenFile}
            onFork={handleForkFromConversation}
            onRewind={handleRewindFromConversation}
          />
        }
        composer={
          <>
            <InteractionSlot controller={controller} />
            <ComposerSlot
              controller={controller}
              onAddWorkspace={handleAddWorkspaceVoid}
              branch={activeWorkspace?.branch}
            />
          </>
        }
        diffPanel={
          activeRightView !== null ? (
            <RightPaneSlot
              controller={controller}
              activeView={activeRightView}
              onSelectView={setActiveRightView}
              onClose={handleCloseRightPane}
              activeWorkspaceRoot={activeWorkspaceRoot}
              requestedFile={requestedFile}
              onOpenFile={handleOpenFile}
              onOpenInEditor={handleOpenInExternalEditor}
            />
          ) : null
        }
      />

      <SettingsSlot
        controller={controller}
        open={isSettingsOpen}
        onOpenChange={setIsSettingsOpen}
        preferences={preferences}
        onUpdatePreferences={updatePreferences}
      />

      <CommandPaletteSlot
        controller={controller}
        open={isCommandPaletteOpen}
        onOpenChange={setIsCommandPaletteOpen}
        onJumpToItem={setJumpToItemId}
        onSelectRightView={setActiveRightView}
        onOpenSettings={handleOpenSettings}
        onAddWorkspace={handleAddWorkspaceVoid}
      />

      <SideConversationSlot
        controller={controller}
        onOpenFile={handleOpenFile}
      />

      <UiOverlaySlot controller={controller} onOpenFile={handleOpenFile} />
    </>
  );
}

export function App() {
  const fixtureMode = isFixtureMode();
  const desktopRef = useRef<DesktopBridge | null>(null);
  const liveControllerRef = useRef<MareAppController | null>(null);
  const [fixtureController, setFixtureController] =
    useState<MareAppController | null>(null);

  if (!desktopRef.current) {
    desktopRef.current = resolveDesktopBridge();
  }

  // Create live controller lazily without starting network I/O during render.
  if (!fixtureMode && !liveControllerRef.current) {
    liveControllerRef.current = createLiveAppController({
      desktop: desktopRef.current,
      autoConnect: false,
      changesPanelOpen: false,
    });
  }

  // StrictMode-safe connection lifecycle: connect in effect, disconnect (not permanent dispose) on cleanup.
  useEffect(() => {
    if (fixtureMode) {
      let cancelled = false;
      let loaded: MareAppController | null = null;
      void import("../fixtures/index.js").then(({ createFixtureController }) => {
        if (cancelled) return;
        loaded = createFixtureController(desktopRef.current!);
        setFixtureController(loaded);
      });
      return () => {
        cancelled = true;
        loaded?.dispose?.();
      };
    }

    const controller = liveControllerRef.current;
    if (!controller) return;
    void controller.connect?.().catch(() => {
      // Connection state & error banner are updated inside the controller.
    });
    return () => {
      void controller.disconnect?.();
    };
  }, [fixtureMode]);

  const activeController = fixtureMode
    ? fixtureController
    : liveControllerRef.current;

  if (!activeController) {
    return null;
  }

  return (
    <MareAppProvider controller={activeController}>
      <MareWorkspaceView />
    </MareAppProvider>
  );
}

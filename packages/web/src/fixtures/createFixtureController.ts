import type {
  ChangesSource,
  CompactSessionResult,
  ContentPart,
  ConversationView,
  DesktopBridge,
  EffortLevel,
  FilePatchResult,
  InteractionReply,
  JsonRpcId,
  MareAppController,
  MareAppState,
  PendingInteraction,
  QueuedInputLane,
  RunSlashCommandOptions,
  RunSlashCommandResult,
  SessionSearchHit,
  SessionSummary,
  ThemePreference,
  WorkspaceChangesSnapshot,
  WorkspaceFsEntry,
  WorkspaceFsSource,
  WorkspaceRef,
} from "@mare-gui/contracts";
import {
  FIXTURE_CHANGES_BY_WORKSPACE,
  FIXTURE_CONVERSATIONS,
  FIXTURE_FS_FILES,
  FIXTURE_MODELS,
  FIXTURE_PATCHES,
  FIXTURE_PENDING_INTERACTIONS,
  FIXTURE_PERMISSION_MODES,
  FIXTURE_SESSIONS,
  FIXTURE_SLASH_COMMANDS,
  FIXTURE_WORKSPACES,
} from "./sampleData.js";

function encodeBase64Utf8(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = "";
  for (let i = 0; i < bytes.byteLength; i++) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return typeof btoa === "function" ? btoa(binary) : "";
}

function createFixtureFsSource(): WorkspaceFsSource {
  const normalize = (p: string) => p.replace(/\/+$/, "");
  const allFilePaths = Object.keys(FIXTURE_FS_FILES);

  return {
    async listDir(dirPath: string): Promise<WorkspaceFsEntry[]> {
      const root = normalize(dirPath);
      const prefix = `${root}/`;
      const seen = new Map<string, WorkspaceFsEntry>();

      for (const fullPath of allFilePaths) {
        if (!fullPath.startsWith(prefix)) continue;
        const rest = fullPath.slice(prefix.length);
        const slashIdx = rest.indexOf("/");
        if (slashIdx === -1) {
          seen.set(rest, {
            name: rest,
            path: fullPath,
            isFile: true,
            isDirectory: false,
          });
        } else {
          const dirName = rest.slice(0, slashIdx);
          if (!seen.has(dirName)) {
            seen.set(dirName, {
              name: dirName,
              path: `${root}/${dirName}`,
              isFile: false,
              isDirectory: true,
            });
          }
        }
      }

      return Array.from(seen.values()).sort((a, b) => {
        if (a.isDirectory !== b.isDirectory) return a.isDirectory ? -1 : 1;
        return a.name.localeCompare(b.name);
      });
    },
    async readFile(filePath: string, opts?: { maxBytes?: number }) {
      const content = FIXTURE_FS_FILES[filePath];
      if (content === undefined) {
        throw new Error(`Fixture file not found: ${filePath}`);
      }
      const maxBytes = opts?.maxBytes ?? 512 * 1024;
      const sliced =
        content.length > maxBytes ? content.slice(0, maxBytes) : content;
      return {
        content: sliced,
        base64: encodeBase64Utf8(sliced),
        isBinary: false,
        size: new TextEncoder().encode(content).byteLength,
      };
    },
    async statFile(filePath: string) {
      const content = FIXTURE_FS_FILES[filePath];
      if (content !== undefined) {
        return {
          isFile: true,
          isDirectory: false,
          size: new TextEncoder().encode(content).byteLength,
          modifiedAtMs: Date.now(),
        };
      }
      const prefix = `${normalize(filePath)}/`;
      const isDir = allFilePaths.some((p) => p.startsWith(prefix));
      return {
        isFile: false,
        isDirectory: isDir,
        size: 0,
        modifiedAtMs: Date.now(),
      };
    },
  };
}

function contentToText(input: string | ContentPart[]): string {
  if (typeof input === "string") return input;
  return input
    .map((p) => p.text ?? (p.name ? `[${p.name}]` : `[${p.type}]`))
    .join(" ");
}

export function createFixtureController(
  desktop: DesktopBridge,
): MareAppController {
  const listeners = new Set<() => void>();
  const conversations: Record<string, ConversationView> = structuredClone(
    FIXTURE_CONVERSATIONS,
  );
  const changesByWs: Record<string, WorkspaceChangesSnapshot> = structuredClone(
    FIXTURE_CHANGES_BY_WORKSPACE,
  );
  let workspaces: WorkspaceRef[] = structuredClone(FIXTURE_WORKSPACES);
  let sessions: SessionSummary[] = structuredClone(FIXTURE_SESSIONS);
  let pendingInteractions: PendingInteraction[] = structuredClone(
    FIXTURE_PENDING_INTERACTIONS,
  );
  let activeSessionId: string | null = sessions[0]?.sessionId ?? null;
  let activeWorkspaceId: string | null = workspaces[0]?.id ?? null;
  let streamTimer: ReturnType<typeof setTimeout> | null = null;

  const buildState = (): MareAppState => {
    const conversation = activeSessionId
      ? (conversations[activeSessionId] ?? null)
      : null;
    const cwd = conversation?.cwd ?? activeWorkspaceId ?? "";
    const changesSnapshot = cwd ? (changesByWs[cwd] ?? null) : null;
    return {
      mode: "fixtures",
      connectionState: "ready",
      connectionError: null,
      workspaces,
      activeWorkspaceId,
      sessions,
      activeSessionId,
      conversation,
      pendingInteractions: pendingInteractions.filter(
        (p) => !p.sessionId || p.sessionId === activeSessionId,
      ),
      changesSnapshot,
      changesLoading: false,
      themePreference: desktop.theme.getPreference(),
      resolvedTheme: desktop.theme.getResolved(),
    };
  };

  let state: MareAppState = buildState();

  const emit = () => {
    state = buildState();
    for (const listener of listeners) listener();
  };

  const unsubTheme = desktop.theme.onResolvedChange(() => emit());

  const changes: ChangesSource = {
    async listChanges(workspaceRoot: string): Promise<WorkspaceChangesSnapshot> {
      return (
        changesByWs[workspaceRoot] ?? {
          workspaceRoot,
          isGitRepo: false,
          notGitRepo: true,
          files: [],
          totalAdditions: 0,
          totalDeletions: 0,
          truncated: false,
          generatedAtMs: Date.now(),
        }
      );
    },
    async getFilePatch(
      workspaceRoot: string,
      filePath: string,
      staged = false,
    ): Promise<FilePatchResult> {
      const hit = FIXTURE_PATCHES[filePath];
      if (hit) return { ...hit, workspaceRoot, staged };
      return {
        workspaceRoot,
        filePath,
        staged,
        patch: "",
        binary: false,
        truncated: false,
        additions: 0,
        deletions: 0,
      };
    },
  };

  const updateActiveSessionStatus = (
    sessionId: string,
    status: SessionSummary["status"],
    preview?: string,
  ) => {
    sessions = sessions.map((s) =>
      s.sessionId === sessionId
        ? {
            ...s,
            status,
            updatedAtMs: Date.now(),
            lastMessagePreview: preview ?? s.lastMessagePreview,
          }
        : s,
    );
  };

  return {
    getState: () => state,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    session: {
      async listSessions() {
        return sessions;
      },
      async createSession(cwd: string, opts?: { name?: string }) {
        // Mirror liveController: reuse any existing ephemeral unsent session so `+ New`
        // never stacks duplicate placeholder rows, and highlight `+ New` cleanly.
        if (!opts?.name) {
          const existingEphemeral = sessions.find((s) => s.ephemeral === true);
          if (existingEphemeral) {
            const updated: SessionSummary = {
              ...existingEphemeral,
              cwd,
              updatedAtMs: Date.now(),
            };
            sessions = sessions.map((s) =>
              s.sessionId === existingEphemeral.sessionId ? updated : s,
            );
            const existingConv = conversations[existingEphemeral.sessionId];
            if (existingConv) {
              existingConv.cwd = cwd;
            }
            activeSessionId = updated.sessionId;
            activeWorkspaceId = cwd;
            emit();
            return updated;
          }
        }

        const id = `sess-fixture-${Date.now()}`;
        const name = opts?.name ?? "New session";
        const isEphemeral = !opts?.name;
        const summary: SessionSummary = {
          sessionId: id,
          sessionEpoch: `epoch-${Date.now()}`,
          cwd,
          name,
          status: "idle",
          loaded: true,
          ...(isEphemeral ? { ephemeral: true } : {}),
          createdAtMs: Date.now(),
          updatedAtMs: Date.now(),
          messageCount: 0,
        };
        sessions = [summary, ...sessions];
        conversations[id] = {
          sessionId: id,
          sessionEpoch: summary.sessionEpoch,
          cwd,
          title: name,
          status: "idle",
          items: [],
          queuedInputs: [],
          models: structuredClone(FIXTURE_MODELS),
          currentModelRef: FIXTURE_MODELS[0]?.ref,
          currentEffort: "medium",
          permissionModes: structuredClone(FIXTURE_PERMISSION_MODES),
          currentPermissionMode: "auto",
          slashCommands: structuredClone(FIXTURE_SLASH_COMMANDS),
        };
        activeSessionId = id;
        activeWorkspaceId = cwd;
        emit();
        return summary;
      },
      async selectSession(sessionId: string) {
        const target = sessions.find((s) => s.sessionId === sessionId);
        if (!target) return;
        activeSessionId = target.sessionId;
        activeWorkspaceId = target.cwd;
        sessions = sessions.map((s) =>
          s.sessionId === sessionId ? { ...s, hasUnreadCompletion: false } : s,
        );
        emit();
      },
      async renameSession(sessionId: string, name: string) {
        const trimmed = name.trim();
        if (!trimmed) {
          const existing = sessions.find((s) => s.sessionId === sessionId);
          if (!existing) throw new Error(`Session not found: ${sessionId}`);
          return existing;
        }
        const now = Date.now();
        let updatedSummary: SessionSummary | null = null;
        sessions = sessions.map((s) => {
          if (s.sessionId !== sessionId) return s;
          updatedSummary = { ...s, name: trimmed, updatedAtMs: now };
          return updatedSummary;
        });
        if (!updatedSummary) {
          throw new Error(`Session not found: ${sessionId}`);
        }
        const conv = conversations[sessionId];
        if (conv) {
          conv.title = trimmed;
        }
        emit();
        return updatedSummary;
      },
      async searchSessions(
        query: string,
        opts?: { limit?: number },
      ): Promise<SessionSearchHit[]> {
        const q = query.trim().toLowerCase();
        if (!q) return [];
        const limit = opts?.limit ?? 25;
        const hits: SessionSearchHit[] = [];

        for (const sess of sessions) {
          const conv = conversations[sess.sessionId];
          const title = sess.name || sess.sessionId;
          if (conv) {
            for (const item of conv.items) {
              const text =
                item.kind === "tool"
                  ? `${item.tool.name} ${item.tool.argumentsText} ${item.tool.outputText}`
                  : item.text;
              const idx = text.toLowerCase().indexOf(q);
              if (idx >= 0) {
                const start = Math.max(0, idx - 32);
                const end = Math.min(text.length, idx + q.length + 64);
                hits.push({
                  sessionId: sess.sessionId,
                  title,
                  snippet: text.slice(start, end).replace(/\s+/g, " ").trim(),
                  itemId: item.mareItemId ?? item.id,
                  updatedAtMs: sess.updatedAtMs,
                  archived: sess.archived,
                });
                break;
              }
            }
          }
          if (hits.length >= limit) break;
        }
        return hits;
      },
      async rewindSession(
        sessionId: string,
        opts?: {
          beforeItemId?: string;
          restoreFiles?: boolean;
          summarize?: boolean;
        },
      ): Promise<SessionSummary> {
        const target = sessions.find((s) => s.sessionId === sessionId);
        if (!target) {
          throw new Error(`Session not found: ${sessionId}`);
        }
        const conv = conversations[sessionId];
        if (conv && opts?.beforeItemId) {
          const cutIndex = conv.items.findIndex(
            (item) =>
              item.mareItemId === opts.beforeItemId ||
              item.id === opts.beforeItemId,
          );
          if (cutIndex >= 0) {
            conv.items = conv.items.slice(0, cutIndex);
            conv.status = "idle";
            conv.activeTurnId = undefined;
          }
        }
        const now = Date.now();
        let updatedSummary = target;
        sessions = sessions.map((s) => {
          if (s.sessionId !== sessionId) return s;
          updatedSummary = {
            ...s,
            status: "idle",
            messageCount: conv ? conv.items.length : s.messageCount,
            updatedAtMs: now,
          };
          return updatedSummary;
        });
        emit();
        return updatedSummary;
      },
      async forkSession(sessionId: string, beforeItemId?: string) {
        const source = sessions.find((s) => s.sessionId === sessionId);
        if (!source) {
          throw new Error(`Session not found: ${sessionId}`);
        }
        const id = `sess-fork-${Date.now()}`;
        const sourceConv = conversations[source.sessionId];
        const clonedConv = sourceConv ? structuredClone(sourceConv) : null;
        if (clonedConv && beforeItemId) {
          const cutIndex = clonedConv.items.findIndex(
            (item) => item.mareItemId === beforeItemId || item.id === beforeItemId,
          );
          if (cutIndex >= 0) {
            clonedConv.items = clonedConv.items.slice(0, cutIndex);
          }
        }
        const summary: SessionSummary = {
          ...source,
          sessionId: id,
          sessionEpoch: `epoch-${Date.now()}`,
          name: `${source.name ?? source.sessionId} (fork)`,
          parentSessionId: source.sessionId,
          status: "idle",
          messageCount: clonedConv ? clonedConv.items.length : 0,
          createdAtMs: Date.now(),
          updatedAtMs: Date.now(),
        };
        sessions = [summary, ...sessions];
        conversations[id] = clonedConv
          ? {
              ...clonedConv,
              sessionId: id,
              sessionEpoch: summary.sessionEpoch,
              title: summary.name ?? id,
              status: "idle",
              activeTurnId: undefined,
            }
          : {
              sessionId: id,
              sessionEpoch: summary.sessionEpoch,
              cwd: source.cwd,
              title: summary.name ?? id,
              status: "idle",
              items: [],
              queuedInputs: [],
              models: structuredClone(FIXTURE_MODELS),
              currentModelRef: FIXTURE_MODELS[0]?.ref,
              currentEffort: "medium",
              permissionModes: structuredClone(FIXTURE_PERMISSION_MODES),
              currentPermissionMode: "auto",
            };
        activeSessionId = id;
        activeWorkspaceId = source.cwd;
        emit();
        return summary;
      },
      async archiveSession(sessionId: string) {
        sessions = sessions.map((s) =>
          s.sessionId === sessionId ? { ...s, archived: true } : s,
        );
        emit();
      },
      async deleteSession(sessionId: string) {
        sessions = sessions.filter((s) => s.sessionId !== sessionId);
        delete conversations[sessionId];
        if (activeSessionId === sessionId) {
          activeSessionId = sessions[0]?.sessionId ?? null;
          activeWorkspaceId = sessions[0]?.cwd ?? activeWorkspaceId;
        }
        emit();
      },
      async addWorkspace(rootPath: string) {
        const existing = workspaces.find((w) => w.rootPath === rootPath);
        if (existing) {
          activeWorkspaceId = existing.id;
          emit();
          return existing;
        }
        const name = rootPath.split("/").filter(Boolean).pop() ?? rootPath;
        const ws: WorkspaceRef = {
          id: rootPath,
          rootPath,
          name,
          trusted: false,
          isGitRepo: false,
        };
        workspaces = [...workspaces, ws];
        activeWorkspaceId = ws.id;
        emit();
        return ws;
      },
      async setWorkspaceTrust(cwd: string, trusted: boolean) {
        workspaces = workspaces.map((w) =>
          w.rootPath === cwd ? { ...w, trusted } : w,
        );
        emit();
      },
    },
    composer: {
      async sendPrompt(input) {
        if (!activeSessionId) return;
        const conv = conversations[activeSessionId];
        if (!conv) return;
        const text = contentToText(input);
        if (conv.status === "running") {
          conv.queuedInputs = [
            ...conv.queuedInputs,
            {
              inputId: `q-${Date.now()}`,
              lane: "follow_up",
              text,
              images: [],
              createdAtMs: Date.now(),
            },
          ];
          emit();
          return;
        }
        const turnId = `turn-${Date.now()}`;
        const assistantId = `a-${Date.now()}`;
        conv.items = [
          ...conv.items,
          {
            kind: "user",
            id: `u-${Date.now()}`,
            turnId,
            text,
            createdAtMs: Date.now(),
          },
          {
            kind: "assistant",
            id: assistantId,
            turnId,
            text: `Fixture response to: "${text}"`,
            streaming: true,
            createdAtMs: Date.now(),
            modelRef: conv.currentModelRef,
          },
        ];
        conv.status = "running";
        conv.activeTurnId = turnId;
        const trimmedTitle = text.replace(/\s+/g, " ").trim().slice(0, 48);
        sessions = sessions.map((s) =>
          s.sessionId === conv.sessionId
            ? {
                ...s,
                ephemeral: false,
                status: "running",
                updatedAtMs: Date.now(),
                lastMessagePreview: text,
                messageCount: conv.items.length,
                ...((!s.name || s.name === "New session") && trimmedTitle
                  ? { name: trimmedTitle }
                  : {}),
              }
            : s,
        );
        if ((!conv.title || conv.title === "New session") && trimmedTitle) {
          conv.title = trimmedTitle;
        }
        emit();

        if (streamTimer) clearTimeout(streamTimer);
        streamTimer = setTimeout(() => {
          conv.items = conv.items.map((item) =>
            item.id === assistantId && item.kind === "assistant"
              ? {
                  ...item,
                  streaming: false,
                  text: `Fixture response to: "${text}"\n\nEverything is wired in-memory via \`@mare-gui/contracts\` so UI slots can be inspected without a live backend.`,
                }
              : item,
          );
          conv.status = "idle";
          conv.activeTurnId = undefined;
          updateActiveSessionStatus(conv.sessionId, "idle", text);
          emit();
        }, 650);
      },
      async steer(input) {
        if (!activeSessionId) return;
        const conv = conversations[activeSessionId];
        if (!conv) return;
        conv.queuedInputs = [
          ...conv.queuedInputs,
          {
            inputId: `q-${Date.now()}`,
            lane: "steer",
            text: contentToText(input),
            images: [],
            createdAtMs: Date.now(),
          },
        ];
        emit();
      },
      async cancel(opts) {
        if (streamTimer) {
          clearTimeout(streamTimer);
          streamTimer = null;
        }
        if (!activeSessionId) return;
        const conv = conversations[activeSessionId];
        if (!conv) return;
        conv.items = conv.items.map((item) =>
          item.kind === "assistant" && item.streaming
            ? { ...item, streaming: false }
            : item,
        );
        if (opts?.clearQueue) {
          conv.queuedInputs = [];
        }
        conv.status = "idle";
        conv.activeTurnId = undefined;
        updateActiveSessionStatus(conv.sessionId, "idle");
        emit();
      },
      async updateQueued(
        inputId: string,
        patch: { text?: string; lane?: QueuedInputLane },
      ) {
        if (!activeSessionId) return;
        const conv = conversations[activeSessionId];
        if (!conv) return;
        conv.queuedInputs = conv.queuedInputs.map((q) =>
          q.inputId === inputId
            ? {
                ...q,
                text: patch.text ?? q.text,
                lane: patch.lane ?? q.lane,
              }
            : q,
        );
        emit();
      },
      async deleteQueued(inputId: string) {
        if (!activeSessionId) return;
        const conv = conversations[activeSessionId];
        if (!conv) return;
        conv.queuedInputs = conv.queuedInputs.filter(
          (q) => q.inputId !== inputId,
        );
        emit();
      },
      async setModel(modelRef: string) {
        if (!activeSessionId) return;
        const conv = conversations[activeSessionId];
        if (!conv) return;
        conv.currentModelRef = modelRef;
        emit();
      },
      async setEffort(effort: EffortLevel) {
        if (!activeSessionId) return;
        const conv = conversations[activeSessionId];
        if (!conv) return;
        conv.currentEffort = effort;
        emit();
      },
      async setPermissionMode(modeName: string) {
        if (!activeSessionId) return;
        const conv = conversations[activeSessionId];
        if (!conv) return;
        conv.currentPermissionMode = modeName;
        conv.permissionModes = conv.permissionModes.map((m) => ({
          ...m,
          current: m.name === modeName,
        }));
        emit();
      },
      async uploadAttachment(file: File) {
        return {
          id: `att-${Date.now()}`,
          kind: file.type.startsWith("image/") ? "image" : "file",
          name: file.name,
          mime: file.type || "application/octet-stream",
          size: file.size,
        };
      },
      async compactSession(): Promise<CompactSessionResult> {
        if (!activeSessionId || !conversations[activeSessionId]) {
          return { status: "skipped", tokensBefore: 0, tokensAfter: 0 };
        }
        const conv = conversations[activeSessionId]!;
        const tokensBefore =
          conv.usage?.contextTokens ??
          (conv.usage ? conv.usage.inputTokens + conv.usage.outputTokens : 32_000);
        const tokensAfter = Math.max(2_400, Math.round(tokensBefore * 0.42));
        conv.usage = {
          ...(conv.usage ?? {
            inputTokens: tokensAfter,
            outputTokens: 0,
            contextWindow: 200_000,
          }),
          contextTokens: tokensAfter,
        };
        conv.items = [
          ...conv.items,
          {
            kind: "system",
            id: `sys-compact-${Date.now()}`,
            level: "compaction",
            title: "Context compacted",
            text: `Reduced context from ${tokensBefore.toLocaleString()} to ${tokensAfter.toLocaleString()} tokens.`,
            createdAtMs: Date.now(),
          },
        ];
        emit();
        return { status: "compacted", tokensBefore, tokensAfter };
      },
      async runSlashCommand(
        line: string,
        _opts?: RunSlashCommandOptions,
      ): Promise<RunSlashCommandResult> {
        const trimmed = line.trim();
        const match = /^\/([^\s]+)(?:\s+([\s\S]*))?$/.exec(trimmed);
        if (!match) return { handled: false };
        const token = match[1]!;
        const rest = (match[2] ?? "").trim();
        if (token.includes("/")) return { handled: false };

        const conv = activeSessionId ? conversations[activeSessionId] : undefined;
        const lower = token.toLowerCase();

        if (lower === "compact") {
          await this.compactSession?.();
          return { handled: true };
        }
        if (lower === "clear" && conv) {
          conv.items = [];
          emit();
          return { handled: true };
        }
        if ((lower === "btw" || lower === "side") && conv) {
          if (/^(?:close|clear|stop|cancel)$/i.test(rest)) {
            conv.sideConversation = null;
          } else {
            const existing = conv.sideConversation;
            const nextTurns = rest
              ? [
                  ...(existing?.turns ?? []),
                  {
                    turnId: `side-turn-${Date.now()}`,
                    prompt: rest,
                    reasoning: "",
                    answer: `Fixture side answer for: ${rest}`,
                    status: "settled" as const,
                  },
                ]
              : (existing?.turns ?? []);
            conv.sideConversation = {
              id: existing?.id || `side-${Date.now()}`,
              sessionId: conv.sessionId,
              model: conv.currentModelRef,
              selected: true,
              turns: nextTurns,
              status: nextTurns.length > 0 ? "settled" : "open",
            };
          }
          emit();
          return { handled: true };
        }
        if (lower === "help" && conv) {
          conv.activeUiOverlay = {
            id: `overlay-${Date.now()}`,
            sessionId: conv.sessionId,
            title: "Help",
            node: {
              type: "markdown",
              text: "Available fixture commands: `/btw`, `/compact`, `/clear`, `/help`, `/model`, `/review`, `/skill:zot`.",
            },
          };
          emit();
          return { handled: true };
        }

        const matchedCmd = FIXTURE_SLASH_COMMANDS.find(
          (c) =>
            c.name.toLowerCase() === lower ||
            c.name.toLowerCase() === `skill:${lower}`,
        );
        if (!matchedCmd) {
          return { handled: false };
        }
        if (conv) {
          conv.items = [
            ...conv.items,
            {
              kind: "system",
              id: `sys-cmd-${Date.now()}`,
              level: "info",
              title: "Command",
              text: `Executed /${matchedCmd.name}${rest ? ` ${rest}` : ""} (fixture mode).`,
              createdAtMs: Date.now(),
            },
          ];
          emit();
        }
        return { handled: true };
      },
      async closeUiOverlay() {
        if (!activeSessionId || !conversations[activeSessionId]) return;
        conversations[activeSessionId]!.activeUiOverlay = null;
        emit();
      },
      async sendSidePrompt(text: string): Promise<{ ok: boolean; error?: string }> {
        const trimmed = text.trim();
        if (!trimmed || !activeSessionId || !conversations[activeSessionId]) {
          return { ok: false };
        }
        const conv = conversations[activeSessionId]!;
        const existing = conv.sideConversation;
        conv.sideConversation = {
          id: existing?.id || `side-${Date.now()}`,
          sessionId: conv.sessionId,
          model: existing?.model ?? conv.currentModelRef,
          selected: true,
          turns: [
            ...(existing?.turns ?? []),
            {
              turnId: `side-turn-${Date.now()}`,
              prompt: trimmed,
              reasoning: "",
              answer: `Fixture follow-up answer for: ${trimmed}`,
              status: "settled",
            },
          ],
          status: "settled",
        };
        emit();
        return { ok: true };
      },
      async cancelSideTurn() {
        // No-op in synchronous fixture mode
      },
      async clearSideConversation() {
        if (!activeSessionId || !conversations[activeSessionId]) return;
        const conv = conversations[activeSessionId]!;
        if (!conv.sideConversation) return;
        conv.sideConversation = {
          ...conv.sideConversation,
          turns: [],
          status: "open",
          selected: true,
        };
        emit();
      },
      async closeSideConversation() {
        if (!activeSessionId || !conversations[activeSessionId]) return;
        conversations[activeSessionId]!.sideConversation = null;
        emit();
      },
    },
    interactions: {
      async resolveInteraction(requestId: JsonRpcId, reply: InteractionReply) {
        pendingInteractions = pendingInteractions.filter(
          (i) => i.requestId !== requestId,
        );
        if (activeSessionId && conversations[activeSessionId]) {
          const conv = conversations[activeSessionId];
          if (reply.kind === "approval") {
            const approved =
              reply.decision === "allow" ||
              reply.decision === "allow_session" ||
              reply.decision === "allow_amend";
            conv.items = conv.items.map((item) => {
              if (
                item.kind === "tool" &&
                item.tool.status === "awaiting_approval"
              ) {
                return {
                  ...item,
                  tool: {
                    ...item.tool,
                    status: approved ? "completed" : "denied",
                    outputText: approved
                      ? "✓ packages/protocol/src/utf8-buffer.test.ts (3 tests) 14ms"
                      : "Denied by user",
                  },
                };
              }
              if (item.kind === "assistant" && item.streaming) {
                return {
                  ...item,
                  streaming: false,
                  text: approved
                    ? "All 3 protocol unit tests passed (`utf8-buffer.test.ts`)."
                    : "Command execution was denied; no tests were run.",
                };
              }
              return item;
            });
            conv.status = "idle";
            updateActiveSessionStatus(conv.sessionId, "idle");
          } else {
            conv.items = [
              ...conv.items,
              {
                kind: "system",
                id: `sys-${Date.now()}`,
                level: "info",
                title: "Interaction answered",
                text: JSON.stringify(reply),
                createdAtMs: Date.now(),
              },
            ];
          }
        }
        emit();
      },
    },
    changes,
    fs: createFixtureFsSource(),
    async refreshChanges() {
      emit();
    },
    setThemePreference(preference: ThemePreference) {
      desktop.theme.setPreference(preference);
      emit();
    },
    desktop,
    dispose() {
      if (streamTimer) clearTimeout(streamTimer);
      unsubTheme();
      listeners.clear();
    },
  };
}

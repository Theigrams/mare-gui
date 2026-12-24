import { afterEach, describe, expect, it, vi } from "vitest";
import {
  MARE_SET_EDITOR_EVENT,
  type ChangesSource,
  type ConnectionState,
  type DesktopBridge,
  type JsonRpcMessage,
  type MareEventEnvelope,
  type MareSetEditorEventDetail,
  type RpcTransport,
  type Unsubscribe,
  type WorkspaceChangesSnapshot,
} from "@mare-gui/contracts";
import { ItemDeltaAccumulator } from "@mare-gui/protocol";
import { createLiveAppController } from "./liveController.js";
import {
  applyEventToConversation,
  createEmptyConversation,
} from "./reducer.js";

class MockTransport implements RpcTransport {
  private state: ConnectionState = "disconnected";
  private messageHandlers = new Set<(m: JsonRpcMessage) => void>();
  private stateHandlers = new Set<(s: ConnectionState) => void>();
  onSend?: (m: JsonRpcMessage) => void;

  getState(): ConnectionState {
    return this.state;
  }
  async connect(): Promise<void> {
    this.state = "ready";
    for (const h of this.stateHandlers) h("ready");
  }
  async disconnect(): Promise<void> {
    this.state = "disconnected";
    for (const h of this.stateHandlers) h("disconnected");
  }
  async send(message: JsonRpcMessage): Promise<void> {
    this.onSend?.(message);
  }
  onMessage(handler: (m: JsonRpcMessage) => void): Unsubscribe {
    this.messageHandlers.add(handler);
    return () => this.messageHandlers.delete(handler);
  }
  onStateChange(handler: (s: ConnectionState) => void): Unsubscribe {
    this.stateHandlers.add(handler);
    return () => this.stateHandlers.delete(handler);
  }
  emit(message: JsonRpcMessage): void {
    for (const h of this.messageHandlers) h(message);
  }
}

function makeMockDesktop(): DesktopBridge {
  const emptyChanges: WorkspaceChangesSnapshot = {
    workspaceRoot: "/ws/app",
    isGitRepo: true,
    notGitRepo: false,
    files: [],
    totalAdditions: 0,
    totalDeletions: 0,
    truncated: false,
    generatedAtMs: Date.now(),
  };
  const changes: ChangesSource = {
    listChanges: async (root) => ({ ...emptyChanges, workspaceRoot: root }),
    getFilePatch: async (root, filePath, staged = false) => ({
      workspaceRoot: root,
      filePath,
      staged,
      patch: "",
      binary: false,
      truncated: false,
      additions: 0,
      deletions: 0,
    }),
  };
  return {
    platform: "darwin",
    isElectron: false,
    homeDir: "/Users/alice",
    pickDirectory: async () => null,
    openExternal: async () => {},
    openInEditor: async () => {},
    rpcInvoke: async () => {},
    onRpcMessage: () => () => {},
    changes,
    theme: {
      getPreference: () => "system",
      getResolved: () => "light",
      setPreference: () => {},
      onResolvedChange: () => () => {},
    },
    windowControls: {
      minimize: async () => {},
      toggleMaximize: async () => {},
      close: async () => {},
      isMaximized: async () => false,
      isFullScreen: async () => false,
    },
  };
}

function makeEvent(
  type: string,
  data: Record<string, unknown>,
  seq = 1,
  sessionId = "sess-1",
): MareEventEnvelope {
  return {
    type,
    session_id: sessionId,
    session_epoch: "epoch-1",
    seq,
    data,
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("reducer: conversation/* side conversations & commands/changed", () => {
  it("tracks full /btw side conversation lifecycle (opened -> stream -> settled -> closed)", () => {
    const acc = new Map<string, ItemDeltaAccumulator>();
    let conv = createEmptyConversation("sess-1", "/ws/app", "Main");
    // Seed a prompt before conversation/opened arrives
    conv = {
      ...conv,
      sideConversation: {
        id: "",
        sessionId: "sess-1",
        prompt: "What does this hook do?",
        streamingText: "",
        status: "open",
      },
    };

    // 1. conversation/opened preserves seeded prompt and captures id + model
    let res = applyEventToConversation(
      conv,
      acc,
      makeEvent("conversation/opened", {
        id: "side-1",
        session_id: "sess-1",
        model: "openai/gpt-5",
      }, 1),
    );
    conv = res.conversation;
    expect(conv.sideConversation).toEqual({
      id: "side-1",
      sessionId: "sess-1",
      model: "openai/gpt-5",
      prompt: "What does this hook do?",
      streamingText: "",
      status: "open",
    });

    // 2. conversation/stream tool_start, tool_result, and text_delta
    res = applyEventToConversation(
      conv,
      acc,
      makeEvent("conversation/stream", {
        id: "side-1",
        session_id: "sess-1",
        event: { type: "tool_start", name: "read" },
      }, 2),
    );
    conv = res.conversation;
    expect(conv.sideConversation?.status).toBe("streaming");
    expect(conv.sideConversation?.activeToolName).toBe("read");

    res = applyEventToConversation(
      conv,
      acc,
      makeEvent("conversation/stream", {
        id: "side-1",
        session_id: "sess-1",
        event: { type: "tool_result", name: "read" },
      }, 3),
    );
    conv = res.conversation;
    expect(conv.sideConversation?.activeToolName).toBeUndefined();

    res = applyEventToConversation(
      conv,
      acc,
      makeEvent("conversation/stream", {
        id: "side-1",
        session_id: "sess-1",
        event: { type: "text_delta", delta: "It runs " },
      }, 4),
    );
    conv = res.conversation;
    res = applyEventToConversation(
      conv,
      acc,
      makeEvent("conversation/stream", {
        id: "side-1",
        session_id: "sess-1",
        event: { type: "text_delta", delta: "after commit." },
      }, 5),
    );
    conv = res.conversation;
    expect(conv.sideConversation?.streamingText).toBe("It runs after commit.");

    // 3. conversation/settled finalizes answerText
    res = applyEventToConversation(
      conv,
      acc,
      makeEvent("conversation/settled", {
        id: "side-1",
        session_id: "sess-1",
        prompt: "What does this hook do?",
        text: "It runs after commit.",
      }, 6),
    );
    conv = res.conversation;
    expect(conv.sideConversation?.status).toBe("settled");
    expect(conv.sideConversation?.answerText).toBe("It runs after commit.");

    // 4. conversation/changed keeps state; mismatched session is ignored
    res = applyEventToConversation(
      conv,
      acc,
      makeEvent("conversation/closed", {
        id: "side-1",
        session_id: "sess-other",
      }, 7),
    );
    expect(res.conversation.sideConversation?.id).toBe("side-1");

    // 5. conversation/closed for matching session clears sideConversation
    res = applyEventToConversation(
      conv,
      acc,
      makeEvent("conversation/closed", {
        id: "side-1",
        session_id: "sess-1",
      }, 8),
    );
    expect(res.conversation.sideConversation).toBeNull();
  });

  it("records error status on failed conversation/settled and flags commands/changed", () => {
    const acc = new Map<string, ItemDeltaAccumulator>();
    const conv = createEmptyConversation("sess-1", "/ws/app", "Main");
    const errRes = applyEventToConversation(
      conv,
      acc,
      makeEvent("conversation/settled", {
        id: "side-err",
        session_id: "sess-1",
        prompt: "Check logs",
        text: "",
        error: { code: "cancelled", message: "Side turn cancelled" },
      }, 1),
    );
    expect(errRes.conversation.sideConversation?.status).toBe("error");
    expect(errRes.conversation.sideConversation?.error).toBe("Side turn cancelled");

    const cmdRes = applyEventToConversation(
      conv,
      acc,
      makeEvent("commands/changed", {}, 2),
    );
    expect(cmdRes.shouldRefreshCommands).toBe(true);
  });
});

describe("liveController: slash commands, /skill shorthand, session switch, and UI bridge", () => {
  it("filters commands.list, attaches ui bridge, resolves /zot -> /skill:zot, handles /new session switch, and bridges ui.notify/overlay/set_editor", async () => {
    const dispatchedEvents: Array<{ type: string; detail: unknown }> = [];
    vi.stubGlobal("window", {
      dispatchEvent: (ev: { type: string; detail?: unknown }) => {
        dispatchedEvents.push({ type: ev.type, detail: ev.detail });
        return true;
      },
    });
    vi.stubGlobal(
      "CustomEvent",
      class MockCustomEvent {
        type: string;
        detail: unknown;
        constructor(type: string, init?: { detail?: unknown }) {
          this.type = type;
          this.detail = init?.detail;
        }
      },
    );

    const transport = new MockTransport();
    const sentCalls: Array<{ method: string; params: Record<string, unknown> }> = [];
    let sessionListCalls = 0;

    transport.onSend = (msg) => {
      if (!("method" in msg) || !("id" in msg)) return;
      const params = (msg.params ?? {}) as Record<string, unknown>;
      sentCalls.push({ method: msg.method, params });

      const reply = (result: unknown) => {
        queueMicrotask(() => {
          transport.emit({ jsonrpc: "2.0", id: msg.id, result });
        });
      };

      switch (msg.method) {
        case "initialize":
          reply({
            protocol_version: "3.2",
            server: { name: "mare", version: "1.2.2" },
            session: {
              session_id: "sess-1",
              session_epoch: "ep-1",
              cwd: "/ws/app",
              name: "Initial",
            },
          });
          return;
        case "session.list":
          sessionListCalls += 1;
          reply({
            data:
              sessionListCalls >= 2
                ? [
                    {
                      session_id: "sess-2",
                      session_epoch: "ep-2",
                      cwd: "/ws/app",
                      name: "Fresh session",
                      status: "idle",
                    },
                    {
                      session_id: "sess-1",
                      session_epoch: "ep-1",
                      cwd: "/ws/app",
                      name: "Initial",
                      status: "idle",
                    },
                  ]
                : [
                    {
                      session_id: "sess-1",
                      session_epoch: "ep-1",
                      cwd: "/ws/app",
                      name: "Initial",
                      status: "idle",
                    },
                  ],
          });
          return;
        case "session.load":
          reply({
            session_id: params.session_id,
            session_epoch: params.session_id === "sess-2" ? "ep-2" : "ep-1",
            cwd: "/ws/app",
          });
          return;
        case "events.subscribe":
          reply({
            session_id: params.session_id,
            session_epoch: params.session_id === "sess-2" ? "ep-2" : "ep-1",
            mode: "baseline",
            baseline_id: "bl-1",
            seq: 1,
            retained: {
              active_items: [],
              pending_approvals: [],
              pending_interactions: [],
              queue: { steer: [], follow_up: [] },
              state: "idle",
            },
          });
          return;
        case "baseline.read":
          reply({ entries: [], done: true });
          return;
        case "commands.list":
          reply({
            data: [
              { name: "btw", description: "Side question", args: "<q>" },
              { name: "new", description: "New session", auto_execute: true },
              { name: "skill:zot", description: "Zotero helper", args: "[q]" },
              { name: "custom-plugin", description: "Plugin command" },
              { name: "tui-only", description: "Hidden TUI", availability: "tui" },
              { name: "tui-arr", description: "Hidden TUI arr", availability: ["tui"] },
              { name: "local-cmd", description: "Hidden local", local_only: true },
            ],
          });
          return;
        case "commands.get_match": {
          const line = String(params.line ?? "");
          if (line.startsWith("/new") || line.startsWith("/clear")) {
            reply({ name: "new", invoked: line.slice(1).split(" ")[0], args: "" });
          } else if (line.startsWith("/btw")) {
            reply({ name: "btw", invoked: "btw", args: line.slice(4).trim() });
          } else {
            reply(null);
          }
          return;
        }
        case "commands.run": {
          const line = String(params.line ?? "");
          if (line === "/new" || line === "/clear") {
            reply({ result: { session_id: "sess-2" } });
          } else {
            reply({ result: { ok: true, line } });
          }
          return;
        }
        case "ui.attach":
        case "ui.close_overlay":
        case "models.list":
        case "permissions.modes":
        case "agent.list_queue":
        case "usage.get":
        case "config.describe":
          reply({});
          return;
        default:
          reply({});
      }
    };

    const controller = createLiveAppController({
      desktop: makeMockDesktop(),
      transport,
      autoConnect: false,
    });

    await controller.connect?.();
    await new Promise((r) => setTimeout(r, 30));

    // 1. ui.attach called on initial session attach
    expect(
      sentCalls.some(
        (c) => c.method === "ui.attach" && c.params.session_id === "sess-1",
      ),
    ).toBe(true);

    // 2. commands.list filtered local_only / tui-only and assigned source tags
    const cmds = controller.getState().conversation?.slashCommands ?? [];
    expect(cmds.map((c) => [c.name, c.source])).toEqual([
      ["btw", "built-in"],
      ["new", "built-in"],
      ["skill:zot", "skill"],
      ["custom-plugin", "plugin"],
    ]);

    // 3. Unrecognized file path falls through cleanly ({ handled: false })
    const pathRes = await controller.composer.runSlashCommand?.(
      "/Users/alice/project/file.ts",
    );
    expect(pathRes).toEqual({ handled: false });
    expect(sentCalls.some((c) => c.method === "commands.run")).toBe(false);

    // 4. Skill shorthand `/zot search paper` resolves to `/skill:zot search paper` with schema-safe input:
    // string `content` must NEVER be forwarded, and `images` are normalized with required `type: "image"`.
    const zotRes = await controller.composer.runSlashCommand?.("/zot search paper", {
      draftText: "/zot search paper",
      content: "/zot search paper",
      images: [
        {
          mime: "image/png",
          data: "aGVsbG8=",
          name: "should-be-stripped.png",
          path: "/tmp/a.png",
        },
      ],
      delivery: "prompt",
    });
    expect(zotRes).toEqual({ handled: true });
    const zotRun = sentCalls.find(
      (c) =>
        c.method === "commands.run" &&
        c.params.line === "/skill:zot search paper",
    );
    expect(zotRun).toBeDefined();
    expect(zotRun?.params.input).toEqual({
      draft_text: "/zot search paper",
      images: [
        {
          type: "image",
          mime: "image/png",
          data: "aGVsbG8=",
          path: "/tmp/a.png",
        },
      ],
      delivery: "prompt",
    });
    expect(
      (zotRun?.params.input as Record<string, unknown>).content,
    ).toBeUndefined();

    // 5. ui.notify -> toast; ui.overlay -> activeUiOverlay + closeUiOverlay; ui.set_editor -> CustomEvent
    transport.emit({
      jsonrpc: "2.0",
      method: "ui.notify",
      params: { session_id: "sess-1", text: "Saved settings", level: "success" },
    });
    expect(
      dispatchedEvents.some(
        (e) =>
          e.type === "mare:toast" &&
          (e.detail as { tone?: string; message?: string })?.tone === "success" &&
          (e.detail as { message?: string })?.message === "Saved settings",
      ),
    ).toBe(true);

    transport.emit({
      jsonrpc: "2.0",
      method: "ui.overlay",
      params: {
        session_id: "sess-1",
        opening_id: "ov-1",
        title: "Help",
        open: true,
        node: { type: "markdown", text: "Hello" },
      },
    });
    expect(controller.getState().conversation?.activeUiOverlay).toEqual({
      id: "ov-1",
      sessionId: "sess-1",
      title: "Help",
      node: { type: "markdown", text: "Hello" },
    });

    await controller.composer.closeUiOverlay?.("ov-1");
    expect(controller.getState().conversation?.activeUiOverlay).toBeNull();
    expect(
      sentCalls.some(
        (c) =>
          c.method === "ui.close_overlay" &&
          c.params.session_id === "sess-1" &&
          c.params.opening_id === "ov-1",
      ),
    ).toBe(true);

    transport.emit({
      jsonrpc: "2.0",
      method: "ui.set_editor",
      params: {
        session_id: "sess-1",
        text: "restored draft",
        keep_draft: false,
        prepend: true,
      },
    });
    const editorEv = dispatchedEvents.find(
      (e) => e.type === MARE_SET_EDITOR_EVENT,
    );
    expect(editorEv?.detail as MareSetEditorEventDetail).toEqual({
      sessionId: "sess-1",
      text: "restored draft",
      keepDraft: false,
      prepend: true,
    });

    // 6. Session-switching command `/clear` switches active session to `sess-2` and refreshes sessions
    const clearRes = await controller.composer.runSlashCommand?.("/clear");
    expect(clearRes).toEqual({ handled: true, switchedSessionId: "sess-2" });
    expect(controller.getState().activeSessionId).toBe("sess-2");

    controller.dispose?.();
  });
});

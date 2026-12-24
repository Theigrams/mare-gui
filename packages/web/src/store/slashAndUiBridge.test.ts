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
  it("tracks multi-turn /btw side conversation lifecycle (opened -> reasoning/tool/text stream -> settled -> follow-up -> closed) and prevents ghost main spinner", () => {
    const acc = new Map<string, ItemDeltaAccumulator>();
    let conv = createEmptyConversation("sess-1", "/ws/app", "Main");
    // Seed an optimistic pending turn before conversation/opened arrives
    conv = {
      ...conv,
      sideConversation: {
        id: "",
        sessionId: "sess-1",
        selected: true,
        turns: [
          {
            turnId: "",
            prompt: "What does this hook do?",
            reasoning: "",
            answer: "",
            status: "streaming",
          },
        ],
        status: "streaming",
      },
    };

    // 1. conversation/opened adopts pending turn and captures id + model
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
      selected: true,
      turns: [
        {
          turnId: "",
          prompt: "What does this hook do?",
          reasoning: "",
          answer: "",
          status: "streaming",
        },
      ],
      status: "streaming",
    });

    // Ghost main spinner guard: status/changed working while no main activeTurnId MUST NOT flip main status to running
    res = applyEventToConversation(
      conv,
      acc,
      makeEvent("status/changed", { state: "working", model: "openai/gpt-5" }, 2),
    );
    conv = res.conversation;
    expect(conv.status).toBe("idle");
    expect(res.sessionStatus).toBeUndefined();

    // 2. conversation/stream reasoning_delta, tool_start (nested call.name), tool_result, and text_delta
    res = applyEventToConversation(
      conv,
      acc,
      makeEvent("conversation/stream", {
        id: "side-1",
        session_id: "sess-1",
        turn_id: "st-1",
        event: { type: "reasoning_delta", delta: "Checking hook file..." },
      }, 3),
    );
    conv = res.conversation;
    expect(conv.sideConversation?.turns[0]?.turnId).toBe("st-1");
    expect(conv.sideConversation?.turns[0]?.reasoning).toBe("Checking hook file...");

    res = applyEventToConversation(
      conv,
      acc,
      makeEvent("conversation/stream", {
        id: "side-1",
        session_id: "sess-1",
        turn_id: "st-1",
        event: { type: "tool_start", call: { id: "c1", name: "read" } },
      }, 4),
    );
    conv = res.conversation;
    expect(conv.sideConversation?.turns[0]?.activeToolName).toBe("read");

    res = applyEventToConversation(
      conv,
      acc,
      makeEvent("conversation/stream", {
        id: "side-1",
        session_id: "sess-1",
        turn_id: "st-1",
        event: { type: "tool_result", call: { id: "c1", name: "read" } },
      }, 5),
    );
    conv = res.conversation;
    expect(conv.sideConversation?.turns[0]?.activeToolName).toBeUndefined();

    res = applyEventToConversation(
      conv,
      acc,
      makeEvent("conversation/stream", {
        id: "side-1",
        session_id: "sess-1",
        turn_id: "st-1",
        event: { type: "text_delta", delta: "It runs " },
      }, 6),
    );
    conv = res.conversation;
    res = applyEventToConversation(
      conv,
      acc,
      makeEvent("conversation/stream", {
        id: "side-1",
        session_id: "sess-1",
        turn_id: "st-1",
        event: { type: "text_delta", delta: "after commit." },
      }, 7),
    );
    conv = res.conversation;
    expect(conv.sideConversation?.turns[0]?.answer).toBe("It runs after commit.");

    // 3. conversation/settled finalizes turn 1
    res = applyEventToConversation(
      conv,
      acc,
      makeEvent("conversation/settled", {
        id: "side-1",
        session_id: "sess-1",
        turn_id: "st-1",
        prompt: "What does this hook do?",
        text: "It runs after commit.",
      }, 8),
    );
    conv = res.conversation;
    expect(conv.sideConversation?.status).toBe("settled");
    expect(conv.sideConversation?.turns).toHaveLength(1);
    expect(conv.sideConversation?.turns[0]).toMatchObject({
      turnId: "st-1",
      prompt: "What does this hook do?",
      reasoning: "Checking hook file...",
      answer: "It runs after commit.",
      status: "settled",
    });

    // 4. Second follow-up turn appends cleanly to turns[] and conversation/changed updates selected
    res = applyEventToConversation(
      conv,
      acc,
      makeEvent("conversation/changed", {
        id: "side-1",
        session_id: "sess-1",
        selected: false,
      }, 9),
    );
    conv = res.conversation;
    expect(conv.sideConversation?.selected).toBe(false);

    res = applyEventToConversation(
      conv,
      acc,
      makeEvent("conversation/settled", {
        id: "side-1",
        session_id: "sess-1",
        turn_id: "st-2",
        prompt: "Can it fail?",
        text: "Yes, if tests fail.",
        message: {
          role: "assistant",
          content: [
            { type: "reasoning", text: "Checking exit codes." },
            { type: "text", text: "Yes, if tests fail." },
          ],
        },
      }, 10),
    );
    conv = res.conversation;
    expect(conv.sideConversation?.turns).toHaveLength(2);
    expect(conv.sideConversation?.turns[1]).toMatchObject({
      turnId: "st-2",
      prompt: "Can it fail?",
      reasoning: "Checking exit codes.",
      answer: "Yes, if tests fail.",
      status: "settled",
    });

    // 5. Mismatched session close is ignored; matching close clears sideConversation
    res = applyEventToConversation(
      conv,
      acc,
      makeEvent("conversation/closed", {
        id: "side-1",
        session_id: "sess-other",
      }, 11),
    );
    expect(res.conversation.sideConversation?.id).toBe("side-1");

    res = applyEventToConversation(
      conv,
      acc,
      makeEvent("conversation/closed", {
        id: "side-1",
        session_id: "sess-1",
      }, 12),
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
        turn_id: "st-err",
        prompt: "Check logs",
        text: "",
        error: { code: "cancelled", message: "Side turn cancelled" },
      }, 1),
    );
    expect(errRes.conversation.sideConversation?.status).toBe("error");
    expect(errRes.conversation.sideConversation?.turns[0]?.status).toBe("error");
    expect(errRes.conversation.sideConversation?.turns[0]?.error).toBe(
      "Side turn cancelled",
    );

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
        case "agent.prompt":
          reply({ status: "started", turn_id: "side-turn-99" });
          return;
        case "agent.cancel":
          reply({ status: "cancelled" });
          return;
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

    // 1. ui.attach called on initial session attach AND events.subscribe passes include: ["*"]
    expect(
      sentCalls.some(
        (c) => c.method === "ui.attach" && c.params.session_id === "sess-1",
      ),
    ).toBe(true);
    const subCall = sentCalls.find(
      (c) =>
        c.method === "events.subscribe" && c.params.session_id === "sess-1",
    );
    expect(subCall?.params.include).toEqual(["*"]);
    expect(subCall?.params.exclude).toEqual([
      "request/*",
      "input/*",
      "agent/step-ready",
      "session/recorded",
      "llm/usage",
    ]);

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

    // 6. Multi-turn /btw isolation: main sendPrompt unfocuses side chat via `/btw toggle`;
    // sendSidePrompt refocuses via `/btw toggle` and sends `agent.prompt` without touching main items!
    await controller.composer.runSlashCommand?.("/btw first question");
    expect(controller.getState().conversation?.sideConversation?.selected).toBe(true);
    expect(controller.getState().conversation?.sideConversation?.turns).toHaveLength(1);

    const callsBeforeMainPrompt = sentCalls.length;
    await controller.composer.sendPrompt("main thread prompt");
    const mainPromptCalls = sentCalls.slice(callsBeforeMainPrompt);
    expect(mainPromptCalls[0]).toEqual({
      method: "commands.run",
      params: { session_id: "sess-1", line: "/btw toggle" },
    });
    expect(mainPromptCalls[1]?.method).toBe("agent.prompt");
    expect(mainPromptCalls[1]?.params.input).toBe("main thread prompt");
    expect(controller.getState().conversation?.sideConversation?.selected).toBe(false);

    const callsBeforeSideFollowUp = sentCalls.length;
    const followUpRes = await controller.composer.sendSidePrompt?.("second side question");
    expect(followUpRes).toEqual({ ok: true });
    const sideCalls = sentCalls.slice(callsBeforeSideFollowUp);
    expect(sideCalls[0]).toEqual({
      method: "commands.run",
      params: { session_id: "sess-1", line: "/btw toggle" },
    });
    expect(sideCalls[1]).toEqual({
      method: "agent.prompt",
      params: { session_id: "sess-1", input: "second side question" },
    });
    expect(controller.getState().conversation?.sideConversation?.turns).toHaveLength(2);
    expect(controller.getState().conversation?.sideConversation?.turns[1]?.turnId).toBe(
      "side-turn-99",
    );

    // 7. Session-switching command `/clear` switches active session to `sess-2` and refreshes sessions
    const clearRes = await controller.composer.runSlashCommand?.("/clear");
    expect(clearRes).toEqual({ handled: true, switchedSessionId: "sess-2" });
    expect(controller.getState().activeSessionId).toBe("sess-2");

    controller.dispose?.();
  });
});

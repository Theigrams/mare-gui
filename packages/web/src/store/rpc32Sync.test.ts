import { describe, expect, it } from "vitest";
import type {
  ChangesSource,
  ConnectionState,
  DesktopBridge,
  JsonRpcMessage,
  MareEventEnvelope,
  RpcTransport,
  Unsubscribe,
  WorkspaceChangesSnapshot,
} from "@mare-gui/contracts";
import { isOverloadedError, MareRpcError } from "@mare-gui/protocol";
import { formatUserError } from "./errors.js";
import { reverseRequestToPendingInteraction } from "./interactions.js";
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
    homeDir: "/Users/tester",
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

function env(
  type: string,
  data: Record<string, unknown>,
  seq = 1,
  turnId?: string,
): MareEventEnvelope {
  return {
    type,
    data,
    seq,
    session_id: "s-1",
    session_epoch: "epoch-1",
    ...(turnId ? { turn_id: turnId } : {}),
  };
}

describe("mare RPC 3.2 protocol sync & subagent state", () => {
  it("triggers baseline rebuild + changes refresh on session/navigated", () => {
    const conv = createEmptyConversation("s-1", "/ws", "Demo");
    const acc = new Map();
    const res = applyEventToConversation(
      conv,
      acc,
      env("session/navigated", { session_id: "s-1", leaf_entry_id: "e-42" }, 5),
    );
    expect(res.needsRebuild).toBe(true);
    expect(res.shouldRefreshChanges).toBe(true);
  });

  it("updates title on session/named and requests list refresh on session lifecycle events", () => {
    const conv = createEmptyConversation("s-1", "/ws", "New session");
    const acc = new Map();
    const named = applyEventToConversation(
      conv,
      acc,
      env("session/named", { name: "Refactored RPC 3.2" }, 6),
    );
    expect(named.conversation.title).toBe("Refactored RPC 3.2");
    expect(named.sessionName).toBe("Refactored RPC 3.2");

    for (const type of ["session/new", "session/closed", "session/deleted"]) {
      const r = applyEventToConversation(named.conversation, acc, env(type, {}, 7));
      expect(r.shouldRefreshSessions).toBe(true);
    }
  });

  it("tracks compact/started -> compact/completed with token counts", () => {
    const conv = createEmptyConversation("s-1", "/ws", "Demo");
    const acc = new Map();
    const started = applyEventToConversation(
      conv,
      acc,
      env("compact/started", { compact_id: "c-1", reason: "manual" }, 1),
    );
    expect(started.conversation.compacting).toBe(true);

    const completed = applyEventToConversation(
      started.conversation,
      acc,
      env(
        "compact/completed",
        {
          compact_id: "c-1",
          changed: true,
          status: "completed",
          reason: "manual",
          tokens_before: 120000,
          tokens_after: 42000,
        },
        2,
      ),
    );
    expect(completed.conversation.compacting).toBe(false);
    const last = completed.conversation.items.at(-1);
    expect(last?.kind).toBe("system");
    if (last?.kind === "system") {
      expect(last.text).toContain("120,000");
      expect(last.text).toContain("42,000");
    }
  });

  it("propagates turn/completed output_truncated & stop_reason to the final assistant message", () => {
    const base = createEmptyConversation("s-1", "/ws", "Demo");
    const conv = {
      ...base,
      items: [
        {
          kind: "assistant" as const,
          id: "item-1:text",
          text: "Partial answer...",
          streaming: true,
          createdAtMs: 1000,
          turnId: "t-1",
        },
      ],
    };
    const acc = new Map();
    const settled = applyEventToConversation(
      conv,
      acc,
      env(
        "turn/completed",
        {
          status: "completed",
          output_truncated: true,
          stop_reason: "length",
        },
        10,
        "t-1",
      ),
    );
    expect(settled.conversation.lastTurnTruncated).toBe(true);
    const assistant = settled.conversation.items[0];
    expect(assistant?.kind).toBe("assistant");
    if (assistant?.kind === "assistant") {
      expect(assistant.outputTruncated).toBe(true);
      expect(assistant.stopReason).toBe("length");
    }
  });

  it("tracks subagent lifecycle across tasks/changed, tasks/progress, and subagent/completed", () => {
    let conv = createEmptyConversation("s-1", "/ws", "Demo");
    const acc = new Map();

    conv = applyEventToConversation(
      conv,
      acc,
      env(
        "tasks/changed",
        {
          action: "started",
          task: {
            kind: "subagent",
            task_id: "sub-1",
            label: "research",
            task: "Audit RPC 3.2 diff",
            status: "running",
            started_at_ms: 1700000000000,
          },
        },
        1,
      ),
    ).conversation;
    expect(conv.subagents).toHaveLength(1);
    expect(conv.subagents?.[0]).toMatchObject({
      subagentId: "sub-1",
      label: "research",
      status: "running",
    });

    conv = applyEventToConversation(
      conv,
      acc,
      env(
        "tasks/progress",
        {
          task_id: "sub-1",
          last_action: "read src/lib.rs",
          tool_count: 3,
          tokens: 420,
        },
        2,
      ),
    ).conversation;
    expect(conv.subagents?.[0]).toMatchObject({
      lastAction: "read src/lib.rs",
      toolCount: 3,
      tokens: 420,
    });

    conv = applyEventToConversation(
      conv,
      acc,
      env(
        "subagent/completed",
        {
          subagent_id: "sub-1",
          status: "completed",
          output_truncated: true,
          stop_reason: "length",
          text: "Summary findings",
        },
        3,
      ),
    ).conversation;
    expect(conv.subagents?.[0]).toMatchObject({
      subagentId: "sub-1",
      status: "completed",
      outputTruncated: true,
      stopReason: "length",
      textPreview: "Summary findings",
    });
  });

  it("maps approval.request origin and command_argv fields", () => {
    const pending = reverseRequestToPendingInteraction(
      {
        method: "approval.request",
        id: 99,
        params: {
          session_id: "s-1",
          kind: "tool",
          tool: "exec",
          command_argv: ["git", "status", "-s"],
          cwd: "/ws",
          origin: {
            subagent_id: "sub-1",
            label: "verifier",
            task: "Run git status",
          },
        },
      },
      1234,
      2,
    );
    expect(pending?.kind).toBe("approval");
    if (pending?.kind === "approval") {
      expect(pending.commandArgv).toEqual(["git", "status", "-s"]);
      expect(pending.origin).toEqual({
        subagentId: "sub-1",
        label: "verifier",
        task: "Run git status",
      });
    }
  });

  it("detects and formats RPC overloaded (-32000) errors cleanly", () => {
    const err = new MareRpcError(
      {
        code: -32000,
        message: "Server overloaded; retry later.",
        data: { code: "overloaded" },
      },
      "agent.prompt",
    );
    expect(isOverloadedError(err)).toBe(true);
    expect(formatUserError(err)).toContain("temporarily overloaded");
  });

  it("wires liveController subagent actions, session/named, and ui.responder_changed", async () => {
    const transport = new MockTransport();
    const sentCalls: Array<{ method: string; params: unknown }> = [];
    transport.onSend = (msg) => {
      if (!("method" in msg) || !("id" in msg)) return;
      sentCalls.push({ method: msg.method, params: msg.params });
      const respond = (result: unknown) =>
        queueMicrotask(() =>
          transport.emit({ jsonrpc: "2.0", id: msg.id, result }),
        );

      switch (msg.method) {
        case "initialize":
          respond({
            protocol_version: "3.2",
            server: { name: "mare", version: "1.2.2" },
            capabilities: {
              methods: [
                "session.list",
                "events.subscribe",
                "subagent.list",
                "subagent.get_transcript",
                "subagent.steer",
                "subagent.cancel",
                "subagent.resume",
              ],
            },
            session: {
              session_id: "s-1",
              session_epoch: "ep-1",
              cwd: "/ws/app",
              name: "Initial",
            },
          });
          break;
        case "session.list":
          respond({
            data: [
              {
                session_id: "s-1",
                session_epoch: "ep-1",
                cwd: "/ws/app",
                name: "Initial",
                status: "idle",
                loaded: true,
                created_at_ms: 1000,
                updated_at_ms: 1000,
              },
            ],
          });
          break;
        case "events.subscribe":
          respond({ mode: "live", session_epoch: "ep-1", seq: 1 });
          break;
        case "subagent.list":
          respond({
            data: [
              {
                subagent_id: "sub-1",
                label: "explorer",
                type: "explore",
                status: "running",
                started_at_ms: 1000,
              },
            ],
          });
          break;
        case "subagent.get_transcript":
          respond({
            subagent_id: "sub-1",
            status: "running",
            live: true,
            has_session_file: false,
            messages: [
              {
                entry_id: "m-1",
                message: {
                  role: "assistant",
                  content: [{ type: "text", text: "Inspecting files..." }],
                },
              },
            ],
          });
          break;
        case "subagent.steer":
        case "subagent.cancel":
          respond({});
          break;
        case "subagent.resume":
          respond({
            subagent_id: "sub-1",
            label: "explorer",
            status: "running",
            started_at_ms: 2000,
          });
          break;
        default:
          respond({});
      }
    };

    const ctrl = createLiveAppController({
      desktop: makeMockDesktop(),
      transport,
      autoConnect: false,
    });

    await ctrl.connect();
    await new Promise((r) => setTimeout(r, 20));

    // subagent.list populated on metadata refresh
    expect(ctrl.getState().conversation?.subagents?.[0]?.subagentId).toBe("sub-1");

    // session/named updates both conversation title and session summary
    transport.emit({
      jsonrpc: "2.0",
      method: "event",
      params: {
        type: "session/named",
        session_id: "s-1",
        session_epoch: "ep-1",
        seq: 1,
        data: { name: "Renamed Live" },
      },
    });
    expect(ctrl.getState().conversation?.title).toBe("Renamed Live");
    expect(ctrl.getState().sessions.find((s) => s.sessionId === "s-1")?.name).toBe(
      "Renamed Live",
    );

    // subagent transcript, steer (must pass `text`), cancel, and resume (`prompt`)
    const snap = await ctrl.subagents!.getTranscript("s-1", "sub-1");
    expect(snap.entries).toHaveLength(1);
    expect(snap.entries[0]?.text).toBe("Inspecting files...");

    await ctrl.subagents!.steerSubagent!("s-1", "sub-1", "Focus on rpc");
    expect(
      sentCalls.find((c) => c.method === "subagent.steer")?.params,
    ).toMatchObject({
      session_id: "s-1",
      subagent_id: "sub-1",
      text: "Focus on rpc",
    });

    await ctrl.subagents!.cancelSubagent!("s-1", "sub-1");
    expect(
      sentCalls.find((c) => c.method === "subagent.cancel")?.params,
    ).toMatchObject({
      session_id: "s-1",
      subagent_id: "sub-1",
    });

    const resumed = await ctrl.subagents!.resumeSubagent!(
      "s-1",
      "sub-1",
      "Check tests too",
    );
    expect(resumed?.status).toBe("running");
    expect(
      sentCalls.find((c) => c.method === "subagent.resume")?.params,
    ).toMatchObject({
      session_id: "s-1",
      subagent_id: "sub-1",
      prompt: "Check tests too",
    });

    // ui.responder_changed notification does not throw
    transport.emit({
      jsonrpc: "2.0",
      method: "ui.responder_changed",
      params: { session_id: "s-1", responder: false },
    });

    ctrl.dispose?.();
  });
});

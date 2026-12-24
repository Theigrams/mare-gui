import { describe, expect, it, vi } from "vitest";
import type {
  ChangesSource,
  ConnectionState,
  DesktopBridge,
  JsonRpcMessage,
  JsonRpcRequest,
  Unsubscribe,
  WorkspaceChangesSnapshot,
} from "@mare-gui/contracts";
import { MareRpcClient } from "../src/client.js";
import {
  DesktopBridgeRpcTransport,
  WebSocketRpcTransport,
  type ExtendedRpcTransport,
  type TransportDisconnectInfo,
  type WebSocketLike,
} from "../src/transport.js";
import {
  applyEventToConversation,
  createEmptyConversation,
  createLiveAppController,
  emitToast,
  extractToolDetails,
  formatUserError,
  hydrateConversationFromBaseline,
} from "../../web/src/store/index.js";
import { ItemDeltaAccumulator } from "../src/utf8-stream.js";
import { resolveForkBeforeItemId } from "../../web/src/conversation/AssistantMessage.js";
import { classifyNetworkPermission } from "../../web/src/settings/networkPermission.js";

class ControllableTransport implements ExtendedRpcTransport {
  private state: ConnectionState = "disconnected";
  private messageHandlers = new Set<(m: JsonRpcMessage) => void>();
  private stateHandlers = new Set<(s: ConnectionState) => void>();
  private disconnectHandlers = new Set<(info: TransportDisconnectInfo) => void>();
  readonly sent: JsonRpcMessage[] = [];
  onSend?: (msg: JsonRpcMessage) => void;

  async connect(): Promise<void> {
    this.setState("connecting");
  }
  async disconnect(): Promise<void> {
    this.setState("disconnected");
  }
  async send(message: JsonRpcMessage): Promise<void> {
    this.sent.push(message);
    this.onSend?.(message);
  }
  getState(): ConnectionState {
    return this.state;
  }
  onMessage(handler: (message: JsonRpcMessage) => void): Unsubscribe {
    this.messageHandlers.add(handler);
    return () => this.messageHandlers.delete(handler);
  }
  onStateChange(handler: (state: ConnectionState) => void): Unsubscribe {
    this.stateHandlers.add(handler);
    return () => this.stateHandlers.delete(handler);
  }
  onDisconnect(handler: (info: TransportDisconnectInfo) => void): Unsubscribe {
    this.disconnectHandlers.add(handler);
    return () => this.disconnectHandlers.delete(handler);
  }
  emit(message: JsonRpcMessage): void {
    for (const h of this.messageHandlers) h(message);
  }
  simulateDisconnect(info: TransportDisconnectInfo): void {
    if (info.tokenRotated || info.code === 4001 || info.httpStatus === 401) {
      this.setState("auth_error");
    } else if (info.httpStatus === 429) {
      this.setState("rate_limited");
    } else {
      this.setState("disconnected");
    }
    for (const h of this.disconnectHandlers) h(info);
  }
  private setState(s: ConnectionState): void {
    this.state = s;
    for (const h of this.stateHandlers) h(s);
  }
}

function createMockDesktopBridge(changesSpy?: ReturnType<typeof vi.fn>): DesktopBridge {
  const listChanges =
    changesSpy ??
    vi.fn(async (workspaceRoot: string): Promise<WorkspaceChangesSnapshot> => ({
      workspaceRoot,
      isGitRepo: true,
      notGitRepo: false,
      branch: "main",
      files: [],
      totalAdditions: 0,
      totalDeletions: 0,
      truncated: false,
      generatedAtMs: Date.now(),
    }));

  const changes: ChangesSource = {
    listChanges,
    async getFilePatch(workspaceRoot, filePath, staged = false) {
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

  return {
    platform: "web",
    isElectron: false,
    async pickDirectory() {
      return null;
    },
    async openExternal() {},
    async openInEditor() {},
    async rpcInvoke() {},
    onRpcMessage: () => () => {},
    changes,
    theme: {
      getPreference: () => "system",
      getResolved: () => "light",
      setPreference() {},
      onResolvedChange: () => () => {},
    },
    windowControls: {
      async minimize() {},
      async toggleMaximize() {},
      async close() {},
      async isMaximized() {
        return false;
      },
      async isFullScreen() {
        return false;
      },
    },
  };
}

describe("MareRpcClient lifecycle, 4001 rotation, 429 lockout, and stale approval invalidation", () => {
  it("runs initialize handshake with RPC 3.2 capabilities and tracks supported methods", async () => {
    const transport = new ControllableTransport();
    let capturedInit: JsonRpcRequest | null = null;
    transport.onSend = (msg) => {
      if ("method" in msg && msg.method === "initialize" && "id" in msg) {
        capturedInit = msg;
        queueMicrotask(() => {
          transport.emit({
            jsonrpc: "2.0",
            id: msg.id,
            result: {
              protocol_version: "3.2",
              server: { name: "mare", version: "1.2.2" },
              capabilities: {
                methods: ["session.list", "agent.cancel"],
                callbacks: { approvals: true, ui: true, elicitation: false },
              },
            },
          });
        });
      }
    };

    const client = new MareRpcClient({ transport, autoReconnect: false });
    const init = await client.connect();

    expect(init.protocol_version).toBe("3.2");
    expect(capturedInit).not.toBeNull();
    expect(capturedInit!.params).toMatchObject({
      protocol_version: "3.2",
      capabilities: { approvals: true, ui: true, elicitation: false },
    });
    expect(client.getState()).toBe("ready");
    expect(client.hasMethod("agent.cancel")).toBe(true);
    expect(client.hasMethod("nonexistent.method")).toBe(false);
  });

  it("handles WS 4001 token rotation and HTTP 429 rate_limited separately from transient disconnects", async () => {
    const transport = new ControllableTransport();
    transport.onSend = (msg) => {
      if ("method" in msg && msg.method === "initialize" && "id" in msg) {
        queueMicrotask(() => {
          transport.emit({
            jsonrpc: "2.0",
            id: msg.id,
            result: {
              protocol_version: "3.0",
              server: { name: "mare", version: "1.0.0" },
              capabilities: { methods: [] },
            },
          });
        });
      }
    };

    const client = new MareRpcClient({
      transport,
      autoReconnect: true,
      reconnectBaseDelayMs: 5000,
      maxTokenRotationRetries: 0,
    });
    const rotated = vi.fn();
    client.onTokenRotated(rotated);

    await client.connect();
    expect(client.getState()).toBe("ready");

    // Token rotation (4001) with 0 retries -> auth_error + onTokenRotated callback
    transport.simulateDisconnect({ code: 4001, tokenRotated: true, wasManual: false });
    expect(client.getState()).toBe("auth_error");
    expect(rotated).toHaveBeenCalledTimes(1);

    // Reconnect and test 429 rate_limited
    await client.connect();
    transport.simulateDisconnect({ httpStatus: 429, reason: "Too Many Requests", wasManual: false });
    expect(client.getState()).toBe("rate_limited");

    // Reconnect and test transient disconnect -> reconnecting
    await client.connect();
    transport.simulateDisconnect({ code: 1006, reason: "Abnormal closure", wasManual: false });
    expect(client.getState()).toBe("reconnecting");

    client.dispose();
  });

  it("auto-recovers from WS 4001 token rotation with bounded retries (up to 2) and falls into auth_error if exhausted", async () => {
    let connectCalls = 0;
    let failConnectWithAuth = false;

    const transport = new ControllableTransport();
    const origConnect = transport.connect.bind(transport);
    transport.connect = async () => {
      connectCalls += 1;
      if (failConnectWithAuth) {
        transport.simulateDisconnect({ httpStatus: 401, reason: "Unauthorized", wasManual: false });
        throw new Error("HTTP 401");
      }
      await origConnect();
    };
    transport.onSend = (msg) => {
      if ("method" in msg && msg.method === "initialize" && "id" in msg) {
        queueMicrotask(() => {
          transport.emit({
            jsonrpc: "2.0",
            id: msg.id,
            result: {
              protocol_version: "3.0",
              server: { name: "mare", version: "1.0.0" },
              capabilities: { methods: [] },
            },
          });
        });
      }
    };

    const client = new MareRpcClient({
      transport,
      autoReconnect: true,
      maxTokenRotationRetries: 2,
      tokenRotationRetryDelayMs: 10,
    });
    const reconnected = vi.fn();
    client.onReconnect(reconnected);

    await client.connect();
    expect(client.getState()).toBe("ready");

    // Case 1: 4001 triggers quick retry and recovers cleanly to ready
    transport.simulateDisconnect({ code: 4001, tokenRotated: true, wasManual: false });
    expect(client.getState()).toBe("reconnecting");

    await vi.waitFor(() => {
      expect(client.getState()).toBe("ready");
    });
    expect(reconnected).toHaveBeenCalledTimes(1);
    expect(connectCalls).toBe(2);

    // Case 2: 4001 followed by persistent 401 exhausts bounded retries (2) and settles in auth_error
    failConnectWithAuth = true;
    transport.simulateDisconnect({ code: 4001, tokenRotated: true, wasManual: false });
    expect(client.getState()).toBe("reconnecting");

    await vi.waitFor(() => {
      expect(client.getState()).toBe("auth_error");
    });
    // Initial (1) + recovery (1) + 2 failed bounded retries = 4
    expect(connectCalls).toBe(4);

    client.dispose();
  });

  it("invalidates stale approval requests on disconnect/generation bump and on $/cancel_request", async () => {
    const transport = new ControllableTransport();
    transport.onSend = (msg) => {
      if ("method" in msg && msg.method === "initialize" && "id" in msg) {
        queueMicrotask(() => {
          transport.emit({
            jsonrpc: "2.0",
            id: msg.id,
            result: {
              protocol_version: "3.0",
              server: { name: "mare", version: "1.0.0" },
              capabilities: { methods: [] },
            },
          });
        });
      }
    };

    const client = new MareRpcClient({ transport, autoReconnect: false });
    await client.connect();
    const gen1 = client.getConnectionGeneration();

    // 1. Approval arrives, then server sends $/cancel_request -> late reply MUST be dropped
    transport.emit({
      jsonrpc: "2.0",
      id: "apr-1",
      method: "approval.request",
      params: { session_id: "s1", kind: "tool", tool: "bash", cwd: "/repo" },
    });
    expect(client.isReverseRequestActive("apr-1", gen1)).toBe(true);

    transport.emit({
      jsonrpc: "2.0",
      method: "$/cancel_request",
      params: { id: "apr-1" },
    });
    expect(client.isReverseRequestActive("apr-1", gen1)).toBe(false);

    const sentBefore = transport.sent.length;
    await client.reply("apr-1", { decision: "allow" });
    expect(transport.sent.length).toBe(sentBefore);

    // 2. Second approval arrives, then socket disconnects (generation bumps) -> late reply MUST be dropped
    transport.emit({
      jsonrpc: "2.0",
      id: "apr-2",
      method: "approval.request",
      params: { session_id: "s1", kind: "tool", tool: "bash", cwd: "/repo" },
    });
    expect(client.isReverseRequestActive("apr-2", gen1)).toBe(true);

    transport.simulateDisconnect({ code: 1006, wasManual: false });
    expect(client.getConnectionGeneration()).toBeGreaterThan(gen1);
    expect(client.isReverseRequestActive("apr-2", gen1)).toBe(false);

    const sentAfterDisconnect = transport.sent.length;
    const replied = await client.replyForGeneration(gen1, "apr-2", {
      decision: "allow",
    });
    expect(replied).toBe(false);
    expect(transport.sent.length).toBe(sentAfterDisconnect);
  });
});

describe("LiveAppController store behaviors", () => {
  it("enforces clear_queue: false on cancel, separates addWorkspace from setWorkspaceTrust, paginates session.list, and uses subscribe: false on session.create", async () => {
    const transport = new ControllableTransport();
    const rpcLog: Array<{ method: string; params: unknown }> = [];
    const changesSpy = vi.fn(async (workspaceRoot: string): Promise<WorkspaceChangesSnapshot> => ({
      workspaceRoot,
      isGitRepo: true,
      notGitRepo: false,
      branch: "feat/test",
      files: [],
      totalAdditions: 0,
      totalDeletions: 0,
      truncated: false,
      generatedAtMs: Date.now(),
    }));

    transport.onSend = (msg) => {
      if (!("method" in msg) || !("id" in msg) || msg.id === undefined) return;
      rpcLog.push({ method: msg.method, params: msg.params });

      const reply = (result: unknown) => {
        queueMicrotask(() => {
          transport.emit({ jsonrpc: "2.0", id: msg.id!, result });
        });
      };

      switch (msg.method) {
        case "initialize":
          reply({
            protocol_version: "3.0",
            server: { name: "mare", version: "1.0.0" },
            capabilities: { methods: ["session.list", "session.create", "events.subscribe", "agent.cancel"] },
          });
          break;
        case "session.list": {
          const p = (msg.params ?? {}) as { cursor?: string };
          if (!p.cursor) {
            reply({
              data: [
                {
                  session_id: "s-1",
                  session_epoch: "ep-1",
                  cwd: "/ws/alpha",
                  name: "Alpha",
                  status: "idle",
                  loaded: true,
                  created_at_ms: 1000,
                  updated_at_ms: 2000,
                },
              ],
              next_cursor: "page-2",
            });
          } else {
            reply({
              data: [
                {
                  session_id: "s-2",
                  session_epoch: "ep-2",
                  cwd: "/ws/beta",
                  name: "Beta",
                  status: "idle",
                  loaded: false,
                  created_at_ms: 500,
                  updated_at_ms: 1500,
                },
              ],
            });
          }
          break;
        }
        case "workspace.get": {
          const p = msg.params as { cwd: string };
          reply({ root: p.cwd, dirs: [p.cwd], trusted: p.cwd === "/ws/alpha" });
          break;
        }
        case "workspace.set_trust":
          reply({});
          break;
        case "session.create": {
          const p = msg.params as { cwd: string; name?: string };
          reply({
            session_id: "s-new",
            session_epoch: "ep-new",
            cwd: p.cwd,
            name: p.name ?? "Created",
            status: "idle",
            loaded: true,
            created_at_ms: 3000,
            updated_at_ms: 3000,
          });
          break;
        }
        case "events.subscribe": {
          const p = msg.params as { session_id: string };
          reply({
            mode: "live",
            session_epoch: p.session_id === "s-new" ? "ep-new" : "ep-1",
            seq: 1,
          });
          break;
        }
        case "llm.list_models":
          reply({ data: [] });
          break;
        case "llm.get_model":
          reply({ ref: "faux/echo", effort: "medium" });
          break;
        case "permissions.list":
          reply({ data: [] });
          break;
        case "permissions.get":
          reply({ preset: "auto", label: "Auto", partial: false, policy_revision: 1 });
          break;
        case "agent.list_queue":
          reply({ data: [] });
          break;
        case "agent.cancel":
          reply({ removed: [] });
          break;
        default:
          reply({});
      }
    };

    const controller = createLiveAppController({
      desktop: createMockDesktopBridge(changesSpy),
      transport,
      autoConnect: false,
    });

    await controller.connect();

    // Paginated session.list { all: true } merged both pages
    const state1 = controller.getState();
    expect(state1.sessions.map((s) => s.sessionId)).toEqual(["s-1", "s-2"]);
    expect(state1.workspaces.map((w) => [w.rootPath, w.trusted])).toEqual([
      ["/ws/alpha", true],
      ["/ws/beta", false],
    ]);

    // addWorkspace MUST NOT call workspace.set_trust and clears activeSessionId when workspace has no sessions
    await controller.session.addWorkspace("/ws/gamma");
    expect(rpcLog.some((r) => r.method === "workspace.set_trust")).toBe(false);
    expect(
      controller.getState().workspaces.find((w) => w.rootPath === "/ws/gamma")?.trusted,
    ).toBe(false);
    expect(controller.getState().activeWorkspaceId).toBe("/ws/gamma");
    expect(controller.getState().activeSessionId).toBeNull();

    // Explicit setWorkspaceTrust DOES call workspace.set_trust
    await controller.session.setWorkspaceTrust("/ws/gamma", true, true);
    expect(
      rpcLog.find((r) => r.method === "workspace.set_trust")?.params,
    ).toEqual({ cwd: "/ws/gamma", trusted: true, save: true });
    expect(
      controller.getState().workspaces.find((w) => w.rootPath === "/ws/gamma")?.trusted,
    ).toBe(true);

    // createSession sends subscribe: false + idempotent request_id, followed by explicit events.subscribe
    await controller.session.createSession("/ws/gamma", { name: "Gamma chat" });
    const createCall = rpcLog.find((r) => r.method === "session.create");
    expect(createCall?.params).toMatchObject({
      cwd: "/ws/gamma",
      subscribe: false,
      name: "Gamma chat",
    });
    expect(typeof (createCall?.params as { request_id?: unknown })?.request_id).toBe(
      "string",
    );
    const subForNew = rpcLog.find(
      (r) =>
        r.method === "events.subscribe" &&
        (r.params as { session_id?: string }).session_id === "s-new",
    );
    expect(subForNew).toBeDefined();

    // cancel() MUST default to clear_queue: false!
    await controller.composer.cancel();
    const cancelDefault = rpcLog.filter((r) => r.method === "agent.cancel")[0];
    expect(cancelDefault?.params).toMatchObject({
      session_id: "s-new",
      clear_queue: false,
    });

    // Explicit clearQueue: true passes clear_queue: true
    await controller.composer.cancel({ clearQueue: true });
    const cancelClear = rpcLog.filter((r) => r.method === "agent.cancel")[1];
    expect(cancelClear?.params).toMatchObject({
      session_id: "s-new",
      clear_queue: true,
    });

    // ui.select + ui/select-updated + ui/select-closed + disconnect invalidation
    transport.emit({
      jsonrpc: "2.0",
      id: "sel-1",
      method: "ui.select",
      params: {
        session_id: "s-new",
        select_id: "select-abc",
        title: "Choose",
        items: [{ label: "One" }],
      },
    });
    expect(controller.getState().pendingInteractions).toHaveLength(1);
    transport.emit({
      jsonrpc: "2.0",
      method: "ui/select-updated",
      params: {
        select_id: "select-abc",
        items: [{ label: "One" }, { label: "Two" }],
      },
    });
    const sel = controller.getState().pendingInteractions[0];
    expect(sel?.kind === "select" && sel.items).toHaveLength(2);

    transport.emit({
      jsonrpc: "2.0",
      method: "ui/select-closed",
      params: { select_id: "select-abc" },
    });
    expect(controller.getState().pendingInteractions).toHaveLength(0);

    // Approval invalidated on disconnect -> removed from UI state
    transport.emit({
      jsonrpc: "2.0",
      id: "apr-99",
      method: "approval.request",
      params: {
        session_id: "s-new",
        kind: "tool",
        tool: "bash",
        cwd: "/ws/gamma",
      },
    });
    expect(controller.getState().pendingInteractions).toHaveLength(1);
    transport.simulateDisconnect({ code: 1006, wasManual: false });
    expect(controller.getState().pendingInteractions).toHaveLength(0);

    controller.dispose?.();
  });

  it("extracts structured InlineDiffData from both v2 unified diff details and legacy old/new details", () => {
    const v2 = extractToolDetails(
      "edit",
      { path: "src/app.ts" },
      {
        version: 2,
        path: "src/app.ts",
        diff: "--- a/src/app.ts\n+++ b/src/app.ts\n@@ -1,2 +1,2 @@\n-const a = 1;\n+const a = 2;\n+const b = 3;",
      },
    );
    expect(v2?.diff?.path).toBe("src/app.ts");
    expect(v2?.diff?.additions).toBe(2);
    expect(v2?.diff?.deletions).toBe(1);

    const multiPatch = extractToolDetails(
      "apply_patch",
      {},
      {
        version: 2,
        changes: [
          { path: "a.ts", diff: "+line1\n-line0" },
          { path: "b.ts", move_to: "c.ts", old: "x", new: "y" },
        ],
      },
    );
    expect(multiPatch?.diffs).toHaveLength(2);
    expect(multiPatch?.diffs?.[0]?.path).toBe("a.ts");
    expect(multiPatch?.diffs?.[1]?.path).toBe("c.ts");
    expect(multiPatch?.diffs?.[1]?.oldText).toBe("x");
    expect(multiPatch?.diffs?.[1]?.newText).toBe("y");
  });
});

describe("DesktopBridgeRpcTransport startup & state gating", () => {
  function createMockElectronBridge(initialState: ConnectionState) {
    let currentState: ConnectionState = initialState;
    const msgListeners = new Set<(m: JsonRpcMessage) => void>();
    const stateListeners = new Set<(s: ConnectionState) => void>();
    const invoked: JsonRpcMessage[] = [];

    const base = createMockDesktopBridge();
    const bridge: DesktopBridge = {
      ...base,
      platform: "darwin",
      isElectron: true,
      async getRpcState() {
        return currentState;
      },
      onRpcStateChange(handler) {
        stateListeners.add(handler);
        return () => stateListeners.delete(handler);
      },
      onRpcMessage(handler) {
        msgListeners.add(handler);
        return () => msgListeners.delete(handler);
      },
      async rpcInvoke(msg) {
        if (currentState !== "ready") {
          throw new Error(`mare RPC socket is not ready (state: ${currentState})`);
        }
        invoked.push(msg);
        if ("method" in msg && msg.method === "initialize" && "id" in msg) {
          queueMicrotask(() => {
            for (const h of msgListeners) {
              h({
                jsonrpc: "2.0",
                id: msg.id!,
                result: {
                  protocol_version: "3.0",
                  server: { name: "mare", version: "1.0.0" },
                  capabilities: { methods: ["session.list"] },
                },
              });
            }
          });
        }
      },
    };

    const setBridgeState = (next: ConnectionState) => {
      currentState = next;
      for (const h of stateListeners) h(next);
    };

    return { bridge, invoked, setBridgeState };
  }

  it("waits for connecting -> ready before returning from connect() so initialize never fires prematurely", async () => {
    const { bridge, invoked, setBridgeState } = createMockElectronBridge("connecting");
    const transport = new DesktopBridgeRpcTransport(bridge);
    const client = new MareRpcClient({ transport, autoReconnect: false });

    let resolved = false;
    const connectPromise = client.connect().then((init) => {
      resolved = true;
      return init;
    });

    // Give microtasks a chance to settle while Main is still spawning mare
    await new Promise((r) => setTimeout(r, 15));
    expect(resolved).toBe(false);
    expect(invoked).toHaveLength(0);
    expect(transport.getState()).toBe("connecting");

    // Main finishes connecting WebSocket to mare -> emits "ready"
    setBridgeState("ready");

    const init = await connectPromise;
    expect(resolved).toBe(true);
    expect(init.server.name).toBe("mare");
    expect(invoked).toHaveLength(1);
    expect(client.getState()).toBe("ready");

    client.dispose();
  });

  it("rejects connect() on auth_error, rate_limited, timeout, or manual disconnect()", async () => {
    // 1. auth_error while waiting
    const auth = createMockElectronBridge("connecting");
    const tAuth = new DesktopBridgeRpcTransport(auth.bridge);
    const pAuth = tAuth.connect();
    await new Promise((r) => setTimeout(r, 5));
    auth.setBridgeState("auth_error");
    await expect(pAuth).rejects.toThrow(/auth_error/);

    // 2. rate_limited immediately
    const rl = createMockElectronBridge("rate_limited");
    const tRl = new DesktopBridgeRpcTransport(rl.bridge);
    await expect(tRl.connect()).rejects.toThrow(/rate_limited/);

    // 3. manual disconnect() aborts pending connect()
    const disc = createMockElectronBridge("connecting");
    const tDisc = new DesktopBridgeRpcTransport(disc.bridge);
    const pDisc = tDisc.connect();
    await new Promise((r) => setTimeout(r, 5));
    await tDisc.disconnect();
    await expect(pDisc).rejects.toThrow(/disconnected/i);

    // 4. timeout while stuck in connecting
    const slow = createMockElectronBridge("connecting");
    const tSlow = new DesktopBridgeRpcTransport(slow.bridge, {
      connectTimeoutMs: 25,
    });
    await expect(tSlow.connect()).rejects.toThrow(/Timed out/i);
  });
});

describe("LiveAppController Round 1 race, StrictMode, interaction reliability, and perf guards", () => {
  it("prevents stale selectSession from overwriting a newer selection when session.load resolves out of order", async () => {
    const transport = new ControllableTransport();
    let resolveLoadA!: () => void;
    const loadAGate = new Promise<void>((r) => {
      resolveLoadA = r;
    });

    transport.onSend = (msg) => {
      if (!("method" in msg) || !("id" in msg) || msg.id === undefined) return;
      const reply = (result: unknown) => {
        queueMicrotask(() => {
          transport.emit({ jsonrpc: "2.0", id: msg.id!, result });
        });
      };

      switch (msg.method) {
        case "initialize":
          reply({
            protocol_version: "3.0",
            server: { name: "mare", version: "1.0.0" },
            capabilities: { methods: ["session.list", "session.load", "events.subscribe"] },
          });
          break;
        case "session.list":
          reply({
            data: [
              {
                session_id: "s-init",
                session_epoch: "ep-0",
                cwd: "/ws/a",
                name: "Init",
                status: "idle",
                loaded: true,
                created_at_ms: 100,
                updated_at_ms: 300,
              },
              {
                session_id: "s-a",
                cwd: "/ws/a",
                name: "Session A",
                status: "idle",
                loaded: false,
                created_at_ms: 100,
                updated_at_ms: 200,
              },
              {
                session_id: "s-b",
                cwd: "/ws/b",
                name: "Session B",
                status: "idle",
                loaded: false,
                created_at_ms: 100,
                updated_at_ms: 100,
              },
            ],
          });
          break;
        case "session.load": {
          const p = msg.params as { session_id: string };
          if (p.session_id === "s-a") {
            void loadAGate.then(() => {
              transport.emit({
                jsonrpc: "2.0",
                id: msg.id!,
                result: {
                  session_id: "s-a",
                  session_epoch: "ep-a",
                  cwd: "/ws/a",
                  name: "Session A",
                  status: "idle",
                  loaded: true,
                  created_at_ms: 100,
                  updated_at_ms: 200,
                },
              });
            });
          } else {
            reply({
              session_id: "s-b",
              session_epoch: "ep-b",
              cwd: "/ws/b",
              name: "Session B",
              status: "idle",
              loaded: true,
              created_at_ms: 100,
              updated_at_ms: 100,
            });
          }
          break;
        }
        case "workspace.get": {
          const p = msg.params as { cwd: string };
          reply({ root: p.cwd, dirs: [p.cwd], trusted: true });
          break;
        }
        case "events.subscribe": {
          const p = msg.params as { session_id: string };
          reply({ mode: "live", session_epoch: `ep-${p.session_id}`, seq: 1 });
          break;
        }
        default:
          reply({ data: [] });
      }
    };

    const controller = createLiveAppController({
      desktop: createMockDesktopBridge(),
      transport,
      autoConnect: false,
    });
    await controller.connect();

    // Select A (slow), immediately select B (fast); B resolves first, then A resolves -> B MUST remain active!
    const pA = controller.session.selectSession("s-a");
    const pB = controller.session.selectSession("s-b");
    await pB;
    expect(controller.getState().activeSessionId).toBe("s-b");

    resolveLoadA();
    await pA;
    expect(controller.getState().activeSessionId).toBe("s-b");
    expect(controller.getState().activeWorkspaceId).toBe("/ws/b");

    controller.dispose?.();
  });

  it("supports StrictMode disconnect/dispose -> connect cycling, keeps failed interaction cards with replyError, gates Changes refresh on panel visibility, and enforces inactive session LRU", async () => {
    const transport = new ControllableTransport();
    let failReplyOnce = false;
    const changesSpy = vi.fn(
      async (workspaceRoot: string): Promise<WorkspaceChangesSnapshot> => ({
        workspaceRoot,
        isGitRepo: true,
        notGitRepo: false,
        branch: "main",
        files: [],
        totalAdditions: 0,
        totalDeletions: 0,
        truncated: false,
        generatedAtMs: Date.now(),
      }),
    );

    const origSend = transport.send.bind(transport);
    transport.send = async (msg) => {
      if (failReplyOnce && "id" in msg && msg.id === "apr-fail" && "result" in msg) {
        failReplyOnce = false;
        throw new Error("Transient send failure");
      }
      await origSend(msg);
    };

    transport.onSend = (msg) => {
      if (!("method" in msg) || !("id" in msg) || msg.id === undefined) return;
      const reply = (result: unknown) => {
        queueMicrotask(() => {
          transport.emit({ jsonrpc: "2.0", id: msg.id!, result });
        });
      };

      switch (msg.method) {
        case "initialize":
          reply({
            protocol_version: "3.0",
            server: { name: "mare", version: "1.0.0" },
            capabilities: { methods: ["session.list", "events.subscribe"] },
          });
          break;
        case "session.list":
          reply({
            data: [
              { session_id: "s1", session_epoch: "e1", cwd: "/ws", name: "S1", status: "idle", loaded: true, created_at_ms: 1, updated_at_ms: 4 },
              { session_id: "s2", session_epoch: "e2", cwd: "/ws", name: "S2", status: "idle", loaded: true, created_at_ms: 1, updated_at_ms: 3 },
              { session_id: "s3", session_epoch: "e3", cwd: "/ws", name: "S3", status: "idle", loaded: true, created_at_ms: 1, updated_at_ms: 2 },
              { session_id: "s4", session_epoch: "e4", cwd: "/ws", name: "S4", status: "idle", loaded: true, created_at_ms: 1, updated_at_ms: 1 },
            ],
          });
          break;
        case "workspace.get":
          reply({ root: "/ws", dirs: ["/ws"], trusted: true });
          break;
        case "events.subscribe": {
          const p = msg.params as { session_id: string };
          reply({ mode: "live", session_epoch: `e-${p.session_id}`, seq: 1 });
          break;
        }
        default:
          reply({ data: [] });
      }
    };

    const controller = createLiveAppController({
      desktop: createMockDesktopBridge(changesSpy),
      transport,
      autoConnect: false,
      changesPanelOpen: false,
      maxCachedInactiveSessions: 2,
    });

    // StrictMode cycle: connect -> dispose -> connect works cleanly!
    await controller.connect();
    expect(controller.getState().connectionState).toBe("ready");
    controller.dispose?.();
    await controller.connect();
    expect(controller.getState().connectionState).toBe("ready");

    // Changes panel is closed -> automatic refresh on turn/completed is skipped!
    expect(changesSpy).not.toHaveBeenCalled();
    transport.emit({
      jsonrpc: "2.0",
      method: "event",
      params: {
        session_id: "s1",
        session_epoch: "e-s1",
        seq: 1,
        type: "turn/completed",
        data: { turn_id: "t1", status: "completed" },
      },
    });
    expect(changesSpy).not.toHaveBeenCalled();

    // Opening Changes panel triggers refresh immediately!
    controller.setChangesPanelOpen(true);
    await vi.waitFor(() => {
      expect(changesSpy).toHaveBeenCalledTimes(1);
    });

    // Interaction send failure keeps card in state with replyError, then retry succeeds
    transport.emit({
      jsonrpc: "2.0",
      id: "apr-fail",
      method: "approval.request",
      params: { session_id: "s1", kind: "tool", tool: "bash", cwd: "/ws" },
    });
    expect(controller.getState().pendingInteractions).toHaveLength(1);

    failReplyOnce = true;
    await expect(
      controller.interactions.resolveInteraction("apr-fail", {
        kind: "approval",
        decision: "allow",
      }),
    ).rejects.toThrow(/Transient send failure/);

    // Card stayed in state with error surfaced!
    expect(controller.getState().pendingInteractions).toHaveLength(1);
    expect(
      (controller.getState().pendingInteractions[0] as { replyError?: string })
        ?.replyError,
    ).toContain("Transient send failure");

    // Retry succeeds and clears card
    await controller.interactions.resolveInteraction("apr-fail", {
      kind: "approval",
      decision: "allow",
    });
    expect(controller.getState().pendingInteractions).toHaveLength(0);

    // LRU cap of 2 inactive sessions: visiting s1 -> s2 -> s3 -> s4 evicts s1 (oldest inactive)
    await controller.session.selectSession("s2");
    await controller.session.selectSession("s3");
    await controller.session.selectSession("s4");
    expect(controller.recovery.getSessionState("s1")).toBeNull();
    expect(controller.recovery.getSessionState("s2")).not.toBeNull();
    expect(controller.recovery.getSessionState("s3")).not.toBeNull();
    expect(controller.recovery.getSessionState("s4")).not.toBeNull();

    controller.dispose?.();
  });

  it("rejects stale gen-1 reply when gen-2 reuses requestId 'mare-1' without sending or touching gen-2's interaction", async () => {
    const transport = new ControllableTransport();
    transport.onSend = (msg) => {
      if (!("method" in msg) || !("id" in msg) || msg.id === undefined) return;
      const reply = (result: unknown) => {
        queueMicrotask(() => {
          transport.emit({ jsonrpc: "2.0", id: msg.id!, result });
        });
      };
      switch (msg.method) {
        case "initialize":
          reply({
            protocol_version: "3.0",
            server: { name: "mare", version: "1.0.0" },
            capabilities: { methods: ["session.list", "events.subscribe"] },
          });
          break;
        case "session.list":
          reply({
            data: [
              {
                session_id: "s1",
                session_epoch: "e1",
                cwd: "/ws",
                name: "S1",
                status: "idle",
                loaded: true,
                created_at_ms: 1,
                updated_at_ms: 1,
              },
            ],
          });
          break;
        case "workspace.get":
          reply({ root: "/ws", dirs: ["/ws"], trusted: true });
          break;
        case "events.subscribe":
          reply({ mode: "live", session_epoch: "e1", seq: 1 });
          break;
        default:
          reply({ data: [] });
      }
    };

    const controller = createLiveAppController({
      desktop: createMockDesktopBridge(),
      transport,
      autoConnect: false,
    });

    await controller.connect();
    const gen1 = controller.client.getConnectionGeneration();

    // Gen 1 delivers `mare-1`
    transport.emit({
      jsonrpc: "2.0",
      id: "mare-1",
      method: "approval.request",
      params: { session_id: "s1", kind: "tool", tool: "bash", command: "ls", cwd: "/ws" },
    });
    expect(controller.getState().pendingInteractions[0]?.connectionGeneration).toBe(gen1);

    // Reconnect -> gen 2 reuses `mare-1` for a DIFFERENT dangerous command!
    await controller.disconnect();
    await controller.connect();
    const gen2 = controller.client.getConnectionGeneration();
    expect(gen2).toBeGreaterThan(gen1);

    transport.emit({
      jsonrpc: "2.0",
      id: "mare-1",
      method: "approval.request",
      params: { session_id: "s1", kind: "tool", tool: "bash", command: "rm -rf /tmp/x", cwd: "/ws" },
    });
    expect(controller.getState().pendingInteractions).toHaveLength(1);
    expect(controller.getState().pendingInteractions[0]?.connectionGeneration).toBe(gen2);

    const sentBefore = transport.sent.length;
    // Stale UI callback from gen 1 attempts to allow `mare-1` -> MUST REJECT without sending!
    await expect(
      controller.interactions.resolveInteraction("mare-1", {
        kind: "approval",
        decision: "allow",
        connectionGeneration: gen1,
      }),
    ).rejects.toThrow(/stale interaction/i);

    expect(transport.sent.length).toBe(sentBefore);
    // Gen 2's `mare-1` card MUST remain intact and un-corrupted!
    expect(controller.getState().pendingInteractions).toHaveLength(1);
    expect(controller.getState().pendingInteractions[0]?.connectionGeneration).toBe(gen2);
    expect(
      (controller.getState().pendingInteractions[0] as { replyError?: string })
        ?.replyError,
    ).toBeUndefined();

    // Legitimate gen 2 reply succeeds cleanly!
    await controller.interactions.resolveInteraction("mare-1", {
      kind: "approval",
      decision: "deny",
      connectionGeneration: gen2,
    });
    expect(controller.getState().pendingInteractions).toHaveLength(0);
    expect(
      transport.sent.find((m) => "id" in m && m.id === "mare-1" && "result" in m),
    ).toEqual({
      jsonrpc: "2.0",
      id: "mare-1",
      result: { decision: "deny" },
    });

    controller.dispose?.();
  });

  it("handles StrictMode overlapping connect() -> disconnect() (before delayed getRpcState / WS open) -> connect() on DesktopBridgeRpcTransport and WebSocketRpcTransport", async () => {
    // 1. DesktopBridgeRpcTransport overlapping connect -> disconnect before delayed getRpcState resolves -> connect
    let queryCount = 0;
    let resolveDelayedState!: (s: ConnectionState) => void;
    const stateListeners = new Set<(s: ConnectionState) => void>();
    const msgListeners = new Set<(m: JsonRpcMessage) => void>();

    const base = createMockDesktopBridge();
    const bridge: DesktopBridge = {
      ...base,
      platform: "darwin",
      isElectron: true,
      getRpcState() {
        queryCount += 1;
        if (queryCount === 1) {
          return new Promise<ConnectionState>((r) => {
            resolveDelayedState = r;
          });
        }
        return Promise.resolve("ready");
      },
      onRpcStateChange(h) {
        stateListeners.add(h);
        return () => stateListeners.delete(h);
      },
      onRpcMessage(h) {
        msgListeners.add(h);
        return () => msgListeners.delete(h);
      },
      async rpcInvoke(msg) {
        if ("method" in msg && msg.method === "initialize" && "id" in msg) {
          queueMicrotask(() => {
            for (const h of msgListeners) {
              h({
                jsonrpc: "2.0",
                id: msg.id!,
                result: {
                  protocol_version: "3.0",
                  server: { name: "mare", version: "1.0.0" },
                  capabilities: { methods: [] },
                },
              });
            }
          });
        }
      },
    };

    const desktopTransport = new DesktopBridgeRpcTransport(bridge, {
      connectTimeoutMs: 500,
    });
    const desktopClient = new MareRpcClient({
      transport: desktopTransport,
      autoReconnect: false,
    });

    const firstDesktopConnect = desktopClient.connect();
    await desktopClient.disconnect();
    await expect(firstDesktopConnect).rejects.toThrow(/disconnect|cancel/i);

    // Even when the stale delayed getRpcState() resolves now, the second connect() succeeds cleanly!
    const secondDesktopConnect = desktopClient.connect();
    resolveDelayedState("connecting");
    const init1 = await secondDesktopConnect;
    expect(init1.server.name).toBe("mare");
    expect(desktopClient.getState()).toBe("ready");
    desktopClient.dispose();

    // 2. WebSocketRpcTransport overlapping connect -> disconnect before delayed socket opens -> connect
    const closedSockets: string[] = [];
    let factoryCount = 0;
    let resolveDelayedFactory!: (ws: WebSocketLike) => void;

    function makeFakeWs(label: string, autoOpen: boolean): WebSocketLike {
      const listeners = new Map<string, Array<(...args: unknown[]) => void>>();
      const ws: WebSocketLike = {
        readyState: 0,
        send(data: string) {
          const parsed = JSON.parse(data) as JsonRpcRequest;
          if (parsed.method === "initialize") {
            queueMicrotask(() => {
              const frame = JSON.stringify({
                jsonrpc: "2.0",
                id: parsed.id,
                result: {
                  protocol_version: "3.0",
                  server: { name: "mare", version: "1.0.0" },
                  capabilities: { methods: [] },
                },
              });
              for (const fn of listeners.get("message") ?? []) fn(frame);
            });
          }
        },
        close() {
          closedSockets.push(label);
          (ws as { readyState: number }).readyState = 3;
        },
        on(ev, fn) {
          const arr = listeners.get(ev) ?? [];
          arr.push(fn);
          listeners.set(ev, arr);
          if (ev === "open" && autoOpen) {
            queueMicrotask(() => {
              if (ws.readyState !== 3) {
                (ws as { readyState: number }).readyState = 1;
                fn();
              }
            });
          }
        },
      };
      return ws;
    }

    const wsTransport = new WebSocketRpcTransport({
      url: "ws://127.0.0.1:9999/rpc",
      webSocketFactory: () => {
        factoryCount += 1;
        if (factoryCount === 1) {
          return new Promise<WebSocketLike>((r) => {
            resolveDelayedFactory = r;
          });
        }
        return makeFakeWs("ws-2", true);
      },
    });

    const wsClient = new MareRpcClient({
      transport: wsTransport,
      autoReconnect: false,
    });

    const firstWsConnect = wsClient.connect();
    await wsClient.disconnect();
    await expect(firstWsConnect).rejects.toThrow(/disconnect|cancel/i);

    // Late resolution of stale ws-1 factory MUST close ws-1 cleanly and NEVER clobber ws-2!
    const secondWsConnect = wsClient.connect();
    resolveDelayedFactory(makeFakeWs("ws-1", false));

    const init2 = await secondWsConnect;
    expect(init2.server.name).toBe("mare");
    expect(wsClient.getState()).toBe("ready");
    await vi.waitFor(() => {
      expect(closedSockets).toContain("ws-1");
    });
    wsClient.dispose();
  });

  it("forwards request_id on agent.steer and before_item_id on session.fork", async () => {
    const transport = new ControllableTransport();
    const rpcLog: Array<{ method: string; params: unknown }> = [];

    transport.onSend = (msg) => {
      if (!("method" in msg) || !("id" in msg) || msg.id === undefined) return;
      rpcLog.push({ method: msg.method, params: msg.params });
      const reply = (result: unknown) => {
        queueMicrotask(() => {
          transport.emit({ jsonrpc: "2.0", id: msg.id!, result });
        });
      };

      switch (msg.method) {
        case "initialize":
          reply({
            protocol_version: "3.0",
            server: { name: "mare", version: "1.0.0" },
            capabilities: { methods: ["session.list", "events.subscribe", "agent.steer", "session.fork"] },
          });
          break;
        case "session.list":
          reply({
            data: [
              {
                session_id: "s1",
                session_epoch: "ep-1",
                cwd: "/ws",
                name: "S1",
                status: "idle",
                loaded: true,
                created_at_ms: 1,
                updated_at_ms: 1,
              },
            ],
          });
          break;
        case "workspace.get":
          reply({ root: "/ws", dirs: ["/ws"], trusted: true });
          break;
        case "events.subscribe":
          reply({ mode: "live", session_epoch: "ep-1", seq: 1 });
          break;
        case "session.fork":
          reply({
            session_id: "s1-fork",
            session_epoch: "ep-fork",
            cwd: "/ws",
            name: "Forked",
            status: "idle",
            loaded: true,
            created_at_ms: 2,
            updated_at_ms: 2,
          });
          break;
        default:
          reply({ data: [] });
      }
    };

    const controller = createLiveAppController({
      desktop: createMockDesktopBridge(),
      transport,
      autoConnect: false,
    });
    await controller.connect();

    await controller.composer.steer("change plan", {
      expectedTurnId: "turn-42",
      requestId: "req-steer-123",
    });
    expect(rpcLog.find((r) => r.method === "agent.steer")?.params).toEqual({
      session_id: "s1",
      input: "change plan",
      expected_turn_id: "turn-42",
      request_id: "req-steer-123",
    });

    await controller.session.forkSession("s1", "item-abc");
    expect(rpcLog.find((r) => r.method === "session.fork")?.params).toEqual({
      session_id: "s1",
      subscribe: false,
      expected_epoch: "ep-1",
      before_item_id: "item-abc",
    });

    controller.dispose?.();
  });

  it("does not let a late-resolving gen-1 reply send() delete gen-2's reused mare-1 from activeReverseRequests", async () => {
    const transport = new ControllableTransport();
    let holdGen1ReplySend = false;
    let releaseGen1Send!: () => void;
    const gen2Replies: JsonRpcMessage[] = [];
    let isGen2 = false;

    const origSend = transport.send.bind(transport);
    transport.send = async (msg) => {
      if (holdGen1ReplySend && "id" in msg && msg.id === "mare-1" && "result" in msg) {
        holdGen1ReplySend = false;
        await new Promise<void>((r) => {
          releaseGen1Send = r;
        });
        return;
      }
      if (isGen2 && "id" in msg && msg.id === "mare-1" && "result" in msg) {
        gen2Replies.push(msg);
      }
      await origSend(msg);
    };

    transport.onSend = (msg) => {
      if (!("method" in msg) || !("id" in msg) || msg.id === undefined) return;
      const reply = (result: unknown) => {
        queueMicrotask(() => {
          transport.emit({ jsonrpc: "2.0", id: msg.id!, result });
        });
      };
      switch (msg.method) {
        case "initialize":
          reply({
            protocol_version: "3.0",
            server: { name: "mare", version: "1.0.0" },
            capabilities: { methods: ["session.list", "events.subscribe"] },
          });
          break;
        case "session.list":
          reply({
            data: [
              {
                session_id: "s1",
                session_epoch: "ep-1",
                cwd: "/ws",
                name: "S1",
                status: "idle",
                loaded: true,
                created_at_ms: 1,
                updated_at_ms: 1,
              },
            ],
          });
          break;
        case "workspace.get":
          reply({ root: "/ws", dirs: ["/ws"], trusted: true });
          break;
        case "events.subscribe":
          reply({ mode: "live", session_epoch: "ep-1", seq: 1 });
          break;
        default:
          reply({ data: [] });
      }
    };

    const controller = createLiveAppController({
      desktop: createMockDesktopBridge(),
      transport,
      autoConnect: false,
    });
    await controller.connect();
    const gen1 = controller.client.getConnectionGeneration();

    // 1. Gen 1 receives `mare-1` and begins an in-flight reply send()
    transport.emit({
      jsonrpc: "2.0",
      id: "mare-1",
      method: "approval.request",
      params: { session_id: "s1", kind: "tool", tool: "bash", command: "ls", cwd: "/ws" },
    });
    expect(controller.client.isReverseRequestActive("mare-1", gen1)).toBe(true);

    holdGen1ReplySend = true;
    const gen1ReplyPromise = controller.interactions.resolveInteraction("mare-1", {
      kind: "approval",
      decision: "allow",
      connectionGeneration: gen1,
    });

    // 2. Connection drops and reconnects to gen 2 while gen 1's send() is still in flight
    await controller.disconnect();
    isGen2 = true;
    await controller.connect();
    const gen2 = controller.client.getConnectionGeneration();
    expect(gen2).toBeGreaterThan(gen1);

    // 3. Gen 2 receives a reused `mare-1` approval request
    transport.emit({
      jsonrpc: "2.0",
      id: "mare-1",
      method: "approval.request",
      params: { session_id: "s1", kind: "tool", tool: "bash", command: "echo hi", cwd: "/ws" },
    });
    expect(controller.client.isReverseRequestActive("mare-1", gen2)).toBe(true);
    expect(controller.getState().pendingInteractions).toHaveLength(1);

    // 4. Gen 1's delayed send() finally resolves -> MUST NOT delete gen 2's `mare-1`!
    releaseGen1Send();
    await gen1ReplyPromise;

    expect(controller.client.isReverseRequestActive("mare-1", gen2)).toBe(true);
    expect(controller.getState().pendingInteractions).toHaveLength(1);
    expect(controller.getState().pendingInteractions[0]?.connectionGeneration).toBe(gen2);

    // 5. Submitting gen 2's approval succeeds and sends the reply over gen 2!
    await controller.interactions.resolveInteraction("mare-1", {
      kind: "approval",
      decision: "deny",
      connectionGeneration: gen2,
    });
    expect(controller.getState().pendingInteractions).toHaveLength(0);
    expect(gen2Replies).toEqual([
      { jsonrpc: "2.0", id: "mare-1", result: { decision: "deny" } },
    ]);

    controller.dispose?.();
  });

  it("populates real Mare entry_id as mareItemId on split historical assistant rows and sends it as before_item_id on session.fork", async () => {
    const transport = new ControllableTransport();
    const forkParamsLog: unknown[] = [];

    transport.onSend = (msg) => {
      if (!("method" in msg) || !("id" in msg) || msg.id === undefined) return;
      const reply = (result: unknown) => {
        queueMicrotask(() => {
          transport.emit({ jsonrpc: "2.0", id: msg.id!, result });
        });
      };

      switch (msg.method) {
        case "initialize":
          reply({
            protocol_version: "3.0",
            server: { name: "mare", version: "1.0.0" },
            capabilities: { methods: ["session.list", "events.subscribe", "baseline.read", "session.fork"] },
          });
          break;
        case "session.list":
          reply({
            data: [
              {
                session_id: "s-hist",
                session_epoch: "ep-hist",
                cwd: "/ws",
                name: "History",
                status: "idle",
                loaded: true,
                created_at_ms: 1,
                updated_at_ms: 1,
              },
            ],
          });
          break;
        case "workspace.get":
          reply({ root: "/ws", dirs: ["/ws"], trusted: true });
          break;
        case "events.subscribe":
          reply({ mode: "baseline", session_epoch: "ep-hist", seq: 2 });
          queueMicrotask(() => {
            transport.emit({
              jsonrpc: "2.0",
              method: "snapshot",
              params: {
                session_id: "s-hist",
                session_epoch: "ep-hist",
                seq: 2,
                baseline_id: "bl-hist",
                retained: { state: "idle" },
                parts: ["entries"],
              },
            });
          });
          break;
        case "baseline.read":
          reply({
            data: [
              {
                type: "message",
                id: "entry-user-1",
                message: {
                  role: "user",
                  content: [{ type: "text", text: "Hello" }],
                  timestamp: 1000,
                },
              },
              {
                type: "message",
                id: "entry-asst-42",
                message: {
                  role: "assistant",
                  content: [
                    { type: "reasoning", text: "Thinking..." },
                    { type: "text", text: "First text block" },
                    { type: "text", text: "Second text block" },
                  ],
                  timestamp: 2000,
                },
              },
            ],
          });
          break;
        case "session.fork":
          forkParamsLog.push(msg.params);
          reply({
            session_id: "s-forked",
            session_epoch: "ep-forked",
            cwd: "/ws",
            name: "Forked",
            status: "idle",
            loaded: true,
            created_at_ms: 3000,
            updated_at_ms: 3000,
          });
          break;
        default:
          reply({ data: [] });
      }
    };

    const controller = createLiveAppController({
      desktop: createMockDesktopBridge(),
      transport,
      autoConnect: false,
    });
    await controller.connect();

    await vi.waitFor(() => {
      expect(controller.getState().conversation?.items.length).toBe(4);
    });

    const items = controller.getState().conversation!.items;
    const assistantRows = items.filter((it) => it.kind === "assistant");
    expect(assistantRows).toHaveLength(2);
    expect(assistantRows[0]?.id).toBe("entry-asst-42:text:1");
    expect(assistantRows[1]?.id).toBe("entry-asst-42:text:2");
    // Both split assistant rows carry the REAL Mare entry_id!
    expect(assistantRows[0]?.mareItemId).toBe("entry-asst-42");
    expect(assistantRows[1]?.mareItemId).toBe("entry-asst-42");

    // Calling forkSession with `{ beforeItemId: item.mareItemId }` sends `before_item_id: "entry-asst-42"` on the wire!
    await controller.session.forkSession("s-hist", {
      beforeItemId: assistantRows[0]!.mareItemId,
    });
    expect(forkParamsLog[0]).toEqual({
      session_id: "s-hist",
      subscribe: false,
      expected_epoch: "ep-hist",
      before_item_id: "entry-asst-42",
    });

    controller.dispose?.();
  });

  it("leaves mareItemId undefined on aborted/non-persisted streaming replies and sets it only when Mare confirms entry_id", () => {
    let conv = createEmptyConversation("s-abort", "/ws", "Abort test", "ep-1");
    const acc = new Map<string, ItemDeltaAccumulator>();
    const index = new Map<string, number>();

    // 1. Streaming assistant reply starts with ephemeral pre_id (no entry_id)
    conv = applyEventToConversation(
      conv,
      acc,
      {
        type: "item/started",
        session_id: "s-abort",
        session_epoch: "ep-1",
        seq: 1,
        turn_id: "t1",
        data: {
          item_id: "ephemeral-pre-1",
          turn_id: "t1",
          item: {
            type: "assistant_message",
            message: { role: "assistant", provider_id: "faux", model_id: "echo" },
          },
        },
      },
      index,
    ).conversation;

    // 2. Partial delta arrives
    conv = applyEventToConversation(
      conv,
      acc,
      {
        type: "item/delta",
        session_id: "s-abort",
        session_epoch: "ep-1",
        seq: 2,
        turn_id: "t1",
        data: {
          item_id: "ephemeral-pre-1",
          turn_id: "t1",
          kind: "text",
          delta: "Partial answer before abort...",
          offset: 0,
        },
      },
      index,
    ).conversation;

    const streamingRow = conv.items.find((i) => i.kind === "assistant");
    expect(streamingRow?.mareItemId).toBeUndefined();
    expect(resolveForkBeforeItemId(streamingRow!)).toBeUndefined();

    // 3. Aborted reply completes via Mare `reset_id("cancelled", msg)` WITHOUT `item.entry_id`
    conv = applyEventToConversation(
      conv,
      acc,
      {
        type: "item/completed",
        session_id: "s-abort",
        session_epoch: "ep-1",
        seq: 3,
        turn_id: "t1",
        data: {
          item_id: "ephemeral-pre-1",
          turn_id: "t1",
          status: "cancelled",
          item: {
            type: "assistant_message",
            message: { role: "assistant", stop_reason: "aborted", content: [] },
          },
        },
      },
      index,
    ).conversation;

    const abortedRow = conv.items.find(
      (i) => i.kind === "assistant" && i.id === "ephemeral-pre-1:text",
    );
    expect(abortedRow).toBeDefined();
    expect(abortedRow?.text).toBe("Partial answer before abort...");
    expect(abortedRow?.streaming).toBe(false);
    expect(abortedRow?.mareItemId).toBeUndefined();
    expect(resolveForkBeforeItemId(abortedRow!)).toBeUndefined();

    // 4. Subsequent persisted live turn completes WITH confirmed `item.entry_id` -> Fork enabled!
    conv = applyEventToConversation(
      conv,
      acc,
      {
        type: "item/completed",
        session_id: "s-abort",
        session_epoch: "ep-1",
        seq: 4,
        turn_id: "t2",
        data: {
          item_id: "persisted-hex-9",
          turn_id: "t2",
          status: "completed",
          item: {
            type: "assistant_message",
            entry_id: "persisted-hex-9",
            message: {
              role: "assistant",
              stop_reason: "stop",
              content: [{ type: "text", text: "Persisted response" }],
            },
          },
        },
      },
      index,
    ).conversation;

    const persistedRow = conv.items.find(
      (i) => i.kind === "assistant" && i.id === "persisted-hex-9:text",
    );
    expect(persistedRow?.mareItemId).toBe("persisted-hex-9");
    expect(resolveForkBeforeItemId(persistedRow!)).toBe("persisted-hex-9");
  });

  it("calls llm.list_models & commands.list with {}, resolves effort/unlisted model/usage.get/usage/changed, and wires compactSession, runSlashCommand, and controller.fs", async () => {
    const transport = new ControllableTransport();
    const rpcCalls: Array<{ method: string; params: unknown }> = [];
    let usageTokens = 42_500;

    transport.onSend = (msg) => {
      if (!("method" in msg) || !("id" in msg) || msg.id === undefined) return;
      rpcCalls.push({ method: msg.method, params: msg.params });

      const reply = (result: unknown) => {
        queueMicrotask(() => {
          transport.emit({ jsonrpc: "2.0", id: msg.id!, result });
        });
      };

      switch (msg.method) {
        case "initialize":
          reply({
            protocol_version: "3.0",
            server: { name: "mare", version: "1.0.0" },
            capabilities: {
              methods: [
                "session.list",
                "events.subscribe",
                "llm.list_models",
                "llm.get_model",
                "options.get",
                "usage.get",
                "commands.list",
                "commands.run",
                "compact.run",
                "fs.list",
                "fs.read",
                "fs.stat",
              ],
            },
          });
          break;
        case "session.list":
          reply({
            data: [
              {
                session_id: "s-meta",
                session_epoch: "ep-meta",
                cwd: "/ws/proj",
                name: "Meta test",
                status: "idle",
                loaded: true,
                created_at_ms: 1,
                updated_at_ms: 1,
              },
            ],
          });
          break;
        case "workspace.get":
          reply({ root: "/ws/proj", dirs: ["/ws/proj"], trusted: true });
          break;
        case "events.subscribe":
          reply({ mode: "live", session_epoch: "ep-meta", seq: 1 });
          break;
        case "llm.list_models":
          // Real mare 1.0.0 rejects any unknown keys (`additionalProperties: false`)!
          if (msg.params && Object.keys(msg.params as Record<string, unknown>).length > 0) {
            queueMicrotask(() => {
              transport.emit({
                jsonrpc: "2.0",
                id: msg.id!,
                error: { code: -32602, message: "additional properties not allowed" },
              });
            });
            return;
          }
          reply({
            data: [
              {
                ref: "anthropic/claude-sonnet-4-6",
                model_id: "claude-sonnet-4-6",
                provider: "anthropic",
                name: "Claude Sonnet 4.6",
                reasoning: true,
                images: true,
                available: true,
                ready: true,
                efforts: ["low", "medium", "high"],
                default_effort: "medium",
                context_window: 200_000,
              },
            ],
          });
          break;
        case "llm.get_model":
          // Return an unlisted custom model with `default_effort` and `context_window`
          reply({
            ref: "custom/my-preview-model",
            model_id: "my-preview-model",
            provider: "custom",
            name: "My Preview Model",
            reasoning: true,
            images: true,
            available: true,
            ready: true,
            efforts: ["low", "medium", "high", "max"],
            default_effort: "high",
            context_window: 256_000,
          });
          break;
        case "options.get":
          reply({ effort: "xhigh" });
          break;
        case "usage.get":
          reply({
            context_tokens: usageTokens,
            totals: {
              input: 50_000,
              output: 4_200,
              cache_read: 12_000,
              cache_write: 1_500,
              last_context: usageTokens,
              cost: 0.12,
              requests: 6,
            },
            rate_limits: {},
          });
          break;
        case "commands.list":
          if (msg.params && Object.keys(msg.params as Record<string, unknown>).length > 0) {
            queueMicrotask(() => {
              transport.emit({
                jsonrpc: "2.0",
                id: msg.id!,
                error: { code: -32602, message: "additional properties not allowed" },
              });
            });
            return;
          }
          reply({
            data: [
              { name: "compact", description: "Compact context", auto_execute: true },
              { name: "review", description: "Code review", args: "[path]" },
            ],
          });
          break;
        case "compact.run":
          usageTokens = 9_800;
          reply({
            status: "compacted",
            tokens_before: 42_500,
            tokens_after: 9_800,
          });
          break;
        case "commands.run":
          reply({ result: { ok: true } });
          break;
        case "fs.list":
          reply({
            data: [
              { file_name: "src", is_file: false, is_directory: true },
              { file_name: "README.md", is_file: true, is_directory: false },
            ],
          });
          break;
        case "fs.read": {
          const p = (msg.params as { path: string }).path;
          if (p.endsWith(".png")) {
            // Contains NUL byte -> detected as binary
            reply({ data_base64: btoa("\x89PNG\r\n\x1a\n\x00\x00\x00") });
          } else {
            reply({ data_base64: btoa("hello mare\n") });
          }
          break;
        }
        case "fs.stat":
          reply({
            is_file: true,
            is_directory: false,
            size: 11,
            created_at_ms: 1000,
            modified_at_ms: 2000,
          });
          break;
        default:
          reply({ data: [] });
      }
    };

    const controller = createLiveAppController({
      desktop: createMockDesktopBridge(),
      transport,
      autoConnect: false,
    });
    await controller.connect();

    // 1. Assert llm.list_models and commands.list were called with `{}` (no `session_id` key!)
    const listModelsCall = rpcCalls.find((c) => c.method === "llm.list_models");
    expect(listModelsCall?.params).toEqual({});
    const commandsListCall = rpcCalls.find((c) => c.method === "commands.list");
    expect(commandsListCall?.params).toEqual({});

    // 2. Assert unlisted active model is merged into `models` with `defaultEffort`, and `options.get` set `currentEffort`
    const conv = controller.getState().conversation!;
    expect(conv.currentModelRef).toBe("custom/my-preview-model");
    expect(conv.models.map((m) => m.ref)).toEqual([
      "custom/my-preview-model",
      "anthropic/claude-sonnet-4-6",
    ]);
    expect(conv.models[0]?.defaultEffort).toBe("high");
    expect(conv.models[1]?.defaultEffort).toBe("medium");
    expect(conv.currentEffort).toBe("xhigh");
    expect(conv.slashCommands).toEqual([
      { name: "compact", description: "Compact context", args: undefined, autoExecute: true, source: "built-in" },
      { name: "review", description: "Code review", args: "[path]", autoExecute: undefined, source: "built-in" },
    ]);

    // 3. Assert usage.get populated `contextTokens`, `contextWindow`, and `requests`
    expect(conv.usage).toMatchObject({
      contextTokens: 42_500,
      contextWindow: 256_000,
      inputTokens: 50_000,
      outputTokens: 4_200,
      cacheReadTokens: 12_000,
      cacheWriteTokens: 1_500,
      requests: 6,
    });

    // 4. Live `usage/changed` and `llm/params-changed` update `contextTokens` and `currentEffort` in real time
    transport.emit({
      jsonrpc: "2.0",
      method: "event",
      params: {
        session_id: "s-meta",
        session_epoch: "ep-meta",
        seq: 1,
        type: "usage/changed",
        data: {
          input: 60_000,
          output: 5_000,
          cache_read: 15_000,
          cache_write: 1_500,
          last_context: 58_400,
          requests: 7,
        },
      },
    });
    expect(controller.getState().conversation?.usage?.contextTokens).toBe(58_400);
    expect(controller.getState().conversation?.usage?.contextWindow).toBe(256_000);
    expect(controller.getState().conversation?.usage?.requests).toBe(7);

    transport.emit({
      jsonrpc: "2.0",
      method: "event",
      params: {
        session_id: "s-meta",
        session_epoch: "ep-meta",
        seq: 2,
        type: "llm/params-changed",
        data: {
          param: "effort",
          value: "low",
          model: { ref: "custom/my-preview-model", context_window: 256_000 },
        },
      },
    });
    expect(controller.getState().conversation?.currentEffort).toBe("low");

    // 5. compactSession calls compact.run and refreshes usage.get
    const compactRes = await controller.composer.compactSession!();
    expect(compactRes).toEqual({
      status: "compacted",
      tokensBefore: 42_500,
      tokensAfter: 9_800,
    });
    expect(controller.getState().conversation?.usage?.contextTokens).toBe(9_800);

    // 6. runSlashCommand forwards `{ session_id, line }`
    await controller.composer.runSlashCommand!("/review src/");
    expect(rpcCalls.find((c) => c.method === "commands.run")?.params).toEqual({
      session_id: "s-meta",
      line: "/review src/",
    });

    // 7. controller.fs wraps fs.list, fs.read (text + binary detection), and fs.stat
    const entries = await controller.fs!.listDir("/ws/proj");
    expect(entries).toEqual([
      { name: "src", path: "/ws/proj/src", isFile: false, isDirectory: true },
      { name: "README.md", path: "/ws/proj/README.md", isFile: true, isDirectory: false },
    ]);
    const textFile = await controller.fs!.readFile("/ws/proj/README.md", { maxBytes: 4096 });
    expect(textFile).toMatchObject({ content: "hello mare\n", isBinary: false, size: 11 });
    const binFile = await controller.fs!.readFile("/ws/proj/logo.png");
    expect(binFile.isBinary).toBe(true);
    expect(binFile.content).toBe("");
    const stat = await controller.fs!.statFile!("/ws/proj/README.md");
    expect(stat).toEqual({
      isFile: true,
      isDirectory: false,
      size: 11,
      modifiedAtMs: 2000,
    });

    controller.dispose?.();
  });

  it("implements renameSession, searchSessions, unread background completion tracking, and lastAttentionEvent", async () => {
    const transport = new ControllableTransport();
    const rpcCalls: Array<{ method: string; params: unknown }> = [];
    let s1Name = "Alpha session";
    let s1UpdatedAt = 1000;

    transport.onSend = (msg) => {
      if (!("method" in msg) || !("id" in msg) || msg.id === undefined) return;
      rpcCalls.push({ method: msg.method, params: msg.params });

      const reply = (result: unknown) => {
        queueMicrotask(() => {
          transport.emit({ jsonrpc: "2.0", id: msg.id!, result });
        });
      };

      switch (msg.method) {
        case "initialize":
          reply({
            protocol_version: "3.0",
            server: { name: "mare", version: "1.0.0" },
            capabilities: {
              methods: [
                "session.list",
                "session.update",
                "session.search",
                "events.subscribe",
              ],
            },
          });
          break;
        case "session.list":
          reply({
            data: [
              {
                session_id: "s1",
                session_epoch: "ep-1",
                cwd: "/ws",
                name: s1Name,
                status: "idle",
                loaded: true,
                created_at_ms: 1000,
                updated_at_ms: s1UpdatedAt,
              },
              {
                session_id: "s2",
                session_epoch: "ep-2",
                cwd: "/ws",
                name: "Background worker",
                status: "busy",
                loaded: true,
                created_at_ms: 1500,
                updated_at_ms: 1500,
              },
            ],
          });
          break;
        case "workspace.get":
          reply({ root: "/ws", dirs: ["/ws"], trusted: true });
          break;
        case "events.subscribe": {
          const sid = (msg.params as { session_id: string }).session_id;
          reply({
            mode: "live",
            session_epoch: sid === "s1" ? "ep-1" : "ep-2",
            seq: 1,
          });
          break;
        }
        case "session.update": {
          const p = msg.params as { session_id: string; name: string };
          s1Name = p.name;
          s1UpdatedAt = 5500;
          reply({
            session_id: p.session_id,
            session_epoch: "ep-1",
            cwd: "/ws",
            name: p.name,
            status: "idle",
            loaded: true,
            created_at_ms: 1000,
            updated_at_ms: s1UpdatedAt,
          });
          break;
        }
        case "session.search":
          reply({
            data: [
              {
                session_id: "s2",
                title: "Background worker",
                snippet: "...refactored OAuth token refresh...",
                item_id: "item-99",
                updated_at_ms: 4200,
                archived: false,
                position: { seq: 12, text_offset: 10 },
              },
            ],
            corpus_revision: 1,
            incomplete: false,
          });
          break;
        default:
          reply({ data: [] });
      }
    };

    const controller = createLiveAppController({
      desktop: createMockDesktopBridge(),
      transport,
      autoConnect: false,
    });
    await controller.connect();

    // Initially s1 is active and lastAttentionEvent is null
    expect(controller.getState().activeSessionId).toBe("s1");
    expect(controller.getState().lastAttentionEvent).toBeNull();

    // 1. renameSession trims name, calls session.update, updates session summary AND conversation title
    const renamed = await controller.session.renameSession("s1", "  Refactored auth  ");
    expect(rpcCalls.find((c) => c.method === "session.update")?.params).toEqual({
      session_id: "s1",
      name: "Refactored auth",
    });
    expect(renamed.name).toBe("Refactored auth");
    expect(renamed.updatedAtMs).toBe(5500);
    expect(
      controller.getState().sessions.find((s) => s.sessionId === "s1")?.name,
    ).toBe("Refactored auth");
    expect(controller.getState().conversation?.title).toBe("Refactored auth");

    // 2. searchSessions short-circuits on empty/whitespace query without calling RPC
    const emptyHits = await controller.session.searchSessions("   ");
    expect(emptyHits).toEqual([]);
    expect(rpcCalls.filter((c) => c.method === "session.search")).toHaveLength(0);

    // 3. searchSessions calls session.search and maps hits into SessionSearchHit[]
    const hits = await controller.session.searchSessions("  oauth token  ", {
      limit: 10,
    });
    expect(rpcCalls.find((c) => c.method === "session.search")?.params).toEqual({
      query: "oauth token",
      limit: 10,
    });
    expect(hits).toEqual([
      {
        sessionId: "s2",
        title: "Background worker",
        snippet: "...refactored OAuth token refresh...",
        itemId: "item-99",
        updatedAtMs: 4200,
        archived: false,
      },
    ]);

    // 4. Background turn/completed on s2 sets hasUnreadCompletion: true + emits completed attention event
    await controller.recovery.subscribe("s2");
    transport.emit({
      jsonrpc: "2.0",
      method: "event",
      params: {
        session_id: "s2",
        session_epoch: "ep-2",
        seq: 1,
        type: "turn/completed",
        data: { turn_id: "t-bg-1", status: "completed" },
      },
    });

    const s2AfterComplete = controller
      .getState()
      .sessions.find((s) => s.sessionId === "s2");
    expect(s2AfterComplete?.hasUnreadCompletion).toBe(true);
    expect(
      controller.getState().sessions.find((s) => s.sessionId === "s1")
        ?.hasUnreadCompletion,
    ).toBeFalsy();

    const completedAttention = controller.getState().lastAttentionEvent;
    expect(completedAttention).toMatchObject({
      id: 1,
      kind: "completed",
      sessionId: "s2",
      title: "Background worker",
      body: "Response ready",
    });

    // Preserves hasUnreadCompletion across listSessions() refresh!
    await controller.session.listSessions();
    expect(
      controller.getState().sessions.find((s) => s.sessionId === "s2")
        ?.hasUnreadCompletion,
    ).toBe(true);

    // 5. Selecting s2 clears hasUnreadCompletion to false
    await controller.session.selectSession("s2");
    expect(controller.getState().activeSessionId).toBe("s2");
    expect(
      controller.getState().sessions.find((s) => s.sessionId === "s2")
        ?.hasUnreadCompletion,
    ).toBe(false);

    // 6. Incoming approval reverse request emits monotonic approval attention event
    transport.emit({
      jsonrpc: "2.0",
      id: "rev-attn-1",
      method: "approval.request",
      params: {
        session_id: "s1",
        kind: "tool",
        tool: "bash",
        command: "npm test",
        cwd: "/ws",
      },
    });
    expect(controller.getState().lastAttentionEvent).toMatchObject({
      id: 2,
      kind: "approval",
      sessionId: "s1",
      title: "Refactored auth",
      body: "bash: npm test",
    });

    // 7. Incoming ui.questions reverse request also emits monotonic approval attention event
    transport.emit({
      jsonrpc: "2.0",
      id: "rev-attn-2",
      method: "ui.questions",
      params: {
        session_id: "s2",
        title: "Choose deployment target",
        questions: [
          {
            question_id: "q1",
            question: "Which environment?",
            options: [{ label: "staging" }],
          },
        ],
      },
    });
    expect(controller.getState().lastAttentionEvent).toMatchObject({
      id: 3,
      kind: "approval",
      sessionId: "s2",
      title: "Background worker",
      body: "Choose deployment target",
    });

    controller.dispose?.();
  });

  it("prevents stale refreshSessionMetadata, refreshSessionUsage, and updateQueued snapshots from overwriting newer live events (Bug #3)", async () => {
    const transport = new ControllableTransport();
    const pendingReplies = new Map<string, Array<(result: unknown) => void>>();
    let holdMetadata = false;

    const flushMethod = (method: string, result: unknown) => {
      const queue = pendingReplies.get(method);
      const fn = queue?.shift();
      if (!fn) throw new Error(`No pending reply for ${method}`);
      fn(result);
    };

    transport.onSend = (msg) => {
      if (!("method" in msg) || !("id" in msg) || msg.id === undefined) return;
      const sendReply = (result: unknown) => {
        queueMicrotask(() => {
          transport.emit({ jsonrpc: "2.0", id: msg.id!, result });
        });
      };

      if (
        holdMetadata &&
        (msg.method === "llm.list_models" ||
          msg.method === "agent.list_queue" ||
          msg.method === "usage.get" ||
          msg.method === "options.get" ||
          msg.method === "agent.update_queued")
      ) {
        const arr = pendingReplies.get(msg.method) ?? [];
        arr.push(sendReply);
        pendingReplies.set(msg.method, arr);
        return;
      }

      switch (msg.method) {
        case "initialize":
          sendReply({
            protocol_version: "3.0",
            server: { name: "mare", version: "1.0.0" },
            capabilities: {
              methods: [
                "session.list",
                "events.subscribe",
                "agent.list_queue",
                "agent.update_queued",
                "usage.get",
                "llm.list_models",
                "llm.get_model",
                "options.get",
              ],
            },
          });
          break;
        case "session.list":
          sendReply({
            data: [
              {
                session_id: "s-race",
                session_epoch: "ep-1",
                cwd: "/ws",
                name: "Race",
                status: "idle",
                loaded: true,
                created_at_ms: 1,
                updated_at_ms: 1,
              },
            ],
          });
          break;
        case "workspace.get":
          sendReply({ root: "/ws", dirs: ["/ws"], trusted: true });
          break;
        case "events.subscribe":
          sendReply({ mode: "live", session_epoch: "ep-1", seq: 1 });
          break;
        case "llm.get_model":
          sendReply({
            ref: "anthropic/claude-sonnet-4-6",
            model_id: "claude-sonnet-4-6",
            provider: "anthropic",
            efforts: ["low", "medium", "high", "max"],
            default_effort: "medium",
            context_window: 200_000,
          });
          break;
        case "options.get":
          sendReply({ effort: "medium" });
          break;
        case "usage.get":
          sendReply({
            context_tokens: 1000,
            totals: { input: 1000, output: 100, last_context: 1000, requests: 1 },
          });
          break;
        default:
          sendReply({ data: [] });
      }
    };

    const controller = createLiveAppController({
      desktop: createMockDesktopBridge(),
      transport,
      autoConnect: false,
    });
    await controller.connect();

    // Hold metadata RPCs for the next refresh (triggered by `llm/model-changed`)
    holdMetadata = true;
    transport.emit({
      jsonrpc: "2.0",
      method: "event",
      params: {
        session_id: "s-race",
        session_epoch: "ep-1",
        seq: 1,
        type: "llm/model-changed",
        data: {
          model: { ref: "anthropic/claude-sonnet-4-6", context_window: 200_000 },
          effort: "medium",
        },
      },
    });

    await vi.waitFor(() => {
      expect(pendingReplies.get("agent.list_queue")?.length).toBe(1);
      expect(pendingReplies.get("llm.list_models")?.length).toBe(1);
      expect(pendingReplies.get("usage.get")?.length).toBe(1);
      expect(pendingReplies.get("options.get")?.length).toBe(1);
    });

    // Exact race #1: agent.list_queue resolves with stale item while llm.list_models is still pending
    flushMethod("agent.list_queue", {
      data: [{ input_id: "q-stale", lane: "follow_up", text: "stale follow up", images: [] }],
    });
    await vi.waitFor(() => {
      expect(controller.getState().conversation?.queuedInputs).toHaveLength(1);
    });

    // Live `queue/changed` empties the queue BEFORE remaining RPCs resolve!
    transport.emit({
      jsonrpc: "2.0",
      method: "event",
      params: {
        session_id: "s-race",
        session_epoch: "ep-1",
        seq: 2,
        type: "queue/changed",
        data: { items: [] },
      },
    });
    expect(controller.getState().conversation?.queuedInputs).toEqual([]);

    // Also emit newer live `usage/changed` and `llm/params-changed` BEFORE stale usage.get/options.get resolve
    transport.emit({
      jsonrpc: "2.0",
      method: "event",
      params: {
        session_id: "s-race",
        session_epoch: "ep-1",
        seq: 3,
        type: "usage/changed",
        data: { input: 95_000, output: 5_000, last_context: 88_000, requests: 9 },
      },
    });
    transport.emit({
      jsonrpc: "2.0",
      method: "event",
      params: {
        session_id: "s-race",
        session_epoch: "ep-1",
        seq: 4,
        type: "llm/params-changed",
        data: { param: "effort", value: "max" },
      },
    });

    // Now resolve the older in-flight RPCs from the first refresh
    flushMethod("usage.get", {
      context_tokens: 1_000,
      totals: { input: 1_000, output: 100, last_context: 1_000, requests: 1 },
    });
    flushMethod("options.get", { effort: "low" });
    flushMethod("llm.list_models", {
      data: [
        {
          ref: "anthropic/claude-sonnet-4-6",
          model_id: "claude-sonnet-4-6",
          provider: "anthropic",
          name: "Claude Sonnet 4.6",
          efforts: ["low", "medium", "high", "max"],
          default_effort: "medium",
          context_window: 200_000,
        },
      ],
    });

    // Let microtasks flush
    await new Promise((r) => setTimeout(r, 20));

    // Queue MUST remain empty, usage MUST keep 88_000, and effort MUST stay "max"!
    expect(controller.getState().conversation?.queuedInputs).toEqual([]);
    expect(controller.getState().conversation?.usage?.contextTokens).toBe(88_000);
    expect(controller.getState().conversation?.currentEffort).toBe("max");

    // Race #2: updateQueued in flight while authoritative `queue/changed` empties queue -> optimistic patch skipped!
    transport.emit({
      jsonrpc: "2.0",
      method: "event",
      params: {
        session_id: "s-race",
        session_epoch: "ep-1",
        seq: 5,
        type: "queue/changed",
        data: {
          items: [{ input_id: "q-1", lane: "follow_up", text: "orig", images: [] }],
        },
      },
    });
    expect(controller.getState().conversation?.queuedInputs).toHaveLength(1);

    const updatePromise = controller.composer.updateQueued("q-1", {
      text: "edited-optimistic",
    });
    await vi.waitFor(() => {
      expect(pendingReplies.get("agent.update_queued")?.length).toBe(1);
    });

    // Authoritative queue/changed replaces queue while updateQueued is still in flight
    transport.emit({
      jsonrpc: "2.0",
      method: "event",
      params: {
        session_id: "s-race",
        session_epoch: "ep-1",
        seq: 6,
        type: "queue/changed",
        data: {
          items: [{ input_id: "q-1", lane: "steer", text: "server-authoritative", images: [] }],
        },
      },
    });
    flushMethod("agent.update_queued", {});
    await updatePromise;

    expect(controller.getState().conversation?.queuedInputs).toEqual([
      { inputId: "q-1", lane: "steer", text: "server-authoritative", images: [] },
    ]);

    controller.dispose?.();
  });

  it("forwards turn_id and expected_epoch on turn-scoped cancel and keeps awaiting_approval until all concurrent approvals resolve (Bug #4)", async () => {
    // Part A: Pure reducer multi-approval check
    let conv = createEmptyConversation("s-ap", "/ws", "Multi approval", "ep-9");
    const acc = new Map<string, ItemDeltaAccumulator>();
    const index = new Map<string, number>();

    conv = applyEventToConversation(
      conv,
      acc,
      {
        type: "turn/started",
        session_id: "s-ap",
        session_epoch: "ep-9",
        seq: 1,
        turn_id: "turn-7",
        data: {},
      },
      index,
    ).conversation;

    for (const [seq, callId] of [
      [2, "call-1"],
      [3, "call-2"],
    ] as const) {
      conv = applyEventToConversation(
        conv,
        acc,
        {
          type: "item/started",
          session_id: "s-ap",
          session_epoch: "ep-9",
          seq,
          turn_id: "turn-7",
          data: {
            item_id: callId,
            turn_id: "turn-7",
            item: { type: "tool_call", tool_call_id: callId, name: "bash" },
          },
        },
        index,
      ).conversation;
      conv = applyEventToConversation(
        conv,
        acc,
        {
          type: "approval/requested",
          session_id: "s-ap",
          session_epoch: "ep-9",
          seq: seq + 10,
          turn_id: "turn-7",
          data: { tool_call_id: callId },
        },
        index,
      ).conversation;
    }

    expect(conv.status).toBe("awaiting_approval");

    // Resolving call-1 while call-2 is still awaiting_approval MUST keep status = "awaiting_approval"!
    const afterFirst = applyEventToConversation(
      conv,
      acc,
      {
        type: "approval/resolved",
        session_id: "s-ap",
        session_epoch: "ep-9",
        seq: 20,
        turn_id: "turn-7",
        data: { tool_call_id: "call-1", result: { decision: "allow" } },
      },
      index,
    );
    expect(afterFirst.conversation.status).toBe("awaiting_approval");
    expect(afterFirst.sessionStatus).toBe("awaiting_approval");

    // Resolving call-2 (the last pending approval) transitions back to "running"
    const afterSecond = applyEventToConversation(
      afterFirst.conversation,
      acc,
      {
        type: "approval/resolved",
        session_id: "s-ap",
        session_epoch: "ep-9",
        seq: 21,
        turn_id: "turn-7",
        data: { tool_call_id: "call-2", result: { decision: "allow" } },
      },
      index,
    );
    expect(afterSecond.conversation.status).toBe("running");
    expect(afterSecond.sessionStatus).toBe("running");

    // Part B: Store turn-scoped cancel + non-tool concurrent approval tracking
    const transport = new ControllableTransport();
    const cancelParamsLog: unknown[] = [];

    transport.onSend = (msg) => {
      if (!("method" in msg) || !("id" in msg) || msg.id === undefined) return;
      const reply = (result: unknown) => {
        queueMicrotask(() => {
          transport.emit({ jsonrpc: "2.0", id: msg.id!, result });
        });
      };
      switch (msg.method) {
        case "initialize":
          reply({
            protocol_version: "3.0",
            server: { name: "mare", version: "1.0.0" },
            capabilities: { methods: ["session.list", "events.subscribe", "agent.cancel"] },
          });
          break;
        case "session.list":
          reply({
            data: [
              {
                session_id: "s-cancel",
                session_epoch: "ep-42",
                cwd: "/ws",
                name: "Cancel test",
                status: "idle",
                loaded: true,
                created_at_ms: 1,
                updated_at_ms: 1,
              },
            ],
          });
          break;
        case "workspace.get":
          reply({ root: "/ws", dirs: ["/ws"], trusted: true });
          break;
        case "events.subscribe":
          reply({ mode: "live", session_epoch: "ep-42", seq: 1 });
          break;
        case "agent.cancel":
          cancelParamsLog.push(msg.params);
          reply({ removed: [] });
          break;
        default:
          reply({ data: [] });
      }
    };

    const controller = createLiveAppController({
      desktop: createMockDesktopBridge(),
      transport,
      autoConnect: false,
    });
    await controller.connect();

    transport.emit({
      jsonrpc: "2.0",
      method: "event",
      params: {
        session_id: "s-cancel",
        session_epoch: "ep-42",
        seq: 1,
        type: "turn/started",
        turn_id: "turn-active-9",
        data: {},
      },
    });

    // Two concurrent network approvals (no tool items in timeline)
    transport.emit({
      jsonrpc: "2.0",
      id: "net-1",
      method: "approval.request",
      params: {
        session_id: "s-cancel",
        approval_id: "ap-1",
        kind: "network",
        host: "api.a.example",
        cwd: "/ws",
      },
    });
    transport.emit({
      jsonrpc: "2.0",
      id: "net-2",
      method: "approval.request",
      params: {
        session_id: "s-cancel",
        approval_id: "ap-2",
        kind: "network",
        host: "api.b.example",
        cwd: "/ws",
      },
    });
    transport.emit({
      jsonrpc: "2.0",
      method: "event",
      params: {
        session_id: "s-cancel",
        session_epoch: "ep-42",
        seq: 2,
        type: "approval/requested",
        turn_id: "turn-active-9",
        data: { approval_id: "ap-1" },
      },
    });
    expect(controller.getState().conversation?.status).toBe("awaiting_approval");

    // Resolving ap-1 while ap-2 is still pending keeps status = awaiting_approval
    transport.emit({
      jsonrpc: "2.0",
      method: "event",
      params: {
        session_id: "s-cancel",
        session_epoch: "ep-42",
        seq: 3,
        type: "approval/resolved",
        turn_id: "turn-active-9",
        data: { approval_id: "ap-1", result: { decision: "allow" } },
      },
    });
    expect(controller.getState().conversation?.status).toBe("awaiting_approval");

    // Cancel during awaiting_approval falls back to active turn_id & expected_epoch, preserving clear_queue: false
    await controller.composer.cancel();
    expect(cancelParamsLog[0]).toEqual({
      session_id: "s-cancel",
      clear_queue: false,
      turn_id: "turn-active-9",
      expected_epoch: "ep-42",
    });

    // Explicit turnId + numeric expectedEpoch forwarded & stringified cleanly
    await controller.composer.cancel({
      clearQueue: false,
      turnId: "turn-explicit-11",
      expectedEpoch: 99,
      reason: "user_stop",
    });
    expect(cancelParamsLog[1]).toEqual({
      session_id: "s-cancel",
      clear_queue: false,
      turn_id: "turn-explicit-11",
      expected_epoch: "99",
      reason: "user_stop",
    });

    // Preserves string expectedEpoch verbatim (e.g. "007" not coerced to "7")
    await controller.composer.cancel({
      clearQueue: false,
      sessionId: "s-cancel",
      turnId: "turn-active-9",
      expectedEpoch: "007",
    });
    expect(cancelParamsLog[2]).toEqual({
      session_id: "s-cancel",
      clear_queue: false,
      turn_id: "turn-active-9",
      expected_epoch: "007",
    });

    // Bails out cleanly when pinned sessionId does not match active session (never cancels wrong session!)
    await controller.composer.cancel({
      clearQueue: false,
      sessionId: "s-different-session",
      turnId: "turn-old",
      expectedEpoch: "ep-1",
    });
    expect(cancelParamsLog).toHaveLength(3);

    // Resolving the SECOND non-tool approval (ap-2) BEFORE either reverse-request card is cleared
    // MUST immediately exit `awaiting_approval` to `running`!
    transport.emit({
      jsonrpc: "2.0",
      method: "event",
      params: {
        session_id: "s-cancel",
        session_epoch: "ep-42",
        seq: 4,
        type: "approval/resolved",
        turn_id: "turn-active-9",
        data: { approval_id: "ap-2", result: { decision: "allow" } },
      },
    });
    expect(controller.getState().conversation?.status).toBe("running");

    // Subsequent $/cancel_request removals of net-1 & net-2 keep status clean and clear pending cards
    transport.emit({
      jsonrpc: "2.0",
      method: "$/cancel_request",
      params: { id: "net-1" },
    });
    transport.emit({
      jsonrpc: "2.0",
      method: "$/cancel_request",
      params: { id: "net-2" },
    });
    expect(controller.getState().pendingInteractions).toHaveLength(0);
    expect(controller.getState().conversation?.status).toBe("running");

    // Also verify reverse-request card cancellation directly recomputes status out of awaiting_approval
    transport.emit({
      jsonrpc: "2.0",
      id: "net-3",
      method: "approval.request",
      params: {
        session_id: "s-cancel",
        approval_id: "ap-3",
        kind: "network",
        host: "api.c.example",
        cwd: "/ws",
      },
    });
    transport.emit({
      jsonrpc: "2.0",
      method: "event",
      params: {
        session_id: "s-cancel",
        session_epoch: "ep-42",
        seq: 5,
        type: "approval/requested",
        turn_id: "turn-active-9",
        data: { approval_id: "ap-3" },
      },
    });
    expect(controller.getState().conversation?.status).toBe("awaiting_approval");
    transport.emit({
      jsonrpc: "2.0",
      method: "$/cancel_request",
      params: { id: "net-3" },
    });
    expect(controller.getState().conversation?.status).toBe("running");

    controller.dispose?.();
  });

  it("prevents out-of-order concurrent RPC responses at equal event version from rolling back newer committed snapshots (Bug #3)", async () => {
    const transport = new ControllableTransport();
    const heldByMethod = new Map<string, Array<(result: unknown) => void>>();
    let holdAllMetadata = false;

    const replyNext = (method: string, index: number, result: unknown) => {
      const list = heldByMethod.get(method);
      const fn = list?.[index];
      if (!fn) throw new Error(`Missing held reply ${method}[${index}]`);
      fn(result);
    };

    transport.onSend = (msg) => {
      if (!("method" in msg) || !("id" in msg) || msg.id === undefined) return;
      const sendReply = (result: unknown) => {
        queueMicrotask(() => {
          transport.emit({ jsonrpc: "2.0", id: msg.id!, result });
        });
      };

      if (
        holdAllMetadata &&
        (msg.method === "agent.list_queue" ||
          msg.method === "usage.get" ||
          msg.method === "llm.list_models" ||
          msg.method === "llm.get_model" ||
          msg.method === "options.get" ||
          msg.method === "permissions.list" ||
          msg.method === "permissions.get")
      ) {
        const arr = heldByMethod.get(msg.method) ?? [];
        arr.push(sendReply);
        heldByMethod.set(msg.method, arr);
        return;
      }

      switch (msg.method) {
        case "initialize":
          sendReply({
            protocol_version: "3.0",
            server: { name: "mare", version: "1.0.0" },
            capabilities: {
              methods: [
                "session.list",
                "events.subscribe",
                "agent.list_queue",
                "usage.get",
                "llm.list_models",
                "llm.get_model",
                "options.get",
                "permissions.list",
                "permissions.get",
              ],
            },
          });
          break;
        case "session.list":
          sendReply({
            data: [
              {
                session_id: "s-ooo",
                session_epoch: "ep-1",
                cwd: "/ws",
                name: "OOO",
                status: "idle",
                loaded: true,
                created_at_ms: 1,
                updated_at_ms: 1,
              },
            ],
          });
          break;
        case "workspace.get":
          sendReply({ root: "/ws", dirs: ["/ws"], trusted: true });
          break;
        case "events.subscribe":
          sendReply({ mode: "live", session_epoch: "ep-1", seq: 1 });
          break;
        default:
          sendReply({ data: [] });
      }
    };

    const controller = createLiveAppController({
      desktop: createMockDesktopBridge(),
      transport,
      autoConnect: false,
    });
    await controller.connect();

    // Launch TWO concurrent metadata refresh rounds (no live events in between!)
    holdAllMetadata = true;
    const round1 = controller.session.selectSession("s-ooo");
    await vi.waitFor(() => {
      expect(heldByMethod.get("agent.list_queue")?.length).toBe(1);
    });
    const round2 = controller.session.selectSession("s-ooo");
    await vi.waitFor(() => {
      expect(heldByMethod.get("agent.list_queue")?.length).toBe(2);
      expect(heldByMethod.get("usage.get")?.length).toBe(2);
      expect(heldByMethod.get("llm.list_models")?.length).toBe(2);
      expect(heldByMethod.get("llm.get_model")?.length).toBe(2);
      expect(heldByMethod.get("options.get")?.length).toBe(2);
      expect(heldByMethod.get("permissions.list")?.length).toBe(2);
      expect(heldByMethod.get("permissions.get")?.length).toBe(2);
    });

    // Resolve ROUND 2 (newer, index 1) FIRST!
    replyNext("agent.list_queue", 1, {
      data: [{ input_id: "q-round2", lane: "follow_up", text: "newer queue", images: [] }],
    });
    replyNext("usage.get", 1, {
      context_tokens: 55_000,
      totals: { input: 60_000, output: 5_000, last_context: 55_000, requests: 5 },
    });
    replyNext("llm.list_models", 1, {
      data: [
        {
          ref: "anthropic/claude-opus-4-6",
          model_id: "claude-opus-4-6",
          provider: "anthropic",
          name: "Claude Opus 4.6",
          efforts: ["low", "medium", "high", "max"],
          default_effort: "high",
          context_window: 1_000_000,
        },
      ],
    });
    replyNext("llm.get_model", 1, {
      ref: "anthropic/claude-opus-4-6",
      model_id: "claude-opus-4-6",
      provider: "anthropic",
      efforts: ["low", "medium", "high", "max"],
      default_effort: "high",
      context_window: 1_000_000,
    });
    replyNext("options.get", 1, { effort: "max" });
    replyNext("permissions.list", 1, {
      data: [
        { name: "read-only", label: "Read only", desc: "", like: "read-only", level: "0", current: false },
        { name: "full-access", label: "Full access", desc: "", like: "full-access", level: "2", current: true },
      ],
    });
    replyNext("permissions.get", 1, {
      preset: "full-access",
      label: "Full access",
      partial: false,
      policy_revision: 2,
    });

    await round2;
    expect(controller.getState().conversation?.queuedInputs.map((q) => q.inputId)).toEqual(["q-round2"]);
    expect(controller.getState().conversation?.usage?.contextTokens).toBe(55_000);
    expect(controller.getState().conversation?.currentModelRef).toBe("anthropic/claude-opus-4-6");
    expect(controller.getState().conversation?.currentEffort).toBe("max");
    expect(controller.getState().conversation?.currentPermissionMode).toBe("full-access");

    // Now resolve ROUND 1 (older, index 0) SECOND with stale data -> MUST NOT overwrite ANY field!
    replyNext("agent.list_queue", 0, {
      data: [{ input_id: "q-round1-stale", lane: "follow_up", text: "stale", images: [] }],
    });
    replyNext("usage.get", 0, {
      context_tokens: 1_000,
      totals: { input: 1_000, output: 100, last_context: 1_000, requests: 1 },
    });
    replyNext("llm.list_models", 0, {
      data: [
        {
          ref: "anthropic/claude-sonnet-4-6",
          model_id: "claude-sonnet-4-6",
          provider: "anthropic",
          name: "Claude Sonnet 4.6",
          efforts: ["low", "medium", "high"],
          default_effort: "medium",
          context_window: 200_000,
        },
      ],
    });
    replyNext("llm.get_model", 0, {
      ref: "anthropic/claude-sonnet-4-6",
      model_id: "claude-sonnet-4-6",
      provider: "anthropic",
      efforts: ["low", "medium", "high"],
      default_effort: "medium",
      context_window: 200_000,
    });
    replyNext("options.get", 0, { effort: "low" });
    replyNext("permissions.list", 0, {
      data: [
        { name: "read-only", label: "Read only", desc: "", like: "read-only", level: "0", current: true },
      ],
    });
    replyNext("permissions.get", 0, {
      preset: "read-only",
      label: "Read only",
      partial: false,
      policy_revision: 1,
    });

    await round1;
    await new Promise((r) => setTimeout(r, 20));

    // ALL fields MUST preserve Round 2's committed values!
    const finalConv = controller.getState().conversation!;
    expect(finalConv.queuedInputs.map((q) => q.inputId)).toEqual(["q-round2"]);
    expect(finalConv.usage?.contextTokens).toBe(55_000);
    expect(finalConv.models.map((m) => m.ref)).toEqual(["anthropic/claude-opus-4-6"]);
    expect(finalConv.currentModelRef).toBe("anthropic/claude-opus-4-6");
    expect(finalConv.currentEffort).toBe("max");
    expect(finalConv.currentPermissionMode).toBe("full-access");

    controller.dispose?.();
  });

  it("loads Mare engine config/runtime RPCs with partial-failure tolerance, enforces redaction, forwards options.set & mcp.reconnect (Feature 4)", async () => {
    const transport = new ControllableTransport();
    const rpcCalls: Array<{ method: string; params: unknown }> = [];
    let autoCompact = true;
    let mcpState = "error";

    transport.onSend = (msg) => {
      if (!("method" in msg) || !("id" in msg) || msg.id === undefined) return;
      rpcCalls.push({ method: msg.method, params: msg.params });

      const reply = (result: unknown) => {
        queueMicrotask(() => {
          transport.emit({ jsonrpc: "2.0", id: msg.id!, result });
        });
      };
      const fail = (code: number, message: string) => {
        queueMicrotask(() => {
          transport.emit({ jsonrpc: "2.0", id: msg.id!, error: { code, message } });
        });
      };

      switch (msg.method) {
        case "initialize":
          reply({
            protocol_version: "3.0",
            server: { name: "mare", version: "1.0.0" },
            capabilities: {
              methods: [
                "session.list",
                "events.subscribe",
                "config.describe",
                "options.get",
                "options.set",
                "llm.list_providers",
                "mcp.list_servers",
                "mcp.reconnect",
                "plugins.list",
                "flags.list",
                "status.get",
              ],
            },
          });
          break;
        case "session.list":
          reply({
            data: [
              {
                session_id: "s-cfg",
                session_epoch: "ep-1",
                cwd: "/ws",
                name: "Config test",
                status: "idle",
                loaded: true,
                created_at_ms: 1,
                updated_at_ms: 1,
              },
            ],
          });
          break;
        case "workspace.get":
          reply({ root: "/ws", dirs: ["/ws"], trusted: true });
          break;
        case "events.subscribe":
          reply({ mode: "live", session_epoch: "ep-1", seq: 1 });
          break;
        case "config.describe":
          if (msg.params && Object.keys(msg.params as Record<string, unknown>).length > 0) {
            fail(-32602, "unexpected params");
            return;
          }
          reply({
            options: {
              auto_compact: {
                effective: autoCompact,
                default: true,
                type: "boolean",
                description: "Automatically compact long contexts",
                source: { layer: "user", where: "~/.mare/config.lua" },
                sensitive: false,
                redacted: false,
              },
              api_secret_token: {
                effective: "[REDACTED]",
                type: "string",
                description: "Upstream API secret",
                source: { layer: "user" },
                sensitive: true,
                redacted: true,
              },
              max_steps: {
                effective: 30,
                default: 20,
                type: "integer",
                description: "Maximum steps per turn",
                source: { layer: "project" },
              },
            },
            warnings: ["Deprecated option `legacy_mode` ignored"],
          });
          break;
        case "options.get": {
          const p = msg.params as { session_id?: string; describe?: boolean; keys?: string[] };
          if (p.describe) {
            reply({
              auto_compact: {
                effective: autoCompact,
                default: true,
                source: { layer: "session" },
              },
              session_secret: {
                effective: "***",
                sensitive: true,
                redacted: false,
              },
            });
          } else {
            reply({ effort: "high" });
          }
          break;
        }
        case "options.set": {
          const p = msg.params as { session_id: string; values: Record<string, unknown> };
          if ("readonly_key" in p.values) {
            fail(-32000, "Option 'readonly_key' is read-only");
            return;
          }
          if ("auto_compact" in p.values) {
            autoCompact = Boolean(p.values.auto_compact);
          }
          reply({});
          break;
        }
        case "llm.list_providers":
          reply({
            data: [
              {
                provider: "anthropic",
                label: "Anthropic",
                logged_in: true,
                state: "registered",
                method: "oauth",
                account: "dev@example.com",
                overridden: [],
              },
            ],
          });
          break;
        case "mcp.list_servers":
          reply({
            data: [
              {
                name: "filesystem",
                state: mcpState,
                tools: mcpState === "ready" ? 8 : 0,
                transport: "stdio",
                ...(mcpState === "error" ? { error: "Connection closed" } : {}),
              },
            ],
            errors: [],
          });
          break;
        case "mcp.reconnect": {
          // Real mare 1.0.0 strictly expects `{ server: string }` (`additionalProperties: false`)!
          const p = msg.params as Record<string, unknown>;
          if (
            !p ||
            typeof p.server !== "string" ||
            Object.keys(p).some((k) => k !== "server")
          ) {
            fail(-32602, "expected { server: string }");
            return;
          }
          mcpState = "ready";
          reply({
            name: p.server,
            state: "ready",
            tools: 8,
            transport: "stdio",
          });
          break;
        }
        case "plugins.list":
          // Simulate partial RPC failure -> snapshot must still succeed!
          fail(-32601, "Method not found: plugins.list");
          break;
        case "flags.list":
          reply({
            data: [
              {
                name: "debug",
                type: "boolean",
                description: "Enable verbose logging",
                default: false,
                value: true,
                source: "cli",
              },
            ],
          });
          break;
        case "status.get":
          reply({
            state: "idle",
            message: "Ready",
            cwd: "/ws",
            model: "anthropic/claude-sonnet-4-6",
            pid: 12345,
            seq: 1,
            session: { session_id: "s-cfg" },
          });
          break;
        default:
          reply({ data: [] });
      }
    };

    const controller = createLiveAppController({
      desktop: createMockDesktopBridge(),
      transport,
      autoConnect: false,
    });
    await controller.connect();

    // 1. Load Mare settings: succeeds despite plugins.list rejecting (-32601)
    const snap = await controller.config!.loadMareSettings();
    expect(snap.sessionId).toBe("s-cfg");
    expect(snap.warnings).toEqual(["Deprecated option `legacy_mode` ignored"]);
    expect(snap.errors.plugins).toMatch(/Method not found/);
    expect(snap.errors.config).toBeUndefined();

    // Options merge global config.describe + session options.get({ describe: true }) & enforce redaction
    const autoOpt = snap.options.find((o) => o.key === "auto_compact");
    expect(autoOpt).toMatchObject({
      effective: true,
      defaultValue: true,
      valueType: "boolean",
      description: "Automatically compact long contexts",
      source: { layer: "session" },
      redacted: false,
      sessionScoped: true,
    });
    const secretOpt = snap.options.find((o) => o.key === "api_secret_token");
    expect(secretOpt?.redacted).toBe(true);
    expect(secretOpt?.sensitive).toBe(true);
    // sensitive: true forces redacted: true even when wire `redacted` was false
    const sessionSecret = snap.options.find((o) => o.key === "session_secret");
    expect(sessionSecret?.sensitive).toBe(true);
    expect(sessionSecret?.redacted).toBe(true);

    // Runtime sections populated cleanly
    expect(snap.providers).toEqual([
      expect.objectContaining({
        provider: "anthropic",
        loggedIn: true,
        account: "dev@example.com",
      }),
    ]);
    expect(snap.mcpServers).toEqual([
      expect.objectContaining({
        name: "filesystem",
        state: "error",
        tools: 0,
        error: "Connection closed",
      }),
    ]);
    expect(snap.flags).toEqual([
      expect.objectContaining({ name: "debug", type: "boolean", value: true }),
    ]);
    expect(snap.status).toMatchObject({
      serverName: "mare",
      serverVersion: "1.0.0",
      state: "idle",
      pid: 12345,
      model: "anthropic/claude-sonnet-4-6",
    });

    // 2. setMareOption forwards `{ session_id, values: { [key]: value } }` and returns refreshed snapshot
    const setOk = await controller.config!.setMareOption("auto_compact", false);
    expect(setOk.ok).toBe(true);
    expect(rpcCalls.find((c) => c.method === "options.set")?.params).toEqual({
      session_id: "s-cfg",
      values: { auto_compact: false },
    });
    expect(
      setOk.snapshot?.options.find((o) => o.key === "auto_compact")?.effective,
    ).toBe(false);

    // 3. setMareOption surfaces RPC errors cleanly without throwing
    const setErr = await controller.config!.setMareOption("readonly_key", "x");
    expect(setErr.ok).toBe(false);
    expect(setErr.error).toMatch(/read-only/i);

    // 4. reconnectMcpServer sends `{ server: name }` (exact mare-rpc-schema.json param!)
    const reconnected = await controller.config!.reconnectMcpServer("filesystem");
    expect(rpcCalls.find((c) => c.method === "mcp.reconnect")?.params).toEqual({
      server: "filesystem",
    });
    expect(reconnected).toMatchObject({
      name: "filesystem",
      state: "ready",
      tools: 8,
    });

    controller.dispose?.();
  });

  it("computes streaming outputTokensPerSecond & durationMs on live streamed completion and omits them on historical baseline replay", () => {
    const acc = new Map<string, ItemDeltaAccumulator>();
    const index = new Map<string, number>();

    // 1. Historical baseline replay -> durationMs & outputTokensPerSecond MUST remain undefined
    let conv = createEmptyConversation("s-tps", "/ws", "TPS test", "ep-1");
    conv = hydrateConversationFromBaseline(
      conv,
      {
        sessionId: "s-tps",
        sessionEpoch: "ep-1",
        snapshotSeq: 1,
        retained: { state: "idle" },
        entries: [
          {
            type: "message",
            id: "hist-asst-1",
            message: {
              role: "assistant",
              content: [{ type: "text", text: "Historical reply" }],
              usage: { input: 1000, output: 200, cache_read: 500 },
              timestamp: 1000,
            },
          },
        ],
        activeItems: [],
      },
      acc,
      index,
    );
    const histRow = conv.items.find((i) => i.kind === "assistant");
    expect(histRow?.usage?.outputTokens).toBe(200);
    expect(histRow?.usage?.durationMs).toBeUndefined();
    expect(histRow?.usage?.outputTokensPerSecond).toBeUndefined();

    // 2. Live streamed assistant message with usage on item/completed (duration = 2000ms, output = 240 -> 120 tok/s)
    conv = applyEventToConversation(
      conv,
      acc,
      {
        type: "item/started",
        session_id: "s-tps",
        session_epoch: "ep-1",
        seq: 2,
        turn_id: "t-live-1",
        data: {
          item_id: "live-asst-1",
          turn_id: "t-live-1",
          item: { type: "assistant_message" },
        },
      },
      index,
      { nowMs: 10_000 },
    ).conversation;

    conv = applyEventToConversation(
      conv,
      acc,
      {
        type: "item/delta",
        session_id: "s-tps",
        session_epoch: "ep-1",
        seq: 3,
        turn_id: "t-live-1",
        data: {
          item_id: "live-asst-1",
          turn_id: "t-live-1",
          kind: "text",
          delta: "Streaming ",
          offset: 0,
        },
      },
      index,
      { nowMs: 10_500 },
    ).conversation;

    conv = applyEventToConversation(
      conv,
      acc,
      {
        type: "item/completed",
        session_id: "s-tps",
        session_epoch: "ep-1",
        seq: 4,
        turn_id: "t-live-1",
        data: {
          item_id: "live-asst-1",
          turn_id: "t-live-1",
          status: "completed",
          item: {
            type: "assistant_message",
            entry_id: "entry-live-1",
            message: {
              role: "assistant",
              content: [{ type: "text", text: "Streaming answer" }],
              usage: { input: 500, output: 240, cache_read: 2000 },
            },
          },
        },
      },
      index,
      { nowMs: 12_500 },
    ).conversation;

    const liveRow = conv.items.find(
      (i) => i.kind === "assistant" && i.id === "live-asst-1:text",
    );
    expect(liveRow?.usage?.durationMs).toBe(2000);
    expect(liveRow?.usage?.outputTokensPerSecond).toBeCloseTo(120, 4);

    // 3. Live streamed assistant message where usage arrives only on turn/completed (duration = 1000ms, output = 85 -> 85 tok/s)
    conv = applyEventToConversation(
      conv,
      acc,
      {
        type: "item/delta",
        session_id: "s-tps",
        session_epoch: "ep-1",
        seq: 5,
        turn_id: "t-live-2",
        data: {
          item_id: "live-asst-2",
          turn_id: "t-live-2",
          kind: "text",
          delta: "Second reply",
          offset: 0,
        },
      },
      index,
      { nowMs: 20_000 },
    ).conversation;

    conv = applyEventToConversation(
      conv,
      acc,
      {
        type: "item/completed",
        session_id: "s-tps",
        session_epoch: "ep-1",
        seq: 6,
        turn_id: "t-live-2",
        data: {
          item_id: "live-asst-2",
          turn_id: "t-live-2",
          status: "completed",
          item: {
            type: "assistant_message",
            entry_id: "entry-live-2",
            message: {
              role: "assistant",
              content: [{ type: "text", text: "Second reply" }],
            },
          },
        },
      },
      index,
      { nowMs: 21_000 },
    ).conversation;

    conv = applyEventToConversation(
      conv,
      acc,
      {
        type: "turn/completed",
        session_id: "s-tps",
        session_epoch: "ep-1",
        seq: 7,
        turn_id: "t-live-2",
        data: {
          status: "completed",
          usage: { input: 300, output: 85 },
        },
      },
      index,
      { nowMs: 21_050 },
    ).conversation;

    const liveRow2 = conv.items.find(
      (i) => i.kind === "assistant" && i.id === "live-asst-2:text",
    );
    expect(liveRow2?.usage?.durationMs).toBe(1000);
    expect(liveRow2?.usage?.outputTokensPerSecond).toBeCloseTo(85, 4);

    // 4. Sub-50ms duration omits TPS to prevent division noise
    conv = applyEventToConversation(
      conv,
      acc,
      {
        type: "item/delta",
        session_id: "s-tps",
        session_epoch: "ep-1",
        seq: 8,
        turn_id: "t-fast",
        data: {
          item_id: "fast-asst",
          turn_id: "t-fast",
          kind: "text",
          delta: "ok",
          offset: 0,
        },
      },
      index,
      { nowMs: 30_000 },
    ).conversation;
    conv = applyEventToConversation(
      conv,
      acc,
      {
        type: "item/completed",
        session_id: "s-tps",
        session_epoch: "ep-1",
        seq: 9,
        turn_id: "t-fast",
        data: {
          item_id: "fast-asst",
          turn_id: "t-fast",
          status: "completed",
          item: {
            type: "assistant_message",
            message: {
              role: "assistant",
              content: [{ type: "text", text: "ok" }],
              usage: { input: 10, output: 2 },
            },
          },
        },
      },
      index,
      { nowMs: 30_020 },
    ).conversation;
    const fastRow = conv.items.find(
      (i) => i.kind === "assistant" && i.id === "fast-asst:text",
    );
    expect(fastRow?.usage?.durationMs).toBeUndefined();
    expect(fastRow?.usage?.outputTokensPerSecond).toBeUndefined();
  });

  it("switchNewSessionDirectory registers workspace, expands ~/, creates session, and deletes only empty previous sessions", async () => {
    const transport = new ControllableTransport();
    const createdLog: Array<{ cwd: string; sessionId: string }> = [];
    const deletedIds: string[] = [];
    let nextSeq = 1;

    transport.onSend = (msg) => {
      if (!("method" in msg) || !("id" in msg) || msg.id === undefined) return;
      const reply = (result: unknown) => {
        queueMicrotask(() => {
          transport.emit({ jsonrpc: "2.0", id: msg.id!, result });
        });
      };

      switch (msg.method) {
        case "initialize":
          reply({
            protocol_version: "3.0",
            server: { name: "mare", version: "1.0.0" },
            capabilities: {
              methods: [
                "session.list",
                "session.create",
                "session.delete",
                "events.subscribe",
                "workspace.get",
              ],
            },
          });
          break;
        case "session.list":
          reply({
            data: [
              {
                session_id: "s-empty-initial",
                session_epoch: "ep-init",
                cwd: "/Users/tester/workspace-a",
                name: "",
                status: "idle",
                loaded: true,
                created_at_ms: 1000,
                updated_at_ms: 1000,
              },
            ],
          });
          break;
        case "workspace.get": {
          const cwd = (msg.params as { cwd: string }).cwd;
          reply({ root: cwd, dirs: [cwd], trusted: true });
          break;
        }
        case "session.create": {
          const cwd = (msg.params as { cwd: string }).cwd;
          const sid = `s-created-${nextSeq++}`;
          createdLog.push({ cwd, sessionId: sid });
          reply({
            session_id: sid,
            session_epoch: `ep-${sid}`,
            cwd,
            name: "",
            status: "idle",
            loaded: true,
            created_at_ms: 2000,
            updated_at_ms: 2000,
          });
          break;
        }
        case "session.delete": {
          const sid = (msg.params as { session_id: string }).session_id;
          deletedIds.push(sid);
          reply({});
          break;
        }
        case "events.subscribe": {
          const sid = (msg.params as { session_id: string }).session_id;
          reply({ mode: "live", session_epoch: `ep-${sid}`, seq: 1 });
          break;
        }
        default:
          reply({ data: [] });
      }
    };

    const desktop: DesktopBridge = {
      ...createMockDesktopBridge(),
      homeDir: "/Users/tester",
    };

    const controller = createLiveAppController({
      desktop,
      transport,
      autoConnect: false,
    });
    await controller.connect();
    expect(controller.getState().activeSessionId).toBe("s-empty-initial");

    // 1. Switch from empty initial session to ~/projects/demo -> expands ~/, creates session, deletes empty previous session!
    const sid1 = await controller.session.switchNewSessionDirectory("  ~/projects/demo/  ");
    expect(sid1).toBe("s-created-1");
    expect(controller.getState().activeSessionId).toBe("s-created-1");
    expect(controller.getState().activeWorkspaceId).toBe("/Users/tester/projects/demo");
    expect(controller.getState().workspaces.map((w) => w.rootPath)).toContain(
      "/Users/tester/projects/demo",
    );
    expect(deletedIds).toEqual(["s-empty-initial"]);
    expect(
      controller.getState().sessions.some((s) => s.sessionId === "s-empty-initial"),
    ).toBe(false);

    // 2. Switching to the SAME directory on an empty session is a clean no-op
    const sidSame = await controller.session.switchNewSessionDirectory("/Users/tester/projects/demo");
    expect(sidSame).toBe("s-created-1");
    expect(createdLog).toHaveLength(1);
    expect(deletedIds).toEqual(["s-empty-initial"]);

    // 3. Once the session has content (non-empty), switching creates a new session WITHOUT deleting the non-empty one!
    transport.emit({
      jsonrpc: "2.0",
      method: "event",
      params: {
        session_id: "s-created-1",
        session_epoch: "ep-s-created-1",
        seq: 1,
        type: "item/completed",
        data: {
          item_id: "u-1",
          item: {
            type: "user_message",
            entry_id: "entry-u-1",
            message: { role: "user", content: [{ type: "text", text: "Hello" }] },
          },
        },
      },
    });
    expect(controller.getState().conversation?.items).toHaveLength(1);

    const sid2 = await controller.session.switchNewSessionDirectory("/Users/tester/projects/other");
    expect(sid2).toBe("s-created-2");
    expect(controller.getState().activeSessionId).toBe("s-created-2");
    expect(controller.getState().activeWorkspaceId).toBe("/Users/tester/projects/other");
    // Non-empty s-created-1 MUST NOT be deleted!
    expect(deletedIds).toEqual(["s-empty-initial"]);
    expect(
      controller.getState().sessions.some((s) => s.sessionId === "s-created-1"),
    ).toBe(true);

    controller.dispose?.();
  });

  it("parses usage.reasoning (0 vs undefined), computes historical baseline TPS, and tracks step/completed retryStatus (#302 items 1-3)", () => {
    const acc = new Map<string, ItemDeltaAccumulator>();
    const index = new Map<string, number>();

    let conv = createEmptyConversation("s-302", "/ws", "302 reducer", "ep-1");
    conv = hydrateConversationFromBaseline(
      conv,
      {
        sessionId: "s-302",
        sessionEpoch: "ep-1",
        snapshotSeq: 10,
        retained: { state: "idle" },
        entries: [
          // 1. Custom agent/request -> assistant with reasoning: 38
          { type: "custom", kind: "agent/request", created_at_ms: 100_000 },
          {
            type: "message",
            id: "asst-1",
            message: {
              role: "assistant",
              timestamp: 102_000,
              content: [{ type: "text", text: "First reply" }],
              usage: { input: 1000, output: 240, reasoning: 38, cache_read: 500 },
            },
          },
          // 2. Fallback to preceding user timestamp -> assistant with explicit reasoning: 0
          {
            type: "message",
            id: "user-2",
            message: {
              role: "user",
              timestamp: 200_000,
              content: [{ type: "text", text: "Second question" }],
            },
          },
          {
            type: "message",
            id: "asst-2",
            message: {
              role: "assistant",
              timestamp: 201_000,
              content: [
                { type: "text", text: "Calling tool" },
                { type: "tool_call", id: "tc-1", name: "read", arguments: {} },
              ],
              usage: { input: 500, output: 90, reasoning: 0 },
            },
          },
          // 3. Fallback to tool_result timestamp -> assistant with reasoning omitted (undefined)
          {
            type: "message",
            id: "tr-1",
            message: {
              role: "tool_result",
              tool_call_id: "tc-1",
              timestamp: 205_000,
              content: [{ type: "text", text: "file contents" }],
            },
          },
          {
            type: "message",
            id: "asst-3",
            message: {
              role: "assistant",
              timestamp: 207_500,
              content: [{ type: "text", text: "Done reading" }],
              usage: { input: 800, output: 250 },
            },
          },
          // 4. Stale >600s gap must NOT produce TPS, nor leak previous timestamps
          {
            type: "message",
            id: "user-4",
            message: {
              role: "user",
              timestamp: 1_000_000,
              content: [{ type: "text", text: "Slow" }],
            },
          },
          {
            type: "message",
            id: "asst-4",
            message: {
              role: "assistant",
              timestamp: 1_700_000,
              content: [{ type: "text", text: "Too old" }],
              usage: { input: 100, output: 50 },
            },
          },
        ],
        activeItems: [],
      },
      acc,
      index,
    );

    const asstItems = conv.items.filter((i) => i.kind === "assistant");
    expect(asstItems).toHaveLength(4);

    // 1. agent/request timing + reasoning: 38
    expect(asstItems[0]?.usage?.durationMs).toBe(2000);
    expect(asstItems[0]?.usage?.outputTokensPerSecond).toBeCloseTo(120, 4);
    expect(asstItems[0]?.usage?.reasoningTokens).toBe(38);

    // 2. user timestamp fallback + explicit reasoning: 0 (distinct from undefined!)
    expect(asstItems[1]?.usage?.durationMs).toBe(1000);
    expect(asstItems[1]?.usage?.outputTokensPerSecond).toBeCloseTo(90, 4);
    expect(asstItems[1]?.usage?.reasoningTokens).toBe(0);

    // 3. tool_result timestamp fallback + reasoning omitted -> undefined
    expect(asstItems[2]?.usage?.durationMs).toBe(2500);
    expect(asstItems[2]?.usage?.outputTokensPerSecond).toBeCloseTo(100, 4);
    expect(asstItems[2]?.usage?.reasoningTokens).toBeUndefined();

    // 4. >600_000ms gap -> omitted
    expect(asstItems[3]?.usage?.durationMs).toBeUndefined();
    expect(asstItems[3]?.usage?.outputTokensPerSecond).toBeUndefined();

    // Step retry status lifecycle
    conv = applyEventToConversation(
      conv,
      acc,
      {
        type: "step/completed",
        session_id: "s-302",
        session_epoch: "ep-1",
        seq: 11,
        turn_id: "t-retry",
        data: { attempt: 2, max_attempts: 5, delay_ms: 3000 },
      },
      index,
    ).conversation;
    expect(conv.retryStatus).toEqual({
      attempt: 2,
      maxAttempts: 5,
      delayMs: 3000,
    });

    // Cleared on item/delta
    conv = applyEventToConversation(
      conv,
      acc,
      {
        type: "item/delta",
        session_id: "s-302",
        session_epoch: "ep-1",
        seq: 12,
        turn_id: "t-retry",
        data: { item_id: "m-1", kind: "text", delta: "ok", offset: 0 },
      },
      index,
    ).conversation;
    expect(conv.retryStatus).toBeNull();

    // Re-set retry status and verify cleared on non-retry step/completed
    conv = applyEventToConversation(
      conv,
      acc,
      {
        type: "step/completed",
        session_id: "s-302",
        session_epoch: "ep-1",
        seq: 13,
        turn_id: "t-retry",
        data: { attempt: 1, delay_ms: 1500 },
      },
      index,
    ).conversation;
    expect(conv.retryStatus).toEqual({ attempt: 1, delayMs: 1500 });

    conv = applyEventToConversation(
      conv,
      acc,
      {
        type: "step/completed",
        session_id: "s-302",
        session_epoch: "ep-1",
        seq: 14,
        turn_id: "t-retry",
        data: { status: "ok" },
      },
      index,
    ).conversation;
    expect(conv.retryStatus).toBeNull();

    // Re-set retry status and verify cleared on turn/cancelled
    conv = applyEventToConversation(
      conv,
      acc,
      {
        type: "step/completed",
        session_id: "s-302",
        session_epoch: "ep-1",
        seq: 15,
        turn_id: "t-retry",
        data: { attempt: 3, max_attempts: 5, delay_ms: 4000 },
      },
      index,
    ).conversation;
    expect(conv.retryStatus?.attempt).toBe(3);

    conv = applyEventToConversation(
      conv,
      acc,
      {
        type: "turn/cancelled",
        session_id: "s-302",
        session_epoch: "ep-1",
        seq: 16,
        turn_id: "t-retry",
        data: {},
      },
      index,
    ).conversation;
    expect(conv.retryStatus).toBeNull();
  });

  it("syncs auto-generated session titles (without overwriting manual renames) and reuses known-empty sessions without touching unloaded ones (#302 items 4-5)", async () => {
    vi.useFakeTimers();
    try {
      const transport = new ControllableTransport();
      const createdSessions: string[] = [];
      const deletedSessions: string[] = [];
      let createCounter = 1;
      let remoteTitle = "";
      let sessionGetCalls = 0;

      transport.onSend = (msg) => {
        if (!("method" in msg) || !("id" in msg) || msg.id === undefined) return;
        const reply = (result: unknown) => {
          queueMicrotask(() => {
            transport.emit({ jsonrpc: "2.0", id: msg.id!, result });
          });
        };

        switch (msg.method) {
          case "initialize":
            reply({
              protocol_version: "3.0",
              server: { name: "mare", version: "1.0.0" },
              capabilities: {
                methods: [
                  "session.list",
                  "session.get",
                  "session.create",
                  "session.load",
                  "session.update",
                  "session.delete",
                  "events.subscribe",
                  "agent.prompt",
                  "usage.get",
                ],
              },
            });
            break;
          case "session.list":
            reply({
              data: [
                {
                  // Unloaded historical session from disk (no messageCount known!) -> MUST NOT be treated as empty!
                  session_id: "s-unloaded-disk",
                  cwd: "/ws/app",
                  name: "Old disk session",
                  status: "idle",
                  loaded: false,
                  created_at_ms: 500,
                  updated_at_ms: 500,
                },
              ],
            });
            break;
          case "session.load": {
            const sid = (msg.params as { session_id: string }).session_id;
            reply({
              session_id: sid,
              session_epoch: `ep-${sid}`,
              cwd: "/ws/app",
              name: "Old disk session",
              status: "idle",
              loaded: true,
              created_at_ms: 500,
              updated_at_ms: 500,
            });
            break;
          }
          case "session.create": {
            const cwd = (msg.params as { cwd: string }).cwd;
            const sid = `s-fresh-${createCounter++}`;
            createdSessions.push(sid);
            reply({
              session_id: sid,
              session_epoch: `ep-${sid}`,
              cwd,
              name: "",
              status: "idle",
              loaded: true,
              created_at_ms: 2000 + createCounter,
              updated_at_ms: 2000 + createCounter,
            });
            break;
          }
          case "session.get": {
            sessionGetCalls += 1;
            const sid = (msg.params as { session_id: string }).session_id;
            reply({
              session_id: sid,
              session_epoch: `ep-${sid}`,
              cwd: "/ws/app",
              name: remoteTitle,
              status: "idle",
              loaded: true,
              created_at_ms: 2001,
              updated_at_ms: 3000 + sessionGetCalls,
            });
            break;
          }
          case "session.update": {
            const p = msg.params as { session_id: string; name: string };
            reply({
              session_id: p.session_id,
              session_epoch: `ep-${p.session_id}`,
              cwd: "/ws/app",
              name: p.name,
              status: "idle",
              loaded: true,
              created_at_ms: 2001,
              updated_at_ms: 9000,
            });
            break;
          }
          case "session.delete": {
            deletedSessions.push((msg.params as { session_id: string }).session_id);
            reply({});
            break;
          }
          case "workspace.get": {
            const cwd = (msg.params as { cwd: string }).cwd;
            reply({ root: cwd, dirs: [cwd], trusted: true });
            break;
          }
          case "events.subscribe": {
            const sid = (msg.params as { session_id: string }).session_id;
            if (sid === "s-unloaded-disk") {
              reply({ mode: "baseline", session_epoch: "ep-s-unloaded-disk", seq: 1 });
              queueMicrotask(() => {
                transport.emit({
                  jsonrpc: "2.0",
                  method: "snapshot",
                  params: {
                    session_id: sid,
                    session_epoch: "ep-s-unloaded-disk",
                    seq: 1,
                    baseline_id: "bl-disk",
                    retained: { state: "idle" },
                    parts: ["entries"],
                  },
                });
              });
            } else {
              reply({ mode: "live", session_epoch: `ep-${sid}`, seq: 1 });
            }
            break;
          }
          case "baseline.read":
            reply({
              data: [
                {
                  type: "message",
                  id: "disk-msg-1",
                  message: {
                    role: "user",
                    content: [{ type: "text", text: "Existing disk history" }],
                  },
                },
              ],
            });
            break;
          case "usage.get":
            reply({
              context_tokens: 12_000,
              totals: { input: 10_000, output: 1_500, reasoning: 0, last_context: 12_000, requests: 2 },
            });
            break;
          case "agent.prompt":
            reply({});
            break;
          default:
            reply({ data: [] });
        }
      };

      const controller = createLiveAppController({
        desktop: createMockDesktopBridge(),
        transport,
        autoConnect: false,
      });
      await controller.connect();

      // Flush baseline hydration for s-unloaded-disk
      await vi.advanceTimersByTimeAsync(10);
      expect(controller.getState().conversation?.items).toHaveLength(1);
      // Verify usage.get preserved explicit reasoning: 0!
      expect(controller.getState().conversation?.usage?.reasoningTokens).toBe(0);

      // 1. Create a fresh empty session in /ws/app
      const created1 = await controller.session.createSession("/ws/app");
      expect(created1.sessionId).toBe("s-fresh-1");
      expect(createdSessions).toEqual(["s-fresh-1"]);

      // 2. Calling createSession("/ws/app") AGAIN while s-fresh-1 is still empty MUST reuse s-fresh-1!
      const reused = await controller.session.createSession("/ws/app");
      expect(reused.sessionId).toBe("s-fresh-1");
      expect(createdSessions).toEqual(["s-fresh-1"]);

      // 3. Send a prompt -> removes s-fresh-1 from createdEmptySessionIds and schedules +1200ms fallback title poll
      remoteTitle = "Fix login bug...";
      await controller.composer.sendPrompt("Fix login bug in oauth.ts");
      await vi.advanceTimersByTimeAsync(1250);
      expect(
        controller.getState().sessions.find((s) => s.sessionId === "s-fresh-1")?.name,
      ).toBe("Fix login bug...");
      expect(controller.getState().conversation?.title).toBe("Fix login bug...");

      // 4. turn/completed arrives -> immediate check still sees fallback, then +3000ms picks up LLM title & settles!
      transport.emit({
        jsonrpc: "2.0",
        method: "event",
        params: {
          session_id: "s-fresh-1",
          session_epoch: "ep-s-fresh-1",
          seq: 1,
          type: "turn/completed",
          data: { status: "completed" },
        },
      });
      await vi.advanceTimersByTimeAsync(10);
      remoteTitle = "Fix OAuth login bug";
      await vi.advanceTimersByTimeAsync(3050);
      expect(
        controller.getState().sessions.find((s) => s.sessionId === "s-fresh-1")?.name,
      ).toBe("Fix OAuth login bug");
      expect(controller.getState().conversation?.title).toBe("Fix OAuth login bug");

      const callsAfterSettled = sessionGetCalls;
      // +8000ms timer was cancelled once LLM title settled!
      await vi.advanceTimersByTimeAsync(10_000);
      expect(sessionGetCalls).toBe(callsAfterSettled);

      // 5. After sending a prompt in s-fresh-1, createSession("/ws/app") MUST create a NEW session (s-fresh-2)
      const created2 = await controller.session.createSession("/ws/app");
      expect(created2.sessionId).toBe("s-fresh-2");
      expect(createdSessions).toEqual(["s-fresh-1", "s-fresh-2"]);

      // 6. Manual rename on s-fresh-2 is NEVER overwritten by subsequent turn/completed auto-title refresh!
      await controller.session.renameSession("s-fresh-2", "My custom title");
      remoteTitle = "Auto title that must be ignored";
      transport.emit({
        jsonrpc: "2.0",
        method: "event",
        params: {
          session_id: "s-fresh-2",
          session_epoch: "ep-s-fresh-2",
          seq: 1,
          type: "turn/completed",
          data: { status: "completed" },
        },
      });
      await vi.advanceTimersByTimeAsync(10_000);
      expect(
        controller.getState().sessions.find((s) => s.sessionId === "s-fresh-2")?.name,
      ).toBe("My custom title");
      expect(deletedSessions).toEqual([]);

      controller.dispose?.();
    } finally {
      vi.useRealTimers();
    }
  });

  it("B-05: retries transient initialize errors via autoReconnect backoff and sends $/cancel_request on per-method RPC timeout", async () => {
    vi.useFakeTimers();
    try {
      const transport = new ControllableTransport();
      const sentMessages: JsonRpcMessage[] = [];
      let initAttempts = 0;

      transport.onSend = (msg) => {
        sentMessages.push(msg);
        if (!("method" in msg) || !("id" in msg) || msg.id === undefined) return;
        if (msg.method === "initialize") {
          initAttempts += 1;
          queueMicrotask(() => {
            if (initAttempts === 1) {
              // Transient server error during startup (NOT auth/fatal)
              transport.emit({
                jsonrpc: "2.0",
                id: msg.id!,
                error: { code: -32000, message: "Backend still warming up" },
              });
            } else {
              transport.emit({
                jsonrpc: "2.0",
                id: msg.id!,
                result: {
                  protocol_version: "3.0",
                  server: { name: "mare", version: "1.0.0" },
                  capabilities: { methods: ["compact.run", "status.get"] },
                },
              });
            }
          });
        }
        // Deliberately do NOT reply to `status.get` so per-method timeout triggers
      };

      const states: ConnectionState[] = [];
      const client = new MareRpcClient({
        transport,
        autoReconnect: true,
        reconnectBaseDelayMs: 50,
        reconnectMaxDelayMs: 100,
        requestTimeoutMs: 500,
        methodTimeoutsMs: { "status.get": 80 },
      });
      client.onStateChange((s) => states.push(s));

      await expect(client.connect()).rejects.toThrow(/warming up/i);
      // Transient initialize failure MUST transition to `reconnecting`, NOT strand in `disconnected`!
      expect(client.getState()).toBe("reconnecting");

      // Advance backoff timer -> second initialize succeeds and client reaches `ready`
      await vi.advanceTimersByTimeAsync(120);
      expect(initAttempts).toBe(2);
      expect(client.getState()).toBe("ready");

      // Per-method timeout rejects after 80ms AND sends `$/cancel_request` notification
      const callPromise = client.call("status.get", {});
      const rejected = expect(callPromise).rejects.toThrow(/timed out after 80ms/i);
      await vi.advanceTimersByTimeAsync(90);
      await rejected;

      const cancelNotif = sentMessages.find(
        (m) => "method" in m && m.method === "$/cancel_request",
      );
      expect(cancelNotif).toBeDefined();

      await client.disconnect();
    } finally {
      vi.useRealTimers();
    }
  });

  it("Sol P1 #1 (54分): single-flights concurrent createSession calls per cwd and re-verifies emptiness after await before deleting previous session", async () => {
    const transport = new ControllableTransport();
    const createCalls: string[] = [];
    const deleteCalls: string[] = [];
    let createSeq = 0;
    let releaseSecondCreate: (() => void) | null = null;

    transport.onSend = (msg) => {
      if (!("method" in msg) || !("id" in msg) || msg.id === undefined) return;
      const reply = (result: unknown) => {
        queueMicrotask(() => {
          transport.emit({ jsonrpc: "2.0", id: msg.id!, result });
        });
      };

      switch (msg.method) {
        case "initialize":
          reply({
            protocol_version: "3.0",
            server: { name: "mare", version: "1.0.0" },
            capabilities: {
              methods: [
                "session.list",
                "session.create",
                "session.delete",
                "events.subscribe",
                "agent.prompt",
                "workspace.get",
              ],
            },
          });
          break;
        case "session.list":
          reply({ data: [] });
          break;
        case "workspace.get": {
          const cwd = (msg.params as { cwd: string }).cwd;
          reply({ root: cwd, dirs: [cwd], trusted: true });
          break;
        }
        case "session.create": {
          const cwd = (msg.params as { cwd: string }).cwd;
          createCalls.push(cwd);
          createSeq += 1;
          const sid = `s-sf-${createSeq}`;
          const finish = () =>
            reply({
              session_id: sid,
              session_epoch: `ep-${sid}`,
              cwd,
              status: "idle",
              loaded: true,
              created_at_ms: 1000 + createSeq,
              updated_at_ms: 1000 + createSeq,
            });
          if (cwd === "/ws/second") {
            releaseSecondCreate = finish;
          } else {
            finish();
          }
          break;
        }
        case "session.delete":
          deleteCalls.push((msg.params as { session_id: string }).session_id);
          reply({ deleted: true });
          break;
        case "events.subscribe": {
          const sid = (msg.params as { session_id: string }).session_id;
          reply({ mode: "live", session_epoch: `ep-${sid}`, seq: 1 });
          break;
        }
        case "agent.prompt":
          reply({ ok: true });
          break;
        default:
          reply({ data: [] });
      }
    };

    const controller = createLiveAppController({
      desktop: createMockDesktopBridge(),
      transport,
      autoConnect: false,
    });
    await controller.connect();

    // 1. Concurrent rapid `+` clicks for the same normalized cwd coalesce to ONE session.create RPC!
    const [a, b] = await Promise.all([
      controller.session.createSession("/ws/first"),
      controller.session.createSession("/ws/first/"),
    ]);
    expect(a.sessionId).toBe("s-sf-1");
    expect(b.sessionId).toBe("s-sf-1");
    expect(createCalls.filter((c) => c === "/ws/first")).toHaveLength(1);

    // 2. While switching directory to `/ws/second`, user sends a prompt to `s-sf-1` before createSession resolves!
    const switchPromise = controller.session.switchNewSessionDirectory("/ws/second");
    await vi.waitFor(() => {
      expect(releaseSecondCreate).not.toBeNull();
    });
    await controller.composer.sendPrompt("Keep this session!");
    releaseSecondCreate!();
    const nextSid = await switchPromise;

    expect(nextSid).toBe("s-sf-2");
    // Post-await empty re-check MUST prevent deleting `s-sf-1` now that it received a prompt!
    expect(deleteCalls).toEqual([]);

    controller.dispose?.();
  });

  it("UX 3.3, 2.9, 3.1, 3.2 & Sol P1 #3: stabilizes pendingInteractions ref, caches models/commands per gen, loads before resubscribe, tracks stopping/interrupted/busy/cold-start, formats errors, and classifies network allowlist", async () => {
    const transport = new ControllableTransport();
    const rpcLog: Array<{ method: string; params: unknown }> = [];
    const busyEvents: boolean[] = [];

    const desktop = createMockDesktopBridge();
    desktop.setBusyState = (busy: boolean) => busyEvents.push(busy);

    transport.onSend = (msg) => {
      if (!("method" in msg) || !("id" in msg) || msg.id === undefined) return;
      rpcLog.push({ method: msg.method, params: msg.params });
      const reply = (result: unknown) => {
        queueMicrotask(() => {
          transport.emit({ jsonrpc: "2.0", id: msg.id!, result });
        });
      };

      switch (msg.method) {
        case "initialize":
          reply({
            protocol_version: "3.0",
            server: { name: "mare", version: "1.0.0" },
            // Auto-created untitled ephemeral session from host
            session: {
              session_id: "s-auto-blank",
              session_epoch: "ep-blank",
              cwd: "/ws/main",
            },
            capabilities: {
              methods: [
                "session.list",
                "session.load",
                "events.subscribe",
                "llm.list_models",
                "llm.get_model",
                "commands.list",
                "agent.cancel",
              ],
            },
          });
          break;
        case "session.list":
          reply({
            data: [
              {
                session_id: "s-older",
                session_epoch: "ep-older",
                cwd: "/ws/main",
                name: "Older saved",
                status: "idle",
                loaded: false,
                created_at_ms: 1000,
                updated_at_ms: 2000,
              },
              {
                session_id: "s-recent",
                session_epoch: "ep-recent",
                cwd: "/ws/main",
                name: "Recent saved",
                status: "idle",
                loaded: true,
                created_at_ms: 1500,
                updated_at_ms: 9000,
              },
            ],
          });
          break;
        case "session.load": {
          const sid = (msg.params as { session_id: string }).session_id;
          reply({
            session_id: sid,
            session_epoch: `ep-${sid}`,
            cwd: "/ws/main",
            name: sid === "s-older" ? "Older saved" : "Recent saved",
            status: "idle",
            loaded: true,
            created_at_ms: 1000,
            updated_at_ms: 9000,
          });
          break;
        }
        case "workspace.get":
          reply({ root: "/ws/main", dirs: ["/ws/main"], trusted: true });
          break;
        case "events.subscribe": {
          const sid = (msg.params as { session_id: string }).session_id;
          reply({ mode: "live", session_epoch: sid === "s-recent" ? "ep-recent" : `ep-${sid}`, seq: 1 });
          break;
        }
        case "llm.list_models":
          reply({
            data: [
              {
                ref: "anthropic/claude-sonnet-4-6",
                model_id: "claude-sonnet-4-6",
                provider: "anthropic",
                name: "Claude Sonnet 4.6",
                efforts: ["low", "medium", "high"],
                default_effort: "medium",
              },
            ],
          });
          break;
        case "commands.list":
          reply({ data: [{ name: "compact", description: "Compact context" }] });
          break;
        case "agent.cancel":
          reply({ ok: true });
          break;
        default:
          reply({ data: [] });
      }
    };

    const controller = createLiveAppController({
      desktop,
      transport,
      autoConnect: false,
    });
    await controller.connect();

    // 1. UX 2.9: Cold start selects most recent saved non-archived session (`s-recent`), NOT auto blank session
    expect(controller.getState().activeSessionId).toBe("s-recent");
    expect(controller.getState().conversation?.isLoading).toBe(false);
    expect(controller.getState().connectionGeneration).toBe(1);

    // 2. UX 3.3: pendingInteractions keeps exact same array reference across streaming deltas
    const interactionsBefore = controller.getState().pendingInteractions;
    transport.emit({
      jsonrpc: "2.0",
      method: "event",
      params: {
        session_id: "s-recent",
        session_epoch: "ep-recent",
        seq: 1,
        type: "turn/started",
        turn_id: "t-1",
        data: { turn_id: "t-1" },
      },
    });
    expect(busyEvents).toEqual([true]);

    transport.emit({
      jsonrpc: "2.0",
      method: "event",
      params: {
        session_id: "s-recent",
        session_epoch: "ep-recent",
        seq: 2,
        type: "item/delta",
        turn_id: "t-1",
        data: { item_id: "m-1", kind: "text", offset: 0, delta: "Hello" },
      },
    });
    const interactionsAfterDelta = controller.getState().pendingInteractions;
    expect(Object.is(interactionsBefore, interactionsAfterDelta)).toBe(true);

    // 3. UX 3.2: stopping state & interruptedByUser on cancelled turn + busy state reset to false
    await controller.composer.cancel();
    expect(controller.getState().conversation?.stopping).toBe(true);

    transport.emit({
      jsonrpc: "2.0",
      method: "event",
      params: {
        session_id: "s-recent",
        session_epoch: "ep-recent",
        seq: 3,
        type: "turn/completed",
        turn_id: "t-1",
        data: { status: "cancelled" },
      },
    });
    expect(controller.getState().conversation?.stopping).toBe(false);
    expect(controller.getState().conversation?.interruptedByUser).toBe(true);
    expect(controller.getState().conversation?.failedTurn).toBe(false);
    expect(busyEvents).toEqual([true, false]);

    // 4. UX 3.3: Switching to `s-older` within same connection generation reuses cached `llm.list_models` and `commands.list`!
    const listModelsBefore = rpcLog.filter((r) => r.method === "llm.list_models").length;
    const listCommandsBefore = rpcLog.filter((r) => r.method === "commands.list").length;
    expect(listModelsBefore).toBe(1);
    expect(listCommandsBefore).toBe(1);

    await controller.session.selectSession("s-older");
    expect(rpcLog.filter((r) => r.method === "llm.list_models").length).toBe(1);
    expect(rpcLog.filter((r) => r.method === "commands.list").length).toBe(1);
    expect(controller.getState().conversation?.models).toHaveLength(1);
    expect(controller.getState().conversation?.slashCommands).toHaveLength(1);

    // 5. UX 3.1: Format user errors & Sol P1 #3 (27分) network allowlist 3-state classification
    expect(
      formatUserError(
        new Error("Error invoking remote method 'mare:rpc:send': Error: RPC session.delete failed [busy]: Session already running"),
      ),
    ).toMatch(/currently busy/i);
    expect(
      formatUserError(new Error("RPC session.rename failed (-32000): Name too long")),
    ).toBe("Name too long");
    expect(() => emitToast({ tone: "info", message: "safe in node" })).not.toThrow();

    expect(classifyNetworkPermission(false)).toEqual({ mode: "off" });
    expect(classifyNetworkPermission(undefined)).toEqual({ mode: "off" });
    expect(classifyNetworkPermission(true)).toEqual({ mode: "open" });
    expect(classifyNetworkPermission({ allow: ["api.github.com"] })).toEqual({
      mode: "custom",
      allowlist: { allow: ["api.github.com"] },
    });

    controller.dispose?.();
  });
});

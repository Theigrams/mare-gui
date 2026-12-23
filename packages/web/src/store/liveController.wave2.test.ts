import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  ChangesSource,
  ConnectionState,
  DesktopBridge,
  JsonRpcMessage,
  RpcTransport,
  Unsubscribe,
  WorkspaceChangesSnapshot,
} from "@mare-gui/contracts";
import {
  ACTIVE_SESSION_STORAGE_KEY,
  createLiveAppController,
} from "./index.js";
import { createFixtureController } from "../fixtures/index.js";

class MockRpcTransport implements RpcTransport {
  private state: ConnectionState = "disconnected";
  private messageHandlers = new Set<(m: JsonRpcMessage) => void>();
  private stateHandlers = new Set<(s: ConnectionState) => void>();
  onSend?: (message: JsonRpcMessage) => void;

  getState(): ConnectionState {
    return this.state;
  }

  async connect(): Promise<void> {
    this.setState("ready");
  }

  async disconnect(): Promise<void> {
    this.setState("disconnected");
  }

  async send(message: JsonRpcMessage): Promise<void> {
    this.onSend?.(message);
  }

  onMessage(handler: (message: JsonRpcMessage) => void): Unsubscribe {
    this.messageHandlers.add(handler);
    return () => this.messageHandlers.delete(handler);
  }

  onStateChange(handler: (state: ConnectionState) => void): Unsubscribe {
    this.stateHandlers.add(handler);
    return () => this.stateHandlers.delete(handler);
  }

  emit(message: JsonRpcMessage): void {
    for (const h of this.messageHandlers) h(message);
  }

  private setState(next: ConnectionState): void {
    this.state = next;
    for (const h of this.stateHandlers) h(next);
  }
}

function createMockDesktop(): DesktopBridge {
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

function installSyntheticWindow() {
  const storage = new Map<string, string>();
  const local = new Map<string, string>();
  const dispatchedToasts: Array<unknown> = [];
  const listeners = new Map<string, Set<(ev: Event) => void>>();
  const prevWindow = (globalThis as { window?: unknown }).window;

  (globalThis as { window?: unknown }).window = {
    sessionStorage: {
      getItem: (k: string) => storage.get(k) ?? null,
      setItem: (k: string, v: string) => {
        storage.set(k, v);
      },
      removeItem: (k: string) => {
        storage.delete(k);
      },
      clear: () => storage.clear(),
    },
    localStorage: {
      getItem: (k: string) => local.get(k) ?? null,
      setItem: (k: string, v: string) => {
        local.set(k, v);
      },
      removeItem: (k: string) => {
        local.delete(k);
      },
      clear: () => local.clear(),
    },
    dispatchEvent: (ev: CustomEvent) => {
      if (ev.type === "mare:toast") {
        dispatchedToasts.push(ev.detail);
      }
      const set = listeners.get(ev.type);
      if (set) {
        for (const fn of set) fn(ev);
      }
      return true;
    },
    addEventListener: (type: string, fn: (ev: Event) => void) => {
      let set = listeners.get(type);
      if (!set) {
        set = new Set();
        listeners.set(type, set);
      }
      set.add(fn);
    },
    removeEventListener: (type: string, fn: (ev: Event) => void) => {
      listeners.get(type)?.delete(fn);
    },
  };

  return {
    storage,
    local,
    dispatchedToasts,
    restore: () => {
      if (prevWindow === undefined) {
        delete (globalThis as { window?: unknown }).window;
      } else {
        (globalThis as { window?: unknown }).window = prevWindow;
      }
    },
  };
}

describe("LiveAppController Round 2+3 Wave (B-1, B-2, B-3, C-1, F-1)", () => {
  let env: ReturnType<typeof installSyntheticWindow>;

  beforeEach(() => {
    env = installSyntheticWindow();
  });

  afterEach(() => {
    env.restore();
    vi.useRealTimers();
  });

  it("B-1: persists activeSessionId to sessionStorage and restores it across Cmd+R reload", async () => {
    const makeTransport = () => {
      const t = new MockRpcTransport();
      t.onSend = (msg) => {
        if (!("method" in msg) || !("id" in msg) || msg.id === undefined) return;
        const reply = (result: unknown) =>
          queueMicrotask(() =>
            t.emit({ jsonrpc: "2.0", id: msg.id!, result }),
          );
        switch (msg.method) {
          case "initialize":
            reply({
              protocol_version: "3.0",
              server: { name: "mare", version: "1.0.0" },
              session: {
                session_id: "s-first",
                session_epoch: "ep-1",
                cwd: "/ws/app",
                name: "First session",
              },
              capabilities: { methods: ["session.list", "events.subscribe"] },
            });
            break;
          case "session.list":
            reply({
              data: [
                {
                  session_id: "s-first",
                  session_epoch: "ep-1",
                  cwd: "/ws/app",
                  name: "First session",
                  status: "idle",
                  loaded: true,
                  created_at_ms: 1000,
                  updated_at_ms: 5000,
                },
                {
                  session_id: "s-second",
                  session_epoch: "ep-2",
                  cwd: "/ws/app",
                  name: "Second session",
                  status: "idle",
                  loaded: true,
                  created_at_ms: 2000,
                  updated_at_ms: 4000,
                },
              ],
            });
            break;
          case "workspace.get":
            reply({ root: "/ws/app", dirs: ["/ws/app"], trusted: true });
            break;
          case "events.subscribe": {
            const sid = (msg.params as { session_id: string }).session_id;
            reply({
              mode: "live",
              session_epoch: sid === "s-first" ? "ep-1" : "ep-2",
              seq: 1,
            });
            break;
          }
          default:
            reply({ data: [] });
        }
      };
      return t;
    };

    const ctrl1 = createLiveAppController({
      desktop: createMockDesktop(),
      transport: makeTransport(),
      autoConnect: false,
    });
    await ctrl1.connect();
    expect(ctrl1.getState().activeSessionId).toBe("s-first");
    expect(env.storage.get(ACTIVE_SESSION_STORAGE_KEY)).toBe("s-first");

    // User switches to s-second -> persisted to sessionStorage
    await ctrl1.session.selectSession("s-second");
    expect(env.storage.get(ACTIVE_SESSION_STORAGE_KEY)).toBe("s-second");
    ctrl1.dispose?.();

    // Simulate Cmd+R reload (fresh controller reading same sessionStorage)
    const ctrl2 = createLiveAppController({
      desktop: createMockDesktop(),
      transport: makeTransport(),
      autoConnect: false,
    });
    await ctrl2.connect();
    expect(ctrl2.getState().activeSessionId).toBe("s-second");
    ctrl2.dispose?.();
  });

  it("B-2 + C-1: marks unsent new session ephemeral, keeps at most one ephemeral session, clears ephemeral on prompt, and treats -32004 on delete as idempotent success without toast", async () => {
    const t = new MockRpcTransport();
    let seq = 0;
    const deleted: string[] = [];

    t.onSend = (msg) => {
      if (!("method" in msg) || !("id" in msg) || msg.id === undefined) return;
      const reply = (result: unknown) =>
        queueMicrotask(() => t.emit({ jsonrpc: "2.0", id: msg.id!, result }));
      const fail = (code: number, message: string) =>
        queueMicrotask(() =>
          t.emit({ jsonrpc: "2.0", id: msg.id!, error: { code, message } }),
        );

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
          seq += 1;
          const cwd = (msg.params as { cwd: string }).cwd;
          reply({
            session_id: `s-eph-${seq}`,
            session_epoch: `ep-${seq}`,
            cwd,
            status: "idle",
            loaded: true,
            created_at_ms: 1000 + seq,
            updated_at_ms: 1000 + seq,
          });
          break;
        }
        case "session.delete": {
          const sid = (msg.params as { session_id: string }).session_id;
          deleted.push(sid);
          // Mare returns -32004 when deleting an unsaved ephemeral session
          fail(-32004, `no session matches ${sid}`);
          break;
        }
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

    const ctrl = createLiveAppController({
      desktop: createMockDesktop(),
      transport: t,
      autoConnect: false,
    });
    await ctrl.connect();

    // Create new empty session -> marked ephemeral: true
    const s1 = await ctrl.session.createSession("/ws/a");
    expect(s1.sessionId).toBe("s-eph-1");
    expect(
      ctrl.getState().sessions.find((s) => s.sessionId === "s-eph-1")?.ephemeral,
    ).toBe(true);

    // Switch directory via switchNewSessionDirectory -> creates s-eph-2 and deletes s-eph-1
    // Even though server returns -32004 "no session matches", it succeeds idempotently with 0 toasts!
    const nextId = await ctrl.session.switchNewSessionDirectory("/ws/b");
    expect(nextId).toBe("s-eph-2");
    expect(deleted).toEqual(["s-eph-1"]);
    expect(ctrl.getState().sessions.map((s) => s.sessionId)).toEqual(["s-eph-2"]);
    expect(ctrl.getState().sessions[0]?.ephemeral).toBe(true);
    expect(env.dispatchedToasts).toHaveLength(0);

    // Sending first prompt clears ephemeral immediately!
    await ctrl.composer.sendPrompt("Build a feature");
    expect(
      ctrl.getState().sessions.find((s) => s.sessionId === "s-eph-2")?.ephemeral,
    ).toBe(false);

    ctrl.dispose?.();
  });

  it("B-3: prioritizes explicit launchCwd on cold boot over older sessions in unrelated workspaces", async () => {
    const t = new MockRpcTransport();
    const createdCwds: string[] = [];

    t.onSend = (msg) => {
      if (!("method" in msg) || !("id" in msg) || msg.id === undefined) return;
      const reply = (result: unknown) =>
        queueMicrotask(() => t.emit({ jsonrpc: "2.0", id: msg.id!, result }));
      switch (msg.method) {
        case "initialize":
          reply({
            protocol_version: "3.0",
            server: { name: "mare", version: "1.0.0" },
            capabilities: {
              methods: ["session.list", "session.create", "events.subscribe"],
            },
          });
          break;
        case "session.list":
          reply({
            data: [
              {
                session_id: "s-unrelated",
                session_epoch: "ep-old",
                cwd: "/ws/old-project",
                name: "Unrelated project",
                status: "idle",
                loaded: true,
                created_at_ms: 1000,
                updated_at_ms: 9999,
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
          createdCwds.push(cwd);
          reply({
            session_id: "s-launch-new",
            session_epoch: "ep-launch",
            cwd,
            status: "idle",
            loaded: true,
            created_at_ms: 10000,
            updated_at_ms: 10000,
          });
          break;
        }
        case "events.subscribe":
          reply({ mode: "live", session_epoch: "ep-launch", seq: 1 });
          break;
        default:
          reply({ data: [] });
      }
    };

    const ctrl = createLiveAppController({
      desktop: createMockDesktop(),
      transport: t,
      launchCwd: "/ws/target-launch",
      autoConnect: false,
    });
    await ctrl.connect();

    expect(createdCwds).toEqual(["/ws/target-launch"]);
    expect(ctrl.getState().activeSessionId).toBe("s-launch-new");
    expect(ctrl.getState().activeWorkspaceId).toBe("/ws/target-launch");
    expect(
      ctrl.getState().sessions.find((s) => s.sessionId === "s-launch-new")
        ?.ephemeral,
    ).toBe(true);
    ctrl.dispose?.();
  });

  it("F-1: polls stepped auto-title sync at +1500ms / +5000ms / +12000ms after first turn and cancels once LLM title arrives", async () => {
    vi.useFakeTimers();
    const t = new MockRpcTransport();
    let remoteTitle: string | null = "Refactor the authentication middleware...";
    let getCalls = 0;

    t.onSend = (msg) => {
      if (!("method" in msg) || !("id" in msg) || msg.id === undefined) return;
      const reply = (result: unknown) =>
        queueMicrotask(() => t.emit({ jsonrpc: "2.0", id: msg.id!, result }));
      switch (msg.method) {
        case "initialize":
          reply({
            protocol_version: "3.0",
            server: { name: "mare", version: "1.0.0" },
            capabilities: {
              methods: [
                "session.list",
                "session.create",
                "session.get",
                "events.subscribe",
                "agent.prompt",
              ],
            },
          });
          break;
        case "session.list":
          reply({ data: [] });
          break;
        case "workspace.get":
          reply({ root: "/ws/app", dirs: ["/ws/app"], trusted: true });
          break;
        case "session.create":
          reply({
            session_id: "s-title-1",
            session_epoch: "ep-t1",
            cwd: "/ws/app",
            status: "idle",
            loaded: true,
            created_at_ms: 1000,
            updated_at_ms: 1000,
          });
          break;
        case "events.subscribe":
          reply({ mode: "live", session_epoch: "ep-t1", seq: 1 });
          break;
        case "agent.prompt":
          reply({ ok: true });
          break;
        case "session.get":
          getCalls += 1;
          reply({
            session_id: "s-title-1",
            session_epoch: "ep-t1",
            cwd: "/ws/app",
            name: remoteTitle,
            status: "idle",
            loaded: true,
            created_at_ms: 1000,
            updated_at_ms: 2000,
          });
          break;
        default:
          reply({ data: [] });
      }
    };

    const ctrl = createLiveAppController({
      desktop: createMockDesktop(),
      transport: t,
      autoConnect: false,
    });
    await ctrl.connect();
    await ctrl.session.createSession("/ws/app");
    await ctrl.composer.sendPrompt(
      "Refactor the authentication middleware to rotate refresh tokens",
    );

    // Complete first turn while title is still raw prompt prefix fallback
    t.emit({
      jsonrpc: "2.0",
      method: "event",
      params: {
        session_id: "s-title-1",
        session_epoch: "ep-t1",
        seq: 1,
        type: "turn/completed",
        data: { status: "completed" },
      },
    });
    await vi.advanceTimersByTimeAsync(10);
    expect(ctrl.getState().conversation?.title).toBe(
      "Refactor the authentication middleware...",
    );

    // At +1500ms check, still fallback prefix -> does NOT settle yet
    await vi.advanceTimersByTimeAsync(1550);
    const callsAfter1500 = getCalls;
    expect(callsAfter1500).toBeGreaterThanOrEqual(2);

    // Before +5000ms check, Mare's async LLM title plugin writes final short title
    remoteTitle = "Auth middleware token rotation";
    await vi.advanceTimersByTimeAsync(3550);
    expect(ctrl.getState().conversation?.title).toBe(
      "Auth middleware token rotation",
    );

    // Remaining +12000ms timer MUST be cancelled immediately after settling
    const settledCalls = getCalls;
    await vi.advanceTimersByTimeAsync(15_000);
    expect(getCalls).toBe(settledCalls);

    ctrl.dispose?.();
  });

  it("C-1 verifier regression: marks untitled cold-boot init.session ephemeral even when already returned by session.list, and mirrors ephemeral lifecycle in createFixtureController", async () => {
    const t = new MockRpcTransport();
    t.onSend = (msg) => {
      if (!("method" in msg) || !("id" in msg) || msg.id === undefined) return;
      const reply = (result: unknown) =>
        queueMicrotask(() => t.emit({ jsonrpc: "2.0", id: msg.id!, result }));
      switch (msg.method) {
        case "initialize":
          reply({
            protocol_version: "3.0",
            server: { name: "mare", version: "1.0.0" },
            session: {
              session_id: "s-cold-blank",
              session_epoch: "ep-cold",
              cwd: "/ws/fresh",
              name: null,
            },
            capabilities: {
              methods: ["session.list", "events.subscribe", "agent.prompt"],
            },
          });
          break;
        case "session.list":
          // Real Mare 1.0.0 already includes `init.session` in `session.list` with `name: null`!
          reply({
            data: [
              {
                session_id: "s-cold-blank",
                session_epoch: "ep-cold",
                cwd: "/ws/fresh",
                name: null,
                status: "idle",
                loaded: true,
                created_at_ms: 1000,
                updated_at_ms: 1000,
              },
            ],
          });
          break;
        case "workspace.get":
          reply({ root: "/ws/fresh", dirs: ["/ws/fresh"], trusted: true });
          break;
        case "events.subscribe":
          reply({ mode: "live", session_epoch: "ep-cold", seq: 1 });
          break;
        case "agent.prompt":
          reply({ ok: true });
          break;
        default:
          reply({ data: [] });
      }
    };

    const ctrl = createLiveAppController({
      desktop: createMockDesktop(),
      transport: t,
      autoConnect: false,
    });
    await ctrl.connect();

    // 1. Live cold boot marks untitled `init.session` already in `session.list` as ephemeral: true
    expect(ctrl.getState().activeSessionId).toBe("s-cold-blank");
    expect(
      ctrl.getState().sessions.find((s) => s.sessionId === "s-cold-blank")
        ?.ephemeral,
    ).toBe(true);

    // Sending a prompt clears ephemeral to false
    await ctrl.composer.sendPrompt("Hello world");
    expect(
      ctrl.getState().sessions.find((s) => s.sessionId === "s-cold-blank")
        ?.ephemeral,
    ).toBe(false);
    ctrl.dispose?.();

    // 2. Fixture controller mirrors ephemeral createSession + reuse + clear on sendPrompt
    const fixture = createFixtureController(createMockDesktop());
    const initialCount = fixture.getState().sessions.length;
    const eph1 = await fixture.session.createSession("/ws/alpha");
    expect(eph1.ephemeral).toBe(true);
    expect(fixture.getState().activeSessionId).toBe(eph1.sessionId);
    expect(fixture.getState().sessions.length).toBe(initialCount + 1);

    // Second createSession reuses existing ephemeral session instead of adding another row!
    const eph2 = await fixture.session.createSession("/ws/beta");
    expect(eph2.sessionId).toBe(eph1.sessionId);
    expect(eph2.cwd).toBe("/ws/beta");
    expect(eph2.ephemeral).toBe(true);
    expect(fixture.getState().sessions.length).toBe(initialCount + 1);

    // sendPrompt clears ephemeral: false so it becomes a real visible session
    await fixture.composer.sendPrompt("Test fixture prompt");
    expect(
      fixture.getState().sessions.find((s) => s.sessionId === eph1.sessionId)
        ?.ephemeral,
    ).toBe(false);
    fixture.dispose?.();
  });

  it("Sol #3/#4/#6: prevents parallel createSession from deleting active/drafted sessions, enforces Mare fs read-deny policy on listDir & searchFiles, handles -32000 unknown_session idempotently, and guards stale auto-title responses", async () => {
    const t = new MockRpcTransport();
    const deleted: string[] = [];
    let releaseCreateA: (() => void) | null = null;
    let releaseStaleTitleGet: (() => void) | null = null;
    let titleGetCount = 0;

    const desktop = createMockDesktop();
    desktop.fs = {
      listDir: async (dir) => [
        {
          name: "allowed.ts",
          path: `${dir}/allowed.ts`,
          isFile: true,
          isDirectory: false,
          isSymlink: true,
        },
        {
          name: ".env.secret",
          path: `${dir}/.env.secret`,
          isFile: true,
          isDirectory: false,
          isSymlink: false,
        },
      ],
      readFile: async () => ({
        content: "SECRET=123",
        base64: "",
        isBinary: false,
        size: 10,
      }),
      searchFiles: async () => [
        { path: "allowed.ts", line: 1, text: "export const ok = 1;" },
        { path: ".env.secret", line: 1, text: "SECRET=leaked" },
      ],
    };

    t.onSend = (msg) => {
      if (!("method" in msg) || !("id" in msg) || msg.id === undefined) return;
      const reply = (result: unknown) =>
        queueMicrotask(() => t.emit({ jsonrpc: "2.0", id: msg.id!, result }));
      const fail = (code: number, message: string, data?: unknown) =>
        queueMicrotask(() =>
          t.emit({
            jsonrpc: "2.0",
            id: msg.id!,
            error: { code, message, ...(data !== undefined ? { data } : {}) },
          }),
        );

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
                "session.get",
                "events.subscribe",
                "fs.list",
                "fs.read",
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
          const finish = (sid: string) =>
            reply({
              session_id: sid,
              session_epoch: `ep-${sid}`,
              cwd,
              status: "idle",
              loaded: true,
              created_at_ms: Date.now(),
              updated_at_ms: Date.now(),
            });
          if (cwd === "/ws/a") {
            releaseCreateA = () => finish("s-a");
          } else if (cwd === "/ws/b") {
            finish("s-b");
          } else {
            finish("s-c");
          }
          break;
        }
        case "session.delete": {
          const sid = (msg.params as { session_id: string }).session_id;
          deleted.push(sid);
          // Real Mare 1.0.0 structured error `{ code: -32000, data: { code: "unknown_session" } }`
          fail(-32000, "Unknown session", { code: "unknown_session" });
          break;
        }
        case "events.subscribe": {
          const sid = (msg.params as { session_id: string }).session_id;
          reply({ mode: "live", session_epoch: `ep-${sid}`, seq: 1 });
          break;
        }
        case "session.get": {
          titleGetCount += 1;
          const sid = (msg.params as { session_id: string }).session_id;
          if (titleGetCount === 1) {
            // Delayed stale response from an older request generation
            releaseStaleTitleGet = () =>
              reply({
                session_id: sid,
                session_epoch: `ep-${sid}`,
                cwd: "/ws/b",
                name: "Stale title that must be ignored",
                status: "idle",
                loaded: true,
                created_at_ms: 1000,
                updated_at_ms: 1500,
              });
          } else {
            reply({
              session_id: sid,
              session_epoch: `ep-${sid}`,
              cwd: "/ws/b",
              name: "Fresh final title",
              status: "idle",
              loaded: true,
              created_at_ms: 1000,
              updated_at_ms: 2500,
            });
          }
          break;
        }
        case "fs.list":
          // Mare policy hides `.env.secret`, only permitting `allowed.ts`
          reply({
            data: [
              { file_name: "allowed.ts", is_file: true, is_directory: false },
            ],
          });
          break;
        case "fs.read": {
          const p = (msg.params as { path: string }).path;
          if (p.endsWith(".env.secret")) {
            fail(-32000, "Permission denied by session read policy", {
              code: "permission_denied",
            });
          } else {
            reply({ data_base64: btoa("e") });
          }
          break;
        }
        default:
          reply({ data: [] });
      }
    };

    const ctrl = createLiveAppController({
      desktop,
      transport: t,
      autoConnect: false,
    });
    await ctrl.connect();

    // 1. Sol #3: Parallel cross-workspace createSession — `/ws/a` finishes LATE while `/ws/b` is active!
    const pA = ctrl.session.createSession("/ws/a");
    await vi.waitFor(() => expect(releaseCreateA).not.toBeNull());
    const sB = await ctrl.session.createSession("/ws/b");
    expect(ctrl.getState().activeSessionId).toBe(sB.sessionId);

    // Now `/ws/a` resolves late with a stale `selectionVersion`: MUST NOT delete active `s-b`!
    releaseCreateA!();
    await pA;
    expect(ctrl.getState().activeSessionId).toBe("s-b");
    expect(deleted).not.toContain("s-b");

    // Also protect an ephemeral session that has an unsent draft in localStorage!
    env.local.set(
      "mare-gui.drafts.v1",
      JSON.stringify({ "s-b": { text: "Important unsent draft", updatedAtMs: 1 } }),
    );
    await ctrl.session.createSession("/ws/c");
    expect(deleted).not.toContain("s-b");

    // 2. Sol #6: Structured `-32000` + `data.code = "unknown_session"` succeeds idempotently with 0 toasts!
    await expect(ctrl.session.deleteSession!("s-a")).resolves.toBeUndefined();
    expect(env.dispatchedToasts).toHaveLength(0);
    expect(ctrl.getState().sessions.some((s) => s.sessionId === "s-a")).toBe(false);

    // 3. Sol #4: `controller.fs.listDir` enforces Mare policy (never leaks `.env.secret`) while enriching `isSymlink`,
    // and `searchFiles` filters out `.env.secret` denied by Mare RPC `fs.read`!
    const listed = await ctrl.fs!.listDir("/ws/b");
    expect(listed).toEqual([
      {
        name: "allowed.ts",
        path: "/ws/b/allowed.ts",
        isFile: true,
        isDirectory: false,
        isSymlink: true,
      },
    ]);
    const matches = await ctrl.fs!.searchFiles!("/ws/b", "SECRET");
    expect(matches).toEqual([
      { path: "allowed.ts", line: 1, text: "export const ok = 1;" },
    ]);

    // 4. Sol #6: Stale out-of-order `session.get` response cannot overwrite newer auto-title!
    await ctrl.session.selectSession("s-b");
    t.emit({
      jsonrpc: "2.0",
      method: "event",
      params: {
        session_id: "s-b",
        session_epoch: "ep-s-b",
        seq: 1,
        type: "turn/completed",
        data: { status: "completed" },
      },
    });
    await vi.waitFor(() => expect(releaseStaleTitleGet).not.toBeNull());
    // Trigger a newer title poll that resolves immediately with "Fresh final title"
    t.emit({
      jsonrpc: "2.0",
      method: "event",
      params: {
        session_id: "s-b",
        session_epoch: "ep-s-b",
        seq: 2,
        type: "turn/completed",
        data: { status: "completed" },
      },
    });
    await vi.waitFor(() => {
      expect(ctrl.getState().conversation?.title).toBe("Fresh final title");
    });
    // Now release the earlier stale `session.get` -> MUST be ignored!
    releaseStaleTitleGet!();
    await new Promise((r) => setTimeout(r, 15));
    expect(ctrl.getState().conversation?.title).toBe("Fresh final title");

    ctrl.dispose?.();
  });
});

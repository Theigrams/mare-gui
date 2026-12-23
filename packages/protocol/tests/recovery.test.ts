import { describe, expect, it, vi } from "vitest";
import type {
  BaselineReadParams,
  BaselineSnapshot,
  ConnectionState,
  EventsSubscribeParams,
  JsonRpcMessage,
  JsonRpcRequest,
  MareEventEnvelope,
  RpcTransport,
  Unsubscribe,
} from "@mare-gui/contracts";
import { MareRpcClient } from "../src/client.js";
import {
  SessionStreamRecovery,
  type BaselineHydrationPayload,
} from "../src/recovery.js";

class MockTransport implements RpcTransport {
  private state: ConnectionState = "disconnected";
  private messageHandlers = new Set<(m: JsonRpcMessage) => void>();
  private stateHandlers = new Set<(s: ConnectionState) => void>();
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
  emit(message: JsonRpcMessage): void {
    for (const h of this.messageHandlers) h(message);
  }
  private setState(s: ConnectionState): void {
    this.state = s;
    for (const h of this.stateHandlers) h(s);
  }
}

async function createConnectedClient(
  onRequest: (req: JsonRpcRequest, transport: MockTransport) => void,
) {
  const transport = new MockTransport();
  transport.onSend = (msg) => {
    if ("method" in msg && "id" in msg && msg.id !== undefined) {
      if (msg.method === "initialize") {
        queueMicrotask(() => {
          transport.emit({
            jsonrpc: "2.0",
            id: msg.id,
            result: {
              protocol_version: "3.0",
              server: { name: "mare", version: "1.0.0" },
              capabilities: {
                methods: ["events.subscribe", "baseline.read"],
                callbacks: { approvals: true, ui: true, elicitation: false },
              },
            },
          });
        });
        return;
      }
      onRequest(msg, transport);
    }
  };
  const client = new MareRpcClient({ transport, autoReconnect: false });
  await client.connect();
  return { client, transport };
}

describe("SessionStreamRecovery (live | replay | baseline)", () => {
  it("buffers live events during baseline.read paging, applies baseline atomically, and drains seq > snapshot_seq", async () => {
    let resolvePage2!: () => void;
    const page2Gate = new Promise<void>((r) => {
      resolvePage2 = r;
    });

    const { client, transport } = await createConnectedClient((req, t) => {
      if (req.method === "events.subscribe") {
        queueMicrotask(() => {
          t.emit({
            jsonrpc: "2.0",
            id: req.id,
            result: { mode: "baseline", session_epoch: "ep-1", seq: 10 },
          });
          t.emit({
            jsonrpc: "2.0",
            method: "snapshot",
            params: {
              session_id: "s1",
              session_epoch: "ep-1",
              seq: 10,
              baseline_id: "bl-1",
              retained: { state: "running" },
              parts: ["entries", "active_items"],
            } satisfies BaselineSnapshot,
          });
        });
      } else if (req.method === "baseline.read") {
        const p = req.params as BaselineReadParams;
        if (p.part === "entries" && !p.cursor) {
          queueMicrotask(() => {
            t.emit({
              jsonrpc: "2.0",
              id: req.id,
              result: { data: [{ id: "e1" }], next_cursor: "c2" },
            });
          });
        } else if (p.part === "entries" && p.cursor === "c2") {
          void page2Gate.then(() => {
            t.emit({
              jsonrpc: "2.0",
              id: req.id,
              result: { data: [{ id: "e2" }], next_cursor: null },
            });
          });
        } else if (p.part === "active_items") {
          queueMicrotask(() => {
            t.emit({
              jsonrpc: "2.0",
              id: req.id,
              result: {
                data: [{ item_id: "a1", content: [{ kind: "text", text: "hi", offset: 2 }] }],
              },
            });
          });
        }
      }
    });

    const order: string[] = [];
    let hydrated: BaselineHydrationPayload | null = null;
    const appliedEvents: MareEventEnvelope[] = [];

    const recovery = new SessionStreamRecovery({
      client,
      onBaselineReady(payload) {
        hydrated = payload;
        order.push(`baseline@${payload.seq}`);
      },
      onEvent(ev) {
        appliedEvents.push(ev);
        order.push(`event@${ev.seq}`);
      },
    });

    await recovery.subscribe("s1");

    // While page 2 of baseline.read is blocked, live events arrive (including a duplicate seq=10 and newer seq=11,12)
    transport.emit({
      jsonrpc: "2.0",
      method: "event",
      params: {
        session_id: "s1",
        session_epoch: "ep-1",
        seq: 10,
        type: "item/delta",
        data: { duplicate: true },
      },
    });
    transport.emit({
      jsonrpc: "2.0",
      method: "event",
      params: {
        session_id: "s1",
        session_epoch: "ep-1",
        seq: 12,
        type: "item/delta",
        data: { seq: 12 },
      },
    });
    transport.emit({
      jsonrpc: "2.0",
      method: "event",
      params: {
        session_id: "s1",
        session_epoch: "ep-1",
        seq: 11,
        type: "item/delta",
        data: { seq: 11 },
      },
    });

    // Nothing should be applied before baseline finishes paging
    expect(hydrated).toBeNull();
    expect(appliedEvents).toHaveLength(0);
    expect(recovery.getSessionState("s1")?.phase).toBe("hydrating_baseline");

    // Unblock page 2
    resolvePage2();
    await vi.waitFor(() => {
      expect(recovery.getSessionState("s1")?.phase).toBe("live");
    });

    expect(hydrated).not.toBeNull();
    expect(hydrated!.entries).toEqual([{ id: "e1" }, { id: "e2" }]);
    expect(hydrated!.activeItems).toHaveLength(1);
    // Baseline applied first, then buffered events with seq > 10 sorted in order (seq 10 skipped!)
    expect(order).toEqual(["baseline@10", "event@11", "event@12"]);
    expect(recovery.getSessionState("s1")?.lastSeq).toBe(12);
  });

  it("handles lagged -> snapshot recovery and baseline.stale automatic re-subscribe", async () => {
    let subscribeCalls = 0;
    const subscribeParamsHistory: EventsSubscribeParams[] = [];

    const { client, transport } = await createConnectedClient((req, t) => {
      if (req.method === "events.subscribe") {
        subscribeCalls += 1;
        subscribeParamsHistory.push((req.params ?? {}) as EventsSubscribeParams);
        const callNum = subscribeCalls;
        queueMicrotask(() => {
          if (callNum === 1) {
            t.emit({
              jsonrpc: "2.0",
              id: req.id,
              result: { mode: "live", session_epoch: "ep-1", seq: 5 },
            });
          } else {
            // Re-subscribe after baseline.stale returns a fresh baseline
            t.emit({
              jsonrpc: "2.0",
              id: req.id,
              result: { mode: "baseline", session_epoch: "ep-1", seq: 50 },
            });
            t.emit({
              jsonrpc: "2.0",
              method: "snapshot",
              params: {
                session_id: "s1",
                session_epoch: "ep-1",
                seq: 50,
                baseline_id: "bl-fresh",
                retained: { state: "idle" },
                parts: ["entries"],
              },
            });
          }
        });
      } else if (req.method === "baseline.read") {
        const p = req.params as BaselineReadParams;
        queueMicrotask(() => {
          if (p.baseline_id === "bl-stale") {
            t.emit({
              jsonrpc: "2.0",
              id: req.id,
              error: {
                code: -32000,
                message: "baseline expired",
                data: { code: "baseline.stale" },
              },
            });
          } else {
            t.emit({
              jsonrpc: "2.0",
              id: req.id,
              result: { data: [{ id: "fresh-entry" }] },
            });
          }
        });
      }
    });

    const baselines: BaselineHydrationPayload[] = [];
    const laggedSeen: number[] = [];

    const recovery = new SessionStreamRecovery({
      client,
      onBaselineReady: (b) => baselines.push(b),
      onEvent: () => {},
      onLagged: (l) => laggedSeen.push(l.to_seq),
    });

    // Initial subscribe -> live at next_seq = 5 (last delivered tail = 4)
    await recovery.subscribe("s1");
    expect(recovery.getSessionState("s1")?.lastMode).toBe("live");
    expect(recovery.getSessionState("s1")?.lastSeq).toBe(4);

    // Server emits lagged -> snapshot with stale baseline_id
    transport.emit({
      jsonrpc: "2.0",
      method: "lagged",
      params: { session_id: "s1", session_epoch: "ep-1", from_seq: 6, to_seq: 40 },
    });
    transport.emit({
      jsonrpc: "2.0",
      method: "snapshot",
      params: {
        session_id: "s1",
        session_epoch: "ep-1",
        seq: 40,
        baseline_id: "bl-stale",
        retained: {},
        parts: ["entries"],
      },
    });

    await vi.waitFor(() => {
      expect(baselines).toHaveLength(1);
    });

    expect(laggedSeen).toEqual([40]);
    expect(subscribeCalls).toBe(2);
    // Second subscribe omitted last_seq to request a clean baseline
    expect(subscribeParamsHistory[1]?.last_seq).toBeUndefined();
    expect(baselines[0]?.seq).toBe(50);
    expect(baselines[0]?.entries).toEqual([{ id: "fresh-entry" }]);
    expect(recovery.getSessionState("s1")?.lastSeq).toBe(50);
  });

  it("supports replay mode on reconnect using saved (session_epoch, last_seq)", async () => {
    const seenParams: EventsSubscribeParams[] = [];

    const { client, transport } = await createConnectedClient((req, t) => {
      if (req.method === "events.subscribe") {
        const p = (req.params ?? {}) as EventsSubscribeParams;
        seenParams.push(p);
        queueMicrotask(() => {
          if (!p.last_seq) {
            t.emit({
              jsonrpc: "2.0",
              id: req.id,
              result: { mode: "live", session_epoch: "ep-9", seq: 2 },
            });
          } else {
            t.emit({
              jsonrpc: "2.0",
              id: req.id,
              result: { mode: "replay", session_epoch: "ep-9", seq: 4 },
            });
            t.emit({
              jsonrpc: "2.0",
              method: "event",
              params: {
                session_id: "s1",
                session_epoch: "ep-9",
                seq: 3,
                type: "status/changed",
                data: { state: "working" },
              },
            });
            t.emit({
              jsonrpc: "2.0",
              method: "event",
              params: {
                session_id: "s1",
                session_epoch: "ep-9",
                seq: 4,
                type: "status/changed",
                data: { state: "idle" },
              },
            });
          }
        });
      }
    });

    const seqs: number[] = [];
    const recovery = new SessionStreamRecovery({
      client,
      onBaselineReady: () => {},
      onEvent: (ev) => {
        seqs.push(ev.seq);
      },
    });

    await recovery.subscribe("s1");
    expect(recovery.getSessionState("s1")?.lastSeq).toBe(1);

    // Re-subscribe passes saved session_epoch + last_seq -> replay mode delivers 3 & 4
    await recovery.resubscribeAll();
    expect(seenParams[1]).toEqual({
      session_id: "s1",
      session_epoch: "ep-9",
      last_seq: 1,
    });
    expect(recovery.getSessionState("s1")?.lastMode).toBe("replay");
    expect(seqs).toEqual([3, 4]);
    expect(recovery.getSessionState("s1")?.lastSeq).toBe(4);
  });

  it("treats live events.subscribe seq as next_seq (tail + 1) so next_seq = 2 delivers BOTH seq = 2 and seq = 3", async () => {
    const { client, transport } = await createConnectedClient((req, t) => {
      if (req.method === "events.subscribe") {
        queueMicrotask(() => {
          t.emit({
            jsonrpc: "2.0",
            id: req.id,
            result: { mode: "live", session_epoch: "ep-live", seq: 2 },
          });
        });
      }
    });

    const delivered: number[] = [];
    const recovery = new SessionStreamRecovery({
      client,
      onBaselineReady: () => {},
      onEvent: (ev) => {
        delivered.push(ev.seq);
      },
    });

    await recovery.subscribe("s-live");
    expect(recovery.getSessionState("s-live")?.lastSeq).toBe(1);

    // First live event arrives at seq === next_seq (2), followed by seq = 3
    transport.emit({
      jsonrpc: "2.0",
      method: "event",
      params: {
        session_id: "s-live",
        session_epoch: "ep-live",
        seq: 2,
        type: "turn/started",
        data: { turn_id: "t1" },
      },
    });
    transport.emit({
      jsonrpc: "2.0",
      method: "event",
      params: {
        session_id: "s-live",
        session_epoch: "ep-live",
        seq: 3,
        type: "turn/completed",
        data: { turn_id: "t1", status: "completed" },
      },
    });

    expect(delivered).toEqual([2, 3]);
    expect(recovery.getSessionState("s-live")?.lastSeq).toBe(3);
  });

  it("exits hydrating_baseline cleanly to error state on non-stale baseline.read failure and allows retry", async () => {
    let readAttempts = 0;

    const { client, transport } = await createConnectedClient((req, t) => {
      if (req.method === "events.subscribe") {
        queueMicrotask(() => {
          t.emit({
            jsonrpc: "2.0",
            id: req.id,
            result: { mode: "baseline", session_epoch: "ep-err", seq: 10 },
          });
          t.emit({
            jsonrpc: "2.0",
            method: "snapshot",
            params: {
              session_id: "s-err",
              session_epoch: "ep-err",
              seq: 10,
              baseline_id: `bl-${readAttempts + 1}`,
              retained: {},
              parts: ["entries"],
            },
          });
        });
      } else if (req.method === "baseline.read") {
        readAttempts += 1;
        const attempt = readAttempts;
        queueMicrotask(() => {
          if (attempt === 1) {
            t.emit({
              jsonrpc: "2.0",
              id: req.id,
              error: {
                code: -32000,
                message: "item too large",
                data: { code: "baseline.item_too_large" },
              },
            });
          } else {
            t.emit({
              jsonrpc: "2.0",
              id: req.id,
              result: { data: [{ id: "recovered" }] },
            });
          }
        });
      }
    });

    const errors: unknown[] = [];
    const baselines: BaselineHydrationPayload[] = [];
    const recovery = new SessionStreamRecovery({
      client,
      onBaselineReady: (b) => baselines.push(b),
      onEvent: () => {},
      onError: (_sid, err) => errors.push(err),
    });

    await recovery.subscribe("s-err");
    // Buffer an event before the read error arrives
    transport.emit({
      jsonrpc: "2.0",
      method: "event",
      params: {
        session_id: "s-err",
        session_epoch: "ep-err",
        seq: 11,
        type: "status/changed",
        data: { state: "idle" },
      },
    });

    await vi.waitFor(() => {
      expect(recovery.getSessionState("s-err")?.phase).toBe("error");
    });
    expect(errors).toHaveLength(1);
    expect(recovery.getSessionState("s-err")?.bufferedCount).toBe(0);

    // Retry subscribe recovers cleanly to live
    await recovery.subscribe("s-err", { forceBaseline: true });
    await vi.waitFor(() => {
      expect(recovery.getSessionState("s-err")?.phase).toBe("live");
    });
    expect(baselines).toHaveLength(1);
    expect(baselines[0]?.entries).toEqual([{ id: "recovered" }]);
  });

  it("discards stale concurrent subscribe completions and re-subscribes on bufferedEvents overflow", async () => {
    let resolveFirstSub!: () => void;
    const firstSubGate = new Promise<void>((r) => {
      resolveFirstSub = r;
    });
    let subCount = 0;

    const { client, transport } = await createConnectedClient((req, t) => {
      if (req.method === "events.subscribe") {
        subCount += 1;
        const call = subCount;
        if (call === 1) {
          void firstSubGate.then(() => {
            t.emit({
              jsonrpc: "2.0",
              id: req.id,
              result: { mode: "live", session_epoch: "ep-old", seq: 1 },
            });
          });
        } else if (call === 2) {
          queueMicrotask(() => {
            t.emit({
              jsonrpc: "2.0",
              id: req.id,
              result: { mode: "baseline", session_epoch: "ep-new", seq: 5 },
            });
            t.emit({
              jsonrpc: "2.0",
              method: "snapshot",
              params: {
                session_id: "s-race",
                session_epoch: "ep-new",
                seq: 5,
                baseline_id: "bl-slow",
                retained: {},
                parts: ["entries"],
              },
            });
          });
        } else {
          // 3rd subscribe triggered by buffer overflow
          queueMicrotask(() => {
            t.emit({
              jsonrpc: "2.0",
              id: req.id,
              result: { mode: "live", session_epoch: "ep-overflow", seq: 20 },
            });
          });
        }
      } else if (req.method === "baseline.read") {
        // Intentionally never resolve bl-slow so buffer overflows
      }
    });

    const recovery = new SessionStreamRecovery({
      client,
      maxBufferedEvents: 3,
      onBaselineReady: () => {},
      onEvent: () => {},
    });

    const p1 = recovery.subscribe("s-race");
    const p2 = recovery.subscribe("s-race", { forceBaseline: true });
    await p2;

    // Now resolve the stale first subscribe; it must NOT clobber the uncommitted ep-new hydration or commit ep-old!
    resolveFirstSub();
    await p1;
    expect(recovery.getSessionState("s-race")?.sessionEpoch).toBeNull();
    expect(recovery.getSessionState("s-race")?.pendingEpoch).toBe("ep-new");
    expect(recovery.getSessionState("s-race")?.phase).toBe("hydrating_baseline");

    // Push 4 events to exceed maxBufferedEvents=3 -> triggers clean re-subscribe (call 3)
    for (let s = 6; s <= 9; s++) {
      transport.emit({
        jsonrpc: "2.0",
        method: "event",
        params: {
          session_id: "s-race",
          session_epoch: "ep-new",
          seq: s,
          type: "item/delta",
          data: {},
        },
      });
    }

    await vi.waitFor(() => {
      expect(recovery.getSessionState("s-race")?.sessionEpoch).toBe("ep-overflow");
    });
    expect(recovery.getSessionState("s-race")?.phase).toBe("live");
    expect(recovery.getSessionState("s-race")?.lastSeq).toBe(19);
  });

  it("does not corrupt committed (epoch, lastSeq) on cross-epoch baseline failure and requests a full baseline on retry", async () => {
    const subscribeParamsLog: EventsSubscribeParams[] = [];
    let readCall = 0;

    const { client, transport } = await createConnectedClient((req, t) => {
      if (req.method === "events.subscribe") {
        const p = (req.params ?? {}) as EventsSubscribeParams;
        subscribeParamsLog.push(p);
        const callNum = subscribeParamsLog.length;
        queueMicrotask(() => {
          if (callNum === 1) {
            // Committed on old epoch up to seq 15 (next_seq = 16)
            t.emit({
              jsonrpc: "2.0",
              id: req.id,
              result: { mode: "live", session_epoch: "ep-old", seq: 16 },
            });
          } else if (callNum === 2) {
            // Retry after cross-epoch baseline failure succeeds with clean full baseline
            t.emit({
              jsonrpc: "2.0",
              id: req.id,
              result: { mode: "baseline", session_epoch: "ep-new", seq: 2 },
            });
            t.emit({
              jsonrpc: "2.0",
              method: "snapshot",
              params: {
                session_id: "s-cross",
                session_epoch: "ep-new",
                seq: 2,
                baseline_id: "bl-good",
                retained: {},
                parts: ["entries"],
              },
            });
          }
        });
      } else if (req.method === "baseline.read") {
        readCall += 1;
        const p = req.params as BaselineReadParams;
        queueMicrotask(() => {
          if (p.baseline_id === "bl-fail-new-epoch") {
            t.emit({
              jsonrpc: "2.0",
              id: req.id,
              error: {
                code: -32000,
                message: "oversized item",
                data: { code: "baseline.item_too_large" },
              },
            });
          } else {
            t.emit({
              jsonrpc: "2.0",
              id: req.id,
              result: { data: [{ id: "e-new-epoch" }] },
            });
          }
        });
      }
    });

    const baselines: BaselineHydrationPayload[] = [];
    const errors: unknown[] = [];
    const recovery = new SessionStreamRecovery({
      client,
      onBaselineReady: (b) => baselines.push(b),
      onEvent: () => {},
      onError: (_sid, err) => errors.push(err),
    });

    // 1. Committed cursor is (ep-old, 15)
    await recovery.subscribe("s-cross");
    expect(recovery.getSessionState("s-cross")?.sessionEpoch).toBe("ep-old");
    expect(recovery.getSessionState("s-cross")?.lastSeq).toBe(15);

    // 2. Server rotates to ep-new and sends snapshot whose baseline.read fails
    transport.emit({
      jsonrpc: "2.0",
      method: "snapshot",
      params: {
        session_id: "s-cross",
        session_epoch: "ep-new",
        seq: 3,
        baseline_id: "bl-fail-new-epoch",
        retained: {},
        parts: ["entries"],
      },
    });

    await vi.waitFor(() => {
      expect(recovery.getSessionState("s-cross")?.phase).toBe("error");
    });
    expect(errors).toHaveLength(1);
    // Committed epoch MUST NOT have been corrupted to "ep-new" before commit!
    expect(recovery.getSessionState("s-cross")?.sessionEpoch).toBe("ep-old");

    // 3. Subsequent retry subscribe MUST request a FULL baseline (NEVER `{ session_epoch: "ep-new", last_seq: 15 }`!)
    await recovery.subscribe("s-cross");
    expect(subscribeParamsLog[1]).toEqual({ session_id: "s-cross" });
    expect(subscribeParamsLog[1]?.session_epoch).toBeUndefined();
    expect(subscribeParamsLog[1]?.last_seq).toBeUndefined();

    await vi.waitFor(() => {
      expect(recovery.getSessionState("s-cross")?.phase).toBe("live");
    });
    expect(readCall).toBe(2);
    expect(baselines).toHaveLength(1);
    expect(recovery.getSessionState("s-cross")?.sessionEpoch).toBe("ep-new");
    expect(recovery.getSessionState("s-cross")?.lastSeq).toBe(2);
  });

  it("B-04: never resurrects forgotten sessions on late snapshot, guards mid-flight eviction in resubscribeAll, and enforces cursor-cycle / page / byte caps", async () => {
    const callOrder: string[] = [];
    let readMode: "cycle" | "pages" | "bytes" = "cycle";
    let pageCounter = 0;

    const { client, transport } = await createConnectedClient((msg, t) => {
      callOrder.push(`${msg.method}:${JSON.stringify(msg.params)}`);
      queueMicrotask(() => {
        if (msg.method === "events.subscribe") {
          const p = msg.params as { session_id: string };
          const isLive =
            p.session_id === "s-keep" || p.session_id === "s-evict-mid";
          t.emit({
            jsonrpc: "2.0",
            id: msg.id,
            result: {
              mode: isLive ? "live" : "baseline",
              session_epoch: "ep-1",
              seq: 1,
            },
          });
          if (!isLive) {
            t.emit({
              jsonrpc: "2.0",
              method: "snapshot",
              params: {
                session_id: p.session_id,
                session_epoch: "ep-1",
                seq: 5,
                baseline_id: `bl-${p.session_id}`,
                retained: {},
                parts: ["entries"],
              },
            });
          }
        } else if (msg.method === "baseline.read") {
          if (readMode === "cycle") {
            t.emit({
              jsonrpc: "2.0",
              id: msg.id,
              result: { data: [{ id: "e1" }], next_cursor: "loop-cursor" },
            });
          } else if (readMode === "pages") {
            pageCounter += 1;
            t.emit({
              jsonrpc: "2.0",
              id: msg.id,
              result: {
                data: [{ id: `p-${pageCounter}` }],
                next_cursor: `cur-${pageCounter}`,
              },
            });
          } else {
            t.emit({
              jsonrpc: "2.0",
              id: msg.id,
              result: {
                data: [{ payload: "x".repeat(500) }],
                next_cursor: null,
              },
            });
          }
        } else if (msg.method === "session.load") {
          t.emit({
            jsonrpc: "2.0",
            id: msg.id,
            result: {
              session_id: (msg.params as { session_id: string }).session_id,
              loaded: true,
            },
          });
        }
      });
    });

    const baselines: BaselineHydrationPayload[] = [];
    const errors: Array<{ sid: string; err: unknown }> = [];
    const beforeCalls: string[] = [];

    const recovery = new SessionStreamRecovery({
      client,
      maxBaselinePages: 3,
      maxBaselineBytes: 200,
      beforeResubscribe: async (sid) => {
        beforeCalls.push(sid);
        if (sid === "s-evict-mid") {
          recovery.forgetSession(sid);
          return;
        }
        await client.call("session.load", { session_id: sid, subscribe: false });
      },
      onBaselineReady: (b) => baselines.push(b),
      onEvent: () => {},
      onError: (sid, err) => errors.push({ sid, err }),
    });

    // 1. Late snapshot for an unsubscribed / forgotten session MUST be ignored (no resurrection!)
    transport.emit({
      jsonrpc: "2.0",
      method: "snapshot",
      params: {
        session_id: "s-forgotten",
        session_epoch: "ep-old",
        seq: 10,
        baseline_id: "bl-ghost",
        retained: {},
        parts: ["entries"],
      },
    });
    await new Promise((r) => setTimeout(r, 15));
    expect(recovery.getSessionState("s-forgotten")).toBeNull();
    expect(baselines).toHaveLength(0);

    // 2. resubscribeAll calls beforeResubscribe (`session.load`) before `events.subscribe` and skips evicted sessions
    await recovery.subscribe("s-keep");
    await recovery.subscribe("s-evict-mid");
    callOrder.length = 0;
    beforeCalls.length = 0;

    await recovery.resubscribeAll();
    expect(beforeCalls).toEqual(["s-keep", "s-evict-mid"]);
    expect(recovery.getSessionState("s-evict-mid")).toBeNull();
    const loadIdx = callOrder.findIndex((c) => c.startsWith("session.load:"));
    const subKeepIdx = callOrder.findIndex(
      (c) => c.startsWith("events.subscribe:") && c.includes("s-keep"),
    );
    expect(loadIdx).toBeGreaterThanOrEqual(0);
    expect(subKeepIdx).toBeGreaterThan(loadIdx);
    expect(callOrder.some((c) => c.includes("s-evict-mid"))).toBe(false);

    // 3. Cursor cycle detection
    readMode = "cycle";
    await recovery.subscribe("s-cycle");
    await vi.waitFor(() => {
      expect(recovery.getSessionState("s-cycle")?.phase).toBe("error");
    });
    expect(recovery.getSessionState("s-cycle")?.lastError).toMatch(/cursor cycle/i);

    // 4. Max pages cap
    readMode = "pages";
    pageCounter = 0;
    await recovery.subscribe("s-pages");
    await vi.waitFor(() => {
      expect(recovery.getSessionState("s-pages")?.phase).toBe("error");
    });
    expect(recovery.getSessionState("s-pages")?.lastError).toMatch(/maximum page limit/i);

    // 5. Max bytes cap
    readMode = "bytes";
    await recovery.subscribe("s-bytes");
    await vi.waitFor(() => {
      expect(recovery.getSessionState("s-bytes")?.phase).toBe("error");
    });
    expect(recovery.getSessionState("s-bytes")?.lastError).toMatch(/maximum size limit/i);

    expect(errors.length).toBeGreaterThanOrEqual(3);
  });
});

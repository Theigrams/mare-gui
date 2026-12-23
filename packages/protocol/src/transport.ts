import type {
  ConnectionState,
  DesktopBridge,
  JsonRpcMessage,
  RpcTransport,
  Unsubscribe,
} from "@mare-gui/contracts";

export interface WebSocketTransportOptions {
  /** WebSocket endpoint URL (e.g., `ws://127.0.0.1:3090/rpc`). Defaults to same-origin `/rpc` in browser. */
  url?: string;
  /** Optional HTTP upgrade headers (used in Node via `ws`, e.g. `Authorization: Bearer <token>`). */
  headers?: Record<string, string>;
  /** Optional custom WebSocket factory (useful for tests or custom environments). */
  webSocketFactory?: (
    url: string,
    headers?: Record<string, string>,
  ) => Promise<WebSocketLike> | WebSocketLike;
}

export interface TransportDisconnectInfo {
  code?: number;
  reason?: string;
  httpStatus?: number;
  tokenRotated?: boolean;
  wasManual?: boolean;
}

export interface ExtendedRpcTransport extends RpcTransport {
  onDisconnect?(handler: (info: TransportDisconnectInfo) => void): Unsubscribe;
}

export interface WebSocketLike {
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener?(type: string, listener: (event: unknown) => void): void;
  removeEventListener?(type: string, listener: (event: unknown) => void): void;
  on?(event: string, listener: (...args: unknown[]) => void): void;
  off?(event: string, listener: (...args: unknown[]) => void): void;
  removeListener?(event: string, listener: (...args: unknown[]) => void): void;
}

const WS_OPEN = 1;

export function resolveDefaultWebSocketUrl(): string {
  const g = globalThis as {
    location?: { protocol?: string; host?: string };
  };
  if (g.location && typeof g.location.host === "string" && g.location.host.length > 0) {
    const protocol = g.location.protocol === "https:" ? "wss:" : "ws:";
    return `${protocol}//${g.location.host}/rpc`;
  }
  return "ws://127.0.0.1:3090/rpc";
}

function classifyHttpStatus(status: number): ConnectionState | null {
  if (status === 401 || status === 403) return "auth_error";
  if (status === 429) return "rate_limited";
  return null;
}

function classifyCloseCode(code?: number): {
  state: ConnectionState;
  tokenRotated: boolean;
} {
  if (code === 4001) {
    return { state: "auth_error", tokenRotated: true };
  }
  if (code === 4401 || code === 4403) {
    return { state: "auth_error", tokenRotated: false };
  }
  if (code === 4429) {
    return { state: "rate_limited", tokenRotated: false };
  }
  return { state: "disconnected", tokenRotated: false };
}

function parseIncomingFrame(raw: unknown): JsonRpcMessage | null {
  let text: string;
  if (typeof raw === "string") {
    text = raw;
  } else if (raw instanceof ArrayBuffer) {
    text = new TextDecoder("utf-8").decode(raw);
  } else if (ArrayBuffer.isView(raw)) {
    text = new TextDecoder("utf-8").decode(
      new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength),
    );
  } else if (raw && typeof raw === "object" && "toString" in raw) {
    text = String(raw);
  } else {
    return null;
  }

  try {
    const parsed = JSON.parse(text) as unknown;
    if (
      parsed &&
      typeof parsed === "object" &&
      (parsed as Record<string, unknown>).jsonrpc === "2.0"
    ) {
      return parsed as JsonRpcMessage;
    }
  } catch {
    // Ignore malformed JSON frames
  }
  return null;
}

async function createPlatformWebSocket(
  url: string,
  headers?: Record<string, string>,
): Promise<WebSocketLike> {
  // In Node (or whenever custom HTTP headers like Authorization are needed), prefer `ws`.
  const isBrowser =
    typeof (globalThis as { window?: unknown }).window !== "undefined";
  const isNode =
    typeof process !== "undefined" &&
    typeof process.versions === "object" &&
    typeof process.versions.node === "string" &&
    !isBrowser;

  if (isNode || (headers && Object.keys(headers).length > 0)) {
    const wsMod = await import("ws");
    const WsCtor = wsMod.default ?? (wsMod as unknown as { WebSocket: typeof wsMod.default }).WebSocket;
    return new WsCtor(url, headers ? { headers } : undefined) as unknown as WebSocketLike;
  }

  if (typeof globalThis.WebSocket === "function") {
    return new globalThis.WebSocket(url) as unknown as WebSocketLike;
  }

  const wsMod = await import("ws");
  const WsCtor = wsMod.default;
  return new WsCtor(url, headers ? { headers } : undefined) as unknown as WebSocketLike;
}

function safeCloseSocket(ws: WebSocketLike, reason: string): void {
  try {
    if (typeof ws.on === "function") {
      ws.on("error", () => {});
    }
    ws.close(1000, reason);
  } catch {
    // Ignore close errors on partially-opened sockets
  }
}

/**
 * WebSocket transport for mare 1.0.0 JSON-RPC 2.0 / RPC 3.0.
 * Works in browsers (same-origin `/rpc`) and Node (`ws` with optional Bearer header).
 */
export class WebSocketRpcTransport implements ExtendedRpcTransport {
  private readonly url: string;
  private readonly headers?: Record<string, string>;
  private readonly webSocketFactory?: WebSocketTransportOptions["webSocketFactory"];
  private socket: WebSocketLike | null = null;
  private state: ConnectionState = "disconnected";
  private manualDisconnect = false;
  private lastUpgradeHttpStatus: number | undefined;
  private connectAttemptId = 0;
  private cancelPendingConnect: ((err: Error) => void) | null = null;
  private readonly messageListeners = new Set<(message: JsonRpcMessage) => void>();
  private readonly stateListeners = new Set<(state: ConnectionState) => void>();
  private readonly disconnectListeners = new Set<(info: TransportDisconnectInfo) => void>();

  constructor(options: WebSocketTransportOptions = {}) {
    this.url = options.url ?? resolveDefaultWebSocketUrl();
    this.headers = options.headers;
    this.webSocketFactory = options.webSocketFactory;
  }

  getState(): ConnectionState {
    return this.state;
  }

  onMessage(handler: (message: JsonRpcMessage) => void): Unsubscribe {
    this.messageListeners.add(handler);
    return () => this.messageListeners.delete(handler);
  }

  onStateChange(handler: (state: ConnectionState) => void): Unsubscribe {
    this.stateListeners.add(handler);
    return () => this.stateListeners.delete(handler);
  }

  onDisconnect(handler: (info: TransportDisconnectInfo) => void): Unsubscribe {
    this.disconnectListeners.add(handler);
    return () => this.disconnectListeners.delete(handler);
  }

  async connect(): Promise<void> {
    if (this.socket && this.socket.readyState === WS_OPEN) {
      return;
    }

    const prevCancel = this.cancelPendingConnect;
    this.cancelPendingConnect = null;
    if (prevCancel) {
      prevCancel(new Error("WebSocket connect superseded by a new connect() call"));
    }

    const attemptId = ++this.connectAttemptId;
    this.manualDisconnect = false;
    this.lastUpgradeHttpStatus = undefined;
    this.setState("connecting");

    const factoryPromise = Promise.resolve(
      this.webSocketFactory
        ? this.webSocketFactory(this.url, this.headers)
        : createPlatformWebSocket(this.url, this.headers),
    );

    // Ensure a late-resolving factory socket is ALWAYS closed if this attempt was cancelled/disconnected.
    void factoryPromise.then(
      (ws) => {
        if (this.connectAttemptId !== attemptId || this.manualDisconnect) {
          safeCloseSocket(ws, "cancelled connect attempt");
        }
      },
      () => {},
    );

    const ws = await new Promise<WebSocketLike>((resolve, reject) => {
      let settled = false;
      const abortFactory = (err: Error) => {
        if (settled) return;
        settled = true;
        if (this.cancelPendingConnect === abortFactory) {
          this.cancelPendingConnect = null;
        }
        reject(err);
      };
      this.cancelPendingConnect = abortFactory;

      factoryPromise.then(
        (created) => {
          if (settled) return;
          settled = true;
          if (this.cancelPendingConnect === abortFactory) {
            this.cancelPendingConnect = null;
          }
          if (this.connectAttemptId !== attemptId || this.manualDisconnect) {
            safeCloseSocket(created, "cancelled connect attempt");
            reject(new Error("WebSocket connect cancelled before socket opened"));
            return;
          }
          resolve(created);
        },
        (err) => {
          if (settled) return;
          settled = true;
          if (this.cancelPendingConnect === abortFactory) {
            this.cancelPendingConnect = null;
          }
          reject(err);
        },
      );
    });

    if (this.connectAttemptId !== attemptId || this.manualDisconnect) {
      safeCloseSocket(ws, "cancelled connect attempt");
      throw new Error("WebSocket connect cancelled before socket opened");
    }

    this.socket = ws;

    await new Promise<void>((resolve, reject) => {
      let settled = false;

      const isCurrentAttempt = () =>
        this.connectAttemptId === attemptId && this.socket === ws;

      const finishResolve = () => {
        if (settled) return;
        settled = true;
        if (this.cancelPendingConnect === abortOpen) {
          this.cancelPendingConnect = null;
        }
        resolve();
      };

      const finishReject = (err: Error) => {
        if (settled) return;
        settled = true;
        if (this.cancelPendingConnect === abortOpen) {
          this.cancelPendingConnect = null;
        }
        reject(err);
      };

      const abortOpen = (err: Error) => {
        if (this.socket === ws) {
          this.socket = null;
        }
        safeCloseSocket(ws, "connect aborted");
        finishReject(err);
      };
      this.cancelPendingConnect = abortOpen;

      const handleOpen = () => {
        if (!isCurrentAttempt() || this.manualDisconnect) {
          safeCloseSocket(ws, "stale open");
          finishReject(new Error("WebSocket connect cancelled before open"));
          return;
        }
        // Transport is connected; client still runs `initialize` before `ready`.
        finishResolve();
      };

      const handleMessage = (raw: unknown) => {
        if (!isCurrentAttempt()) return;
        const msg = parseIncomingFrame(raw);
        if (!msg) return;
        for (const listener of this.messageListeners) {
          listener(msg);
        }
      };

      const handleUnexpectedResponse = (_req: unknown, res: unknown) => {
        if (!isCurrentAttempt()) return;
        const status =
          res && typeof res === "object" && typeof (res as { statusCode?: unknown }).statusCode === "number"
            ? ((res as { statusCode: number }).statusCode)
            : undefined;
        this.lastUpgradeHttpStatus = status;
        if (status !== undefined) {
          const classified = classifyHttpStatus(status);
          if (classified) {
            this.setState(classified);
          }
          const err = new Error(`WebSocket upgrade failed with HTTP ${status}`);
          (err as Error & { httpStatus?: number }).httpStatus = status;
          this.socket = null;
          this.emitDisconnect({
            httpStatus: status,
            reason: err.message,
            wasManual: false,
          });
          finishReject(err);
        }
      };

      const handleError = (err: unknown) => {
        if (!isCurrentAttempt()) return;
        const message =
          err instanceof Error
            ? err.message
            : typeof err === "object" && err && "message" in err
              ? String((err as { message: unknown }).message)
              : "WebSocket transport error";

        // Detect HTTP 401/403/429 in `ws` error strings if unexpected-response did not fire
        const statusMatch = /Unexpected server response:\s*(\d{3})/.exec(message);
        if (statusMatch) {
          const parsedStatus = Number(statusMatch[1]);
          this.lastUpgradeHttpStatus = parsedStatus;
          const classified = classifyHttpStatus(parsedStatus);
          if (classified) {
            this.setState(classified);
          }
        }

        if (!settled) {
          const wrapped = err instanceof Error ? err : new Error(message);
          if (this.lastUpgradeHttpStatus !== undefined) {
            (wrapped as Error & { httpStatus?: number }).httpStatus =
              this.lastUpgradeHttpStatus;
          }
          finishReject(wrapped);
        }
      };

      const handleClose = (code?: number, reason?: string) => {
        if (this.connectAttemptId !== attemptId) {
          if (!settled) {
            finishReject(new Error("WebSocket closed after connect superseded"));
          }
          return;
        }
        const isCurrent = this.socket === ws;
        if (isCurrent) {
          this.socket = null;
        }
        const wasManual = this.manualDisconnect;
        let nextState: ConnectionState = "disconnected";
        let tokenRotated = false;

        if (!wasManual) {
          if (this.lastUpgradeHttpStatus !== undefined) {
            nextState = classifyHttpStatus(this.lastUpgradeHttpStatus) ?? "disconnected";
          } else {
            const classified = classifyCloseCode(code);
            nextState = classified.state;
            tokenRotated = classified.tokenRotated;
          }
        }

        this.setState(nextState);
        this.emitDisconnect({
          code,
          reason,
          httpStatus: this.lastUpgradeHttpStatus,
          tokenRotated,
          wasManual,
        });

        if (!settled) {
          const err = new Error(
            tokenRotated
              ? "WebSocket closed with 4001 (host token rotated)"
              : `WebSocket closed before ready (code=${code ?? "unknown"}${reason ? `, reason=${reason}` : ""})`,
          );
          (err as Error & { closeCode?: number; httpStatus?: number }).closeCode = code;
          (err as Error & { closeCode?: number; httpStatus?: number }).httpStatus =
            this.lastUpgradeHttpStatus;
          finishReject(err);
        }
      };

      // Attach listeners supporting both Node `ws` EventEmitter API and DOM EventTarget API.
      if (typeof ws.on === "function") {
        ws.on("open", handleOpen);
        ws.on("message", (data: unknown) => handleMessage(data));
        ws.on("unexpected-response", handleUnexpectedResponse);
        ws.on("error", handleError);
        ws.on("close", (code: unknown, reason: unknown) => {
          const codeNum = typeof code === "number" ? code : undefined;
          const reasonStr =
            typeof reason === "string"
              ? reason
              : reason instanceof Uint8Array || Buffer.isBuffer(reason)
                ? new TextDecoder("utf-8").decode(reason)
                : undefined;
          handleClose(codeNum, reasonStr);
        });
      } else if (typeof ws.addEventListener === "function") {
        ws.addEventListener("open", handleOpen);
        ws.addEventListener("message", (evt: unknown) => {
          const data = (evt as { data?: unknown })?.data;
          handleMessage(data);
        });
        ws.addEventListener("error", (evt: unknown) => handleError(evt));
        ws.addEventListener("close", (evt: unknown) => {
          const closeEvt = evt as { code?: number; reason?: string };
          handleClose(closeEvt?.code, closeEvt?.reason);
        });
      } else {
        finishReject(new Error("Unsupported WebSocket implementation"));
      }
    });
  }

  async disconnect(): Promise<void> {
    this.connectAttemptId += 1;
    this.manualDisconnect = true;
    const cancel = this.cancelPendingConnect;
    this.cancelPendingConnect = null;
    if (cancel) {
      cancel(new Error("WebSocket transport disconnected while connecting"));
    }
    const ws = this.socket;
    this.socket = null;
    if (ws) {
      safeCloseSocket(ws, "client disconnect");
    }
    this.setState("disconnected");
  }

  async send(message: JsonRpcMessage): Promise<void> {
    if (!this.socket || this.socket.readyState !== WS_OPEN) {
      throw new Error("WebSocket transport is not connected");
    }
    this.socket.send(JSON.stringify(message));
  }

  private setState(next: ConnectionState): void {
    if (this.state === next) return;
    this.state = next;
    for (const listener of this.stateListeners) {
      listener(next);
    }
  }

  private emitDisconnect(info: TransportDisconnectInfo): void {
    for (const listener of this.disconnectListeners) {
      listener(info);
    }
  }
}

export interface DesktopBridgeTransportOptions {
  /** Maximum time in milliseconds to wait for Electron Main's RPC socket to become `ready` (default 30000). */
  connectTimeoutMs?: number;
}

/**
 * Electron renderer IPC bridge transport adapter.
 * Relays JSON-RPC frames over `DesktopBridge.rpcInvoke` / `onRpcMessage`
 * while Electron Main holds the authenticated WebSocket to `mare`.
 */
export class DesktopBridgeRpcTransport implements ExtendedRpcTransport {
  private readonly bridge: DesktopBridge;
  private readonly connectTimeoutMs: number;
  private state: ConnectionState = "disconnected";
  private connected = false;
  private connectAttemptId = 0;
  private unsubMessage: Unsubscribe | null = null;
  private unsubState: Unsubscribe | null = null;
  private cancelPendingConnect: ((err: Error) => void) | null = null;
  private readonly messageListeners = new Set<(message: JsonRpcMessage) => void>();
  private readonly stateListeners = new Set<(state: ConnectionState) => void>();
  private readonly disconnectListeners = new Set<(info: TransportDisconnectInfo) => void>();

  constructor(
    bridge: DesktopBridge,
    options: DesktopBridgeTransportOptions = {},
  ) {
    this.bridge = bridge;
    this.connectTimeoutMs = options.connectTimeoutMs ?? 30_000;
  }

  getState(): ConnectionState {
    return this.state;
  }

  onMessage(handler: (message: JsonRpcMessage) => void): Unsubscribe {
    this.messageListeners.add(handler);
    return () => this.messageListeners.delete(handler);
  }

  onStateChange(handler: (state: ConnectionState) => void): Unsubscribe {
    this.stateListeners.add(handler);
    return () => this.stateListeners.delete(handler);
  }

  onDisconnect(handler: (info: TransportDisconnectInfo) => void): Unsubscribe {
    this.disconnectListeners.add(handler);
    return () => this.disconnectListeners.delete(handler);
  }

  async connect(): Promise<void> {
    const prevCancel = this.cancelPendingConnect;
    this.cancelPendingConnect = null;
    if (prevCancel) {
      prevCancel(new Error("Desktop RPC bridge connect superseded by a new connect() call"));
    }

    const attemptId = ++this.connectAttemptId;

    if (!this.unsubMessage) {
      this.unsubMessage = this.bridge.onRpcMessage((message) => {
        for (const listener of this.messageListeners) {
          listener(message);
        }
      });
    }

    // Subscribe to state changes BEFORE querying `getRpcState()` so a concurrent
    // `connecting -> ready` transition during startup is never missed.
    if (!this.unsubState && this.bridge.onRpcStateChange) {
      this.unsubState = this.bridge.onRpcStateChange((next) => {
        const prev = this.state;
        const wasConnected = this.connected;
        if (next === "ready") {
          this.connected = true;
        } else if (
          next === "disconnected" ||
          next === "reconnecting" ||
          next === "auth_error" ||
          next === "rate_limited"
        ) {
          this.connected = false;
        }
        this.setState(next);
        if (
          wasConnected &&
          prev !== next &&
          (next === "disconnected" ||
            next === "reconnecting" ||
            next === "auth_error" ||
            next === "rate_limited")
        ) {
          this.emitDisconnect({
            wasManual: false,
            reason: `IPC bridge state changed to ${next}`,
          });
        }
      });
    }

    if (this.state === "ready") {
      this.connected = true;
      return;
    }

    if (this.bridge.getRpcState) {
      const stateQuery = this.bridge.getRpcState();
      const remoteState = await new Promise<ConnectionState>((resolve, reject) => {
        let settled = false;
        const abortQuery = (err: Error) => {
          if (settled) return;
          settled = true;
          if (this.cancelPendingConnect === abortQuery) {
            this.cancelPendingConnect = null;
          }
          reject(err);
        };
        this.cancelPendingConnect = abortQuery;

        stateQuery.then(
          (value) => {
            if (settled) return;
            settled = true;
            if (this.cancelPendingConnect === abortQuery) {
              this.cancelPendingConnect = null;
            }
            resolve(value);
          },
          (err) => {
            if (settled) return;
            settled = true;
            if (this.cancelPendingConnect === abortQuery) {
              this.cancelPendingConnect = null;
            }
            reject(err);
          },
        );
      });

      // Discard stale `getRpcState()` result if `disconnect()` or a newer `connect()` occurred while awaiting.
      if (this.connectAttemptId !== attemptId) {
        throw new Error("Desktop RPC bridge connect cancelled before getRpcState completed");
      }

      // Only adopt `remoteState` if a newer `onRpcStateChange` event hasn't already
      // transitioned us to `ready` while `getRpcState()` was in flight.
      if (this.getState() !== "ready") {
        this.setState(remoteState);
      }
      const afterFetch = this.getState();
      if (afterFetch === "ready") {
        this.connected = true;
        return;
      }
      if (afterFetch === "auth_error" || afterFetch === "rate_limited") {
        throw new Error(`Desktop RPC bridge is in state ${afterFetch}`);
      }
    } else if (!this.bridge.onRpcStateChange) {
      // Minimal bridge without state reporting: treat as immediately usable.
      this.connected = true;
      this.setState("ready");
      return;
    } else {
      this.setState("connecting");
    }

    if (this.connectAttemptId !== attemptId) {
      throw new Error("Desktop RPC bridge connect cancelled");
    }

    // Wait until Main's RPC WebSocket reaches `"ready"` (or fails / times out / disconnects).
    await new Promise<void>((resolve, reject) => {
      if (this.connectAttemptId !== attemptId) {
        reject(new Error("Desktop RPC bridge connect cancelled"));
        return;
      }
      if (this.state === "ready") {
        this.connected = true;
        resolve();
        return;
      }
      if (this.state === "auth_error" || this.state === "rate_limited") {
        reject(new Error(`Desktop RPC bridge is in state ${this.state}`));
        return;
      }

      let settled = false;
      let timer: ReturnType<typeof setTimeout> | null = null;
      let unsubWait: Unsubscribe | null = null;

      const cleanup = () => {
        if (timer !== null) {
          clearTimeout(timer);
          timer = null;
        }
        unsubWait?.();
        unsubWait = null;
        if (this.cancelPendingConnect === abortConnect) {
          this.cancelPendingConnect = null;
        }
      };

      const finishResolve = () => {
        if (settled) return;
        settled = true;
        this.connected = true;
        cleanup();
        resolve();
      };

      const finishReject = (err: Error) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      };

      const abortConnect = (err: Error) => {
        finishReject(err);
      };
      this.cancelPendingConnect = abortConnect;

      unsubWait = this.onStateChange((next) => {
        if (this.connectAttemptId !== attemptId) {
          finishReject(new Error("Desktop RPC bridge connect superseded"));
          return;
        }
        if (next === "ready") {
          finishResolve();
        } else if (next === "auth_error" || next === "rate_limited") {
          finishReject(new Error(`Desktop RPC bridge is in state ${next}`));
        }
      });

      if (this.connectTimeoutMs > 0 && Number.isFinite(this.connectTimeoutMs)) {
        timer = setTimeout(() => {
          finishReject(
            new Error(
              `Timed out waiting for Desktop RPC bridge to become ready after ${this.connectTimeoutMs}ms (state: ${this.state})`,
            ),
          );
        }, this.connectTimeoutMs);
      }
    });
  }

  async disconnect(): Promise<void> {
    this.connectAttemptId += 1;
    this.connected = false;
    const cancel = this.cancelPendingConnect;
    this.cancelPendingConnect = null;
    if (cancel) {
      cancel(new Error("Desktop RPC bridge disconnected while connecting"));
    }
    this.unsubMessage?.();
    this.unsubMessage = null;
    this.unsubState?.();
    this.unsubState = null;
    this.setState("disconnected");
  }

  async send(message: JsonRpcMessage): Promise<void> {
    await this.bridge.rpcInvoke(message);
  }

  private setState(next: ConnectionState): void {
    if (this.state === next) return;
    this.state = next;
    for (const listener of this.stateListeners) {
      listener(next);
    }
  }

  private emitDisconnect(info: TransportDisconnectInfo): void {
    for (const listener of this.disconnectListeners) {
      listener(info);
    }
  }
}

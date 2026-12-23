import type {
  BaselineSnapshot,
  CancelRequestParams,
  ClientCapabilities,
  ConnectionState,
  DroppedNotification,
  InitializeParams,
  InitializeResult,
  JsonRpcError,
  JsonRpcId,
  JsonRpcMessage,
  JsonRpcNotification,
  JsonRpcRequest,
  JsonRpcResponse,
  LaggedNotification,
  MareEventEnvelope,
  ReverseRequest,
  RpcClient,
  RpcTransport,
  Unsubscribe,
} from "@mare-gui/contracts";
import { MareRpcError } from "./errors.js";
import type { ExtendedRpcTransport, TransportDisconnectInfo } from "./transport.js";

export const PROTOCOL_VERSION = "3.2";

export interface StreamFailedNotification {
  error: string;
}

export interface MareRpcClientOptions {
  transport: RpcTransport;
  clientInfo?: {
    name: string;
    version?: string;
  };
  capabilities?: ClientCapabilities;
  callbackTimeoutMs?: number;
  approvalTimeoutMs?: number;
  requestTimeoutMs?: number;
  /** Optional per-method RPC timeout overrides in ms (e.g. `compact.run`: 180_000). */
  methodTimeoutsMs?: Record<string, number>;
  autoReconnect?: boolean;
  reconnectBaseDelayMs?: number;
  reconnectMaxDelayMs?: number;
  maxReconnectAttempts?: number;
  /** Max quick reconnect attempts after WS close code `4001` (token rotated) before entering `auth_error` (default 2). */
  maxTokenRotationRetries?: number;
  /** Base delay in ms for token-rotation quick retries (default 150). */
  tokenRotationRetryDelayMs?: number;
}

interface PendingCall {
  method: string;
  generation: number;
  resolve: (value: unknown) => void;
  reject: (reason: unknown) => void;
  timer?: ReturnType<typeof setTimeout>;
}

const DEFAULT_METHOD_TIMEOUTS_MS: Record<string, number> = {
  "compact.run": 180_000,
  "session.load": 120_000,
};

function isFatalInitializeError(err: unknown): boolean {
  if (err instanceof MareRpcError) {
    // JSON-RPC invalid params / method not found or explicit auth/version rejection
    if (err.code === -32601 || err.code === -32602) return true;
    if (
      err.rpcCode === "auth_error" ||
      err.rpcCode === "unauthorized" ||
      err.rpcCode === "unsupported_protocol"
    ) {
      return true;
    }
  }
  return false;
}

const REVERSE_REQUEST_METHODS = new Set<string>([
  "approval.request",
  "ui.questions",
  "ui.confirm",
  "ui.select",
  "ui.input",
  "ui.editor",
]);

function isResponseMessage(msg: JsonRpcMessage): msg is JsonRpcResponse {
  return "result" in msg || "error" in msg;
}

function isRequestMessage(msg: JsonRpcMessage): msg is JsonRpcRequest {
  return "method" in msg && "id" in msg && msg.id !== undefined;
}

function isNotificationMessage(msg: JsonRpcMessage): msg is JsonRpcNotification {
  return "method" in msg && !("id" in msg);
}

/**
 * Real mare JSON-RPC 2.0 / RPC 3.2 client.
 *
 * Handles:
 * - `initialize` handshake (`protocol_version: "3.2"`, `capabilities: { approvals: true, ui: true, elicitation: false }`)
 * - Request/response correlation + outgoing `$/cancel_request`
 * - Reverse requests (`approval.request`, `ui.*`) + incoming `$/cancel_request`
 * - Connection generation tracking (invalidates stale reverse requests/approvals on disconnect)
 * - Auto-reconnect with exponential backoff on transient disconnects (stopping on `auth_error` / `rate_limited` / `4001`)
 */
export class MareRpcClient implements RpcClient {
  private readonly transport: ExtendedRpcTransport;
  private readonly clientInfo: { name: string; version?: string };
  private readonly capabilities: ClientCapabilities;
  private readonly callbackTimeoutMs?: number;
  private readonly approvalTimeoutMs?: number;
  private readonly requestTimeoutMs: number;
  private readonly methodTimeoutsMs: Record<string, number>;
  private readonly autoReconnect: boolean;
  private readonly reconnectBaseDelayMs: number;
  private readonly reconnectMaxDelayMs: number;
  private readonly maxReconnectAttempts: number;
  private readonly maxTokenRotationRetries: number;
  private readonly tokenRotationRetryDelayMs: number;

  private state: ConnectionState = "disconnected";
  private lastError: string | null = null;
  private initializeResult: InitializeResult | null = null;
  private supportedMethods = new Set<string>();
  private connectionGeneration = 0;
  private nextRequestId = 1;
  private manualDisconnect = false;
  private reconnectAttempts = 0;
  private tokenRotationRetries = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private connectInFlight: Promise<InitializeResult> | null = null;
  private connectAttemptId = 0;

  private readonly pendingCalls = new Map<JsonRpcId, PendingCall>();
  /** Maps active reverse request ID -> connection generation when received. */
  private readonly activeReverseRequests = new Map<JsonRpcId, number>();
  /** Bounded set of reverse request IDs seen in the current generation (cleared on generation bump). */
  private readonly currentGenReverseRequestIds = new Set<JsonRpcId>();
  private static readonly MAX_TRACKED_REVERSE_IDS = 512;

  private readonly stateListeners = new Set<(state: ConnectionState) => void>();
  private readonly notificationListeners = new Set<(n: JsonRpcNotification) => void>();
  private readonly eventListeners = new Set<(e: MareEventEnvelope) => void>();
  private readonly snapshotListeners = new Set<(s: BaselineSnapshot) => void>();
  private readonly laggedListeners = new Set<(l: LaggedNotification) => void>();
  private readonly droppedListeners = new Set<(d: DroppedNotification) => void>();
  private readonly streamFailedListeners = new Set<(f: StreamFailedNotification) => void>();
  private readonly reverseRequestListeners = new Set<(r: ReverseRequest) => void>();
  private readonly generationListeners = new Set<(generation: number) => void>();
  private readonly reconnectListeners = new Set<(init: InitializeResult, generation: number) => void>();
  private readonly tokenRotatedListeners = new Set<() => void>();

  private unsubTransportMessage: Unsubscribe | null = null;
  private unsubTransportState: Unsubscribe | null = null;
  private unsubTransportDisconnect: Unsubscribe | null = null;

  constructor(options: MareRpcClientOptions) {
    this.transport = options.transport as ExtendedRpcTransport;
    this.clientInfo = options.clientInfo ?? {
      name: "mare-gui",
      version: "0.1.0",
    };
    this.capabilities = options.capabilities ?? {
      approvals: true,
      ui: true,
      elicitation: false,
    };
    this.callbackTimeoutMs = options.callbackTimeoutMs;
    this.approvalTimeoutMs = options.approvalTimeoutMs;
    this.requestTimeoutMs = options.requestTimeoutMs ?? 60_000;
    this.methodTimeoutsMs = {
      ...DEFAULT_METHOD_TIMEOUTS_MS,
      ...(options.methodTimeoutsMs ?? {}),
    };
    this.autoReconnect = options.autoReconnect ?? true;
    this.reconnectBaseDelayMs = options.reconnectBaseDelayMs ?? 500;
    this.reconnectMaxDelayMs = options.reconnectMaxDelayMs ?? 15_000;
    this.maxReconnectAttempts = options.maxReconnectAttempts ?? Infinity;
    this.maxTokenRotationRetries = options.maxTokenRotationRetries ?? 2;
    this.tokenRotationRetryDelayMs = options.tokenRotationRetryDelayMs ?? 150;

    this.bindTransport();
  }

  getState(): ConnectionState {
    return this.state;
  }

  getLastError(): string | null {
    return this.lastError;
  }

  getConnectionGeneration(): number {
    return this.connectionGeneration;
  }

  getInitializeResult(): InitializeResult | null {
    return this.initializeResult;
  }

  hasMethod(method: string): boolean {
    return this.supportedMethods.has(method);
  }

  getSupportedMethods(): ReadonlySet<string> {
    return this.supportedMethods;
  }

  isReverseRequestActive(id: JsonRpcId, expectedGeneration?: number): boolean {
    const gen = this.activeReverseRequests.get(id);
    if (gen === undefined) return false;
    if (expectedGeneration !== undefined && gen !== expectedGeneration) return false;
    return gen === this.connectionGeneration;
  }

  async connect(): Promise<InitializeResult> {
    if (this.connectInFlight) {
      return this.connectInFlight;
    }

    // Re-bind transport listeners if previously disposed (e.g., React StrictMode remount).
    if (!this.unsubTransportMessage) {
      this.bindTransport();
    }

    this.manualDisconnect = false;
    this.tokenRotationRetries = 0;
    this.clearReconnectTimer();

    const attemptId = ++this.connectAttemptId;
    const attempt = this.performConnect(false, attemptId);
    this.connectInFlight = attempt;
    try {
      return await attempt;
    } finally {
      if (this.connectInFlight === attempt) {
        this.connectInFlight = null;
      }
    }
  }

  async disconnect(): Promise<void> {
    this.connectAttemptId += 1;
    this.connectInFlight = null;
    this.manualDisconnect = true;
    this.clearReconnectTimer();
    this.invalidateGeneration("Client disconnected");
    await this.transport.disconnect();
    this.setState("disconnected");
  }

  async call<TResult = unknown, TParams = Record<string, unknown>>(
    method: string,
    params?: TParams,
  ): Promise<TResult> {
    return this.sendRequest<TResult>(method, params);
  }

  /**
   * Call an RPC method and also receive its outgoing request ID so callers can cancel it via `cancelRequest(id)`.
   */
  callWithId<TResult = unknown, TParams = Record<string, unknown>>(
    method: string,
    params?: TParams,
  ): { id: JsonRpcId; promise: Promise<TResult> } {
    const id = this.nextRequestId++;
    const promise = this.sendRequestWithId<TResult>(id, method, params);
    return { id, promise };
  }

  async cancelRequest(id: JsonRpcId): Promise<void> {
    const params: CancelRequestParams = { id };
    await this.notify("$/cancel_request", params);
  }

  async notify<TParams = Record<string, unknown>>(
    method: string,
    params?: TParams,
  ): Promise<void> {
    const message: JsonRpcNotification =
      params === undefined
        ? { jsonrpc: "2.0", method }
        : { jsonrpc: "2.0", method, params };
    await this.transport.send(message);
  }

  async reply(id: JsonRpcId, result: unknown): Promise<void> {
    const expectedGeneration = this.connectionGeneration;
    if (!this.isReverseRequestValidForReply(id, expectedGeneration)) {
      return;
    }
    await this.transport.send({
      jsonrpc: "2.0",
      id,
      result,
    });
    this.deleteActiveReverseRequestForGeneration(id, expectedGeneration);
  }

  async replyForGeneration(
    generation: number,
    id: JsonRpcId,
    result: unknown,
  ): Promise<boolean> {
    if (generation !== this.connectionGeneration) {
      return false;
    }
    if (!this.isReverseRequestValidForReply(id, generation)) {
      return false;
    }
    await this.transport.send({
      jsonrpc: "2.0",
      id,
      result,
    });
    this.deleteActiveReverseRequestForGeneration(id, generation);
    return true;
  }

  async replyError(id: JsonRpcId, error: JsonRpcError): Promise<void> {
    const expectedGeneration = this.connectionGeneration;
    if (!this.isReverseRequestValidForReply(id, expectedGeneration)) {
      return;
    }
    await this.transport.send({
      jsonrpc: "2.0",
      id,
      error,
    });
    this.deleteActiveReverseRequestForGeneration(id, expectedGeneration);
  }

  onStateChange(handler: (state: ConnectionState) => void): Unsubscribe {
    this.stateListeners.add(handler);
    return () => this.stateListeners.delete(handler);
  }

  onNotification(handler: (notification: JsonRpcNotification) => void): Unsubscribe {
    this.notificationListeners.add(handler);
    return () => this.notificationListeners.delete(handler);
  }

  onEvent(handler: (event: MareEventEnvelope) => void): Unsubscribe {
    this.eventListeners.add(handler);
    return () => this.eventListeners.delete(handler);
  }

  onSnapshot(handler: (snapshot: BaselineSnapshot) => void): Unsubscribe {
    this.snapshotListeners.add(handler);
    return () => this.snapshotListeners.delete(handler);
  }

  onLagged(handler: (lagged: LaggedNotification) => void): Unsubscribe {
    this.laggedListeners.add(handler);
    return () => this.laggedListeners.delete(handler);
  }

  onDropped(handler: (dropped: DroppedNotification) => void): Unsubscribe {
    this.droppedListeners.add(handler);
    return () => this.droppedListeners.delete(handler);
  }

  onStreamFailed(handler: (failed: StreamFailedNotification) => void): Unsubscribe {
    this.streamFailedListeners.add(handler);
    return () => this.streamFailedListeners.delete(handler);
  }

  onReverseRequest(handler: (request: ReverseRequest) => void): Unsubscribe {
    this.reverseRequestListeners.add(handler);
    return () => this.reverseRequestListeners.delete(handler);
  }

  onGenerationChange(handler: (generation: number) => void): Unsubscribe {
    this.generationListeners.add(handler);
    return () => this.generationListeners.delete(handler);
  }

  onReconnect(
    handler: (init: InitializeResult, generation: number) => void,
  ): Unsubscribe {
    this.reconnectListeners.add(handler);
    return () => this.reconnectListeners.delete(handler);
  }

  onTokenRotated(handler: () => void): Unsubscribe {
    this.tokenRotatedListeners.add(handler);
    return () => this.tokenRotatedListeners.delete(handler);
  }

  dispose(): void {
    this.manualDisconnect = true;
    this.clearReconnectTimer();
    this.invalidateGeneration("Client disposed");
    this.unsubTransportMessage?.();
    this.unsubTransportState?.();
    this.unsubTransportDisconnect?.();
    this.unsubTransportMessage = null;
    this.unsubTransportState = null;
    this.unsubTransportDisconnect = null;
    this.stateListeners.clear();
    this.notificationListeners.clear();
    this.eventListeners.clear();
    this.snapshotListeners.clear();
    this.laggedListeners.clear();
    this.droppedListeners.clear();
    this.streamFailedListeners.clear();
    this.reverseRequestListeners.clear();
    this.generationListeners.clear();
    this.reconnectListeners.clear();
    this.tokenRotatedListeners.clear();
  }

  private bindTransport(): void {
    this.unsubTransportMessage = this.transport.onMessage((msg) => {
      this.handleIncomingMessage(msg);
    });

    this.unsubTransportState = this.transport.onStateChange((transportState) => {
      if (transportState === "auth_error" || transportState === "rate_limited") {
        // When `onDisconnect` is available, defer auth/token-rotation classification to
        // `handleUnexpectedDisconnect` so WS 4001 bounded retry isn't short-circuited.
        if (!this.transport.onDisconnect) {
          this.invalidateGeneration(`Transport entered ${transportState}`);
          this.setState(transportState);
        }
      } else if (
        transportState === "disconnected" &&
        this.state === "ready" &&
        !this.manualDisconnect
      ) {
        // Fallback if transport does not implement `onDisconnect`
        if (!this.transport.onDisconnect) {
          this.handleUnexpectedDisconnect({ wasManual: false });
        }
      }
    });

    if (this.transport.onDisconnect) {
      this.unsubTransportDisconnect = this.transport.onDisconnect((info) => {
        this.handleUnexpectedDisconnect(info);
      });
    }
  }

  private async performConnect(
    isReconnect = false,
    attemptId = ++this.connectAttemptId,
  ): Promise<InitializeResult> {
    this.setState(isReconnect ? "reconnecting" : "connecting");
    this.lastError = null;

    try {
      await this.transport.connect();
    } catch (err) {
      if (this.manualDisconnect || this.connectAttemptId !== attemptId) {
        throw err;
      }
      const transportState = this.transport.getState();
      this.lastError = err instanceof Error ? err.message : String(err);
      if (transportState === "auth_error") {
        // If we are in a bounded WS 4001 token-rotation retry cycle, allow remaining quick retries.
        if (
          this.autoReconnect &&
          !this.manualDisconnect &&
          this.tokenRotationRetries > 0 &&
          this.tokenRotationRetries < this.maxTokenRotationRetries
        ) {
          this.scheduleTokenRotationReconnect();
          throw err;
        }
        this.setState("auth_error");
        throw err;
      }
      if (transportState === "rate_limited") {
        this.setState("rate_limited");
        throw err;
      }
      this.setState(this.autoReconnect && !this.manualDisconnect ? "reconnecting" : "disconnected");
      if (this.autoReconnect && !this.manualDisconnect) {
        this.scheduleReconnect();
      }
      throw err;
    }

    if (this.manualDisconnect || this.connectAttemptId !== attemptId) {
      throw new Error("RPC connect cancelled before initialize handshake");
    }

    // Bump connection generation for this newly established connection.
    this.bumpGeneration();

    const initParams: InitializeParams = {
      protocol_version: PROTOCOL_VERSION,
      client: this.clientInfo,
      capabilities: {
        approvals: this.capabilities.approvals ?? true,
        ui: this.capabilities.ui ?? true,
        elicitation: this.capabilities.elicitation ?? false,
        ...(this.capabilities.callbacks !== undefined
          ? { callbacks: this.capabilities.callbacks }
          : {}),
      },
      ...(this.callbackTimeoutMs !== undefined
        ? { callback_timeout_ms: this.callbackTimeoutMs }
        : {}),
      ...(this.approvalTimeoutMs !== undefined
        ? { approval_timeout_ms: this.approvalTimeoutMs }
        : {}),
    };

    try {
      const initResult = await this.sendRequest<InitializeResult>(
        "initialize",
        initParams,
      );
      if (this.manualDisconnect || this.connectAttemptId !== attemptId) {
        throw new Error("RPC connect cancelled during initialize handshake");
      }
      this.initializeResult = initResult;
      this.supportedMethods = new Set(initResult.capabilities?.methods ?? []);
      this.reconnectAttempts = 0;
      this.tokenRotationRetries = 0;
      this.lastError = null;
      this.setState("ready");

      if (isReconnect) {
        for (const listener of this.reconnectListeners) {
          listener(initResult, this.connectionGeneration);
        }
      }
      return initResult;
    } catch (err) {
      if (this.manualDisconnect || this.connectAttemptId !== attemptId) {
        throw err;
      }
      const transportState = this.transport.getState();
      this.lastError = err instanceof Error ? err.message : String(err);
      this.invalidateGeneration("Initialize handshake failed");
      await this.transport.disconnect().catch(() => {});

      if (transportState === "auth_error") {
        if (
          this.autoReconnect &&
          !this.manualDisconnect &&
          this.tokenRotationRetries > 0 &&
          this.tokenRotationRetries < this.maxTokenRotationRetries
        ) {
          this.scheduleTokenRotationReconnect();
          throw err;
        }
        this.setState("auth_error");
        throw err;
      }
      if (transportState === "rate_limited") {
        this.setState("rate_limited");
        throw err;
      }

      // B-05: Treat transient initialize RPC errors/timeouts identically to transport
      // errors so autoReconnect backoff triggers instead of stranding in "disconnected".
      if (
        this.autoReconnect &&
        !this.manualDisconnect &&
        !isFatalInitializeError(err) &&
        this.reconnectAttempts < this.maxReconnectAttempts
      ) {
        this.setState("reconnecting");
        this.scheduleReconnect();
      } else {
        this.setState("disconnected");
      }
      throw err;
    }
  }

  private handleUnexpectedDisconnect(info: TransportDisconnectInfo): void {
    if (this.manualDisconnect || info.wasManual) {
      return;
    }

    this.invalidateGeneration(
      info.reason ??
        (info.tokenRotated
          ? "Host token rotated (close 4001)"
          : `Disconnected (code=${info.code ?? "unknown"})`),
    );

    if (info.tokenRotated || info.code === 4001) {
      for (const listener of this.tokenRotatedListeners) {
        listener();
      }
      if (
        this.autoReconnect &&
        this.tokenRotationRetries < this.maxTokenRotationRetries
      ) {
        this.lastError =
          "Authentication token rotated (WebSocket close 4001). Reconnecting...";
        this.scheduleTokenRotationReconnect();
        return;
      }
      this.lastError =
        "Authentication token rotated (WebSocket close 4001). Reconnect required.";
      this.setState("auth_error");
      return;
    }

    if (
      info.httpStatus === 401 ||
      info.httpStatus === 403 ||
      this.transport.getState() === "auth_error"
    ) {
      if (
        this.autoReconnect &&
        this.tokenRotationRetries > 0 &&
        this.tokenRotationRetries < this.maxTokenRotationRetries
      ) {
        this.lastError = info.reason ?? "Authentication refreshing after token rotation...";
        this.scheduleTokenRotationReconnect();
        return;
      }
      this.lastError = info.reason ?? "Authentication failed";
      this.setState("auth_error");
      return;
    }

    if (
      info.httpStatus === 429 ||
      this.transport.getState() === "rate_limited"
    ) {
      this.lastError = info.reason ?? "Rate limited (HTTP 429)";
      this.setState("rate_limited");
      return;
    }

    this.lastError = info.reason ?? "Connection lost";

    if (this.autoReconnect && this.reconnectAttempts < this.maxReconnectAttempts) {
      this.setState("reconnecting");
      this.scheduleReconnect();
    } else {
      this.setState("disconnected");
    }
  }

  private scheduleReconnect(): void {
    if (this.reconnectTimer !== null || this.manualDisconnect) return;
    if (this.reconnectAttempts >= this.maxReconnectAttempts) {
      this.setState("disconnected");
      return;
    }

    const exp = Math.min(
      this.reconnectMaxDelayMs,
      this.reconnectBaseDelayMs * Math.pow(2, this.reconnectAttempts),
    );
    const jitter = Math.floor(exp * 0.2 * Math.random());
    const delay = exp + jitter;
    this.reconnectAttempts += 1;

    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.manualDisconnect) return;
      void this.performConnect(true).catch(() => {
        // Error state / next backoff handled inside performConnect
      });
    }, delay);
  }

  private scheduleTokenRotationReconnect(): void {
    if (this.reconnectTimer !== null || this.manualDisconnect) return;
    if (this.tokenRotationRetries >= this.maxTokenRotationRetries) {
      this.setState("auth_error");
      return;
    }
    this.tokenRotationRetries += 1;
    const delay = this.tokenRotationRetryDelayMs * this.tokenRotationRetries;
    this.setState("reconnecting");

    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.manualDisconnect) return;
      void this.performConnect(true).catch(() => {
        // Subsequent retry or final auth_error state handled in performConnect
      });
    }, delay);
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private bumpGeneration(): void {
    this.connectionGeneration += 1;
    this.activeReverseRequests.clear();
    this.currentGenReverseRequestIds.clear();
    for (const listener of this.generationListeners) {
      listener(this.connectionGeneration);
    }
  }

  private recordCurrentGenReverseId(id: JsonRpcId): void {
    if (this.currentGenReverseRequestIds.has(id)) return;
    if (this.currentGenReverseRequestIds.size >= MareRpcClient.MAX_TRACKED_REVERSE_IDS) {
      const oldest = this.currentGenReverseRequestIds.values().next().value;
      if (oldest !== undefined) {
        this.currentGenReverseRequestIds.delete(oldest);
      }
    }
    this.currentGenReverseRequestIds.add(id);
  }

  private invalidateGeneration(reason: string): void {
    this.bumpGeneration();

    const disconnectErr = new MareRpcError({
      code: -32000,
      message: reason,
      data: { code: "disconnected" },
    });

    for (const [id, pending] of this.pendingCalls) {
      if (pending.timer) clearTimeout(pending.timer);
      pending.reject(disconnectErr);
      this.pendingCalls.delete(id);
    }
  }

  private deleteActiveReverseRequestForGeneration(
    id: JsonRpcId,
    expectedGeneration: number,
  ): void {
    if (this.activeReverseRequests.get(id) === expectedGeneration) {
      this.activeReverseRequests.delete(id);
    }
  }

  private isReverseRequestValidForReply(
    id: JsonRpcId,
    expectedGeneration?: number,
  ): boolean {
    if (
      expectedGeneration !== undefined &&
      expectedGeneration !== this.connectionGeneration
    ) {
      return false;
    }
    if (this.currentGenReverseRequestIds.has(id)) {
      const gen = this.activeReverseRequests.get(id);
      if (gen === undefined || gen !== this.connectionGeneration) {
        this.activeReverseRequests.delete(id);
        return false;
      }
      if (expectedGeneration !== undefined && gen !== expectedGeneration) {
        return false;
      }
      return true;
    }
    return true;
  }

  private sendRequest<TResult>(method: string, params?: unknown): Promise<TResult> {
    const id = this.nextRequestId++;
    return this.sendRequestWithId<TResult>(id, method, params);
  }

  private sendRequestWithId<TResult>(
    id: JsonRpcId,
    method: string,
    params?: unknown,
  ): Promise<TResult> {
    const generation = this.connectionGeneration;
    const message: JsonRpcRequest =
      params === undefined
        ? { jsonrpc: "2.0", id, method }
        : { jsonrpc: "2.0", id, method, params };

    return new Promise<TResult>((resolve, reject) => {
      const pending: PendingCall = {
        method,
        generation,
        resolve: resolve as (value: unknown) => void,
        reject,
      };

      const effectiveTimeoutMs =
        this.methodTimeoutsMs[method] ?? this.requestTimeoutMs;
      if (effectiveTimeoutMs > 0 && Number.isFinite(effectiveTimeoutMs)) {
        pending.timer = setTimeout(() => {
          if (this.pendingCalls.delete(id)) {
            // Best-effort $/cancel_request so the server aborts timed-out work cleanly.
            if (method !== "initialize" && this.state === "ready") {
              void this.cancelRequest(id).catch(() => {});
            }
            reject(
              new MareRpcError(
                {
                  code: -32000,
                  message: `RPC request ${method} timed out after ${effectiveTimeoutMs}ms`,
                  data: { code: "timed_out" },
                },
                method,
              ),
            );
          }
        }, effectiveTimeoutMs);
      }

      this.pendingCalls.set(id, pending);

      this.transport.send(message).catch((err) => {
        if (this.pendingCalls.delete(id)) {
          if (pending.timer) clearTimeout(pending.timer);
          reject(err);
        }
      });
    });
  }

  private handleIncomingMessage(message: JsonRpcMessage): void {
    if (isResponseMessage(message)) {
      this.handleResponse(message);
      return;
    }

    if (isRequestMessage(message)) {
      this.handleReverseRequest(message);
      return;
    }

    if (isNotificationMessage(message)) {
      this.handleNotification(message);
    }
  }

  private handleResponse(response: JsonRpcResponse): void {
    if (response.id === null || response.id === undefined) return;
    const pending = this.pendingCalls.get(response.id);
    if (!pending) return;

    this.pendingCalls.delete(response.id);
    if (pending.timer) clearTimeout(pending.timer);

    if ("error" in response) {
      pending.reject(new MareRpcError(response.error, pending.method));
    } else {
      pending.resolve(response.result);
    }
  }

  private handleReverseRequest(request: JsonRpcRequest): void {
    if (REVERSE_REQUEST_METHODS.has(request.method)) {
      this.recordCurrentGenReverseId(request.id);
      this.activeReverseRequests.set(request.id, this.connectionGeneration);

      const reverse = {
        method: request.method,
        id: request.id,
        params: request.params ?? {},
      } as ReverseRequest;

      for (const listener of this.reverseRequestListeners) {
        listener(reverse);
      }
      return;
    }

    // Unknown or unsupported reverse request (e.g. mcp.elicitation when elicitation: false)
    void this.transport
      .send({
        jsonrpc: "2.0",
        id: request.id,
        error: {
          code: -32601,
          message: `Unsupported reverse request method: ${request.method}`,
          data: { code: "method_not_found" },
        },
      })
      .catch(() => {});
  }

  private handleNotification(notification: JsonRpcNotification): void {
    const { method, params } = notification;

    if (method === "$/cancel_request" && params && typeof params === "object") {
      const cancelParams = params as CancelRequestParams;
      if (cancelParams.id !== undefined) {
        this.activeReverseRequests.delete(cancelParams.id);
        this.recordCurrentGenReverseId(cancelParams.id);
        const reverse: ReverseRequest = {
          method: "$/cancel_request",
          params: { id: cancelParams.id },
        };
        for (const listener of this.reverseRequestListeners) {
          listener(reverse);
        }
      }
    } else if (method === "event" && params && typeof params === "object") {
      const env = params as MareEventEnvelope;
      for (const listener of this.eventListeners) {
        listener(env);
      }
    } else if (method === "snapshot" && params && typeof params === "object") {
      const snap = params as BaselineSnapshot;
      for (const listener of this.snapshotListeners) {
        listener(snap);
      }
    } else if (method === "lagged" && params && typeof params === "object") {
      const lagged = params as LaggedNotification;
      for (const listener of this.laggedListeners) {
        listener(lagged);
      }
    } else if (method === "dropped" && params && typeof params === "object") {
      const dropped = params as DroppedNotification;
      for (const listener of this.droppedListeners) {
        listener(dropped);
      }
    } else if (method === "stream.failed" && params && typeof params === "object") {
      const failed = params as StreamFailedNotification;
      this.lastError = failed.error ?? "Event stream failed";
      for (const listener of this.streamFailedListeners) {
        listener(failed);
      }
    }

    for (const listener of this.notificationListeners) {
      listener(notification);
    }
  }

  private setState(next: ConnectionState): void {
    if (this.state === next) return;
    this.state = next;
    for (const listener of this.stateListeners) {
      listener(next);
    }
  }
}

export function createRpcClient(options: MareRpcClientOptions): MareRpcClient {
  return new MareRpcClient(options);
}

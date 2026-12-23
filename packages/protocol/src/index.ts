import type {
  ConnectionState,
  InitializeResult,
  JsonRpcError,
  JsonRpcId,
  JsonRpcMessage,
  JsonRpcNotification,
  LaggedNotification,
  MareEventEnvelope,
  ReverseRequest,
  RpcClient,
  RpcTransport,
  BaselineSnapshot,
  Unsubscribe,
} from "@mare-gui/contracts";

export {
  MareRpcClient,
  PROTOCOL_VERSION,
  createRpcClient,
  type MareRpcClientOptions,
  type StreamFailedNotification,
} from "./client.js";
export {
  MareRpcError,
  extractErrorData,
  extractRpcErrorCode,
  isBaselineStaleError,
  isCancelledError,
  isDisconnectedError,
  isOverloadedError,
  isStaleSessionError,
} from "./errors.js";
export {
  SessionStreamRecovery,
  type BaselineHydrationPayload,
  type EventApplyFeedback,
  type RecoveryPhase,
  type SessionRecoveryState,
  type SessionStreamRecoveryOptions,
} from "./recovery.js";
export {
  DesktopBridgeRpcTransport,
  WebSocketRpcTransport,
  resolveDefaultWebSocketUrl,
  type DesktopBridgeTransportOptions,
  type ExtendedRpcTransport,
  type TransportDisconnectInfo,
  type WebSocketLike,
  type WebSocketTransportOptions,
} from "./transport.js";
export {
  ItemDeltaAccumulator,
  Utf8ByteAccumulator,
  utf8ByteLength,
  type HydratedBlockSeed,
  type ItemDeltaApplyOutcome,
  type ItemDeltaKind,
  type ItemDeltaPayload,
  type Utf8ApplyResult,
} from "./utf8-stream.js";

/**
 * Legacy Stage 0 stub preserved for backwards compatibility.
 * Use `createRpcClient({ transport })` for real mare 1.0.0 RPC 3.0 connections.
 */
export function createStubRpcClient(_transport?: RpcTransport): RpcClient {
  let state: ConnectionState = "disconnected";
  const stateListeners = new Set<(s: ConnectionState) => void>();

  return {
    async connect(): Promise<InitializeResult> {
      state = "disconnected";
      throw new Error("@mare-gui/protocol createStubRpcClient is a Stage 0 stub");
    },
    async disconnect(): Promise<void> {
      state = "disconnected";
      for (const l of stateListeners) l(state);
    },
    getState: () => state,
    getInitializeResult: () => null,
    async call(): Promise<never> {
      throw new Error("@mare-gui/protocol createStubRpcClient is a Stage 0 stub");
    },
    async notify(): Promise<void> {
      throw new Error("@mare-gui/protocol createStubRpcClient is a Stage 0 stub");
    },
    async reply(_id: JsonRpcId, _result: unknown): Promise<void> {},
    async replyError(_id: JsonRpcId, _error: JsonRpcError): Promise<void> {},
    onStateChange(handler: (s: ConnectionState) => void): Unsubscribe {
      stateListeners.add(handler);
      return () => stateListeners.delete(handler);
    },
    onNotification(_handler: (n: JsonRpcNotification) => void): Unsubscribe {
      return () => {};
    },
    onEvent(_handler: (e: MareEventEnvelope) => void): Unsubscribe {
      return () => {};
    },
    onSnapshot(_handler: (s: BaselineSnapshot) => void): Unsubscribe {
      return () => {};
    },
    onLagged(_handler: (l: LaggedNotification) => void): Unsubscribe {
      return () => {};
    },
    onReverseRequest(_handler: (r: ReverseRequest) => void): Unsubscribe {
      return () => {};
    },
  };
}

export type { JsonRpcMessage, RpcClient, RpcTransport };

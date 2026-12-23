/**
 * JSON-RPC 2.0 & mare RPC 3.2 transport and wire contracts.
 */

export type JsonRpcId = string | number;

export interface JsonRpcErrorData {
  code?: string;
  data?: unknown;
}

export interface JsonRpcError {
  code: number;
  message: string;
  data?: JsonRpcErrorData | unknown;
}

export interface JsonRpcRequest<TParams = unknown> {
  jsonrpc: "2.0";
  id: JsonRpcId;
  method: string;
  params?: TParams;
}

export interface JsonRpcNotification<TParams = unknown> {
  jsonrpc: "2.0";
  method: string;
  params?: TParams;
}

export interface JsonRpcSuccessResponse<TResult = unknown> {
  jsonrpc: "2.0";
  id: JsonRpcId;
  result: TResult;
}

export interface JsonRpcErrorResponse {
  jsonrpc: "2.0";
  id: JsonRpcId | null;
  error: JsonRpcError;
}

export type JsonRpcResponse<TResult = unknown> =
  | JsonRpcSuccessResponse<TResult>
  | JsonRpcErrorResponse;

export type JsonRpcMessage =
  | JsonRpcRequest
  | JsonRpcNotification
  | JsonRpcResponse;

export type ConnectionState =
  | "connecting"
  | "ready"
  | "reconnecting"
  | "auth_error"
  | "rate_limited"
  | "disconnected";

export interface ClientCapabilities {
  callbacks?: boolean;
  ui?: boolean;
  approvals?: boolean;
  /** Intentionally omitted/false in v1 unless a dedicated MCP elicitation UI is implemented. */
  elicitation?: boolean;
}

export interface InitializeParams {
  protocol_version: string;
  client?: {
    name: string;
    version?: string;
  };
  capabilities?: ClientCapabilities;
  callback_timeout_ms?: number;
  approval_timeout_ms?: number;
}

export interface InitializeStartupSession {
  session_id: string;
  session_epoch: string;
  cwd?: string;
  name?: string | null;
}

export interface InitializeResult {
  protocol_version: string;
  server: {
    name: string;
    version: string;
    commit?: string;
    locked_commit?: string;
    branch?: string;
    local?: boolean;
    dirty?: boolean;
    dist_digest?: string;
  };
  capabilities: {
    methods?: string[];
    callbacks?: ClientCapabilities;
  };
  session?: InitializeStartupSession | null;
}

export interface MareEventEnvelope<TData = unknown> {
  type: string;
  data: TData;
  session_id?: string | null;
  session_epoch?: string | null;
  seq: number;
  turn_id?: string | null;
}

export type SubscribeMode = "live" | "replay" | "baseline";

export interface EventsSubscribeParams {
  session_id?: string | null;
  session_epoch?: string | null;
  last_seq?: number | null;
  scope?: "session" | "all" | null;
  include?: string[] | null;
  exclude?: string[] | null;
}

export interface EventsSubscribeResult {
  mode: SubscribeMode;
  session_epoch: string;
  /**
   * Sequence number at which the event stream continues (`next_seq` = `tail + 1`
   * for `live` / `baseline`, or `last_seq + 1` for `replay`).
   * Note: unlike `BaselineSnapshot.seq` (which is the inclusive ring tail `S`),
   * `EventsSubscribeResult.seq` is the *next* sequence number to be delivered, so
   * a client initializing its last-applied watermark for `live` mode should use
   * `Math.max(0, seq - 1)`.
   */
  seq: number;
}

export interface BaselineSnapshot {
  session_id?: string | null;
  session_epoch: string;
  /** Inclusive ring tail sequence number `S` at snapshot cut; subsequent live events start at `S + 1`. */
  seq: number;
  baseline_id?: string | null;
  retained: Record<string, unknown>;
  parts: string[];
}

export interface BaselineReadParams {
  baseline_id: string;
  part: string;
  cursor?: string | null;
  limit?: number | null;
}

export interface BaselineReadResult<TItem = unknown> {
  data: TItem[];
  next_cursor?: string | null;
}

export interface LaggedNotification {
  session_id?: string | null;
  session_epoch?: string | null;
  from_seq: number;
  to_seq: number;
}

export interface DroppedNotification {
  count: number;
}

export interface CancelRequestParams {
  id: JsonRpcId;
}

export interface UiResponderChangedNotification {
  session_id: string;
  responder: boolean;
}

export interface ApprovalOriginWire {
  subagent_id?: string | null;
  agent_id?: string | null;
  name?: string | null;
  label?: string | null;
  task?: string | null;
  run_id?: string | null;
  phase?: string | null;
  parent_session_id?: string | null;
  parent_session_epoch?: string | null;
}

export interface ApprovalRequestWireParams {
  session_id: string;
  turn_id?: string | null;
  kind: "tool" | "network" | string;
  approval_id?: string | null;
  tool_call_id?: string | null;
  tool?: string | null;
  arguments?: unknown;
  command?: string | null;
  command_argv?: string[] | null;
  diff?: string | null;
  host?: string | null;
  cwd: string;
  reason?: string | null;
  side_effect?: string | null;
  unconfined?: boolean;
  proposed_amendment?: unknown;
  requested_permissions?: {
    read?: string[] | null;
    write?: string[] | null;
    network?: boolean | string[] | null;
  } | null;
  scope?: "turn" | "session" | null;
  origin?: ApprovalOriginWire | null;
}

export interface UiQuestionOptionWire {
  label: string;
  description?: string | null;
  value?: unknown;
  preview?: unknown;
}

export interface UiQuestionItemWire {
  question_id: string;
  header?: string | null;
  question: string;
  options: UiQuestionOptionWire[];
  multi_select?: boolean | null;
  allow_custom?: boolean | null;
  allow_skip?: boolean | null;
  preview?: unknown;
}

export interface UiQuestionsWireParams {
  session_id?: string | null;
  title?: string | null;
  questions: UiQuestionItemWire[];
}

export interface UiConfirmWireParams {
  session_id?: string | null;
  prompt: string;
  default?: boolean | null;
}

export interface UiSelectItemWire {
  label: string;
  detail?: string | null;
  value?: unknown;
  disabled?: boolean;
}

export interface UiSelectWireParams {
  session_id?: string | null;
  select_id?: string | null;
  title?: string;
  title_right?: unknown;
  body?: unknown[];
  items?: UiSelectItemWire[];
  selected?: number;
  multi?: boolean;
  accept_label?: string | null;
  allow_search?: boolean | null;
  filter?: string | null;
  tabs?: unknown[];
}

export interface UiInputWireParams {
  session_id?: string | null;
  title?: string;
  placeholder?: string;
  default?: string | null;
  secret?: boolean;
}

export interface UiEditorWireParams {
  session_id?: string | null;
  title?: string;
  prefill?: string;
}

export type ReverseRequest =
  | {
      method: "approval.request";
      id: JsonRpcId;
      params: ApprovalRequestWireParams;
    }
  | {
      method: "ui.questions";
      id: JsonRpcId;
      params: UiQuestionsWireParams;
    }
  | {
      method: "ui.confirm";
      id: JsonRpcId;
      params: UiConfirmWireParams;
    }
  | {
      method: "ui.select";
      id: JsonRpcId;
      params: UiSelectWireParams;
    }
  | {
      method: "ui.input";
      id: JsonRpcId;
      params: UiInputWireParams;
    }
  | {
      method: "ui.editor";
      id: JsonRpcId;
      params: UiEditorWireParams;
    }
  | {
      method: "$/cancel_request";
      id?: undefined;
      params: CancelRequestParams;
    };

export type Unsubscribe = () => void;

export interface RpcTransport {
  connect(): Promise<void>;
  disconnect(): Promise<void>;
  send(message: JsonRpcMessage): Promise<void>;
  getState(): ConnectionState;
  onMessage(handler: (message: JsonRpcMessage) => void): Unsubscribe;
  onStateChange(handler: (state: ConnectionState) => void): Unsubscribe;
}

export interface RpcClient {
  connect(): Promise<InitializeResult>;
  disconnect(): Promise<void>;
  getState(): ConnectionState;
  getInitializeResult(): InitializeResult | null;
  call<TResult = unknown, TParams = Record<string, unknown>>(
    method: string,
    params?: TParams,
  ): Promise<TResult>;
  notify<TParams = Record<string, unknown>>(
    method: string,
    params?: TParams,
  ): Promise<void>;
  reply(id: JsonRpcId, result: unknown): Promise<void>;
  replyError(id: JsonRpcId, error: JsonRpcError): Promise<void>;
  onStateChange(handler: (state: ConnectionState) => void): Unsubscribe;
  onNotification(handler: (notification: JsonRpcNotification) => void): Unsubscribe;
  onEvent(handler: (event: MareEventEnvelope) => void): Unsubscribe;
  onSnapshot(handler: (snapshot: BaselineSnapshot) => void): Unsubscribe;
  onLagged(handler: (lagged: LaggedNotification) => void): Unsubscribe;
  onReverseRequest(handler: (request: ReverseRequest) => void): Unsubscribe;
}

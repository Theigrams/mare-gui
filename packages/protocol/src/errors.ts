import type { JsonRpcError, JsonRpcErrorData } from "@mare-gui/contracts";

/**
 * Structured error thrown when a mare 1.0.0 JSON-RPC 2.0 call returns an error response.
 */
export class MareRpcError extends Error {
  readonly code: number;
  readonly rpcCode?: string;
  readonly rpcData?: unknown;
  readonly rawError: JsonRpcError;

  constructor(error: JsonRpcError, method?: string) {
    const structured = extractErrorData(error.data);
    const prefix = method ? `RPC ${method} failed` : "RPC call failed";
    const codeTag = structured?.code ? ` [${structured.code}]` : ` (${error.code})`;
    super(`${prefix}${codeTag}: ${error.message}`);
    this.name = "MareRpcError";
    this.code = error.code;
    this.rpcCode = structured?.code;
    this.rpcData = structured?.data;
    this.rawError = error;
  }
}

export function extractErrorData(data: unknown): JsonRpcErrorData | null {
  if (!data || typeof data !== "object") return null;
  const obj = data as Record<string, unknown>;
  const code = typeof obj.code === "string" ? obj.code : undefined;
  return {
    code,
    data: obj.data,
  };
}

export function extractRpcErrorCode(err: unknown): string | undefined {
  if (err instanceof MareRpcError) return err.rpcCode;
  if (err && typeof err === "object") {
    const maybe = err as { rpcCode?: unknown; data?: unknown };
    if (typeof maybe.rpcCode === "string") return maybe.rpcCode;
    const extracted = extractErrorData(maybe.data);
    if (extracted?.code) return extracted.code;
  }
  return undefined;
}

export function isBaselineStaleError(err: unknown): boolean {
  return extractRpcErrorCode(err) === "baseline.stale";
}

export function isStaleSessionError(err: unknown): boolean {
  return extractRpcErrorCode(err) === "stale_session";
}

export function isCancelledError(err: unknown): boolean {
  if (err instanceof MareRpcError && err.code === -32800) return true;
  return extractRpcErrorCode(err) === "cancelled";
}

export function isDisconnectedError(err: unknown): boolean {
  return extractRpcErrorCode(err) === "disconnected";
}

export function isOverloadedError(err: unknown): boolean {
  return extractRpcErrorCode(err) === "overloaded";
}

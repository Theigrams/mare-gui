import { extractRpcErrorCode, MareRpcError } from "@mare-gui/protocol";

export interface MareToastDetail {
  tone: "info" | "success" | "warning" | "error";
  message: string;
  detail?: string;
}

const ELECTRON_IPC_PREFIX_RE =
  /^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/i;
const RPC_FAILED_PREFIX_RE =
  /^RPC\s+[a-z0-9_./-]+\s+failed(?:\s+\[[^\]]+\]|\s+\([^)]+\))?:\s*/i;

/**
 * Formats raw Electron IPC, JSON-RPC, or transport errors into a concise,
 * human-readable message suitable for toasts and inline error banners.
 */
export function formatUserError(
  err: unknown,
  fallback = "Something went wrong. Please try again.",
): string {
  const rpcCode = extractRpcErrorCode(err)?.toLowerCase();
  const rawMessage =
    err instanceof MareRpcError
      ? err.rawError.message || err.message
      : err instanceof Error
        ? err.message
        : typeof err === "string"
          ? err
          : "";

  const cleaned = rawMessage
    .replace(ELECTRON_IPC_PREFIX_RE, "")
    .replace(RPC_FAILED_PREFIX_RE, "")
    .trim();
  const lower = cleaned.toLowerCase();

  if (
    rpcCode === "auth_error" ||
    rpcCode === "unauthorized" ||
    lower.includes("unauthorized") ||
    lower.includes("invalid token")
  ) {
    return "Authentication failed. Please reconnect to the Mare engine.";
  }

  if (
    rpcCode === "overloaded" ||
    lower.includes("server overloaded")
  ) {
    return "The Mare engine is temporarily overloaded. Please wait a moment and try again.";
  }

  if (
    rpcCode === "rate_limited" ||
    lower.includes("rate limit") ||
    lower.includes("429")
  ) {
    return "Rate limited by the Mare engine. Please wait a moment and try again.";
  }

  if (
    rpcCode === "disconnected" ||
    lower.includes("not connected") ||
    lower.includes("connection closed") ||
    lower.includes("websocket is not open") ||
    lower.includes("econnrefused")
  ) {
    return "Disconnected from the Mare engine. Reconnecting…";
  }

  if (lower.includes("timed out") || lower.includes("timeout")) {
    return "Request timed out. The Mare engine may be busy or unresponsive.";
  }

  if (
    rpcCode === "not_loaded" ||
    rpcCode === "session_not_found" ||
    lower.includes("notloaded") ||
    lower.includes("not loaded")
  ) {
    return "This session is no longer loaded. Try switching away and re-opening it.";
  }

  if (
    rpcCode === "busy" ||
    rpcCode === "turn_in_progress" ||
    lower.includes("already running")
  ) {
    return "The session is currently busy. Wait for the turn to finish or stop it first.";
  }

  if (rpcCode === "cancelled") {
    return "Operation was cancelled.";
  }

  if (!cleaned) {
    return fallback;
  }

  if (cleaned.length > 220) {
    return `${cleaned.slice(0, 217).trimEnd()}…`;
  }
  return cleaned;
}

/**
 * Dispatches a global `mare:toast` CustomEvent consumed by the app shell's
 * toast host. Safe to call in SSR / Node test environments.
 */
export function emitToast(detail: MareToastDetail): void {
  if (
    typeof window === "undefined" ||
    typeof window.dispatchEvent !== "function"
  ) {
    return;
  }
  try {
    window.dispatchEvent(
      new CustomEvent<MareToastDetail>("mare:toast", { detail }),
    );
  } catch {
    // Ignore environments without CustomEvent constructor support
  }
}

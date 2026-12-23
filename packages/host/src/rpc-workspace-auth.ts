import path from "node:path";
import type { JsonRpcId, JsonRpcMessage } from "@mare-gui/contracts";

export interface DisposableSocketLike {
  readyState: number;
  removeAllListeners(): unknown;
  on(event: "error", listener: (err: Error) => void): unknown;
  close(code?: number, data?: string): void;
  terminate(): void;
}

/**
 * Safely tears down a `ws` socket by removing listeners and immediately attaching a
 * no-op `error` listener BEFORE calling `close()`/`terminate()`, preventing unhandled
 * next-tick `ws` error events from crashing the host process.
 */
export function safelyDisposeSocket(
  socket: DisposableSocketLike,
  mode: "close" | "terminate" = "terminate",
  code = 1000,
  reason?: string,
): void {
  try {
    socket.removeAllListeners();
    socket.on("error", () => {
      // Absorb late/next-tick socket errors during teardown.
    });
    if (
      mode === "close" &&
      (socket.readyState === 0 || socket.readyState === 1)
    ) {
      socket.close(code, reason);
    } else {
      socket.terminate();
    }
  } catch {
    // Ignore errors from already-closed sockets.
  }
}

export const DISCOVERY_RPC_METHODS = new Set([
  "initialize",
  "session.list",
  "session.create",
  "session.load",
  "session.get",
  "workspace.get",
]);

const MAX_TRACKED_REQUESTS = 512;

function serializeRpcId(id: JsonRpcId): string {
  return `${typeof id}:${String(id)}`;
}

/**
 * Correlates outbound discovery/session JSON-RPC request IDs with inbound successful
 * (non-error) responses so workspace roots are ONLY authorized after `mare` confirms them.
 * Arbitrary outbound `params.cwd` / `params.root` values are never trusted.
 */
export class CorrelatedWorkspaceAuthorizer {
  private readonly pending = new Map<string, string>();

  trackOutboundRequest(msg: JsonRpcMessage): void {
    if (
      !("method" in msg) ||
      typeof msg.method !== "string" ||
      !("id" in msg) ||
      (typeof msg.id !== "string" && typeof msg.id !== "number")
    ) {
      return;
    }
    if (!DISCOVERY_RPC_METHODS.has(msg.method)) {
      return;
    }
    if (this.pending.size >= MAX_TRACKED_REQUESTS) {
      const oldestKey = this.pending.keys().next().value;
      if (oldestKey !== undefined) {
        this.pending.delete(oldestKey);
      }
    }
    this.pending.set(serializeRpcId(msg.id), msg.method);
  }

  trackOutboundFrame(rawText: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawText);
    } catch {
      return;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return;
    }
    this.trackOutboundRequest(parsed as JsonRpcMessage);
  }

  consumeInboundResponse(
    msg: JsonRpcMessage,
    authorizeRoot: (root: string) => void,
  ): string[] {
    if (
      "method" in msg ||
      !("id" in msg) ||
      (typeof msg.id !== "string" && typeof msg.id !== "number")
    ) {
      return [];
    }
    const key = serializeRpcId(msg.id);
    const method = this.pending.get(key);
    if (method === undefined) {
      return [];
    }
    this.pending.delete(key);

    // Reject error responses — only successful responses with a result object authorize roots.
    if (
      "error" in msg ||
      !("result" in msg) ||
      !msg.result ||
      typeof msg.result !== "object"
    ) {
      return [];
    }

    const result = msg.result as Record<string, unknown>;
    const authorized: string[] = [];
    const add = (candidate: unknown) => {
      if (typeof candidate === "string" && candidate.trim().length > 0) {
        authorizeRoot(candidate);
        authorized.push(path.resolve(candidate.trim()));
      }
    };

    if (method === "initialize") {
      if (result.session && typeof result.session === "object") {
        add((result.session as Record<string, unknown>).cwd);
      }
    } else if (method === "session.list") {
      const items = Array.isArray(result.data)
        ? result.data
        : Array.isArray(result.sessions)
          ? result.sessions
          : [];
      for (const item of items) {
        if (item && typeof item === "object") {
          add((item as Record<string, unknown>).cwd);
        }
      }
    } else if (
      method === "session.create" ||
      method === "session.load" ||
      method === "session.get"
    ) {
      add(result.cwd);
      if (result.session && typeof result.session === "object") {
        add((result.session as Record<string, unknown>).cwd);
      }
    } else if (method === "workspace.get") {
      add(result.root);
    }

    return authorized;
  }

  consumeInboundFrame(
    rawText: string,
    authorizeRoot: (root: string) => void,
  ): string[] {
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawText);
    } catch {
      return [];
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return [];
    }
    return this.consumeInboundResponse(
      parsed as JsonRpcMessage,
      authorizeRoot,
    );
  }

  clear(): void {
    this.pending.clear();
  }
}

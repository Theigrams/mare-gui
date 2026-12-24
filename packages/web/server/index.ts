import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import http, {
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import type { AddressInfo, Socket } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createGitChangesSource } from "@mare-gui/changes";
import type { ChangeSection } from "@mare-gui/contracts";
import WebSocket, { WebSocketServer } from "ws";
import {
  CorrelatedWorkspaceAuthorizer,
  EMPTY_CUSTOM_CSS_FALLBACK,
  MareHostManager,
  WorkspacePtyManager,
  WorkspaceTerminalRunner,
  ensureUserGuiStyleDir,
  getUserStyleStatus,
  listWorkspaceDir,
  readHostToken,
  readWorkspaceFile,
  resolveLaunchCwd,
  resolveSafeUserAssetPath,
  resolveUserGuiConfigDir,
  safelyDisposeSocket,
  searchWorkspaceFiles,
  statWorkspaceFile,
  validateLoopbackUrl,
} from "@mare-gui/host";
import {
  GATEWAY_BOOTSTRAP_HEADER,
  GATEWAY_SESSION_COOKIE,
  GATEWAY_TOKEN_HEADER,
  assertLoopbackBindHost,
  resolveStaticAssetPath,
  validateGatewayRequestHeaders,
  validateGatewaySessionAuth,
  verifyRealPathInsideRoot,
} from "./security.js";

export {
  GATEWAY_BOOTSTRAP_HEADER,
  GATEWAY_SESSION_COOKIE,
  GATEWAY_TOKEN_HEADER,
  assertLoopbackBindHost,
  resolveStaticAssetPath,
  validateGatewayRequestHeaders,
  validateGatewaySessionAuth,
  verifyRealPathInsideRoot,
} from "./security.js";

export interface WebGatewayOptions {
  /** Loopback bind host (defaults to `127.0.0.1`). Non-loopback hosts are rejected. */
  host?: string;
  /** Port to listen on (defaults to `PORT` env or `3090`; `0` assigns an ephemeral port). */
  port?: number;
  /** Directory containing built `packages/web/dist/` static assets. */
  staticDir?: string;
  /** Optional existing loopback `mare` WebSocket URL (`ws://127.0.0.1:<port>/rpc`). */
  mareWsUrl?: string;
  /** Optional host token file path when attaching to an external `mare` instance. */
  tokenFilePath?: string;
  /** Optional static token override (defaults to `MARE_TOKEN`). */
  mareToken?: string;
  /** Optional override path to `mare` binary when auto-spawning. */
  mareBin?: string;
  /** Extra CLI args passed to spawned `mare` process. */
  mareArgs?: string[];
  /** Authorized workspace roots permitted for `/api/changes` queries. */
  allowedRoots?: string[];
  /** Optional extra loopback origins allowed (e.g. Vite dev proxy). */
  extraAllowedOrigins?: string[];
  /** Optional explicit gateway session token (defaults to a random 256-bit hex token). */
  gatewaySessionToken?: string;
  /** Optional environment overrides for resolving runtime user styles (`MARE_GUI_CONFIG_DIR`, `MARE_HOME`, `XDG_CONFIG_HOME`, `MARE_GUI_NO_OS_OPEN`). */
  userStyleEnv?: NodeJS.ProcessEnv;
  /** Optional sanitized logger (never receives tokens). */
  log?: (level: "info" | "warn" | "error", message: string) => void;
}

export interface WebGatewayHandle {
  url: string;
  port: number;
  sessionToken: string;
  authorizeWorkspaceRoot: (workspaceRoot: string) => void;
  close: () => Promise<void>;
}

const WS_CLOSE_TOKEN_ROTATED = 4001;
export const MAX_WS_SINGLE_FRAME_BYTES = 32 * 1024 * 1024; // 32 MiB single-frame ceiling (within Mare's 64 MiB limit)
export const MAX_WS_BACKPRESSURE_BYTES = 16 * 1024 * 1024; // 16 MiB queued backpressure cap
export const MAX_PTY_WS_PAYLOAD_BYTES = 5 * 1024 * 1024; // 5 MiB max incoming PTY WS frame
export const MAX_PTY_WS_BACKPRESSURE_BYTES = 8 * 1024 * 1024; // 8 MiB slow-client PTY backpressure cap

export type WsRelayLimitVerdict = "ok" | "frame_too_large" | "backpressure";

/**
 * Separates the single-frame size ceiling from queued backpressure so a single
 * legitimate large message (e.g. multi-image prompt) on an idle socket is never
 * falsely killed by the queued backpressure cap.
 */
export function checkWsRelayLimits(
  bufferedAmount: number,
  frameBytes: number,
  opts?: {
    maxSingleFrameBytes?: number;
    maxBackpressureBytes?: number;
  },
): WsRelayLimitVerdict {
  const maxSingleFrameBytes =
    opts?.maxSingleFrameBytes ?? MAX_WS_SINGLE_FRAME_BYTES;
  const maxBackpressureBytes =
    opts?.maxBackpressureBytes ?? MAX_WS_BACKPRESSURE_BYTES;

  if (frameBytes > maxSingleFrameBytes) {
    return "frame_too_large";
  }
  if (
    bufferedAmount > maxBackpressureBytes ||
    (bufferedAmount > 0 && bufferedAmount + frameBytes > maxBackpressureBytes)
  ) {
    return "backpressure";
  }
  return "ok";
}

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
  ".map": "application/json; charset=utf-8",
};

const currentDir = path.dirname(fileURLToPath(import.meta.url));

function defaultStaticDir(): string {
  const candidates = [
    path.resolve(currentDir, "../dist"),
    path.resolve(currentDir, "../../dist"),
  ];
  for (const candidate of candidates) {
    if (existsSync(path.join(candidate, "index.html"))) {
      return candidate;
    }
  }
  return candidates[0];
}

function normalizeExternalMareWsUrl(rawUrl: string): string {
  const parsed = validateLoopbackUrl(rawUrl, ["ws:", "wss:", "http:", "https:"]);
  if (parsed.protocol === "http:") parsed.protocol = "ws:";
  if (parsed.protocol === "https:") parsed.protocol = "wss:";
  if (parsed.pathname === "/" || parsed.pathname === "") {
    parsed.pathname = "/rpc";
  }
  return parsed.href;
}

const MAX_TERMINAL_BODY_BYTES = 16 * 1024;

class BodyTooLargeError extends Error {
  constructor() {
    super(`Request body exceeds maximum size of ${MAX_TERMINAL_BODY_BYTES} bytes`);
  }
}

async function readJsonBody(
  req: IncomingMessage,
  maxBytes = MAX_TERMINAL_BODY_BYTES,
): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    totalBytes += buf.byteLength;
    if (totalBytes > maxBytes) {
      throw new BodyTooLargeError();
    }
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString("utf8");
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("Invalid JSON request body");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Request body must be a JSON object");
  }
  return parsed as Record<string, unknown>;
}

function sendJson(
  res: ServerResponse,
  status: number,
  body: unknown,
): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
  });
  res.end(payload);
}

function rejectUpgrade(socket: Socket, status: number, reason: string): void {
  const statusText =
    status === 403
      ? "Forbidden"
      : status === 404
        ? "Not Found"
        : status === 429
          ? "Too Many Requests"
          : status === 401
            ? "Unauthorized"
            : status === 503
              ? "Service Unavailable"
              : "Bad Gateway";
  const body = JSON.stringify({ error: reason });
  const response = [
    `HTTP/1.1 ${status} ${statusText}`,
    "Content-Type: application/json; charset=utf-8",
    `Content-Length: ${Buffer.byteLength(body)}`,
    "Connection: close",
    "",
    body,
  ].join("\r\n");
  try {
    socket.write(response);
  } catch {
    // ignore broken pipe
  }
  socket.destroy();
}

/**
 * Starts the same-origin local Web gateway bound strictly to loopback (`127.0.0.1:<port>`):
 * - Validates `Host`, `Origin`, and `Sec-Fetch-Site` on every HTTP & WS request.
 * - Serves built `packages/web/dist/` static assets with SPA fallback.
 * - Proxies `/rpc` WebSocket to local `mare`, injecting `Authorization: Bearer <token>` server-side.
 * - Serves read-only `/api/changes` and `/api/changes/patch` via `@mare-gui/changes`.
 */
export async function startWebGateway(
  options: WebGatewayOptions = {},
): Promise<WebGatewayHandle> {
  const bindHost = assertLoopbackBindHost(options.host ?? "127.0.0.1");
  const requestedPort =
    options.port !== undefined
      ? options.port
      : process.env.PORT !== undefined && process.env.PORT !== ""
        ? Number(process.env.PORT)
        : 3090;

  if (
    !Number.isInteger(requestedPort) ||
    requestedPort < 0 ||
    requestedPort > 65535
  ) {
    throw new Error(`Invalid gateway port: ${requestedPort}`);
  }

  const staticDir = options.staticDir ?? defaultStaticDir();
  const extraAllowedOrigins =
    options.extraAllowedOrigins ??
    (process.env.MARE_ALLOWED_ORIGINS
      ? process.env.MARE_ALLOWED_ORIGINS.split(",")
          .map((origin) => origin.trim())
          .filter(Boolean)
      : undefined);
  const log =
    options.log ??
    ((level, message) => {
      if (level === "error") console.error(`[web-gateway] ${message}`);
      else if (level === "warn") console.warn(`[web-gateway] ${message}`);
    });

  const authorizedRoots = new Set<string>();
  const authorizeWorkspaceRoot = (rootPath: string): void => {
    const trimmed = rootPath.trim();
    if (!trimmed) return;
    authorizedRoots.add(path.resolve(trimmed));
  };

  const launchCwd = resolveLaunchCwd();

  for (const root of options.allowedRoots ?? [launchCwd]) {
    authorizeWorkspaceRoot(root);
  }
  const envAllowedRoots = process.env.MARE_ALLOWED_ROOTS;
  if (envAllowedRoots) {
    for (const part of envAllowedRoots.split(path.delimiter)) {
      authorizeWorkspaceRoot(part);
    }
  }

  const isWorkspaceAuthorized = (workspaceRoot: string): string | null => {
    const resolved = path.resolve(workspaceRoot);
    for (const allowed of authorizedRoots) {
      if (resolved === allowed) {
        return resolved;
      }
    }
    return null;
  };

  const isTerminalCwdAuthorized = (cwd: string): string | null => {
    const resolved = path.resolve(cwd);
    for (const allowed of authorizedRoots) {
      const verified = verifyRealPathInsideRoot(allowed, resolved);
      if (verified !== null) {
        return verified;
      }
    }
    return null;
  };

  const terminalRunner = new WorkspaceTerminalRunner();
  const ptyManager = new WorkspacePtyManager();

  // Upstream mare resolution: either attached via mareWsUrl / MARE_URL, or auto-spawned.
  const externalRawUrl = options.mareWsUrl ?? process.env.MARE_URL?.trim();
  const externalWsUrl = externalRawUrl
    ? normalizeExternalMareWsUrl(externalRawUrl)
    : null;

  const hostManager = externalWsUrl
    ? null
    : new MareHostManager({
        cwd: launchCwd,
        mareBin: options.mareBin,
        extraArgs: options.mareArgs,
        staticToken: options.mareToken,
        log,
      });

  const resolveUpstreamConnection = async (
    forceTokenRefresh = false,
  ): Promise<{ wsUrl: string; token: string }> => {
    if (externalWsUrl) {
      const staticToken = options.mareToken ?? process.env.MARE_TOKEN;
      if (options.tokenFilePath) {
        const token = await readHostToken(
          { tokenSource: "file", tokenFilePath: options.tokenFilePath },
          staticToken,
        );
        return { wsUrl: externalWsUrl, token };
      }
      if (!staticToken?.trim()) {
        throw new Error(
          "External MARE_URL requires either tokenFilePath or MARE_TOKEN",
        );
      }
      return { wsUrl: externalWsUrl, token: staticToken.trim() };
    }

    if (!hostManager) {
      throw new Error("mare host manager is not configured");
    }

    let endpoint = hostManager.getEndpoint();
    if (!endpoint) {
      endpoint = await hostManager.start();
    } else if (forceTokenRefresh) {
      await hostManager.refreshToken();
      endpoint = hostManager.getEndpoint()!;
    }
    return { wsUrl: endpoint.wsUrl, token: endpoint.token };
  };

  const gatewaySessionToken =
    options.gatewaySessionToken?.trim() || randomBytes(32).toString("hex");
  const getUserStyleEnv = (): NodeJS.ProcessEnv =>
    options.userStyleEnv ? { ...process.env, ...options.userStyleEnv } : process.env;

  const openFolderInOsBestEffort = (dirPath: string, env: NodeJS.ProcessEnv): void => {
    if (env.MARE_GUI_NO_OS_OPEN === "1") return;
    let cmd: string;
    let args: string[];
    if (process.platform === "darwin") {
      cmd = "open";
      args = [dirPath];
    } else if (process.platform === "win32") {
      cmd = "explorer.exe";
      args = [dirPath];
    } else {
      if (!env.DISPLAY && !env.WAYLAND_DISPLAY) return;
      cmd = "xdg-open";
      args = [dirPath];
    }
    try {
      const child = spawn(cmd, args, {
        detached: true,
        stdio: "ignore",
        windowsHide: true,
      });
      child.on("error", () => {
        // Best-effort OS opener; ignore failures in headless environments.
      });
      child.unref();
    } catch {
      // Ignore spawn errors in restricted/headless environments.
    }
  };

  const requireGatewaySessionAuth = (
    req: IncomingMessage,
    res: ServerResponse,
  ): boolean => {
    const auth = validateGatewaySessionAuth(req.headers, gatewaySessionToken);
    if (!auth.ok) {
      sendJson(res, auth.status, { error: auth.reason });
      return false;
    }
    return true;
  };

  let boundPort = requestedPort;
  let closed = false;
  const activeSockets = new Set<WebSocket>();
  const inFlightUpgradeSockets = new Set<Socket>();
  const inFlightUpstreams = new Set<WebSocket>();
  const rpcWss = new WebSocketServer({
    noServer: true,
    maxPayload: MAX_WS_SINGLE_FRAME_BYTES,
  });
  const ptyWss = new WebSocketServer({
    noServer: true,
    maxPayload: MAX_PTY_WS_PAYLOAD_BYTES,
  });

  const server = http.createServer((req, res) => {
    void handleHttpRequest(req, res).catch((err) => {
      log(
        "error",
        `Unhandled HTTP error: ${err instanceof Error ? err.message : String(err)}`,
      );
      if (!res.headersSent) {
        sendJson(res, 500, { error: "Internal server error" });
      }
    });
  });

  const handleHttpRequest = async (
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> => {
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(req.url ?? "/", `http://127.0.0.1:${boundPort}`);
    } catch {
      sendJson(res, 400, { error: "Malformed request URL" });
      return;
    }

    const pathname = parsedUrl.pathname;
    const isApi = pathname.startsWith("/api/") || pathname === "/rpc";
    const validation = validateGatewayRequestHeaders(req.headers, {
      boundPort,
      isApiOrWs: isApi,
      extraAllowedOrigins,
    });
    if (!validation.ok) {
      sendJson(res, validation.status, { error: validation.reason });
      return;
    }

    if (
      (req.method === "GET" || req.method === "HEAD") &&
      (pathname === "/readyz" || pathname === "/healthz")
    ) {
      if (req.method === "HEAD") {
        res.writeHead(200);
        res.end();
      } else {
        sendJson(res, 200, { status: "ready" });
      }
      return;
    }

    // Same-origin browser session bootstrap for gateway-protected FS & git-discard APIs.
    // Never exposes the upstream `mare` host Bearer token.
    if (req.method === "GET" && pathname === "/api/gateway/session") {
      const bootstrapHeader = req.headers[GATEWAY_BOOTSTRAP_HEADER];
      if (typeof bootstrapHeader !== "string" || bootstrapHeader.trim() !== "1") {
        sendJson(res, 403, { error: "Missing gateway bootstrap header" });
        return;
      }
      const payload = JSON.stringify({ token: gatewaySessionToken });
      res.writeHead(200, {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
        "Referrer-Policy": "no-referrer",
        "Set-Cookie": `${GATEWAY_SESSION_COOKIE}=${gatewaySessionToken}; HttpOnly; SameSite=Strict; Path=/`,
      });
      res.end(payload);
      return;
    }

    // Read-only Git workspace changes API
    if (req.method === "GET" && pathname === "/api/changes") {
      const workspaceRoot = parsedUrl.searchParams.get("workspaceRoot")?.trim();
      if (!workspaceRoot) {
        sendJson(res, 400, { error: "Missing workspaceRoot query parameter" });
        return;
      }
      const authorized = isWorkspaceAuthorized(workspaceRoot);
      if (!authorized) {
        sendJson(res, 403, { error: "Workspace root is not authorized" });
        return;
      }
      const source = createGitChangesSource({
        allowedRoots: Array.from(authorizedRoots),
      });
      const snapshot = await source.listChanges(authorized);
      sendJson(res, 200, snapshot);
      return;
    }

    if (req.method === "GET" && pathname === "/api/changes/patch") {
      const workspaceRoot = parsedUrl.searchParams.get("workspaceRoot")?.trim();
      // Preserve leading/trailing spaces in filePath (do not `.trim()` filenames).
      const filePath = parsedUrl.searchParams.get("filePath");
      const stagedParam = parsedUrl.searchParams.get("staged");
      const staged = stagedParam === "1" || stagedParam === "true";

      if (!workspaceRoot || filePath === null || filePath.length === 0) {
        sendJson(res, 400, {
          error: "Missing workspaceRoot or filePath query parameter",
        });
        return;
      }
      const authorized = isWorkspaceAuthorized(workspaceRoot);
      if (!authorized) {
        sendJson(res, 403, { error: "Workspace root is not authorized" });
        return;
      }
      const source = createGitChangesSource({
        allowedRoots: Array.from(authorizedRoots),
      });
      const patch = await source.getFilePatch(authorized, filePath, staged);
      sendJson(res, 200, patch);
      return;
    }

    if (req.method === "POST" && pathname === "/api/changes/discard-file") {
      if (!requireGatewaySessionAuth(req, res)) return;
      let body: Record<string, unknown>;
      try {
        body = await readJsonBody(req, 64 * 1024);
      } catch (err) {
        if (err instanceof BodyTooLargeError) {
          sendJson(res, 413, { error: err.message });
        } else {
          sendJson(res, 400, {
            error: err instanceof Error ? err.message : "Invalid request body",
          });
        }
        return;
      }
      const workspaceRoot =
        typeof body.workspaceRoot === "string" ? body.workspaceRoot.trim() : "";
      const filePath = typeof body.filePath === "string" ? body.filePath : "";
      const rawSection = body.section;
      let section: ChangeSection | undefined;
      if (rawSection !== undefined) {
        if (
          rawSection !== "staged" &&
          rawSection !== "unstaged" &&
          rawSection !== "untracked"
        ) {
          sendJson(res, 400, { error: "Invalid change section" });
          return;
        }
        section = rawSection;
      }
      if (!workspaceRoot || filePath.length === 0) {
        sendJson(res, 400, {
          error: "Missing workspaceRoot or filePath in request body",
        });
        return;
      }
      const authorized = isWorkspaceAuthorized(workspaceRoot);
      if (!authorized) {
        sendJson(res, 403, { error: "Workspace root is not authorized" });
        return;
      }
      const source = createGitChangesSource({
        allowedRoots: Array.from(authorizedRoots),
      });
      if (!source.discardFile) {
        sendJson(res, 501, { error: "discardFile is not supported" });
        return;
      }
      try {
        await source.discardFile(authorized, filePath, section);
        sendJson(res, 200, { ok: true });
      } catch (err) {
        sendJson(res, 400, {
          error: err instanceof Error ? err.message : "Failed to discard file",
        });
      }
      return;
    }

    if (req.method === "POST" && pathname === "/api/changes/discard-hunk") {
      if (!requireGatewaySessionAuth(req, res)) return;
      let body: Record<string, unknown>;
      try {
        body = await readJsonBody(req, 2 * 1024 * 1024);
      } catch (err) {
        if (err instanceof BodyTooLargeError) {
          sendJson(res, 413, { error: err.message });
        } else {
          sendJson(res, 400, {
            error: err instanceof Error ? err.message : "Invalid request body",
          });
        }
        return;
      }
      const workspaceRoot =
        typeof body.workspaceRoot === "string" ? body.workspaceRoot.trim() : "";
      const filePath = typeof body.filePath === "string" ? body.filePath : "";
      const patch = typeof body.patch === "string" ? body.patch : "";
      const staged = Boolean(body.staged);
      if (!workspaceRoot || filePath.length === 0 || patch.length === 0) {
        sendJson(res, 400, {
          error: "Missing workspaceRoot, filePath, or patch in request body",
        });
        return;
      }
      const authorized = isWorkspaceAuthorized(workspaceRoot);
      if (!authorized) {
        sendJson(res, 403, { error: "Workspace root is not authorized" });
        return;
      }
      const source = createGitChangesSource({
        allowedRoots: Array.from(authorizedRoots),
      });
      if (!source.discardHunk) {
        sendJson(res, 501, { error: "discardHunk is not supported" });
        return;
      }
      try {
        await source.discardHunk(authorized, filePath, patch, staged);
        sendJson(res, 200, { ok: true });
      } catch (err) {
        sendJson(res, 400, {
          error: err instanceof Error ? err.message : "Failed to discard hunk",
        });
      }
      return;
    }

    // Workspace Filesystem API (listDir with isSymlink, read, stat, search)
    if (req.method === "GET" && pathname === "/api/fs/list") {
      if (!requireGatewaySessionAuth(req, res)) return;
      const targetPath = parsedUrl.searchParams.get("path")?.trim();
      if (!targetPath) {
        sendJson(res, 400, { error: "Missing path query parameter" });
        return;
      }
      try {
        const entries = await listWorkspaceDir(targetPath, authorizedRoots);
        sendJson(res, 200, entries);
      } catch (err) {
        const msg = err instanceof Error ? err.message : "Failed to list directory";
        const status = msg.includes("outside authorized") ? 403 : 400;
        sendJson(res, status, { error: msg });
      }
      return;
    }

    if (req.method === "GET" && pathname === "/api/fs/read") {
      if (!requireGatewaySessionAuth(req, res)) return;
      const targetPath = parsedUrl.searchParams.get("path")?.trim();
      if (!targetPath) {
        sendJson(res, 400, { error: "Missing path query parameter" });
        return;
      }
      const rawMaxBytes = parsedUrl.searchParams.get("maxBytes");
      const parsedMaxBytes = rawMaxBytes ? Number.parseInt(rawMaxBytes, 10) : NaN;
      const maxBytes = Number.isFinite(parsedMaxBytes) ? parsedMaxBytes : undefined;
      try {
        const result = await readWorkspaceFile(targetPath, authorizedRoots, {
          maxBytes,
        });
        sendJson(res, 200, result);
      } catch (err) {
        const msg = err instanceof Error ? err.message : "Failed to read file";
        const status = msg.includes("outside authorized") ? 403 : 400;
        sendJson(res, status, { error: msg });
      }
      return;
    }

    if (req.method === "GET" && pathname === "/api/fs/stat") {
      if (!requireGatewaySessionAuth(req, res)) return;
      const targetPath = parsedUrl.searchParams.get("path")?.trim();
      if (!targetPath) {
        sendJson(res, 400, { error: "Missing path query parameter" });
        return;
      }
      try {
        const result = await statWorkspaceFile(targetPath, authorizedRoots);
        sendJson(res, 200, result);
      } catch (err) {
        const msg = err instanceof Error ? err.message : "Failed to stat path";
        const status = msg.includes("outside authorized") ? 403 : 400;
        sendJson(res, status, { error: msg });
      }
      return;
    }

    if (req.method === "GET" && pathname === "/api/fs/search") {
      if (!requireGatewaySessionAuth(req, res)) return;
      const dirPath =
        parsedUrl.searchParams.get("dirPath")?.trim() ||
        parsedUrl.searchParams.get("path")?.trim() ||
        "";
      const query =
        parsedUrl.searchParams.get("query") ??
        parsedUrl.searchParams.get("q") ??
        "";
      const rawLimit = parsedUrl.searchParams.get("limit");
      const parsedLimit = rawLimit ? Number.parseInt(rawLimit, 10) : NaN;
      const limit = Number.isFinite(parsedLimit) ? parsedLimit : undefined;

      if (!dirPath) {
        sendJson(res, 400, { error: "Missing dirPath query parameter" });
        return;
      }
      try {
        const matches = await searchWorkspaceFiles(
          dirPath,
          query,
          authorizedRoots,
          { limit },
        );
        sendJson(res, 200, matches);
      } catch (err) {
        const msg = err instanceof Error ? err.message : "Failed to search files";
        const status = msg.includes("outside authorized") ? 403 : 400;
        sendJson(res, status, { error: msg });
      }
      return;
    }

    // Workspace Terminal runner NDJSON endpoints
    if (req.method === "POST" && pathname === "/api/terminal/run") {
      let body: Record<string, unknown>;
      try {
        body = await readJsonBody(req, MAX_TERMINAL_BODY_BYTES);
      } catch (err) {
        if (err instanceof BodyTooLargeError) {
          sendJson(res, 413, { error: err.message });
        } else {
          sendJson(res, 400, {
            error: err instanceof Error ? err.message : "Invalid request body",
          });
        }
        return;
      }

      const cwd = typeof body.cwd === "string" ? body.cwd.trim() : "";
      const command = typeof body.command === "string" ? body.command : "";
      if (!cwd || !command.trim()) {
        sendJson(res, 400, { error: "Missing cwd or command in request body" });
        return;
      }
      const authorizedCwd = isTerminalCwdAuthorized(cwd);
      if (!authorizedCwd) {
        sendJson(res, 403, { error: "Working directory is not authorized" });
        return;
      }

      let activeRunId: string | null = null;
      let headersWritten = false;
      let streamFinished = false;
      let clientDisconnected = false;
      const pendingLines: string[] = [];

      const writeNdjsonLine = (obj: unknown) => {
        if (streamFinished || res.writableEnded || res.destroyed) return;
        const line = `${JSON.stringify(obj)}\n`;
        if (!headersWritten) {
          pendingLines.push(line);
          return;
        }
        try {
          res.write(line);
        } catch {
          // Client socket closed mid-write.
        }
      };

      const finishStream = () => {
        if (streamFinished) return;
        streamFinished = true;
        if (headersWritten && !res.writableEnded && !res.destroyed) {
          res.end();
        }
      };

      const onClientDisconnect = () => {
        if (streamFinished) return;
        clientDisconnected = true;
        if (activeRunId) {
          void terminalRunner.killCommand(activeRunId);
        }
      };
      res.once("close", onClientDisconnect);

      try {
        const started = await terminalRunner.runCommand(authorizedCwd, command, {
          onChunk: (ev) => {
            writeNdjsonLine({
              type: "chunk",
              runId: ev.runId,
              stream: ev.stream,
              data: ev.data,
            });
          },
          onExit: (ev) => {
            writeNdjsonLine({
              type: "exit",
              runId: ev.runId,
              exitCode: ev.exitCode,
              signal: ev.signal,
            });
            finishStream();
          },
        });

        activeRunId = started.runId;
        if (clientDisconnected || res.destroyed) {
          void terminalRunner.killCommand(activeRunId);
          finishStream();
          return;
        }

        res.writeHead(200, {
          "Content-Type": "application/x-ndjson; charset=utf-8",
          "Cache-Control": "no-store",
          "X-Content-Type-Options": "nosniff",
          "Referrer-Policy": "no-referrer",
          "X-Accel-Buffering": "no",
        });
        headersWritten = true;
        res.write(`${JSON.stringify({ type: "started", runId: activeRunId })}\n`);
        for (const bufferedLine of pendingLines) {
          if (!res.writableEnded && !res.destroyed) {
            res.write(bufferedLine);
          }
        }
        pendingLines.length = 0;
        if (streamFinished && !res.writableEnded && !res.destroyed) {
          res.end();
        }
      } catch (err) {
        res.off("close", onClientDisconnect);
        if (!res.headersSent) {
          sendJson(res, 400, {
            error:
              err instanceof Error
                ? err.message
                : "Failed to start terminal command",
          });
        } else {
          finishStream();
        }
      }
      return;
    }

    if (req.method === "POST" && pathname === "/api/terminal/kill") {
      let body: Record<string, unknown>;
      try {
        body = await readJsonBody(req, MAX_TERMINAL_BODY_BYTES);
      } catch (err) {
        if (err instanceof BodyTooLargeError) {
          sendJson(res, 413, { error: err.message });
        } else {
          sendJson(res, 400, {
            error: err instanceof Error ? err.message : "Invalid request body",
          });
        }
        return;
      }
      const runId = typeof body.runId === "string" ? body.runId.trim() : "";
      if (!runId) {
        sendJson(res, 400, { error: "Missing runId in request body" });
        return;
      }
      await terminalRunner.killCommand(runId);
      sendJson(res, 200, { ok: true });
      return;
    }

    if (req.method === "GET" && pathname === "/api/user-styles/status") {
      const status = await getUserStyleStatus(getUserStyleEnv());
      sendJson(res, 200, status);
      return;
    }

    if (req.method === "POST" && pathname === "/api/user-styles/open-folder") {
      const env = getUserStyleEnv();
      const status = await ensureUserGuiStyleDir(env);
      openFolderInOsBestEffort(status.configDir, env);
      sendJson(res, 200, status);
      return;
    }

    if (pathname.startsWith("/api/")) {
      sendJson(res, 404, { error: "Unknown API endpoint" });
      return;
    }

    // Runtime user custom CSS & local fonts (/user-assets/*).
    // Inspect the raw request path before WHATWG URL dot-segment collapsing so
    // `/user-assets/%2e%2e/...` and `/user-assets/../...` always return 403.
    const rawRequestPath = (req.url ?? "/").split(/[?#]/, 1)[0] ?? "/";
    if (
      pathname === "/user-assets" ||
      pathname.startsWith("/user-assets/") ||
      rawRequestPath === "/user-assets" ||
      rawRequestPath.startsWith("/user-assets/")
    ) {
      if (req.method !== "GET" && req.method !== "HEAD") {
        sendJson(res, 405, { error: "Method Not Allowed" });
        return;
      }
      const rawSubPath = rawRequestPath.startsWith("/user-assets/")
        ? rawRequestPath.slice("/user-assets/".length)
        : "";
      let decodedSubPath: string;
      try {
        decodedSubPath = decodeURIComponent(rawSubPath);
      } catch {
        sendJson(res, 400, { error: "Malformed asset path" });
        return;
      }
      const resolved = resolveSafeUserAssetPath(
        resolveUserGuiConfigDir(getUserStyleEnv()),
        decodedSubPath,
      );
      if (!resolved.ok) {
        if (resolved.status === 404 && decodedSubPath === "custom.css") {
          const buf = Buffer.from(EMPTY_CUSTOM_CSS_FALLBACK, "utf8");
          res.writeHead(200, {
            "Content-Type": "text/css; charset=utf-8",
            "Content-Length": buf.byteLength,
            "Cache-Control": "no-store",
            "X-Content-Type-Options": "nosniff",
            "Referrer-Policy": "no-referrer",
          });
          if (req.method === "HEAD") {
            res.end();
          } else {
            res.end(buf);
          }
          return;
        }
        sendJson(res, resolved.status, {
          error: resolved.status === 403 ? "Forbidden path" : "Not Found",
        });
        return;
      }

      try {
        const content = await readFile(resolved.filePath);
        res.writeHead(200, {
          "Content-Type": resolved.contentType,
          "Content-Length": content.byteLength,
          "Cache-Control": "no-store",
          "X-Content-Type-Options": "nosniff",
          "Referrer-Policy": "no-referrer",
        });
        if (req.method === "HEAD") {
          res.end();
        } else {
          res.end(content);
        }
      } catch {
        sendJson(res, 404, { error: "Not Found" });
      }
      return;
    }

    // Static assets (GET / HEAD only)
    if (req.method !== "GET" && req.method !== "HEAD") {
      sendJson(res, 405, { error: "Method Not Allowed" });
      return;
    }

    const resolvedAsset = resolveStaticAssetPath(staticDir, pathname);
    if (!resolvedAsset) {
      sendJson(res, 403, { error: "Forbidden path" });
      return;
    }

    let targetFile = resolvedAsset;
    try {
      const info = await stat(targetFile);
      if (info.isDirectory()) {
        targetFile = path.join(targetFile, "index.html");
      }
    } catch {
      const hasExtension = path.extname(pathname) !== "";
      const indexFallback = path.join(path.resolve(staticDir), "index.html");
      if (!hasExtension && existsSync(indexFallback)) {
        targetFile = indexFallback;
      } else {
        sendJson(res, 404, { error: "Not Found" });
        return;
      }
    }

    // Enforce realpathSync containment on final resolved file (including directory index / SPA fallback).
    const verifiedFile = verifyRealPathInsideRoot(staticDir, targetFile);
    if (!verifiedFile) {
      sendJson(res, 403, { error: "Forbidden path" });
      return;
    }

    try {
      const content = await readFile(verifiedFile);
      const ext = path.extname(verifiedFile).toLowerCase();
      const contentType = MIME_TYPES[ext] ?? "application/octet-stream";
      res.writeHead(200, {
        "Content-Type": contentType,
        "Content-Length": content.byteLength,
        "X-Content-Type-Options": "nosniff",
        "Referrer-Policy": "no-referrer",
        "Cache-Control":
          ext === ".html" ? "no-cache" : "public, max-age=31536000, immutable",
      });
      if (req.method === "HEAD") {
        res.end();
      } else {
        res.end(content);
      }
    } catch {
      sendJson(res, 404, { error: "Not Found" });
    }
  };

  server.on("upgrade", (req: IncomingMessage, socket: Socket, head: Buffer) => {
    if (closed) {
      rejectUpgrade(socket, 503, "Gateway is shutting down");
      return;
    }

    let parsedUrl: URL;
    try {
      parsedUrl = new URL(req.url ?? "/", `http://127.0.0.1:${boundPort}`);
    } catch {
      rejectUpgrade(socket, 400, "Malformed WebSocket upgrade URL");
      return;
    }

    if (
      parsedUrl.pathname !== "/rpc" &&
      parsedUrl.pathname !== "/api/terminal/pty"
    ) {
      rejectUpgrade(
        socket,
        404,
        "WebSocket upgrade only supported on /rpc and /api/terminal/pty",
      );
      return;
    }

    const validation = validateGatewayRequestHeaders(req.headers, {
      boundPort,
      isApiOrWs: true,
      extraAllowedOrigins,
    });
    if (!validation.ok) {
      rejectUpgrade(socket, validation.status, validation.reason);
      return;
    }

    if (parsedUrl.pathname === "/api/terminal/pty") {
      const cwd = parsedUrl.searchParams.get("cwd")?.trim() ?? "";
      if (!cwd) {
        rejectUpgrade(socket, 400, "Missing cwd query parameter");
        return;
      }
      const authorizedCwd = isTerminalCwdAuthorized(cwd);
      if (!authorizedCwd) {
        rejectUpgrade(socket, 403, "Working directory is not authorized");
        return;
      }

      const rawCols = Number.parseInt(
        parsedUrl.searchParams.get("cols") ?? "",
        10,
      );
      const rawRows = Number.parseInt(
        parsedUrl.searchParams.get("rows") ?? "",
        10,
      );
      const cols = Number.isFinite(rawCols) ? rawCols : undefined;
      const rows = Number.isFinite(rawRows) ? rawRows : undefined;

      try {
        ptyWss.handleUpgrade(req, socket, head, (clientWs) => {
          if (closed) {
            safelyDisposeSocket(clientWs);
            return;
          }
          activeSockets.add(clientWs);

          let sessionId: string | null = null;
          let wsClosed = false;
          let readySent = false;
          const pendingOutbound: string[] = [];
          let pendingOutboundBytes = 0;

          const cleanupSocket = () => {
            if (wsClosed) return;
            wsClosed = true;
            pendingOutbound.length = 0;
            pendingOutboundBytes = 0;
            activeSockets.delete(clientWs);
            if (sessionId) {
              void ptyManager.closePty(sessionId);
            }
          };

          const closeStalledPtyClient = (reason: string) => {
            log("warn", `PTY WebSocket closed: ${reason}`);
            cleanupSocket();
            if (clientWs.readyState === WebSocket.OPEN) {
              clientWs.close(1009, reason);
            } else {
              safelyDisposeSocket(clientWs);
            }
          };

          const sendRawFrame = (raw: string): boolean => {
            if (wsClosed || clientWs.readyState !== WebSocket.OPEN) return false;
            const rawBytes = Buffer.byteLength(raw, "utf8");
            const verdict = checkWsRelayLimits(
              clientWs.bufferedAmount,
              rawBytes,
              {
                maxSingleFrameBytes: MAX_PTY_WS_PAYLOAD_BYTES,
                maxBackpressureBytes: MAX_PTY_WS_BACKPRESSURE_BYTES,
              },
            );
            if (verdict !== "ok") {
              closeStalledPtyClient(
                verdict === "frame_too_large"
                  ? "PTY frame exceeds maximum payload size"
                  : "PTY client backpressure limit exceeded",
              );
              return false;
            }
            try {
              clientWs.send(raw);
              return true;
            } catch {
              // Socket closed mid-send.
              return false;
            }
          };

          const sendFrame = (payload: unknown) => {
            if (wsClosed || clientWs.readyState !== WebSocket.OPEN) return;
            const raw = JSON.stringify(payload);
            if (!readySent) {
              const rawBytes = Buffer.byteLength(raw, "utf8");
              if (pendingOutboundBytes + rawBytes > MAX_PTY_WS_BACKPRESSURE_BYTES) {
                closeStalledPtyClient("PTY pre-ready backpressure limit exceeded");
                return;
              }
              pendingOutbound.push(raw);
              pendingOutboundBytes += rawBytes;
              return;
            }
            sendRawFrame(raw);
          };

          clientWs.on("close", cleanupSocket);
          clientWs.on("error", cleanupSocket);

          clientWs.on("message", (data, isBinary) => {
            if (isBinary || !sessionId) return;
            const text =
              typeof data === "string"
                ? data
                : Buffer.isBuffer(data)
                  ? data.toString("utf8")
                  : Array.isArray(data)
                    ? Buffer.concat(data).toString("utf8")
                    : Buffer.from(data as ArrayBuffer).toString("utf8");
            let msg: Record<string, unknown>;
            try {
              msg = JSON.parse(text) as Record<string, unknown>;
            } catch {
              return;
            }
            if (msg.type === "input" && typeof msg.data === "string") {
              try {
                ptyManager.writePty(sessionId, msg.data);
              } catch (err) {
                sendFrame({
                  type: "error",
                  sessionId,
                  error: err instanceof Error ? err.message : String(err),
                });
              }
            } else if (
              msg.type === "resize" &&
              typeof msg.cols === "number" &&
              typeof msg.rows === "number"
            ) {
              ptyManager.resizePty(sessionId, msg.cols, msg.rows);
            } else if (msg.type === "close") {
              void ptyManager.closePty(sessionId);
            }
          });

          void ptyManager
            .openPty(
              authorizedCwd,
              { cols, rows },
              {
                onData: (ev) => {
                  sendFrame({
                    type: "data",
                    sessionId: ev.sessionId,
                    data: ev.data,
                  });
                },
                onExit: (ev) => {
                  sendFrame({
                    type: "exit",
                    sessionId: ev.sessionId,
                    exitCode: ev.exitCode,
                    signal: ev.signal,
                  });
                  if (clientWs.readyState === WebSocket.OPEN) {
                    clientWs.close(1000, "PTY exited");
                  }
                },
              },
            )
            .then((info) => {
              sessionId = info.sessionId;
              if (wsClosed || closed || clientWs.readyState !== WebSocket.OPEN) {
                void ptyManager.closePty(info.sessionId);
                return;
              }
              readySent = true;
              const readySentOk = sendRawFrame(
                JSON.stringify({
                  type: "ready",
                  sessionId: info.sessionId,
                  shell: info.shell,
                  cwd: info.cwd,
                }),
              );
              if (readySentOk) {
                for (const frame of pendingOutbound) {
                  if (!sendRawFrame(frame)) {
                    break;
                  }
                }
              }
              pendingOutbound.length = 0;
              pendingOutboundBytes = 0;
            })
            .catch((err) => {
              const reason =
                err instanceof Error ? err.message : "Failed to open PTY";
              if (clientWs.readyState === WebSocket.OPEN) {
                clientWs.send(
                  JSON.stringify({ type: "error", error: reason }),
                );
                clientWs.close(1011, reason.slice(0, 120));
              } else {
                safelyDisposeSocket(clientWs);
              }
              activeSockets.delete(clientWs);
            });
        });
      } catch {
        if (!socket.destroyed) {
          socket.destroy();
        }
      }
      return;
    }

    inFlightUpgradeSockets.add(socket);
    const releaseUpgradeSocket = () => {
      inFlightUpgradeSockets.delete(socket);
    };
    socket.once("close", releaseUpgradeSocket);
    socket.once("error", releaseUpgradeSocket);

    void (async () => {
      let upstreamInfo: { wsUrl: string; token: string };
      try {
        upstreamInfo = await resolveUpstreamConnection(false);
      } catch (err) {
        releaseUpgradeSocket();
        if (closed || socket.destroyed) {
          socket.destroy();
          return;
        }
        log(
          "error",
          `Failed to prepare mare upstream for /rpc: ${err instanceof Error ? err.message : String(err)}`,
        );
        rejectUpgrade(socket, 502, "mare backend is unavailable");
        return;
      }

      if (closed || socket.destroyed) {
        releaseUpgradeSocket();
        socket.destroy();
        return;
      }

      const connectUpstream = (
        wsUrl: string,
        token: string,
        allowAuthRetry: boolean,
      ) => {
        if (closed || socket.destroyed) {
          releaseUpgradeSocket();
          socket.destroy();
          return;
        }

        const upstream = new WebSocket(wsUrl, {
          headers: {
            Authorization: `Bearer ${token}`,
          },
          perMessageDeflate: false,
          handshakeTimeout: 10_000,
          maxPayload: MAX_WS_SINGLE_FRAME_BYTES,
        });
        inFlightUpstreams.add(upstream);

        let upgraded = false;

        upstream.once("unexpected-response", (_upReq, upRes) => {
          inFlightUpstreams.delete(upstream);
          const status = upRes.statusCode ?? 502;
          upRes.resume();
          safelyDisposeSocket(upstream);
          if (closed || socket.destroyed) {
            releaseUpgradeSocket();
            socket.destroy();
            return;
          }
          if (status === 429) {
            releaseUpgradeSocket();
            rejectUpgrade(socket, 429, "mare backend rate limited");
            return;
          }
          if ((status === 401 || status === 403) && allowAuthRetry) {
            void resolveUpstreamConnection(true)
              .then((refreshed) => {
                if (closed || socket.destroyed) {
                  releaseUpgradeSocket();
                  socket.destroy();
                  return;
                }
                connectUpstream(refreshed.wsUrl, refreshed.token, false);
              })
              .catch(() => {
                releaseUpgradeSocket();
                if (!socket.destroyed) {
                  rejectUpgrade(socket, 401, "mare backend authentication failed");
                }
              });
            return;
          }
          releaseUpgradeSocket();
          rejectUpgrade(
            socket,
            status === 401 || status === 403 ? status : 502,
            `mare backend rejected upgrade (HTTP ${status})`,
          );
        });

        upstream.once("error", (err) => {
          inFlightUpstreams.delete(upstream);
          if (!upgraded) {
            releaseUpgradeSocket();
            if (!closed && !socket.destroyed) {
              log("warn", `Upstream mare WS error during handshake: ${err.message}`);
              rejectUpgrade(socket, 502, "Unable to reach mare backend");
            }
          }
        });

        upstream.once("open", () => {
          if (closed || socket.destroyed) {
            inFlightUpstreams.delete(upstream);
            releaseUpgradeSocket();
            safelyDisposeSocket(upstream);
            socket.destroy();
            return;
          }

          let upgradeCompleted = false;
          const cleanupOrphanedUpstream = () => {
            if (upgradeCompleted) return;
            inFlightUpstreams.delete(upstream);
            releaseUpgradeSocket();
            safelyDisposeSocket(upstream);
          };

          // Keep `upstream` in `inFlightUpstreams` until `wss.handleUpgrade` invokes
          // its success callback; if `handleUpgrade` rejects (e.g., bad WS headers/key)
          // and closes `socket` without invoking the callback, tear down `upstream` immediately.
          socket.once("close", cleanupOrphanedUpstream);
          upstream.once("close", () => {
            if (!upgradeCompleted) {
              inFlightUpstreams.delete(upstream);
            }
          });

          try {
            rpcWss.handleUpgrade(req, socket, head, (clientWs) => {
              upgradeCompleted = true;
              upgraded = true;
              socket.off("close", cleanupOrphanedUpstream);
              inFlightUpstreams.delete(upstream);
              releaseUpgradeSocket();

              if (closed) {
                safelyDisposeSocket(clientWs);
                safelyDisposeSocket(upstream);
                return;
              }
              activeSockets.add(clientWs);
              activeSockets.add(upstream);
              const rpcTracker = new CorrelatedWorkspaceAuthorizer();

              const cleanup = () => {
                activeSockets.delete(clientWs);
                activeSockets.delete(upstream);
                rpcTracker.clear();
              };

              const closeOnRelayLimit = (
                verdict: Exclude<WsRelayLimitVerdict, "ok">,
              ) => {
                const reason =
                  verdict === "frame_too_large"
                    ? "Message exceeds maximum frame size"
                    : "Backpressure buffer limit exceeded";
                log("warn", `WebSocket relay closed: ${reason}`);
                cleanup();
                if (clientWs.readyState === WebSocket.OPEN) {
                  clientWs.close(1009, reason);
                } else {
                  safelyDisposeSocket(clientWs);
                }
                if (upstream.readyState === WebSocket.OPEN) {
                  upstream.close(1011, reason);
                } else {
                  safelyDisposeSocket(upstream);
                }
              };

              clientWs.on("message", (data, isBinary) => {
                if (isBinary) {
                  clientWs.close(1003, "Binary frames are not supported");
                  upstream.close(1000);
                  return;
                }
                const text =
                  typeof data === "string"
                    ? data
                    : Buffer.isBuffer(data)
                      ? data.toString("utf8")
                      : Array.isArray(data)
                        ? Buffer.concat(data).toString("utf8")
                        : Buffer.from(data as ArrayBuffer).toString("utf8");

                if (upstream.readyState === WebSocket.OPEN) {
                  const payloadBytes = Buffer.byteLength(text, "utf8");
                  const verdict = checkWsRelayLimits(
                    upstream.bufferedAmount,
                    payloadBytes,
                  );
                  if (verdict !== "ok") {
                    closeOnRelayLimit(verdict);
                    return;
                  }
                  rpcTracker.trackOutboundFrame(text);
                  upstream.send(text);
                }
              });

              upstream.on("message", (data, isBinary) => {
                if (isBinary) return;
                const text =
                  typeof data === "string"
                    ? data
                    : Buffer.isBuffer(data)
                      ? data.toString("utf8")
                      : Array.isArray(data)
                        ? Buffer.concat(data).toString("utf8")
                        : Buffer.from(data as ArrayBuffer).toString("utf8");

                rpcTracker.consumeInboundFrame(text, authorizeWorkspaceRoot);

                if (clientWs.readyState === WebSocket.OPEN) {
                  const payloadBytes = Buffer.byteLength(text, "utf8");
                  const verdict = checkWsRelayLimits(
                    clientWs.bufferedAmount,
                    payloadBytes,
                  );
                  if (verdict !== "ok") {
                    closeOnRelayLimit(verdict);
                    return;
                  }
                  clientWs.send(text);
                }
              });

              clientWs.on("close", (code, reason) => {
                cleanup();
                if (
                  upstream.readyState === WebSocket.OPEN ||
                  upstream.readyState === WebSocket.CONNECTING
                ) {
                  const safeCode =
                    code >= 1000 && code <= 4999 && code !== 1005 && code !== 1006
                      ? code
                      : 1000;
                  upstream.close(safeCode, reason.toString("utf8").slice(0, 120));
                }
              });

              upstream.on("close", (code, reason) => {
                cleanup();
                if (code === WS_CLOSE_TOKEN_ROTATED && hostManager) {
                  // Pre-refresh token file on disk so client's immediate reconnect succeeds.
                  void hostManager.refreshToken().catch(() => {});
                }
                if (
                  clientWs.readyState === WebSocket.OPEN ||
                  clientWs.readyState === WebSocket.CONNECTING
                ) {
                  const safeCode =
                    code >= 1000 && code <= 4999 && code !== 1005 && code !== 1006
                      ? code
                      : 1000;
                  clientWs.close(safeCode, reason.toString("utf8").slice(0, 120));
                }
              });

              clientWs.on("error", () => {
                cleanup();
                safelyDisposeSocket(upstream);
              });

              upstream.on("error", () => {
                cleanup();
                if (clientWs.readyState === WebSocket.OPEN) {
                  clientWs.close(1011, "Upstream connection error");
                } else {
                  safelyDisposeSocket(clientWs);
                }
              });
            });
          } catch {
            socket.off("close", cleanupOrphanedUpstream);
            cleanupOrphanedUpstream();
            if (!socket.destroyed) {
              socket.destroy();
            }
          }
        });
      };

      connectUpstream(upstreamInfo.wsUrl, upstreamInfo.token, true);
    })();
  });

  await new Promise<void>((resolve, reject) => {
    const onError = (err: Error) => {
      server.removeListener("listening", onListening);
      reject(err);
    };
    const onListening = () => {
      server.removeListener("error", onError);
      const addr = server.address() as AddressInfo | null;
      if (addr && typeof addr.port === "number") {
        boundPort = addr.port;
      }
      resolve();
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(requestedPort, bindHost);
  });

  const displayHost = bindHost.includes(":") ? `[${bindHost}]` : bindHost;
  const url = `http://${displayHost}:${boundPort}`;

  let closePromise: Promise<void> | null = null;
  const close = (): Promise<void> => {
    if (closePromise) return closePromise;
    closed = true;

    closePromise = (async () => {
      for (const sock of inFlightUpgradeSockets) {
        try {
          sock.destroy();
        } catch {
          // ignore
        }
      }
      inFlightUpgradeSockets.clear();

      for (const ws of inFlightUpstreams) {
        safelyDisposeSocket(ws);
      }
      inFlightUpstreams.clear();

      for (const ws of activeSockets) {
        rpcWss.clients.delete(ws);
        ptyWss.clients.delete(ws);
        safelyDisposeSocket(ws);
      }
      activeSockets.clear();

      for (const ws of rpcWss.clients) {
        rpcWss.clients.delete(ws);
        safelyDisposeSocket(ws);
      }
      for (const ws of ptyWss.clients) {
        ptyWss.clients.delete(ws);
        safelyDisposeSocket(ws);
      }

      // Dispose managed mare child and active terminal runs immediately in parallel with
      // HTTP/WS teardown, and force-close idle/keep-alive HTTP connections so server.close() never stalls.
      const hostDispose = hostManager ? hostManager.dispose() : Promise.resolve();
      const terminalDispose = terminalRunner.disposeAll();
      const ptyDispose = ptyManager.disposeAll();
      const rpcWssClose = new Promise<void>((resolve) => {
        rpcWss.close(() => resolve());
      });
      const ptyWssClose = new Promise<void>((resolve) => {
        ptyWss.close(() => resolve());
      });
      const serverClose = new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
      server.closeIdleConnections?.();
      server.closeAllConnections?.();

      await Promise.all([
        hostDispose,
        terminalDispose,
        ptyDispose,
        rpcWssClose,
        ptyWssClose,
        serverClose,
      ]);
    })();

    return closePromise;
  };

  return {
    url,
    port: boundPort,
    sessionToken: gatewaySessionToken,
    authorizeWorkspaceRoot,
    close,
  };
}

// Run standalone CLI gateway when executed directly (`tsx server/index.ts` or `node dist-server/index.js`).
const isDirectExecution =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isDirectExecution) {
  void startWebGateway()
    .then((gateway) => {
      console.info(`[mare-gui] Web gateway listening on ${gateway.url}`);
      const shutdown = (signal: NodeJS.Signals) => {
        console.info(`[mare-gui] Received ${signal}, shutting down gateway...`);
        void gateway.close().finally(() => {
          process.exit(0);
        });
      };
      process.on("SIGINT", () => shutdown("SIGINT"));
      process.on("SIGTERM", () => shutdown("SIGTERM"));
      process.on("SIGHUP", () => shutdown("SIGHUP"));
    })
    .catch((err) => {
      console.error(
        `[mare-gui] Failed to start web gateway: ${err instanceof Error ? err.message : String(err)}`,
      );
      process.exit(1);
    });
}

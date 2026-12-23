import { timingSafeEqual } from "node:crypto";
import { lstatSync, realpathSync } from "node:fs";
import type { IncomingHttpHeaders } from "node:http";
import path from "node:path";

export const GATEWAY_TOKEN_HEADER = "x-mare-gateway-token";
export const GATEWAY_BOOTSTRAP_HEADER = "x-mare-gateway-bootstrap";
export const GATEWAY_SESSION_COOKIE = "mare_gw_session";

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

export interface GatewayHeaderValidationOptions {
  /** Bound TCP port of the local gateway server. */
  boundPort: number;
  /** Whether this request targets an API or WebSocket endpoint (stricter Sec-Fetch-Site check). */
  isApiOrWs?: boolean;
  /** Optional additional loopback origins allowed (e.g. Vite dev server proxying in dev mode). */
  extraAllowedOrigins?: readonly string[];
}

export type GatewayHeaderValidationResult =
  | { ok: true }
  | { ok: false; status: number; reason: string };

/**
 * Enforces that the Web gateway ONLY ever binds to a loopback interface.
 * Refuses wildcard (`0.0.0.0`, `::`, `*`) and non-loopback hosts.
 */
export function assertLoopbackBindHost(host?: string): string {
  const candidate = (host ?? "127.0.0.1").trim();
  if (!candidate) return "127.0.0.1";
  const normalized = candidate.toLowerCase();
  if (
    normalized === "127.0.0.1" ||
    normalized === "localhost" ||
    normalized === "::1"
  ) {
    return normalized === "localhost" ? "127.0.0.1" : normalized;
  }
  if (normalized === "[::1]") {
    return "::1";
  }
  throw new Error(
    `mare-gui web gateway refuses non-loopback bind host "${candidate}"; use 127.0.0.1 or ::1`,
  );
}

function parseHostHeader(
  rawHost: string,
): { hostname: string; port: number | null; normalized: string } | null {
  const trimmed = rawHost.trim();
  if (!trimmed || /[\s/\\@?]/.test(trimmed)) {
    return null;
  }
  try {
    const parsed = new URL(`http://${trimmed}`);
    if (parsed.username !== "" || parsed.password !== "") {
      return null;
    }
    const hostname = parsed.hostname.toLowerCase();
    const port = parsed.port ? Number(parsed.port) : null;
    if (
      port !== null &&
      (!Number.isInteger(port) || port < 1 || port > 65535)
    ) {
      return null;
    }
    return {
      hostname,
      port,
      normalized: parsed.host.toLowerCase(),
    };
  } catch {
    return null;
  }
}

function parseLoopbackOrigin(
  rawOrigin: string,
): { origin: string; host: string; hostname: string; port: number | null } | null {
  const trimmed = rawOrigin.trim();
  if (!trimmed || trimmed.toLowerCase() === "null") {
    return null;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return null;
    }
    if (
      parsed.username !== "" ||
      parsed.password !== "" ||
      parsed.pathname !== "/" ||
      parsed.search !== "" ||
      parsed.hash !== ""
    ) {
      return null;
    }
    const hostname = parsed.hostname.toLowerCase();
    if (!LOOPBACK_HOSTS.has(hostname)) {
      return null;
    }
    const port = parsed.port
      ? Number(parsed.port)
      : parsed.protocol === "https:"
        ? 443
        : 80;
    return {
      origin: parsed.origin.toLowerCase(),
      host: parsed.host.toLowerCase(),
      hostname,
      port,
    };
  } catch {
    return null;
  }
}

function firstHeader(
  value: string | string[] | undefined,
): string | undefined {
  if (Array.isArray(value)) return value[0];
  return value;
}

/**
 * Validates incoming HTTP / WebSocket upgrade headers against DNS rebinding,
 * cross-site CSRF, null origins, and cross-origin access.
 */
export function validateGatewayRequestHeaders(
  headers: IncomingHttpHeaders,
  options: GatewayHeaderValidationOptions,
): GatewayHeaderValidationResult {
  // 1. Reject cross-site requests immediately via Sec-Fetch-Site.
  const secFetchSite = firstHeader(headers["sec-fetch-site"])?.trim().toLowerCase();
  if (secFetchSite) {
    if (secFetchSite === "cross-site") {
      return {
        ok: false,
        status: 403,
        reason: "Cross-site request rejected (Sec-Fetch-Site: cross-site)",
      };
    }
    if (
      options.isApiOrWs &&
      secFetchSite !== "same-origin" &&
      secFetchSite !== "none"
    ) {
      // Allow explicit extraAllowedOrigins (dev Vite proxy) only if Origin matches below.
      if (!options.extraAllowedOrigins?.length) {
        return {
          ok: false,
          status: 403,
          reason: `Disallowed Sec-Fetch-Site "${secFetchSite}" for gateway API/RPC`,
        };
      }
    }
  }

  // 2. Validate Host header (loopback + matching bound port, or explicit dev loopback origin host).
  const rawHost = firstHeader(headers.host);
  if (!rawHost) {
    return { ok: false, status: 403, reason: "Missing Host header" };
  }
  const parsedHost = parseHostHeader(rawHost);
  if (!parsedHost || !LOOPBACK_HOSTS.has(parsedHost.hostname)) {
    return {
      ok: false,
      status: 403,
      reason: `Disallowed Host header "${rawHost}"`,
    };
  }
  const effectiveHostPort = parsedHost.port ?? 80;
  let hostMatchesExtraOrigin = false;
  if (effectiveHostPort !== options.boundPort && options.extraAllowedOrigins?.length) {
    for (const allowed of options.extraAllowedOrigins) {
      const parsedAllowed = parseLoopbackOrigin(allowed);
      if (parsedAllowed && parsedAllowed.host === parsedHost.normalized) {
        hostMatchesExtraOrigin = true;
        break;
      }
    }
  }
  if (effectiveHostPort !== options.boundPort && !hostMatchesExtraOrigin) {
    return {
      ok: false,
      status: 403,
      reason: `Host port mismatch (${effectiveHostPort} != ${options.boundPort})`,
    };
  }

  // 3. Validate Origin header when present (always present on browser WS & cross-origin fetch).
  const rawOrigin = firstHeader(headers.origin);
  if (rawOrigin !== undefined) {
    const parsedOrigin = parseLoopbackOrigin(rawOrigin);
    if (!parsedOrigin) {
      return {
        ok: false,
        status: 403,
        reason: `Disallowed Origin header "${rawOrigin}"`,
      };
    }

    const sameOriginMatch = parsedOrigin.host === parsedHost.normalized;
    let extraMatch = false;
    if (!sameOriginMatch && options.extraAllowedOrigins?.length) {
      for (const allowed of options.extraAllowedOrigins) {
        const parsedAllowed = parseLoopbackOrigin(allowed);
        if (parsedAllowed && parsedAllowed.origin === parsedOrigin.origin) {
          extraMatch = true;
          break;
        }
      }
    }

    if (!sameOriginMatch && !extraMatch) {
      return {
        ok: false,
        status: 403,
        reason: `Cross-origin request rejected ("${rawOrigin}" != "${rawHost}")`,
      };
    }
  }

  return { ok: true };
}

function constantTimeTokenMatch(provided: string, expected: string): boolean {
  const a = Buffer.from(provided, "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.byteLength === 0 || a.byteLength !== b.byteLength) {
    return false;
  }
  return timingSafeEqual(a, b);
}

/**
 * Validates the per-instance Web Gateway session token (carried via
 * `X-Mare-Gateway-Token` or `Authorization: Bearer <token>`) using
 * constant-time comparison to protect sensitive filesystem and destructive
 * git-discard endpoints against CSRF and unauthenticated local calls.
 */
export function validateGatewaySessionAuth(
  headers: IncomingHttpHeaders,
  expectedToken: string,
): GatewayHeaderValidationResult {
  const headerToken = firstHeader(headers[GATEWAY_TOKEN_HEADER])?.trim();
  let provided = headerToken;
  if (!provided) {
    const authHeader = firstHeader(headers.authorization)?.trim();
    if (authHeader && /^Bearer\s+/i.test(authHeader)) {
      provided = authHeader.replace(/^Bearer\s+/i, "").trim();
    }
  }
  if (!provided || !constantTimeTokenMatch(provided, expectedToken)) {
    return {
      ok: false,
      status: 401,
      reason: "Missing or invalid gateway session token",
    };
  }
  return { ok: true };
}

/**
 * Verifies with `fs.realpathSync` that an existing file/directory stays strictly
 * inside `staticDir` after resolving all symlinks. Returns the canonical real path
 * if contained, or `null` on symlink escape / broken symlink / missing root.
 */
export function verifyRealPathInsideRoot(
  staticDir: string,
  targetPath: string,
): string | null {
  try {
    const realRoot = realpathSync(path.resolve(staticDir));
    const realTarget = realpathSync(targetPath);
    const rel = path.relative(realRoot, realTarget);
    if (rel.startsWith("..") || path.isAbsolute(rel)) {
      return null;
    }
    return realTarget;
  } catch {
    return null;
  }
}

/**
 * Safely resolves a URL pathname inside `staticDir`, returning `null` on lexical
 * traversal attempts or symlinks that escape `staticDir`.
 */
export function resolveStaticAssetPath(
  staticDir: string,
  urlPathname: string,
): string | null {
  if (urlPathname.includes("\0")) return null;
  let decoded: string;
  try {
    decoded = decodeURIComponent(urlPathname);
  } catch {
    return null;
  }
  if (decoded.includes("\0")) return null;

  const rootDir = path.resolve(staticDir);
  const relative = decoded.replace(/^\/+/, "");
  const resolved = path.resolve(rootDir, relative || "index.html");
  const rel = path.relative(rootDir, resolved);
  if (rel.startsWith("..") || path.isAbsolute(rel)) {
    return null;
  }

  // If the target exists (including as a symlink), enforce realpathSync containment.
  let entryExists = false;
  try {
    lstatSync(resolved);
    entryExists = true;
  } catch {
    entryExists = false;
  }
  if (entryExists) {
    return verifyRealPathInsideRoot(rootDir, resolved);
  }

  return resolved;
}

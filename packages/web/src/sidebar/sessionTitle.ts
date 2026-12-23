export const UNTITLED_SESSION_TITLE = "New session";

export interface SessionTitleInput {
  sessionId?: string | null;
  name?: string | null;
  title?: string | null;
}

const OPAQUE_SESSION_ID_PATTERNS: readonly RegExp[] = [
  // Standard UUID (v1–v7)
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
  // Bare 16+ char hexadecimal identifier
  /^[0-9a-f]{16,}$/i,
  // 26-char Crockford base32 ULID
  /^[0-9A-HJKMNP-TV-Z]{26}$/,
  // Prefixed opaque session/thread identifier (e.g. ses_01HY..., sess-a1b2c3d4)
  /^(?:ses|sess|session|conv|thread)[_-][0-9a-zA-Z_-]{8,}$/i,
];

/**
 * Detects raw opaque session identifiers (UUIDs, ULIDs, long hex strings,
 * or prefixed IDs) that should never be displayed as human session titles.
 */
export function isOpaqueSessionId(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed) return true;
  if (/\s/.test(trimmed)) return false;
  return OPAQUE_SESSION_ID_PATTERNS.some((pattern) => pattern.test(trimmed));
}

/**
 * Returns a clean human-readable display title for a session.
 * Falls back to `"New session"` whenever the session name/title is missing,
 * whitespace-only, equal to `sessionId`, or an opaque UUID/hex/prefixed ID.
 */
export function getSessionDisplayTitle(
  session: SessionTitleInput | null | undefined,
  fallback: string = UNTITLED_SESSION_TITLE,
): string {
  if (!session) return fallback;
  const raw = (session.name ?? session.title ?? "").trim();
  if (!raw) return fallback;
  if (raw.toLowerCase() === "session") return fallback;
  const sid = session.sessionId?.trim();
  if (sid && raw === sid) return fallback;
  if (isOpaqueSessionId(raw)) return fallback;
  return raw;
}

/**
 * Resolves the TitleBar display title consistently with SessionRail:
 * - Active session with missing/opaque/placeholder ("Session") title -> "New session"
 * - No active session -> falls back to "New session" if title is empty/"Session", else trimmed title (e.g. "mare")
 */
export function getTitleBarDisplayTitle(
  title: string | null | undefined,
  sessionId?: string | null,
): string {
  if (sessionId) {
    return getSessionDisplayTitle({ sessionId, title });
  }
  const trimmed = (title ?? "").trim();
  if (!trimmed || trimmed.toLowerCase() === "session") {
    return UNTITLED_SESSION_TITLE;
  }
  return trimmed;
}

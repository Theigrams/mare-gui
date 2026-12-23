export type NetworkPermissionMode = "off" | "open" | "custom";

export interface ClassifiedNetworkPermission {
  mode: NetworkPermissionMode;
  /** Original non-boolean allowlist value when `mode === "custom"`. */
  allowlist?: unknown;
}

/**
 * Classifies Mare's `plugins.permissions.network` option into 3 distinct states:
 * - `false` / `undefined` / `null` -> `"off"`
 * - `true` -> `"open"`
 * - Any non-boolean value (object allowlist, array of domains, string rule) -> `"custom"`
 *
 * Ensures a custom allowlist is NEVER misrepresented as Off.
 */
export function classifyNetworkPermission(
  raw: unknown,
): ClassifiedNetworkPermission {
  if (raw === true) {
    return { mode: "open" };
  }
  if (raw === false || raw === undefined || raw === null) {
    return { mode: "off" };
  }
  return { mode: "custom", allowlist: raw };
}

/**
 * Extracts normalized hostname/domain entries from a Mare network allowlist value
 * (supports string[], `{ allow: string[] }`, `{ hosts: string[] }`, `{ domains: string[] }`,
 * or comma/newline-separated string).
 */
export function extractNetworkAllowlistHosts(raw: unknown): string[] {
  if (typeof raw === "string") {
    return parseNetworkAllowlistInput(raw);
  }
  if (Array.isArray(raw)) {
    return raw
      .filter((v): v is string => typeof v === "string")
      .map((v) => v.trim())
      .filter(Boolean);
  }
  if (raw && typeof raw === "object") {
    const rec = raw as Record<string, unknown>;
    const listCandidate = rec.allow ?? rec.hosts ?? rec.domains;
    if (Array.isArray(listCandidate)) {
      return listCandidate
        .filter((v): v is string => typeof v === "string")
        .map((v) => v.trim())
        .filter(Boolean);
    }
  }
  return [];
}

/**
 * Parses comma-, semicolon-, or newline-separated hostnames/domains into a deduplicated list.
 */
export function parseNetworkAllowlistInput(text: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of text.split(/[\n,;]+/)) {
    const cleaned = part.trim();
    if (!cleaned || seen.has(cleaned)) continue;
    seen.add(cleaned);
    out.push(cleaned);
  }
  return out;
}

/**
 * Serializes a list of allowed hostnames back into Mare's `plugins.permissions.network`
 * representation, preserving existing object shape (`allow` / `hosts` / `domains`) when present
 * and defaulting to `{ allow: hosts }`.
 */
export function serializeNetworkAllowlist(
  hosts: string[],
  existingRaw?: unknown,
): unknown {
  if (Array.isArray(existingRaw)) {
    return hosts;
  }
  if (existingRaw && typeof existingRaw === "object") {
    const rec = existingRaw as Record<string, unknown>;
    if (Array.isArray(rec.hosts)) return { ...rec, hosts };
    if (Array.isArray(rec.domains)) return { ...rec, domains: hosts };
    return { ...rec, allow: hosts };
  }
  return { allow: hosts };
}

/**
 * Formats Mare permission mode labels consistently as `Read only`, `Auto`, `Bypass`
 * (avoiding shouty all-caps labels like `AUTO`).
 */
export function formatSettingsPermissionLabel(mode: {
  name: string;
  label?: string;
}): string {
  const key = (mode.name || mode.label || "").trim().toLowerCase();
  if (key === "read-only" || key === "readonly" || key === "read_only") {
    return "Read only";
  }
  if (key === "auto") {
    return "Auto";
  }
  if (key === "bypass" || key === "full-access" || key === "full_access") {
    return "Bypass";
  }
  const raw = (mode.label || mode.name).trim();
  if (!raw) return mode.name;
  // Convert ALL-CAPS labels (e.g. "AUTO", "READ ONLY") to clean sentence case
  if (raw === raw.toUpperCase() && /[A-Z]/.test(raw)) {
    const lowered = raw.replace(/[_-]+/g, " ").toLowerCase();
    return lowered.charAt(0).toUpperCase() + lowered.slice(1);
  }
  return raw;
}

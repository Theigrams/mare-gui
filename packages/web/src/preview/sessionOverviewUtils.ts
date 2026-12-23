export function splitPath(p: string): { dir: string; base: string } {
  const normalized = p.replace(/\\/g, "/");
  const idx = normalized.lastIndexOf("/");
  if (idx === -1) return { dir: "", base: normalized };
  return { dir: normalized.slice(0, idx + 1), base: normalized.slice(idx + 1) };
}

/**
 * Format a parent directory path for narrow overview rows using leading
 * ellipsis that preserves the trailing 1–2 parent directory segments so
 * sibling files with identical basenames (e.g., multiple `SKILL.md` files)
 * stay immediately distinguishable.
 */
export function formatParentDirForDisplay(dir: string, maxChars = 32): string {
  if (!dir) return "";
  const normalized = dir.replace(/\\/g, "/");
  const hasTrailingSlash = normalized.endsWith("/");
  const suffix = hasTrailingSlash ? "/" : "";
  const segments = normalized.split("/").filter(Boolean);

  if (segments.length === 0) {
    return normalized === "/" ? "/" : "";
  }

  if (segments.length <= 2 && normalized.length <= maxChars) {
    return normalized;
  }

  if (segments.length >= 2) {
    const twoSegs = `…/${segments.slice(-2).join("/")}${suffix}`;
    if (twoSegs.length <= maxChars) {
      return twoSegs;
    }
  }

  if (segments.length > 1) {
    return `…/${segments[segments.length - 1]}${suffix}`;
  }

  return normalized;
}

import type { WorkspaceFsEntry } from "@mare-gui/contracts";
import { resolveWorkspaceFilePath } from "../app/desktopBridge.js";
import {
  highlightCodeHtml,
  inferLanguageFromPath,
  splitHighlightedHtmlByLine,
  type HljsApi,
} from "../conversation/highlight.js";

const MARKDOWN_EXTENSIONS = new Set([
  "md",
  "markdown",
  "mdx",
  "mdown",
  "mkd",
]);

/**
 * Returns true if the given file path has a Markdown extension
 * (`.md`, `.markdown`, `.mdx`, `.mdown`, `.mkd`, case-insensitive).
 */
export interface ParsedFileFilterQuery {
  mode: "filter" | "content";
  term: string;
}

/**
 * Parses the `FilesPreviewView` toolbar query:
 * - Queries starting with `?` (e.g. `? divide`) switch to debounced in-file
 *   content search (`WorkspaceFsSource.searchFiles`).
 * - All other queries filter the directory tree by filename.
 */
export function parseFileFilterQuery(raw: string): ParsedFileFilterQuery {
  const trimmedStart = raw.trimStart();
  if (trimmedStart.startsWith("?")) {
    return {
      mode: "content",
      term: trimmedStart.slice(1).trim(),
    };
  }
  return {
    mode: "filter",
    term: raw.trim(),
  };
}

export function isMarkdownFilePath(filePath: string | null | undefined): boolean {
  if (!filePath) return false;
  const clean = filePath.trim().split(/[?#]/)[0] ?? "";
  const base = clean.split(/[\\/]/).pop()?.toLowerCase() ?? "";
  const dot = base.lastIndexOf(".");
  if (dot <= 0 || dot === base.length - 1) return false;
  return MARKDOWN_EXTENSIONS.has(base.slice(dot + 1));
}

export type MarkdownFileViewMode = "preview" | "code";

/**
 * Picks the initial view mode when opening a file in `FilesPreviewView`:
 * - Markdown files opened without an explicit target line default to `"preview"`.
 * - Markdown files opened WITH an explicit target line (`line > 0`) default to
 *   `"code"` so line-jump links scroll to and highlight the exact source line.
 * - Non-Markdown files always use `"code"`.
 */
export function getDefaultMarkdownViewMode(
  filePath: string | null | undefined,
  targetLine?: number | null,
): MarkdownFileViewMode {
  if (!isMarkdownFilePath(filePath)) return "code";
  if (typeof targetLine === "number" && targetLine > 0) return "code";
  return "preview";
}

export interface MarkdownFrontmatterEntry {
  key: string;
  value: string;
}

export interface ParsedMarkdownDocument {
  frontmatter: MarkdownFrontmatterEntry[] | null;
  rawFrontmatter: string | null;
  body: string;
}

const FRONTMATTER_OPEN_RE = /^---[ \t]*$/;
const FRONTMATTER_CLOSE_RE = /^(?:---|\.\.\.)[ \t]*$/;
const YAML_TOP_LEVEL_KEY_RE =
  /^([A-Za-z0-9_.-]+(?:[ \t]+[A-Za-z0-9_.-]+)*)[ \t]*:(?:[ \t]+(.*)|[ \t]*)$/;

function stripQuotes(value: string): string {
  const trimmed = value.trim();
  if (trimmed.length >= 2) {
    if (
      (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
      (trimmed.startsWith("'") && trimmed.endsWith("'"))
    ) {
      return trimmed.slice(1, -1);
    }
  }
  return trimmed;
}

function formatInlineYamlValue(rawValue: string): string {
  const trimmed = rawValue.trim();
  if (!trimmed) return "";
  // Format compact inline flow array `[a, "b", c]` -> `a, b, c`
  if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
    const inner = trimmed.slice(1, -1).trim();
    if (!inner) return "[]";
    return inner
      .split(",")
      .map((item) => stripQuotes(item))
      .filter((item) => item.length > 0)
      .join(", ");
  }
  return stripQuotes(trimmed);
}

/**
 * Extracts optional YAML frontmatter (`---\n...\n---`) from the top of a
 * Markdown document without mistaking horizontal rules (`---`) or unclosed
 * delimiters for frontmatter.
 */
export function parseMarkdownFrontmatter(
  source: string,
): ParsedMarkdownDocument {
  if (!source) {
    return { frontmatter: null, rawFrontmatter: null, body: "" };
  }

  const withoutBom = source.startsWith("\uFEFF") ? source.slice(1) : source;
  const normalized = withoutBom.replace(/\r\n/g, "\n");
  const lines = normalized.split("\n");

  if (lines.length < 3 || !FRONTMATTER_OPEN_RE.test(lines[0] ?? "")) {
    return { frontmatter: null, rawFrontmatter: null, body: source };
  }

  // Locate closing `---` or `...` delimiter
  let closeIdx = -1;
  for (let i = 1; i < lines.length; i++) {
    if (FRONTMATTER_CLOSE_RE.test(lines[i] ?? "")) {
      closeIdx = i;
      break;
    }
  }
  if (closeIdx === -1) {
    return { frontmatter: null, rawFrontmatter: null, body: source };
  }

  const fmLines = lines.slice(1, closeIdx);
  const entries: MarkdownFrontmatterEntry[] = [];
  let currentKey: string | null = null;
  let currentInline = "";
  let continuationLines: string[] = [];

  const flushCurrent = () => {
    if (currentKey === null) return;
    let value = "";
    const isBlockScalar =
      currentInline === "|" ||
      currentInline === ">" ||
      currentInline === "|-" ||
      currentInline === ">-" ||
      currentInline === "|+" ||
      currentInline === ">+";

    if (continuationLines.length > 0) {
      const nonEmpty = continuationLines
        .map((l) => l.trim())
        .filter((l) => l.length > 0 && !l.startsWith("#"));
      if (nonEmpty.length > 0 && nonEmpty.every((l) => /^-\s+/.test(l))) {
        value = nonEmpty
          .map((l) => stripQuotes(l.replace(/^-\s+/, "")))
          .join(", ");
      } else {
        const joined = nonEmpty.join(" ");
        value = isBlockScalar || !currentInline ? joined : `${formatInlineYamlValue(currentInline)} ${joined}`.trim();
      }
    } else if (!isBlockScalar) {
      value = formatInlineYamlValue(currentInline);
    }

    entries.push({ key: currentKey, value: value || "—" });
    currentKey = null;
    currentInline = "";
    continuationLines = [];
  };

  for (const rawLine of fmLines) {
    const trimmed = rawLine.trim();
    if (trimmed.length === 0 || trimmed.startsWith("#")) {
      continue;
    }

    const isIndented = /^[ \t]+/.test(rawLine);
    if (isIndented) {
      if (currentKey === null) {
        // Indented content before any top-level key -> not valid YAML frontmatter
        return { frontmatter: null, rawFrontmatter: null, body: source };
      }
      continuationLines.push(rawLine);
      continue;
    }

    const keyMatch = rawLine.match(YAML_TOP_LEVEL_KEY_RE);
    if (!keyMatch) {
      // Unindented prose/markdown line (e.g. horizontal rule section) -> not frontmatter
      return { frontmatter: null, rawFrontmatter: null, body: source };
    }

    flushCurrent();
    currentKey = keyMatch[1]!.trim();
    currentInline = (keyMatch[2] ?? "").trim();
  }

  flushCurrent();

  if (entries.length === 0) {
    return { frontmatter: null, rawFrontmatter: null, body: source };
  }

  const rawFrontmatter = fmLines.join("\n").trim();
  // Strip a single leading blank line after closing `---` so body starts crisply
  let bodyStartIdx = closeIdx + 1;
  while (
    bodyStartIdx < lines.length &&
    (lines[bodyStartIdx] ?? "").trim().length === 0
  ) {
    bodyStartIdx += 1;
  }
  const body = lines.slice(bodyStartIdx).join("\n");

  return {
    frontmatter: entries,
    rawFrontmatter,
    body,
  };
}

function normalizePosixPath(rawPath: string): string {
  const isAbs = rawPath.startsWith("/");
  const parts = rawPath.split("/");
  const stack: string[] = [];
  for (const part of parts) {
    if (!part || part === ".") continue;
    if (part === "..") {
      if (stack.length > 0 && stack[stack.length - 1] !== "..") {
        stack.pop();
      } else if (!isAbs) {
        stack.push("..");
      }
    } else {
      stack.push(part);
    }
  }
  return `${isAbs ? "/" : ""}${stack.join("/")}` || (isAbs ? "/" : ".");
}

function getParentDirectory(filePath: string): string {
  const normalized = filePath.replace(/\\/g, "/");
  const lastSlash = normalized.lastIndexOf("/");
  if (lastSlash < 0) return "";
  if (lastSlash === 0) return "/";
  return normalized.slice(0, lastSlash);
}

const SYSTEM_ABS_PREFIX_RE =
  /^\/(?:Users|home|root|tmp|var|etc|opt|usr|bin|sbin|Volumes|private)\//;

export interface ResolvedMarkdownLink {
  path: string;
  line?: number;
}

/**
 * Resolves a clicked file link inside a Markdown preview relative to the
 * currently displayed Markdown file's directory (supporting `./`, `../`,
 * nested relative paths, `file://`, `~/`, workspace-root `/docs/...`, and
 * `#L42` / `:42` / `#heading` suffixes).
 *
 * Returns `null` for external URLs (`https://`, `mailto:`, etc.) and
 * same-document anchors (`#overview`).
 */
export function resolveMarkdownRelativeLink(
  currentFilePath: string,
  href: string,
  workspaceRoot?: string | null,
): ResolvedMarkdownLink | null {
  const trimmed = href.trim();
  if (!trimmed || trimmed.startsWith("#")) {
    return null;
  }

  // External / non-file schemes
  if (/^(?:https?|mailto|tel|data|javascript|blob):/i.test(trimmed)) {
    return null;
  }

  let target = trimmed;
  let line: number | undefined;

  // Handle explicit `file://` URI
  if (/^file:\/\//i.test(target)) {
    target = target.slice(7);
    if (target.toLowerCase().startsWith("localhost/")) {
      target = target.slice("localhost".length);
    }
  } else if (target.includes("://")) {
    return null;
  }

  // Extract `#L12(-L20)` line anchor or drop non-line `#heading` fragment
  const hashIdx = target.indexOf("#");
  if (hashIdx >= 0) {
    const fragment = target.slice(hashIdx + 1);
    const lineMatch = fragment.match(/^L(\d+)(?:-L?\d+)?$/i);
    if (lineMatch) {
      const parsed = Number.parseInt(lineMatch[1]!, 10);
      if (Number.isFinite(parsed) && parsed > 0) {
        line = parsed;
      }
    }
    target = target.slice(0, hashIdx);
  }

  // Strip optional query string
  const queryIdx = target.indexOf("?");
  if (queryIdx >= 0) {
    target = target.slice(0, queryIdx);
  }

  // Extract trailing `:line(:col)` suffix if no `#L` was present
  if (line === undefined) {
    const colonMatch = target.match(/:(\d+)(?::\d+)?$/);
    if (colonMatch) {
      const parsed = Number.parseInt(colonMatch[1]!, 10);
      if (Number.isFinite(parsed) && parsed > 0) {
        line = parsed;
        target = target.slice(0, colonMatch.index);
      }
    }
  }

  if (!target) return null;

  try {
    target = decodeURIComponent(target);
  } catch {
    // Keep raw target if percent-encoding is malformed
  }

  const normalizedTarget = target.replace(/\\/g, "/");
  if (!normalizedTarget || normalizedTarget.endsWith("/")) {
    return null;
  }

  let resolvedPath: string;
  if (normalizedTarget === "~" || normalizedTarget.startsWith("~/")) {
    resolvedPath = resolveWorkspaceFilePath(workspaceRoot, normalizedTarget);
  } else if (/^[A-Za-z]:\//.test(normalizedTarget)) {
    resolvedPath = normalizedTarget;
  } else if (normalizedTarget.startsWith("/")) {
    const normRoot = workspaceRoot?.replace(/\/+$/, "") ?? "";
    if (
      normRoot &&
      normRoot.startsWith("/") &&
      normalizedTarget !== normRoot &&
      !normalizedTarget.startsWith(`${normRoot}/`) &&
      !SYSTEM_ABS_PREFIX_RE.test(normalizedTarget)
    ) {
      // Repo-root-relative Markdown link like `/docs/guide.md`
      resolvedPath = normalizePosixPath(`${normRoot}${normalizedTarget}`);
    } else {
      resolvedPath = normalizePosixPath(normalizedTarget);
    }
  } else {
    const parentDir = getParentDirectory(currentFilePath);
    const joined = parentDir
      ? `${parentDir}/${normalizedTarget}`
      : normalizedTarget;
    resolvedPath = normalizePosixPath(joined);
  }

  return line !== undefined ? { path: resolvedPath, line } : { path: resolvedPath };
}

const MAX_FALLBACK_ANCESTORS = 2;
const MAX_FALLBACK_SUBDIRS = 12;
const SKIPPED_FALLBACK_SUBDIRS = new Set([
  "node_modules",
  "dist",
  "dist-types",
  "dist-server",
  "target",
  "build",
  "coverage",
]);
const USER_CONTAINER_DIRS = new Set([
  "desktop",
  "documents",
  "downloads",
  "projects",
  "workspace",
  "workspaces",
  "dev",
  "src",
  "code",
]);

function isSafeAncestorDir(dir: string): boolean {
  if (!dir || dir === "/") return false;
  const segments = dir.split("/").filter(Boolean);
  if (segments.length === 0) return false;
  const first = segments[0];
  // Never probe filesystem root, shallow macOS/Linux user/volume roots
  // (`/Users/<user>`, `/home/<user>`, `/Volumes/<vol>`), or generic user
  // container folders (`/Users/<user>/Desktop`, `/Users/<user>/Documents`, etc.).
  if (first === "Users" || first === "home" || first === "Volumes") {
    if (segments.length < 3) return false;
    if (
      segments.length === 3 &&
      USER_CONTAINER_DIRS.has(segments[2]!.toLowerCase())
    ) {
      return false;
    }
    return true;
  }
  return segments.length >= 2;
}

/**
 * Detects whether an `fs.read` error indicates a missing file path
 * (`fs.not_found`, `ENOENT`, `No such file or directory`).
 */
export function isFileNotFoundError(err: unknown): boolean {
  const message =
    err instanceof Error ? err.message : typeof err === "string" ? err : "";
  return /fs\.not_found|\bENOENT\b|no such file or directory|file not found/i.test(
    message,
  );
}

export type FileFallbackSourceKind = "relative" | "tree" | "absolute";

/**
 * Builds fallback absolute paths to probe when a workspace-relative file read
 * returns `fs.not_found` because `workspaceRoot` points at either a nested
 * package subdirectory (e.g. `.../mare-gui/apps/desktop`) or an umbrella parent
 * directory (e.g. `.../CCH` containing `mare-gui/`).
 *
 * - Strictly disabled for explicit file-tree clicks (`sourceKind === "tree"`)
 *   and explicit outside-root absolute paths (`sourceKind === "absolute"` or
 *   paths not starting with `${workspaceRoot}/`).
 * - Walks up to 2 ancestor directories strictly within repo/workspace scope,
 *   never probing `/`, `/Users/<user>`, or user container directories like
 *   `/Users/<user>/Desktop`.
 * - Appends up to 12 non-hidden 1-level child directory candidates from
 *   `rootSubdirs`.
 */
export function buildFallbackFileCandidates(
  targetPath: string,
  workspaceRoot: string | null | undefined,
  rootSubdirs?: readonly string[],
  sourceKind: FileFallbackSourceKind = "relative",
): string[] {
  if (sourceKind !== "relative") return [];
  if (!workspaceRoot || !targetPath) return [];
  const normRoot = workspaceRoot.replace(/\\/g, "/").replace(/\/+$/, "");
  const normTarget = targetPath.replace(/\\/g, "/").replace(/\/+$/, "");
  if (!normRoot || !normTarget.startsWith(`${normRoot}/`)) {
    return [];
  }

  const relPath = normTarget.slice(normRoot.length + 1);
  if (!relPath) return [];

  const candidates: string[] = [];
  const seen = new Set<string>([normTarget]);

  // 1. Walk upward up to 2 ancestor levels strictly within repo/workspace scope
  let current = normRoot;
  for (let depth = 0; depth < MAX_FALLBACK_ANCESTORS; depth++) {
    const parent = getParentDirectory(current);
    if (!parent || parent === current || !isSafeAncestorDir(parent)) {
      break;
    }
    const candidate = normalizePosixPath(`${parent}/${relPath}`);
    if (!seen.has(candidate)) {
      seen.add(candidate);
      candidates.push(candidate);
    }
    current = parent;
  }

  // 2. Try up to 12 non-hidden 1-level child directories under workspaceRoot
  if (rootSubdirs && rootSubdirs.length > 0) {
    let addedSubdirs = 0;
    for (const rawSubdir of rootSubdirs) {
      if (addedSubdirs >= MAX_FALLBACK_SUBDIRS) break;
      const subdir = rawSubdir.trim().replace(/^\/+|\/+$/g, "");
      if (
        !subdir ||
        subdir.startsWith(".") ||
        subdir.includes("/") ||
        subdir.includes("..") ||
        SKIPPED_FALLBACK_SUBDIRS.has(subdir)
      ) {
        continue;
      }
      const candidate = normalizePosixPath(`${normRoot}/${subdir}/${relPath}`);
      if (!seen.has(candidate)) {
        seen.add(candidate);
        candidates.push(candidate);
        addedSubdirs += 1;
      }
    }
  }

  return candidates;
}

const MAX_BFS_DEPTH = 6;
const MAX_BFS_VISITED_DIRS = 80;
const MAX_SIBLING_REPOS = 10;
const BFS_SKIPPED_DIRS = new Set([
  "node_modules",
  "dist",
  "dist-types",
  "dist-server",
  "target",
  "build",
  "coverage",
  "__pycache__",
  ".venv",
  "venv",
]);

/**
 * Returns the parent directory of `workspaceRoot` ONLY when it is a safe
 * workspace-container directory (e.g. `/Users/alice/projects/umbrella` for
 * `/Users/alice/projects/umbrella/mare-gui`), never `/` or `/Users/<user>/Desktop`.
 */
export function getSafeParentForSiblingLookup(
  workspaceRoot: string | null | undefined,
): string | null {
  if (!workspaceRoot) return null;
  const normRoot = workspaceRoot.replace(/\\/g, "/").replace(/\/+$/, "");
  if (!normRoot) return null;
  const parent = getParentDirectory(normRoot);
  if (!parent || parent === normRoot || !isSafeAncestorDir(parent)) {
    return null;
  }
  return parent;
}

/**
 * Builds candidate paths across up to 10 non-hidden sibling directories under
 * `getSafeParentForSiblingLookup(workspaceRoot)` so cross-repo references
 * (e.g. `crates/mare-protocol/schema.json` in `../mare/`) resolve seamlessly.
 */
export function buildSiblingRepoCandidates(
  targetPath: string,
  workspaceRoot: string | null | undefined,
  siblingDirNames: readonly string[],
): string[] {
  if (!workspaceRoot || !targetPath || siblingDirNames.length === 0) return [];
  const normRoot = workspaceRoot.replace(/\\/g, "/").replace(/\/+$/, "");
  const normTarget = targetPath.replace(/\\/g, "/").replace(/\/+$/, "");
  if (!normRoot || !normTarget.startsWith(`${normRoot}/`)) return [];

  const relPath = normTarget.slice(normRoot.length + 1);
  if (!relPath) return [];

  const parent = getSafeParentForSiblingLookup(normRoot);
  if (!parent) return [];

  const selfName = normRoot.split("/").pop() ?? "";
  const candidates: string[] = [];
  const seen = new Set<string>([normTarget]);

  for (const rawName of siblingDirNames) {
    if (candidates.length >= MAX_SIBLING_REPOS) break;
    const name = rawName.trim().replace(/^\/+|\/+$/g, "");
    if (
      !name ||
      name === selfName ||
      name.startsWith(".") ||
      name.includes("/") ||
      name.includes("..") ||
      BFS_SKIPPED_DIRS.has(name)
    ) {
      continue;
    }
    const candidate = normalizePosixPath(`${parent}/${name}/${relPath}`);
    if (!seen.has(candidate)) {
      seen.add(candidate);
      candidates.push(candidate);
    }
  }
  return candidates;
}

/**
 * Performs a bounded breadth-first walk of `workspaceRoot` (max depth 6, max 80
 * visited directories, skipping hidden & build/vendor dirs) to locate a file
 * whose path ends with `/${relativeTarget}` (e.g. bare basename
 * `liveController.ts` -> `packages/web/src/store/liveController.ts`).
 * Prefers the shallowest, shortest exact suffix match.
 */
export async function findFileBySuffixBfs(
  workspaceRoot: string,
  relativeTarget: string,
  listDir: (dirPath: string) => Promise<WorkspaceFsEntry[]>,
  opts?: {
    maxDepth?: number;
    maxDirs?: number;
    isCancelled?: () => boolean;
  },
): Promise<string | null> {
  const normRoot = workspaceRoot.replace(/\\/g, "/").replace(/\/+$/, "");
  const cleanRel = relativeTarget
    .replace(/\\/g, "/")
    .replace(/^(?:\.\/|\/)+/, "")
    .replace(/\/+$/, "");
  if (!normRoot || !cleanRel) return null;

  const maxDepth = opts?.maxDepth ?? MAX_BFS_DEPTH;
  const maxDirs = opts?.maxDirs ?? MAX_BFS_VISITED_DIRS;
  const suffix = `/${cleanRel}`;

  const queue: Array<{ dir: string; depth: number }> = [
    { dir: normRoot, depth: 0 },
  ];
  const visited = new Set<string>([normRoot]);
  let visitedCount = 0;
  let foundDepth: number | null = null;
  const levelMatches: string[] = [];

  while (queue.length > 0 && visitedCount < maxDirs) {
    if (opts?.isCancelled?.()) return null;
    const current = queue.shift()!;

    // Once we've finished scanning the shallowest depth that found a match, stop
    if (foundDepth !== null && current.depth > foundDepth) {
      break;
    }

    visitedCount += 1;
    let entries: WorkspaceFsEntry[];
    try {
      entries = await listDir(current.dir);
    } catch {
      continue;
    }
    if (opts?.isCancelled?.()) return null;

    for (const entry of entries) {
      if (!entry.name || entry.name.startsWith(".")) continue;
      const normPath = entry.path.replace(/\\/g, "/");
      if (entry.isFile && normPath.endsWith(suffix)) {
        foundDepth = current.depth;
        levelMatches.push(normPath);
      } else if (
        entry.isDirectory &&
        foundDepth === null &&
        current.depth < maxDepth &&
        !BFS_SKIPPED_DIRS.has(entry.name) &&
        !visited.has(normPath)
      ) {
        visited.add(normPath);
        queue.push({ dir: normPath, depth: current.depth + 1 });
      }
    }
  }

  if (levelMatches.length === 0) return null;
  levelMatches.sort((a, b) => a.length - b.length || a.localeCompare(b));
  return levelMatches[0]!;
}

export interface ClassifiedFileReadError {
  kind: "not_found" | "denied" | "other";
  title: string;
  detail: string;
}

/**
 * Converts raw `fs.read` / JSON-RPC errors into calm, human-readable messages
 * so `FilesPreviewView` never dumps raw `RPC fs.read failed [fs.not_found]: ...`.
 */
export function classifyFileReadError(err: unknown): ClassifiedFileReadError {
  const rawMessage =
    err instanceof Error ? err.message : typeof err === "string" ? err : "";
  if (isFileNotFoundError(err)) {
    return {
      kind: "not_found",
      title: "File not found in this workspace",
      detail:
        "This file may have been moved, renamed, or live in another repository.",
    };
  }
  if (
    /EACCES|EPERM|permission denied|access denied|denied|unauthorized|forbidden|outside.*root/i.test(
      rawMessage,
    )
  ) {
    return {
      kind: "denied",
      title: "Access to this file is restricted",
      detail:
        "This path is outside the authorized workspace or blocked by session policy.",
    };
  }
  const cleaned = rawMessage
    .replace(/^RPC\s+[\w.]+\s+failed\s*(?:\[[^\]]+\])?:?\s*/i, "")
    .trim();
  return {
    kind: "other",
    title: "Unable to open file",
    detail: cleaned || "An unexpected error occurred while reading this file.",
  };
}

export const MAX_FILE_HIGHLIGHT_CHARS = 150_000;
export const MAX_FILE_HIGHLIGHT_LINES = 3_000;

export interface HighlightedFileLines {
  language: string;
  highlighted: boolean;
  htmlLines: string[] | null;
  rawLines: string[] | null;
}

/**
 * Highlights file content into balanced per-line HTML spans using the lazy
 * `highlight.js` API when within safe size guards (`<= 150_000` chars and
 * `<= 3_000` lines), falling back cleanly to plain lines for giant or unknown files.
 */
export function highlightFileLines(
  hljsApi: HljsApi | null,
  filePath: string,
  content: string,
): HighlightedFileLines {
  const normalized = content.replace(/\r\n/g, "\n");
  const rawLines = normalized.split("\n");
  const language = inferLanguageFromPath(filePath);

  if (
    hljsApi &&
    language &&
    normalized.length > 0 &&
    normalized.length <= MAX_FILE_HIGHLIGHT_CHARS &&
    rawLines.length <= MAX_FILE_HIGHLIGHT_LINES
  ) {
    const html = highlightCodeHtml(
      hljsApi,
      normalized,
      language,
      MAX_FILE_HIGHLIGHT_CHARS,
    );
    if (html !== null) {
      return {
        language,
        highlighted: true,
        htmlLines: splitHighlightedHtmlByLine(html),
        rawLines: null,
      };
    }
  }

  return {
    language,
    highlighted: false,
    htmlLines: null,
    rawLines,
  };
}

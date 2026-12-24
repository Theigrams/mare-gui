import type {
  InlineDiffData,
  ReasoningTimelineItem,
  SlashCommandInfo,
  ToolCallItem,
  ToolTimelineItem,
} from "@mare-gui/contracts";

export type TurnStatusItem = ReasoningTimelineItem | ToolTimelineItem;

export type FileOpKind = "read" | "edit" | "write";

export type ToolCategory =
  | "shell"
  | "read"
  | "list"
  | "search"
  | "fetch"
  | "edit"
  | "write"
  | "other";

export type TurnRenderEntry =
  | { kind: "reasoning"; item: ReasoningTimelineItem }
  | { kind: "tool"; item: ToolTimelineItem }
  | { kind: "shell_batch"; key: string; tools: ToolCallItem[] }
  | { kind: "tool_batch"; key: string; tools: ToolCallItem[] }
  | { kind: "file_batch"; key: string; filePath: string; tools: ToolCallItem[] };

export interface TurnNavEntry {
  /** 0-based index among user turns in the conversation. */
  turnIndex: number;
  /** Row index inside ThreadView's virtualized rows array. */
  rowIndex: number;
  /** Row / timeline item ID. */
  id: string;
  /** Real Mare item ID when available. */
  mareItemId?: string;
  /** Clean single-line preview of the user prompt. */
  preview: string;
  createdAtMs: number;
}

export interface ThreadRowNavInput {
  kind: "user" | "assistant" | "turn_status" | "system";
  key: string;
  item?: {
    id: string;
    mareItemId?: string;
    text?: string;
    createdAtMs?: number;
    parts?: Array<{ type: string; name?: string }>;
  };
  items?: TurnStatusItem[];
}

export function safeParseToolArgs(
  tool: ToolCallItem,
): Record<string, unknown> | null {
  if (tool.parsedArguments && typeof tool.parsedArguments === "object") {
    return tool.parsedArguments;
  }
  if (!tool.argumentsText) return null;
  try {
    const parsed = JSON.parse(tool.argumentsText);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Arguments may be streaming partial JSON
  }
  return null;
}

export function pickArgString(
  obj: Record<string, unknown> | null,
  keys: string[],
): string | undefined {
  if (!obj) return undefined;
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === "string" && val.trim().length > 0) {
      return val.trim();
    }
  }
  return undefined;
}

export function isShellToolName(name: string): boolean {
  const lower = name.trim().toLowerCase();
  return (
    lower === "bash" ||
    lower === "shell" ||
    lower === "exec" ||
    lower === "run_command" ||
    lower === "terminal"
  );
}

export function getFileOpKind(name: string): FileOpKind | null {
  const lower = name.trim().toLowerCase();
  if (
    lower === "read" ||
    lower === "read_file" ||
    lower === "view_file" ||
    lower === "cat"
  ) {
    return "read";
  }
  if (
    lower === "edit" ||
    lower === "edit_file" ||
    lower === "patch" ||
    lower === "apply_patch" ||
    lower === "multiedit" ||
    lower === "replace_file_content"
  ) {
    return "edit";
  }
  if (
    lower === "write" ||
    lower === "write_file" ||
    lower === "create_file" ||
    lower === "write_to_file"
  ) {
    return "write";
  }
  return null;
}

export function getToolCategory(name: string): ToolCategory {
  if (isShellToolName(name)) return "shell";
  const fileOp = getFileOpKind(name);
  if (fileOp) return fileOp;

  const lower = name.trim().toLowerCase();
  if (
    lower === "glob" ||
    lower === "find" ||
    lower === "find_by_name" ||
    lower === "list_dir" ||
    lower === "list" ||
    lower === "ls" ||
    lower === "readdir"
  ) {
    return "list";
  }
  if (
    lower === "grep" ||
    lower === "search" ||
    lower === "ripgrep" ||
    lower === "rg" ||
    lower === "grep_search" ||
    lower === "find_in_files"
  ) {
    return "search";
  }
  if (
    lower === "web_search" ||
    lower === "web_fetch" ||
    lower === "fetch" ||
    lower === "read_url"
  ) {
    return "fetch";
  }
  return "other";
}

function isExplorationCategory(category: ToolCategory): boolean {
  return (
    category === "shell" ||
    category === "read" ||
    category === "list" ||
    category === "search" ||
    category === "fetch"
  );
}

export function extractToolFilePath(
  tool: ToolCallItem,
  parsedArgs?: Record<string, unknown> | null,
): string | undefined {
  const args = parsedArgs !== undefined ? parsedArgs : safeParseToolArgs(tool);
  const raw =
    tool.details?.path ??
    tool.details?.diff?.path ??
    pickArgString(args, [
      "path",
      "file_path",
      "filePath",
      "file",
      "target",
      "target_file",
      "filename",
    ]);
  if (!raw) return undefined;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export function extractToolDiffs(tool: ToolCallItem): InlineDiffData[] {
  const list: InlineDiffData[] = [];
  if (tool.details?.diffs && tool.details.diffs.length > 0) {
    list.push(...tool.details.diffs);
  } else if (tool.details?.diff) {
    list.push(tool.details.diff);
  }
  return list;
}

export function computeDiffTotals(
  diffs: InlineDiffData[],
): { additions: number; deletions: number } | null {
  let additions = 0;
  let deletions = 0;
  let hasStats = false;
  for (const d of diffs) {
    if (typeof d.additions === "number") {
      additions += d.additions;
      hasStats = true;
    }
    if (typeof d.deletions === "number") {
      deletions += d.deletions;
      hasStats = true;
    }
  }
  return hasStats ? { additions, deletions } : null;
}

export function getMergedFileOpVerb(tools: ToolCallItem[]): string {
  const latest = tools[tools.length - 1];
  if (!latest) return "Updated";
  const active =
    latest.status === "pending" ||
    latest.status === "running" ||
    latest.status === "awaiting_approval";
  const kind = getFileOpKind(latest.name);
  if (kind === "read") return active ? "Reading" : "Read";
  if (kind === "edit") return active ? "Editing" : "Edited";
  if (kind === "write") return active ? "Writing" : "Wrote";
  return active ? "Updating" : "Updated";
}

function pluralize(count: number, singular: string, plural: string): string {
  return `${count} ${count === 1 ? singular : plural}`;
}

/**
 * Formats a natural-language summary for a batch of tool calls
 * (e.g. `"Ran 8 commands, read 3 files"`, `"Read 5 files"`, `"Listed 3 directories"`).
 */
export function formatToolBatchSummary(tools: ToolCallItem[]): string {
  const active = tools.some(
    (t) => t.status === "pending" || t.status === "running",
  );
  const counts: Record<ToolCategory, number> = {
    shell: 0,
    read: 0,
    list: 0,
    search: 0,
    fetch: 0,
    edit: 0,
    write: 0,
    other: 0,
  };
  for (const t of tools) {
    counts[getToolCategory(t.name)] += 1;
  }

  const parts: string[] = [];
  if (counts.shell > 0) {
    parts.push(
      `${active ? "running" : "ran"} ${pluralize(counts.shell, "command", "commands")}`,
    );
  }
  if (counts.read > 0) {
    parts.push(
      `${active ? "reading" : "read"} ${pluralize(counts.read, "file", "files")}`,
    );
  }
  if (counts.list > 0) {
    parts.push(
      `${active ? "listing" : "listed"} ${pluralize(counts.list, "directory", "directories")}`,
    );
  }
  if (counts.search > 0) {
    parts.push(
      `${active ? "searching" : "searched"} ${pluralize(counts.search, "pattern", "patterns")}`,
    );
  }
  if (counts.fetch > 0) {
    parts.push(
      `${active ? "fetching" : "fetched"} ${pluralize(counts.fetch, "page", "pages")}`,
    );
  }
  if (counts.edit > 0) {
    parts.push(
      `${active ? "editing" : "edited"} ${pluralize(counts.edit, "file", "files")}`,
    );
  }
  if (counts.write > 0) {
    parts.push(
      `${active ? "writing" : "wrote"} ${pluralize(counts.write, "file", "files")}`,
    );
  }
  if (counts.other > 0) {
    parts.push(
      `${active ? "running" : "ran"} ${pluralize(counts.other, "tool", "tools")}`,
    );
  }

  if (parts.length === 0) {
    return `${active ? "Running" : "Ran"} ${pluralize(tools.length, "step", "steps")}`;
  }
  const joined = parts.join(", ");
  const capitalized = joined.charAt(0).toUpperCase() + joined.slice(1);
  return active ? `${capitalized}…` : capitalized;
}

function formatCompactDurationMs(ms: number): string | null {
  if (!Number.isFinite(ms) || ms < 500) return null;
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const secs = ms / 1000;
  if (secs < 60) return `${secs.toFixed(1)}s`;
  const mins = Math.floor(secs / 60);
  const remSecs = Math.round(secs % 60);
  return `${mins}m ${remSecs}s`;
}

/**
 * Formats a concise whole-turn summary for a long settled `TurnStatus` block
 * (e.g. `"Edited 1 file, ran 15 commands, read 2 files · 8 steps"` or
 * `"Worked for 9.2s · ran 15 commands, read 2 files"`).
 */
export function formatTurnProcessSummary(
  items: readonly TurnStatusItem[],
  stepCount: number,
): string {
  const counts: Record<ToolCategory, number> = {
    shell: 0,
    read: 0,
    list: 0,
    search: 0,
    fetch: 0,
    edit: 0,
    write: 0,
    other: 0,
  };

  let totalReasoningMs = 0;
  let totalToolMs = 0;
  let errorCount = 0;
  let minStartMs = Number.POSITIVE_INFINITY;
  let maxEndMs = Number.NEGATIVE_INFINITY;

  for (const item of items) {
    if (item.kind === "reasoning") {
      if (typeof item.durationMs === "number" && item.durationMs > 0) {
        totalReasoningMs += item.durationMs;
      }
      continue;
    }
    counts[getToolCategory(item.tool.name)] += 1;
    if (item.tool.status === "error" || Boolean(item.tool.isError)) {
      errorCount += 1;
    }
    const start = item.tool.startedAtMs;
    const end = item.tool.completedAtMs;
    if (
      typeof start === "number" &&
      typeof end === "number" &&
      end >= start
    ) {
      totalToolMs += end - start;
      if (start < minStartMs) minStartMs = start;
      if (end > maxEndMs) maxEndMs = end;
    }
  }

  const parts: string[] = [];
  if (counts.edit > 0) {
    parts.push(`edited ${pluralize(counts.edit, "file", "files")}`);
  }
  if (counts.write > 0) {
    parts.push(`wrote ${pluralize(counts.write, "file", "files")}`);
  }
  if (counts.shell > 0) {
    parts.push(`ran ${pluralize(counts.shell, "command", "commands")}`);
  }
  if (counts.read > 0) {
    parts.push(`read ${pluralize(counts.read, "file", "files")}`);
  }
  if (counts.search > 0) {
    parts.push(`searched ${pluralize(counts.search, "pattern", "patterns")}`);
  }
  if (counts.list > 0) {
    parts.push(`listed ${pluralize(counts.list, "directory", "directories")}`);
  }
  if (counts.fetch > 0) {
    parts.push(`fetched ${pluralize(counts.fetch, "page", "pages")}`);
  }
  if (counts.other > 0) {
    parts.push(`ran ${pluralize(counts.other, "tool", "tools")}`);
  }

  const spanMs =
    Number.isFinite(minStartMs) && Number.isFinite(maxEndMs) && maxEndMs > minStartMs
      ? maxEndMs - minStartMs
      : 0;
  const elapsedMs = Math.max(spanMs, totalReasoningMs + totalToolMs);
  const durationLabel = formatCompactDurationMs(elapsedMs);

  const effectiveSteps = Math.max(stepCount, items.length > 0 ? 1 : 0);
  const errorSuffix =
    errorCount > 0 ? ` · ${pluralize(errorCount, "error", "errors")}` : "";

  if (parts.length === 0) {
    if (durationLabel) {
      return effectiveSteps > 1
        ? `Worked for ${durationLabel} · ${pluralize(effectiveSteps, "step", "steps")}${errorSuffix}`
        : `Worked for ${durationLabel}${errorSuffix}`;
    }
    return `Thought · ${pluralize(effectiveSteps, "step", "steps")}${errorSuffix}`;
  }

  const joined = parts.join(", ");
  if (durationLabel) {
    return `Worked for ${durationLabel} · ${joined}${errorSuffix}`;
  }
  const capitalized = joined.charAt(0).toUpperCase() + joined.slice(1);
  return effectiveSteps > 1
    ? `${capitalized} · ${pluralize(effectiveSteps, "step", "steps")}${errorSuffix}`
    : `${capitalized}${errorSuffix}`;
}

/**
 * Produces concise, disambiguated display names for a list of file paths:
 * unique basenames render as `f_rockusb.c`, while colliding basenames include
 * the minimal parent directory prefix (e.g. `mare/README.md`, `pi/README.md`).
 */
export function disambiguateFilePaths(paths: string[]): Map<string, string> {
  const uniquePaths = Array.from(new Set(paths.filter((p) => p.length > 0)));
  const splitMap = new Map<string, string[]>();
  for (const p of uniquePaths) {
    splitMap.set(p, p.replace(/\\/g, "/").split("/").filter(Boolean));
  }

  const depthMap = new Map<string, number>();
  for (const p of uniquePaths) {
    depthMap.set(p, 1);
  }

  for (let iter = 0; iter < 6; iter++) {
    const labelBuckets = new Map<string, string[]>();
    for (const p of uniquePaths) {
      const segs = splitMap.get(p) ?? [p];
      const depth = Math.min(depthMap.get(p) ?? 1, segs.length);
      const label = segs.slice(-depth).join("/");
      const bucket = labelBuckets.get(label);
      if (bucket) {
        bucket.push(p);
      } else {
        labelBuckets.set(label, [p]);
      }
    }

    let hadCollision = false;
    for (const bucket of labelBuckets.values()) {
      if (bucket.length > 1) {
        for (const p of bucket) {
          const segs = splitMap.get(p) ?? [p];
          const cur = depthMap.get(p) ?? 1;
          if (cur < segs.length) {
            depthMap.set(p, cur + 1);
            hadCollision = true;
          }
        }
      }
    }
    if (!hadCollision) break;
  }

  const result = new Map<string, string>();
  for (const p of uniquePaths) {
    const segs = splitMap.get(p) ?? [p];
    const depth = Math.min(depthMap.get(p) ?? 1, segs.length);
    result.set(p, segs.slice(-depth).join("/") || p);
  }
  return result;
}

function hasInlineDiffs(tool: ToolCallItem): boolean {
  return Boolean(
    tool.details?.diff ||
      (tool.details?.diffs && tool.details.diffs.length > 0),
  );
}

/**
 * Groups contiguous turn status items cleanly:
 * - Consecutive file operations targeting the exact same path when editing/writing
 *   merge into a single `file_batch` row (e.g. `Edited app.ts · 3 ops +14 -3`).
 * - Consecutive pure shell commands (2+) batch into `shell_batch` (`Ran N commands`).
 * - Consecutive exploration tools (2+ reads, lists, searches, fetches, or mixed
 *   commands + reads like `Ran 8 commands, read 3 files`) batch into `tool_batch`.
 */
export function groupStatusItems(items: TurnStatusItem[]): TurnRenderEntry[] {
  const result: TurnRenderEntry[] = [];
  let explorationRun: ToolTimelineItem[] = [];
  let fileRun: ToolTimelineItem[] = [];
  let fileRunPath: string | null = null;

  const flushExplorationRun = () => {
    if (explorationRun.length === 0) return;
    if (explorationRun.length >= 2) {
      const tools = explorationRun.map((entry) => entry.tool);
      const allShell = tools.every((t) => getToolCategory(t.name) === "shell");
      result.push({
        kind: allShell ? "shell_batch" : "tool_batch",
        key: `${allShell ? "shell" : "tool"}-batch:${tools[0].id}`,
        tools,
      });
    } else {
      result.push({
        kind: "tool",
        item: explorationRun[0],
      });
    }
    explorationRun = [];
  };

  const flushFileRun = () => {
    if (fileRun.length === 0) return;
    if (fileRun.length >= 2 && fileRunPath) {
      result.push({
        kind: "file_batch",
        key: `file-batch:${fileRun[0].id}`,
        filePath: fileRunPath,
        tools: fileRun.map((entry) => entry.tool),
      });
    } else {
      result.push({
        kind: "tool",
        item: fileRun[0],
      });
    }
    fileRun = [];
    fileRunPath = null;
  };

  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    if (item.kind === "tool") {
      const t = item.tool;
      const category = getToolCategory(t.name);
      const fileOpKind = getFileOpKind(t.name);
      const filePath =
        fileOpKind && t.status !== "awaiting_approval"
          ? extractToolFilePath(t)
          : undefined;

      // 1. Continue an active same-file edit/write batch if this op targets the same file
      if (fileRunPath && filePath && fileRunPath === filePath && fileOpKind) {
        fileRun.push(item);
        continue;
      }

      // 2. Start a same-file batch on edit/write, OR on a `read` immediately followed by
      //    an `edit`/`write` targeting the exact same path (not awaiting approval)
      if (fileOpKind && filePath) {
        const isEditOrWrite = fileOpKind === "edit" || fileOpKind === "write";
        let followedBySameFileEdit = false;
        if (fileOpKind === "read") {
          const next = items[i + 1];
          if (next && next.kind === "tool") {
            const nextOp = getFileOpKind(next.tool.name);
            const nextPath =
              (nextOp === "edit" || nextOp === "write") &&
              next.tool.status !== "awaiting_approval"
                ? extractToolFilePath(next.tool)
                : undefined;
            if (nextPath && nextPath === filePath) {
              followedBySameFileEdit = true;
            }
          }
        }

        if (isEditOrWrite || followedBySameFileEdit) {
          flushExplorationRun();
          flushFileRun();
          fileRun = [item];
          fileRunPath = filePath;
          continue;
        }
      }

      // 3. Batch consecutive exploration/command tools (shell, read, list, search, fetch)
      const isAggregatable =
        isExplorationCategory(category) &&
        t.status !== "awaiting_approval" &&
        !hasInlineDiffs(t);

      if (isAggregatable) {
        flushFileRun();
        explorationRun.push(item);
        continue;
      }
    }

    flushExplorationRun();
    flushFileRun();
    if (item.kind === "reasoning") {
      result.push({ kind: "reasoning", item });
    } else {
      result.push({ kind: "tool", item });
    }
  }

  flushExplorationRun();
  flushFileRun();
  return result;
}

/**
 * Extracts user turn metadata for the Turn Navigator Minimap Rail and
 * `Alt+ArrowUp` / `Alt+ArrowDown` keyboard jumping.
 */
export function extractUserTurns(rows: ThreadRowNavInput[]): TurnNavEntry[] {
  const turns: TurnNavEntry[] = [];
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    if (row.kind !== "user" || !row.item) continue;
    const rawSource = row.item.text ?? "";
    const parsedSlash = parseLeadingSlashCommand(rawSource);
    const displaySource = parsedSlash
      ? `/${parsedSlash.displayName}${parsedSlash.rest ? ` ${parsedSlash.rest}` : ""}`
      : rawSource;
    const rawText = displaySource.replace(/\s+/g, " ").trim();
    const fallbackPart = row.item.parts?.find((p) => p.type !== "text");
    const preview =
      rawText.length > 0
        ? rawText
        : fallbackPart?.name
          ? `[${fallbackPart.name}]`
          : fallbackPart
            ? `[${fallbackPart.type}]`
            : `Turn ${turns.length + 1}`;
    turns.push({
      turnIndex: turns.length,
      rowIndex: i,
      id: row.item.id,
      mareItemId: row.item.mareItemId,
      preview,
      createdAtMs: row.item.createdAtMs ?? 0,
    });
  }
  return turns;
}

/**
 * Resolves the virtualized row index matching an arbitrary `itemId` or
 * `mareItemId` (used by global `Cmd+K` full-text search jump-to-item).
 */
export function findRowIndexForItemId(
  rows: ThreadRowNavInput[],
  targetItemId: string,
): number {
  const needle = targetItemId.trim();
  if (!needle) return -1;
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    if (row.key === needle) return i;
    if (row.item && (row.item.id === needle || row.item.mareItemId === needle)) {
      return i;
    }
    if (row.kind === "turn_status" && row.items) {
      for (const sub of row.items) {
        if (sub.id === needle || sub.mareItemId === needle) return i;
        if (
          sub.kind === "tool" &&
          (sub.tool.id === needle || sub.tool.toolCallId === needle)
        ) {
          return i;
        }
      }
    }
  }
  return -1;
}

/**
 * Formats the latest streaming reasoning text into a clean plain-text preview
 * suitable for the 2-line masked streaming preview window.
 */
export function extractStreamingReasoningPreview(
  text: string,
  maxLines = 2,
): string {
  const cleaned = text
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((line) =>
      line
        .replace(/^#{1,6}\s+/, "")
        .replace(/^\s*[-*+]\s+/, "")
        .replace(/[*_`]+/g, "")
        .trim(),
    )
    .filter((line) => line.length > 0);
  if (cleaned.length === 0) return "";
  return cleaned.slice(-maxLines).join("\n");
}

export interface ParsedLeadingSlashCommand {
  /** Clean short command name rendered inside the pill without leading `/` (e.g. `"zot"`, `"btw"`). */
  displayName: string;
  /** Underlying registered command name (e.g. `"skill:zot"`, `"btw"`). */
  rawName: string;
  /** Command/skill description when known from `slashCommands`. */
  description?: string;
  /** Origin label displayed in the hover card (e.g. `"user"`, `"project"`, `"plugin"`, `"built-in"`, `"skill"`). */
  sourceLabel?: string;
  /** Remaining user text following the leading slash command or expanded `<skill>` wrapper. */
  rest: string;
  /** True when parsed from Mare's expanded `<skill ...>...</skill>` XML wrapper. */
  isExpandedSkill?: boolean;
}

const KNOWN_BUILTIN_SLASH_COMMANDS = new Set([
  "btw",
  "side",
  "compact",
  "clear",
  "new",
  "help",
  "status",
  "model",
  "effort",
  "name",
  "review",
  "skills",
  "resume",
  "clone",
  "undo",
  "rewind",
  "profile",
  "commands",
  "news",
]);

const LEADING_SKILL_WRAPPER_RE = /^\s*<skill\b([^>]*)>[\s\S]*?<\/skill>/i;
const LEADING_SLASH_TOKEN_RE = /^\/([A-Za-z0-9_.:-]+)(?=$|\s)/;

type SlashCommandLookupItem = SlashCommandInfo & { source?: string };

function extractXmlAttr(attrs: string, attrName: string): string | undefined {
  const re = new RegExp(`\\b${attrName}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, "i");
  const match = re.exec(attrs);
  const val = match?.[1] ?? match?.[2];
  return val && val.trim().length > 0 ? val.trim() : undefined;
}

function normalizePosix(p: string): string {
  return p.replace(/\\/g, "/").replace(/\/+$/, "");
}

function deriveSkillSourceLabel(
  location?: string,
  workspaceRoot?: string | null,
): string {
  if (!location) return "skill";
  const normLoc = normalizePosix(location);
  const normWs = workspaceRoot ? normalizePosix(workspaceRoot) : "";
  if (normWs && (normLoc === normWs || normLoc.startsWith(`${normWs}/`))) {
    return "project";
  }
  if (
    /(?:^|\/)(?:\.claude|\.config|\.agents|\.mare)\//i.test(normLoc) ||
    normLoc.startsWith("~/.claude/") ||
    normLoc.startsWith("~/.config/") ||
    normLoc.startsWith("~/.agents/") ||
    normLoc.startsWith("~/.mare/")
  ) {
    return "user";
  }
  return "skill";
}

function findMatchingSlashCommand(
  token: string,
  slashCommands?: readonly SlashCommandLookupItem[],
): SlashCommandLookupItem | undefined {
  if (!slashCommands || slashCommands.length === 0) return undefined;
  const clean = token.replace(/^\/+/, "").trim().toLowerCase();
  if (!clean) return undefined;

  const exact = slashCommands.find((c) => c.name.toLowerCase() === clean);
  if (exact) return exact;

  if (clean.startsWith("skill:")) {
    const shortName = clean.slice("skill:".length);
    if (shortName) {
      return slashCommands.find((c) => c.name.toLowerCase() === shortName);
    }
    return undefined;
  }

  return slashCommands.find(
    (c) => c.name.toLowerCase() === `skill:${clean}`,
  );
}

/**
 * Parses a leading slash command or Mare's expanded `<skill name="..." location="...">...</skill>`
 * wrapper from a sent user message so it can be rendered as an inline pill with a hover card.
 *
 * Non-command paths like `/Users/alice/foo.ts` or unrecognized leading `/tokens` return `null`.
 */
export function parseLeadingSlashCommand(
  text: string,
  slashCommands?: readonly SlashCommandLookupItem[],
  workspaceRoot?: string | null,
): ParsedLeadingSlashCommand | null {
  if (!text) return null;

  // Case A: Mare's expanded `<skill name="..." location="...">...</skill>` wrapper
  const skillMatch = LEADING_SKILL_WRAPPER_RE.exec(text);
  if (skillMatch) {
    const attrs = skillMatch[1] ?? "";
    const rawAttrName = extractXmlAttr(attrs, "name");
    if (rawAttrName) {
      const shortName = rawAttrName.replace(/^skill:/i, "").trim();
      if (shortName) {
        const location = extractXmlAttr(attrs, "location");
        const matched =
          findMatchingSlashCommand(`skill:${shortName}`, slashCommands) ??
          findMatchingSlashCommand(shortName, slashCommands);
        const sourceLabel = location
          ? deriveSkillSourceLabel(location, workspaceRoot)
          : matched?.source ?? "skill";
        const rest = text.slice(skillMatch[0].length).replace(/^\s+/, "");
        return {
          displayName: shortName,
          rawName: matched?.name ?? `skill:${shortName}`,
          description: matched?.description,
          sourceLabel,
          rest,
          isExpandedSkill: true,
        };
      }
    }
  }

  // Case B: Plain leading `/command` token (never matches paths like `/Users/alice/foo.ts`)
  const trimmedStart = text.trimStart();
  const tokenMatch = LEADING_SLASH_TOKEN_RE.exec(trimmedStart);
  if (!tokenMatch) return null;

  const rawToken = tokenMatch[1] ?? "";
  if (!rawToken || rawToken.includes("/")) return null;

  const lowerToken = rawToken.toLowerCase();
  const isExplicitSkill = lowerToken.startsWith("skill:");
  const shortFromSkill = isExplicitSkill ? rawToken.slice("skill:".length) : "";

  const matched = findMatchingSlashCommand(rawToken, slashCommands);
  const isKnownBuiltin = KNOWN_BUILTIN_SLASH_COMMANDS.has(lowerToken);

  if (!matched && !isKnownBuiltin && !(isExplicitSkill && shortFromSkill.length > 0)) {
    return null;
  }

  const rawName = matched?.name ?? rawToken;
  const displayName = rawName.toLowerCase().startsWith("skill:")
    ? rawName.slice("skill:".length)
    : isExplicitSkill && shortFromSkill
      ? shortFromSkill
      : rawToken;

  const sourceLabel =
    matched?.source ??
    (rawName.toLowerCase().startsWith("skill:")
      ? "skill"
      : isKnownBuiltin
        ? "built-in"
        : undefined);

  const rest = trimmedStart.slice(tokenMatch[0].length).replace(/^\s+/, "");

  return {
    displayName,
    rawName,
    description: matched?.description,
    sourceLabel,
    rest,
  };
}

import type {
  ReasoningTimelineItem,
  ToolCallItem,
} from "@mare-gui/contracts";
import { Check, ChevronDown, ChevronRight, ChevronUp, Copy } from "lucide-react";
import { memo, useCallback, useEffect, useMemo, useState } from "react";
import {
  computeDiffTotals,
  disambiguateFilePaths,
  extractStreamingReasoningPreview,
  extractToolDiffs,
  extractToolFilePath,
  formatToolBatchSummary,
  formatTurnProcessSummary,
  getFileOpKind,
  getMergedFileOpVerb,
  getToolCategory,
  groupStatusItems,
  isShellToolName,
  pickArgString,
  safeParseToolArgs,
  type TurnStatusItem,
} from "./conversationUtils.js";
import {
  getCachedHljs,
  highlightBashCommandHtml,
  highlightCodeHtml,
  inferLanguageFromPath,
  loadHljs,
  parseReadOutput,
  splitHighlightedHtmlByLine,
  type HljsApi,
} from "./highlight.js";
import { InlineDiffCard } from "./InlineDiffCard.js";
import type { TranscriptViewMode } from "../settings/index.js";

export type { TurnStatusItem };

export interface TurnStatusProps {
  items: TurnStatusItem[];
  transcriptView?: TranscriptViewMode;
  workspaceRoot?: string | null;
  expandedMap?: ReadonlyMap<string, boolean>;
  onSetExpanded?: (key: string, expanded: boolean) => void;
  onOpenFile?: (path: string, line?: number) => void;
  onOpenExternal?: (url: string) => void;
}

const RUNNING_SHELL_TAIL_LINES = 20;

/**
 * Slices a shell output string to its trailing `maxLines` lines so actively
 * running commands keep live tail output visible instead of clipping from line 1.
 */
export function sliceShellTailOutput(
  output: string,
  maxLines = RUNNING_SHELL_TAIL_LINES,
): { text: string; hiddenLineCount: number; totalLineCount: number } {
  if (!output) {
    return { text: "", hiddenLineCount: 0, totalLineCount: 0 };
  }
  const lines = output.split("\n");
  if (lines.length <= maxLines) {
    return { text: output, hiddenLineCount: 0, totalLineCount: lines.length };
  }
  const hiddenLineCount = lines.length - maxLines;
  return {
    text: lines.slice(-maxLines).join("\n"),
    hiddenLineCount,
    totalLineCount: lines.length,
  };
}

/**
 * Formats settled shell tool metadata (`exit 0 · 2.4s`, `exit 1 · 0.8s`,
 * `exit 0`, or `2.4s`) for display in the tool row header.
 */
export function formatShellMeta(
  tool: Pick<ToolCallItem, "status" | "details" | "startedAtMs" | "completedAtMs">,
): { text: string; isNonZeroExit: boolean } | null {
  if (tool.status !== "completed" && tool.status !== "error") {
    return null;
  }
  const exitCode =
    typeof tool.details?.exitCode === "number" &&
    Number.isFinite(tool.details.exitCode)
      ? tool.details.exitCode
      : null;
  const elapsedMs =
    typeof tool.startedAtMs === "number" &&
    typeof tool.completedAtMs === "number" &&
    tool.completedAtMs >= tool.startedAtMs
      ? tool.completedAtMs - tool.startedAtMs
      : undefined;
  const durationLabel = formatDurationMs(elapsedMs);

  const parts: string[] = [];
  if (exitCode !== null) parts.push(`exit ${exitCode}`);
  if (durationLabel) parts.push(durationLabel);
  if (parts.length === 0) return null;
  return {
    text: parts.join(" · "),
    isNonZeroExit: exitCode !== null && exitCode !== 0,
  };
}

function usePersistentExpanded(
  expandKey: string,
  defaultExpanded: boolean,
  transcriptView: TranscriptViewMode,
  expandedMap?: ReadonlyMap<string, boolean>,
  onSetExpanded?: (key: string, expanded: boolean) => void,
): [boolean, (next: boolean | ((prev: boolean) => boolean)) => void] {
  const [localExpanded, setLocalExpanded] = useState<boolean | null>(null);
  useEffect(() => {
    setLocalExpanded(null);
  }, [transcriptView]);

  const controlled =
    expandedMap && onSetExpanded ? expandedMap.get(expandKey) : undefined;
  const expanded =
    expandedMap && onSetExpanded
      ? (controlled ?? defaultExpanded)
      : (localExpanded ?? defaultExpanded);

  const setExpanded = useCallback(
    (next: boolean | ((prev: boolean) => boolean)) => {
      const current =
        expandedMap && onSetExpanded
          ? (expandedMap.get(expandKey) ?? defaultExpanded)
          : (localExpanded ?? defaultExpanded);
      const resolved = typeof next === "function" ? next(current) : next;
      if (expandedMap && onSetExpanded) {
        onSetExpanded(expandKey, resolved);
      } else {
        setLocalExpanded(resolved);
      }
    },
    [defaultExpanded, expandKey, expandedMap, localExpanded, onSetExpanded],
  );

  return [expanded, setExpanded];
}

function useHljs(enabled: boolean): HljsApi | null {
  const [api, setApi] = useState<HljsApi | null>(() => getCachedHljs());
  useEffect(() => {
    if (!enabled || api) return;
    let cancelled = false;
    void loadHljs().then((loaded) => {
      if (!cancelled && loaded) setApi(loaded);
    });
    return () => {
      cancelled = true;
    };
  }, [api, enabled]);
  return api;
}

function formatDurationMs(ms?: number): string | null {
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms < 50) return null;
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const secs = ms / 1000;
  if (secs < 60) return `${secs.toFixed(1)}s`;
  const mins = Math.floor(secs / 60);
  const remSecs = Math.round(secs % 60);
  return `${mins}m ${remSecs}s`;
}

function truncateMiddle(text: string, max = 72): string {
  if (text.length <= max) return text;
  const keep = Math.floor((max - 1) / 2);
  return `${text.slice(0, keep)}…${text.slice(text.length - keep)}`;
}

function truncateEnd(text: string, max = 84): string {
  const singleLine = text.replace(/\s+/g, " ").trim();
  if (singleLine.length <= max) return singleLine;
  return `${singleLine.slice(0, max - 1)}…`;
}

function getFileDisplayName(filePath: string): string {
  const normalized = filePath.replace(/\\/g, "/");
  return normalized.split("/").filter(Boolean).pop() ?? filePath;
}

interface ToolSummaryInfo {
  verb?: string;
  target?: string;
  label: string;
  filePath?: string;
  isShell?: boolean;
  isRead?: boolean;
  command?: string;
}

function summarizeToolCall(
  tool: ToolCallItem,
  args: Record<string, unknown> | null,
  shortNameOverride?: string,
): ToolSummaryInfo {
  const rawName = tool.name.trim();
  const lower = rawName.toLowerCase();
  const active =
    tool.status === "pending" ||
    tool.status === "running" ||
    tool.status === "awaiting_approval";

  const explicitDesc = pickArgString(args, ["description", "summary", "title"]);
  const path = extractToolFilePath(tool, args);
  const command =
    tool.details?.command ??
    pickArgString(args, ["command", "cmd", "script", "commandLine"]);

  // Shell / Bash
  if (isShellToolName(rawName)) {
    const label = explicitDesc
      ? truncateEnd(explicitDesc, 84)
      : command
        ? `${active ? "Running" : "Ran"} ${truncateEnd(command, 74)}`
        : active
          ? "Running command"
          : "Ran command";
    return {
      label,
      isShell: true,
      command,
    };
  }

  // Read / Edit / Write file
  const fileOp = getFileOpKind(rawName);
  const displayFile =
    shortNameOverride ?? (path ? getFileDisplayName(path) : undefined);

  if (fileOp === "read") {
    const verb = active ? "Reading" : "Read";
    return {
      verb: explicitDesc ? undefined : verb,
      target: explicitDesc ? undefined : displayFile ?? "file",
      label: explicitDesc
        ? truncateEnd(explicitDesc, 84)
        : `${verb} ${displayFile ?? "file"}`,
      filePath: path,
      isRead: true,
    };
  }
  if (fileOp === "edit") {
    const verb = active ? "Editing" : "Edited";
    return {
      verb: explicitDesc ? undefined : verb,
      target: explicitDesc ? undefined : displayFile ?? "file",
      label: explicitDesc
        ? truncateEnd(explicitDesc, 84)
        : `${verb} ${displayFile ?? "file"}`,
      filePath: path,
    };
  }
  if (fileOp === "write") {
    const verb = active ? "Writing" : "Wrote";
    return {
      verb: explicitDesc ? undefined : verb,
      target: explicitDesc ? undefined : displayFile ?? "file",
      label: explicitDesc
        ? truncateEnd(explicitDesc, 84)
        : `${verb} ${displayFile ?? "file"}`,
      filePath: path,
    };
  }

  // Grep / Search
  if (
    lower === "grep" ||
    lower === "search" ||
    lower === "ripgrep" ||
    lower === "rg" ||
    lower === "grep_search" ||
    lower === "find_in_files"
  ) {
    const pattern = pickArgString(args, ["pattern", "query", "regex", "text"]);
    const scope = pickArgString(args, ["path", "dir", "directory", "cwd"]);
    const target = pattern
      ? scope
        ? `"${truncateEnd(pattern, 44)}" in ${truncateMiddle(scope, 28)}`
        : `"${truncateEnd(pattern, 60)}"`
      : scope ?? "workspace";
    return {
      label: explicitDesc
        ? truncateEnd(explicitDesc, 84)
        : `${active ? "Searching" : "Searched"} ${target}`,
    };
  }

  // Glob / List files
  if (
    lower === "glob" ||
    lower === "find" ||
    lower === "find_by_name" ||
    lower === "list_dir" ||
    lower === "list" ||
    lower === "ls" ||
    lower === "readdir"
  ) {
    const pattern = pickArgString(args, ["pattern", "glob", "path", "directory"]);
    return {
      label: explicitDesc
        ? truncateEnd(explicitDesc, 84)
        : `${active ? "Listing" : "Listed"} ${pattern ? truncateMiddle(pattern, 64) : "files"}`,
    };
  }

  // Web fetch / search
  if (
    lower === "web_search" ||
    lower === "web_fetch" ||
    lower === "fetch" ||
    lower === "read_url"
  ) {
    const urlOrQuery = pickArgString(args, ["url", "query", "q"]);
    return {
      label: explicitDesc
        ? truncateEnd(explicitDesc, 84)
        : `${active ? "Fetching" : "Fetched"} ${urlOrQuery ? truncateEnd(urlOrQuery, 70) : rawName}`,
    };
  }

  // Generic / MCP tool
  const firstValue = args
    ? Object.values(args).find(
        (v): v is string => typeof v === "string" && v.trim().length > 0,
      )
    : undefined;
  const formattedName = rawName.replace(/__/g, " · ");
  return {
    label: explicitDesc
      ? truncateEnd(explicitDesc, 84)
      : firstValue
        ? `${formattedName} ${truncateEnd(firstValue, 60)}`
        : formattedName,
    filePath: path,
  };
}

function formatGenericArgs(
  tool: ToolCallItem,
  args: Record<string, unknown> | null,
): string {
  if (args) {
    try {
      return JSON.stringify(args, null, 2);
    } catch {
      return tool.argumentsText;
    }
  }
  return tool.argumentsText;
}

/* --------------------------------------------------------------------------
 * Thinking / Reasoning Collapsible Line + Live 2-Line Streaming Preview
 * -------------------------------------------------------------------------- */

export interface ThinkingBlockProps {
  item: ReasoningTimelineItem;
  transcriptView?: TranscriptViewMode;
  expandedMap?: ReadonlyMap<string, boolean>;
  onSetExpanded?: (key: string, expanded: boolean) => void;
  onOpenFile?: (path: string, line?: number) => void;
  onOpenExternal?: (url: string) => void;
}

export const ThinkingBlock = memo(function ThinkingBlock({
  item,
  transcriptView = "normal",
  expandedMap,
  onSetExpanded,
}: ThinkingBlockProps) {
  const defaultExpanded =
    transcriptView === "thinking" || transcriptView === "verbose";
  const [expanded, setExpanded] = usePersistentExpanded(
    `thinking:${item.id}`,
    defaultExpanded,
    transcriptView,
    expandedMap,
    onSetExpanded,
  );

  const durationLabel = formatDurationMs(item.durationMs);
  const label = item.streaming
    ? "Thinking…"
    : durationLabel
      ? `Thought for ${durationLabel}`
      : "Thought";

  const hasText = item.text.trim().length > 0;
  const livePreview = useMemo(
    () =>
      item.streaming && !expanded && hasText
        ? extractStreamingReasoningPreview(item.text, 2)
        : "",
    [expanded, hasText, item.streaming, item.text],
  );
  const showLivePreview = item.streaming && !expanded && livePreview.length > 0;

  return (
    <div data-cds="TurnStatusStep" className="group/step flex w-full min-w-0 flex-col">
      <button
        type="button"
        onClick={() => hasText && setExpanded((v) => !v)}
        aria-expanded={expanded}
        disabled={!hasText}
        className={`inline-flex w-fit max-w-full items-center gap-1 rounded-[var(--cds-radius,6px)] py-0.5 text-left text-[13.5px] leading-[1.45] font-normal select-none outline-none transition-colors focus-visible:[box-shadow:inset_0_0_0_1px_var(--cds-fill-accent,#2a78d6)] ${
          hasText
            ? "cursor-pointer text-[var(--cds-text-muted,#898781)] hover:text-[var(--cds-text-secondary,#52514e)]"
            : "cursor-default text-[var(--cds-text-muted,#898781)]"
        }`}
      >
        {item.streaming && (
          <span className="timeline-quiet-dots" aria-hidden="true">
            <span />
            <span />
            <span />
          </span>
        )}
        <span
          className={
            item.streaming ? "cds-shimmer-text cds-shimmer-text-active" : ""
          }
        >
          {label}
        </span>
        {hasText && (
          <ChevronRight
            className={`size-3 shrink-0 opacity-75 transition-transform duration-150 ${
              expanded ? "rotate-90" : ""
            }`}
            strokeWidth={1.75}
          />
        )}
      </button>

      {/* Live 2-line masked preview while actively streaming & collapsed (flush, no left rule) */}
      {hasText && (
        <div
          className={`grid transition-[grid-template-rows,opacity] duration-200 ease-[var(--cds-ease-expand,cubic-bezier(0.19,1,0.22,1))] ${
            showLivePreview
              ? "grid-rows-[1fr] opacity-100"
              : "grid-rows-[0fr] opacity-0"
          }`}
        >
          <div className="overflow-hidden">
            <div
              onClick={() => setExpanded(true)}
              className="mt-1 mb-0.5 cursor-pointer"
            >
              <div className="mare-thinking-live-preview">{livePreview}</div>
            </div>
          </div>
        </div>
      )}

      {/* Full expanded reasoning drawer — 1:1 Claude 3P (14px Anthropic Sans italic, plain whitespace-pre-wrap, calm secondary-muted ink, no harsh red code pills or black headings) */}
      {hasText && (
        <div
          className={`grid transition-[grid-template-rows,opacity] duration-200 ease-[var(--cds-ease-expand,cubic-bezier(0.19,1,0.22,1))] ${
            expanded ? "grid-rows-[1fr] opacity-100" : "grid-rows-[0fr] opacity-0"
          }`}
        >
          <div className="overflow-hidden">
            <div className="mare-thinking-body my-1.5 py-0.5 font-sans text-[14px] leading-[1.52] font-normal italic whitespace-pre-wrap break-words">
              {item.text.trim()}
            </div>
          </div>
        </div>
      )}
    </div>
  );
});

/* --------------------------------------------------------------------------
 * Tool Body Renderer (Syntax-Highlighted Bash, Numbered Highlighted Read, Generic)
 * Supports `embedded` mode (inside Claude 3P stacked card) & standalone card mode.
 * -------------------------------------------------------------------------- */

const LONG_TOOL_LINE_THRESHOLD = 18;

const ToolDetailBody = memo(function ToolDetailBody({
  tool,
  args,
  summary,
  embedded = false,
  expandedMap,
  onSetExpanded,
  onOpenFile,
}: {
  tool: ToolCallItem;
  args: Record<string, unknown> | null;
  summary: ToolSummaryInfo;
  embedded?: boolean;
  expandedMap?: ReadonlyMap<string, boolean>;
  onSetExpanded?: (key: string, expanded: boolean) => void;
  onOpenFile?: (path: string, line?: number) => void;
}) {
  const [copied, setCopied] = useState(false);
  const [outputExpanded, setOutputExpanded] = usePersistentExpanded(
    `tool-out:${tool.id}`,
    false,
    "normal",
    expandedMap,
    onSetExpanded,
  );
  const isRunning = tool.status === "pending" || tool.status === "running";
  const isError = tool.status === "error" || Boolean(tool.isError);
  const category = getToolCategory(tool.name);
  const hljsApi = useHljs(Boolean(summary.isRead || tool.argumentsText));

  // 1. Shell command syntax highlighting (Claude 3P synchronous Bash tokenizer)
  const shellCommand = summary.isShell ? summary.command ?? "" : "";
  const shellDisplayOutput = useMemo(() => {
    if (!summary.isShell || !tool.outputText) return "";
    if (isError) return tool.outputText.replace(/\n+$/, "");
    return tool.outputText
      .replace(/\r?\n?\[Command finished with exit code 0\]\s*$/i, "")
      .replace(/\n+$/, "");
  }, [isError, summary.isShell, tool.outputText]);

  const highlightedBashHtml = useMemo(() => {
    if (!summary.isShell || !shellCommand) return null;
    return highlightBashCommandHtml(shellCommand);
  }, [shellCommand, summary.isShell]);

  const shellOutputLineCount = useMemo(() => {
    if (!summary.isShell || !shellDisplayOutput) return 0;
    return shellDisplayOutput.split("\n").length;
  }, [shellDisplayOutput, summary.isShell]);

  // 2. Read file numbered syntax-highlighted lines
  const readData = useMemo(() => {
    if (!summary.isRead || !tool.outputText) return null;
    return parseReadOutput(tool.outputText, args);
  }, [args, summary.isRead, tool.outputText]);

  const readLanguage = useMemo(
    () => (summary.isRead ? inferLanguageFromPath(summary.filePath) : ""),
    [summary.filePath, summary.isRead],
  );

  const highlightedReadLines = useMemo(() => {
    if (!readData || !readData.rawCode || !readLanguage) return null;
    const html = highlightCodeHtml(hljsApi, readData.rawCode, readLanguage);
    if (!html) return null;
    const split = splitHighlightedHtmlByLine(html);
    return split.length === readData.lines.length ? split : null;
  }, [hljsApi, readData, readLanguage]);

  // 3. Generic args (for non-shell, non-read tools)
  const genericArgs = useMemo(() => {
    if (summary.isShell || summary.isRead) return "";
    return formatGenericArgs(tool, args);
  }, [args, summary.isRead, summary.isShell, tool]);

  const highlightedGenericArgsHtml = useMemo(() => {
    if (!genericArgs || genericArgs.trim().length === 0) return null;
    if (genericArgs.trim().startsWith("{")) {
      return highlightCodeHtml(hljsApi, genericArgs, "json");
    }
    return null;
  }, [genericArgs, hljsApi]);

  const copyPayload = summary.isRead
    ? readData?.rawCode || tool.outputText || summary.filePath || ""
    : tool.outputText.length > 0
      ? tool.outputText
      : shellCommand || genericArgs;

  const handleCopy = useCallback(async () => {
    if (!copyPayload) return;
    try {
      await navigator.clipboard.writeText(copyPayload);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2500);
    } catch {
      // Ignore clipboard failures
    }
  }, [copyPayload]);

  const wrapperClass = embedded
    ? "mare-syntax group/tooldetail relative overflow-hidden"
    : "mare-syntax mare-tool-card group/tooldetail relative overflow-hidden rounded-[8px] bg-[var(--cds-surface-1,#fcfcfb)]";

  /* --- Variant A: Shell / Bash command + output (1:1 Claude 3P `ga` + `Q` + `Z`) --- */
  if (summary.isShell) {
    const runningTail =
      isRunning && !outputExpanded
        ? sliceShellTailOutput(shellDisplayOutput, RUNNING_SHELL_TAIL_LINES)
        : null;
    const isRunningTailTrimmed = Boolean(
      runningTail && runningTail.hiddenLineCount > 0,
    );
    const isLongShellOutput = shellOutputLineCount > LONG_TOOL_LINE_THRESHOLD;
    const isShellClipped = !isRunning && isLongShellOutput && !outputExpanded;
    const shellBodyPad = embedded ? "px-3 pt-1 pb-2.5" : "px-2 py-1.5";

    return (
      <div className={wrapperClass}>
        <div className={`flex flex-col gap-2.5 ${shellBodyPad}`}>
          {!shellCommand && copyPayload && (
            <button
              type="button"
              onClick={() => void handleCopy()}
              title={copied ? "Copied" : "Copy"}
              aria-label={copied ? "Copied command output" : "Copy command output"}
              className="absolute top-1.5 right-1.5 z-10 inline-flex size-5 cursor-pointer items-center justify-center rounded-[5px] bg-[color-mix(in_srgb,var(--cds-surface-1,#fcfcfb)_88%,transparent)] text-[var(--cds-text-muted,#898781)] opacity-0 backdrop-blur-sm transition-opacity hover:bg-[var(--cds-fill-ghost-hover,rgba(11,11,11,0.06))] hover:text-[var(--cds-text-primary,#0b0b0b)] group-hover/tooldetail:opacity-100 focus-visible:opacity-100"
            >
              {copied ? (
                <Check className="mare-saved-check size-3 text-[var(--cds-text-success,#006300)]" />
              ) : (
                <Copy className="size-3" />
              )}
            </button>
          )}

          {shellCommand.length > 0 && (
            <div
              data-cds="ShellCommandBox"
              className="group/cmd relative flex items-start rounded-[8px] border border-[var(--cds-border,rgba(11,11,11,0.1))] bg-[var(--cds-surface-0,#f9f9f7)] px-2 py-1 font-mono text-[12px] leading-[17px]"
            >
              <span
                className="shrink-0 select-none text-[var(--cds-text-secondary,#52514e)]"
                aria-hidden="true"
              >
                {"$\u00A0"}
              </span>
              <pre className="m-0 min-w-0 flex-1 overflow-x-auto whitespace-pre-wrap break-all font-mono text-[12px] leading-[17px] font-normal">
                {highlightedBashHtml !== null ? (
                  <code
                    className="hljs font-normal"
                    // Safe: highlightBashCommandHtml escapes all HTML entities before wrapping spans
                    dangerouslySetInnerHTML={{ __html: highlightedBashHtml }}
                  />
                ) : (
                  <code className="hljs font-normal">{shellCommand}</code>
                )}
              </pre>
              {copyPayload && (
                <button
                  type="button"
                  onClick={() => void handleCopy()}
                  title={copied ? "Copied" : "Copy"}
                  aria-label={copied ? "Copied command output" : "Copy command output"}
                  className="ml-1.5 inline-flex size-5 shrink-0 cursor-pointer items-center justify-center rounded-[5px] text-[var(--cds-text-muted,#898781)] opacity-0 transition-opacity hover:bg-[var(--cds-fill-ghost-hover,rgba(11,11,11,0.06))] hover:text-[var(--cds-text-primary,#0b0b0b)] group-hover/tooldetail:opacity-100 group-hover/cmd:opacity-100 focus-visible:opacity-100"
                >
                  {copied ? (
                    <Check className="mare-saved-check size-3 text-[var(--cds-text-success,#006300)]" />
                  ) : (
                    <Copy className="size-3" />
                  )}
                </button>
              )}
            </div>
          )}

          {shellDisplayOutput.length > 0 && (
            <div className="relative">
              {isRunningTailTrimmed && runningTail && (
                <div className="mb-1 flex items-center justify-between text-[11px] text-[var(--cds-text-muted,#898781)]">
                  <span className="font-mono tabular-nums">
                    … {runningTail.hiddenLineCount} earlier lines (showing last{" "}
                    {RUNNING_SHELL_TAIL_LINES})
                  </span>
                  <button
                    type="button"
                    onClick={() => setOutputExpanded(true)}
                    className="cursor-pointer rounded-[var(--cds-radius,6px)] px-1.5 py-0.5 font-sans text-[11px] hover:bg-[var(--cds-fill-ghost-hover,rgba(11,11,11,0.05))] hover:text-[var(--cds-text-primary,#0b0b0b)]"
                  >
                    Show all {runningTail.totalLineCount}
                  </button>
                </div>
              )}

              <pre
                data-shell-tail={isRunning ? "true" : undefined}
                className={`m-0 overflow-x-auto bg-transparent font-mono text-[12px] leading-[17px] whitespace-pre-wrap break-all ${
                  isShellClipped ? "max-h-[320px] overflow-y-hidden" : ""
                } ${
                  isError
                    ? "text-[var(--cds-text-danger,#8e2626)]"
                    : "text-[var(--cds-text-secondary,#52514e)]"
                }`}
              >
                {runningTail ? runningTail.text : shellDisplayOutput}
              </pre>

              {isShellClipped && (
                <div className="pointer-events-none absolute inset-x-0 bottom-0 flex h-12 items-end justify-center bg-gradient-to-t from-[var(--cds-surface-1,#fcfcfb)] via-[color-mix(in_srgb,var(--cds-surface-1,#fcfcfb)_80%,transparent)] to-transparent pb-1">
                  <button
                    type="button"
                    onClick={() => setOutputExpanded(true)}
                    aria-label={`Expand all ${shellOutputLineCount} lines`}
                    title={`Show all ${shellOutputLineCount} lines`}
                    className="pointer-events-auto inline-flex size-6 cursor-pointer items-center justify-center rounded-full border border-[var(--cds-border,rgba(11,11,11,0.12))] bg-[var(--cds-surface-3,#ffffff)] text-[var(--cds-text-secondary,#52514e)] shadow-xs transition-colors hover:bg-[var(--cds-fill-ghost-hover,rgba(11,11,11,0.06))] hover:text-[var(--cds-text-primary,#0b0b0b)] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--cds-fill-accent,#2a78d6)]"
                  >
                    <ChevronDown className="size-3.5" strokeWidth={1.8} />
                  </button>
                </div>
              )}

              {isLongShellOutput && outputExpanded && (
                <div className="mt-1.5 flex justify-center border-t border-[var(--cds-divider,var(--cds-border,rgba(11,11,11,0.06)))] pt-1">
                  <button
                    type="button"
                    onClick={() => setOutputExpanded(false)}
                    aria-label="Collapse command output"
                    className="inline-flex cursor-pointer items-center gap-1 rounded-[var(--cds-radius,6px)] px-2 py-0.5 text-[11px] font-medium text-[var(--cds-text-muted,#898781)] transition-colors hover:bg-[var(--cds-fill-ghost-hover,rgba(11,11,11,0.05))] hover:text-[var(--cds-text-primary,#0b0b0b)]"
                  >
                    <ChevronUp className="size-3" strokeWidth={1.8} />
                    <span>{isRunning ? "Show tail" : "Show less"}</span>
                  </button>
                </div>
              )}
            </div>
          )}

          {tool.details?.truncated && (
            <div className="border-t border-[var(--cds-border,rgba(11,11,11,0.08))] pt-1.5 text-[11px] text-[var(--cds-text-muted,#898781)]">
              Output truncated for display.
            </div>
          )}
        </div>
      </div>
    );
  }

  /* --- Variant B: Read file — clean path header + line-numbered syntax-highlighted code --- */
  if (summary.isRead) {
    const lineRangeLabel =
      readData && readData.lines.length > 0 && (readData.startLine > 1 || args?.limit)
        ? `L${readData.startLine}–${readData.endLine}`
        : null;
    const readLineCount = readData?.lines.length ?? 0;
    const isLongReadBody = readLineCount > LONG_TOOL_LINE_THRESHOLD;
    const isReadClipped = isLongReadBody && !outputExpanded;

    return (
      <div className={wrapperClass}>
        {/* Clean muted file path subheader (never dumps raw JSON arguments!) */}
        {summary.filePath && (
          <div className="flex items-center justify-between gap-2 bg-[var(--cds-surface-1,#fcfcfb)] px-3.5 py-1.5 text-[12px] text-[var(--cds-text-muted,#898781)]">
            <div className="flex min-w-0 items-center gap-2">
              {onOpenFile ? (
                <button
                  type="button"
                  onClick={() => onOpenFile(summary.filePath!, readData?.startLine)}
                  title={`Open ${summary.filePath}`}
                  className="min-w-0 truncate text-left font-sans hover:text-[var(--cds-text-primary,#0b0b0b)] hover:underline cursor-pointer"
                >
                  {summary.filePath}
                </button>
              ) : (
                <span className="min-w-0 truncate font-sans" title={summary.filePath}>
                  {summary.filePath}
                </span>
              )}
              {lineRangeLabel && (
                <span className="shrink-0 rounded-[4px] bg-[var(--cds-alpha-1,rgba(11,11,11,0.04))] px-1.5 py-px font-mono text-[11px] tabular-nums text-[var(--cds-text-muted,#898781)]">
                  {lineRangeLabel}
                </span>
              )}
            </div>
            {copyPayload && (
              <button
                type="button"
                onClick={() => void handleCopy()}
                title={copied ? "Copied" : "Copy file content"}
                aria-label={copied ? "Copied file content" : "Copy file content"}
                className="inline-flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-[var(--cds-radius,6px)] text-[var(--cds-text-muted,#898781)] opacity-0 transition-opacity hover:bg-[var(--cds-fill-ghost-hover,rgba(11,11,11,0.06))] hover:text-[var(--cds-text-primary,#0b0b0b)] group-hover/tooldetail:opacity-100 focus-visible:opacity-100"
              >
                {copied ? (
                  <Check className="mare-saved-check size-3.5 text-[var(--cds-text-success,#006300)]" />
                ) : (
                  <Copy className="size-3.5" />
                )}
              </button>
            )}
          </div>
        )}

        {readData && readData.lines.length > 0 ? (
          <div
            className={`relative bg-[var(--cds-surface-0,#f9f9f7)] ${
              summary.filePath
                ? "border-t border-[var(--cds-border,rgba(11,11,11,0.08))]"
                : ""
            }`}
          >
            <div
              className={`overflow-x-auto bg-[var(--cds-surface-0,#f9f9f7)] py-2 font-mono text-[12px] leading-[18px] ${
                isReadClipped ? "max-h-[320px] overflow-y-hidden" : ""
              }`}
            >
              <table className="w-full border-collapse border-spacing-0">
                <tbody>
                  {readData.lines.map((line, idx) => {
                    const htmlLine = highlightedReadLines?.[idx];
                    return (
                      <tr key={`${line.lineNumber}-${idx}`}>
                        <td className="w-1 select-none pr-3.5 pl-3 text-right align-top font-mono text-[11.5px] leading-[18px] tabular-nums text-[var(--cds-text-muted,#898781)] opacity-75">
                          {line.lineNumber}
                        </td>
                        <td className="pr-3.5 align-top whitespace-pre font-mono text-[12px] leading-[18px]">
                          {htmlLine !== undefined ? (
                            <code
                              className="hljs"
                              dangerouslySetInnerHTML={{
                                __html: htmlLine || "&nbsp;",
                              }}
                            />
                          ) : (
                            <code
                              className={`hljs ${
                                isError ? "text-[var(--cds-text-danger,#8e2626)]" : ""
                              }`}
                            >
                              {line.text || "\u00a0"}
                            </code>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>

            {isReadClipped && (
              <div className="pointer-events-none absolute inset-x-0 bottom-0 flex h-14 items-end justify-center bg-gradient-to-t from-[var(--cds-surface-0,#f9f9f7)] via-[color-mix(in_srgb,var(--cds-surface-0,#f9f9f7)_78%,transparent)] to-transparent pb-2">
                <button
                  type="button"
                  onClick={() => setOutputExpanded(true)}
                  aria-label={`Expand all ${readLineCount} lines`}
                  title={`Show all ${readLineCount} lines`}
                  className="pointer-events-auto inline-flex size-6 cursor-pointer items-center justify-center rounded-full border border-[var(--cds-border,rgba(11,11,11,0.12))] bg-[var(--cds-surface-3,#ffffff)] text-[var(--cds-text-secondary,#52514e)] shadow-xs transition-colors hover:bg-[var(--cds-fill-ghost-hover,rgba(11,11,11,0.06))] hover:text-[var(--cds-text-primary,#0b0b0b)] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--cds-fill-accent,#2a78d6)]"
                >
                  <ChevronDown className="size-3.5" strokeWidth={1.8} />
                </button>
              </div>
            )}

            {isLongReadBody && outputExpanded && (
              <div className="flex justify-center border-t border-[var(--cds-divider,var(--cds-border,rgba(11,11,11,0.06)))] py-1">
                <button
                  type="button"
                  onClick={() => setOutputExpanded(false)}
                  aria-label="Collapse file preview"
                  className="inline-flex cursor-pointer items-center gap-1 rounded-[var(--cds-radius,6px)] px-2 py-0.5 text-[11px] font-medium text-[var(--cds-text-muted,#898781)] transition-colors hover:bg-[var(--cds-fill-ghost-hover,rgba(11,11,11,0.05))] hover:text-[var(--cds-text-primary,#0b0b0b)]"
                >
                  <ChevronUp className="size-3" strokeWidth={1.8} />
                  <span>Show less</span>
                </button>
              </div>
            )}
          </div>
        ) : tool.outputText.length > 0 ? (
          <pre
            className={`m-0 max-h-72 overflow-auto bg-[var(--cds-surface-0,#f9f9f7)] px-3.5 py-2.5 font-mono text-[12px] leading-[18px] whitespace-pre-wrap break-words ${
              summary.filePath
                ? "border-t border-[var(--cds-border,rgba(11,11,11,0.08))]"
                : ""
            } ${
              isError
                ? "text-[var(--cds-text-danger,#8e2626)]"
                : "text-[var(--cds-text-secondary,#52514e)]"
            }`}
          >
            {tool.outputText}
          </pre>
        ) : null}

        {tool.details?.truncated && (
          <div className="border-t border-[var(--cds-border,rgba(11,11,11,0.08))] px-3.5 py-1.5 text-[11px] text-[var(--cds-text-muted,#898781)]">
            Output truncated for display.
          </div>
        )}
      </div>
    );
  }

  /* --- Variant C: List / Search / Generic / MCP tool --- */
  // For list/search with clean path/pattern already in header, avoid noisy JSON unless no output
  const showGenericArgs =
    genericArgs.trim().length > 0 &&
    !((category === "list" || category === "search") && tool.outputText.trim().length > 0);

  return (
    <div className={wrapperClass}>
      {copyPayload && (
        <button
          type="button"
          onClick={() => void handleCopy()}
          title={copied ? "Copied" : "Copy"}
          aria-label={copied ? "Copied tool detail" : "Copy tool detail"}
          className="absolute top-1.5 right-1.5 z-10 inline-flex size-6 cursor-pointer items-center justify-center rounded-[var(--cds-radius,6px)] bg-[color-mix(in_srgb,var(--cds-surface-0,#f9f9f7)_85%,transparent)] text-[var(--cds-text-muted,#898781)] opacity-0 backdrop-blur-sm transition-opacity hover:bg-[var(--cds-fill-ghost-hover,rgba(11,11,11,0.06))] hover:text-[var(--cds-text-primary,#0b0b0b)] group-hover/tooldetail:opacity-100 focus-visible:opacity-100"
        >
          {copied ? (
            <Check className="mare-saved-check size-3.5 text-[var(--cds-text-success,#006300)]" />
          ) : (
            <Copy className="size-3.5" />
          )}
        </button>
      )}

      {showGenericArgs && (
        <pre className="m-0 max-h-44 overflow-auto bg-[var(--cds-surface-0,#f9f9f7)] px-3.5 py-2 pr-9 font-mono text-[12px] leading-[17px]">
          {highlightedGenericArgsHtml !== null ? (
            <code
              className="hljs"
              dangerouslySetInnerHTML={{ __html: highlightedGenericArgsHtml }}
            />
          ) : (
            <code className="hljs">{genericArgs}</code>
          )}
        </pre>
      )}

      {tool.outputText.length > 0 && (
        <pre
          className={`m-0 max-h-60 overflow-auto bg-[var(--cds-surface-0,#f9f9f7)] px-3.5 py-2 pr-9 font-mono text-[12px] leading-[17px] whitespace-pre-wrap break-words ${
            showGenericArgs
              ? "border-t border-[var(--cds-border,rgba(11,11,11,0.08))]"
              : ""
          } ${
            isError
              ? "text-[var(--cds-text-danger,#8e2626)]"
              : "text-[var(--cds-text-secondary,#52514e)]"
          }`}
        >
          {tool.outputText}
        </pre>
      )}

      {tool.details?.truncated && (
        <div className="border-t border-[var(--cds-border,rgba(11,11,11,0.08))] px-3.5 py-1 text-[11px] text-[var(--cds-text-muted,#898781)]">
          Output truncated for display.
        </div>
      )}
    </div>
  );
});

/* --------------------------------------------------------------------------
 * Individual Accordion Row Inside a Claude 3P Stacked Batch Card
 * -------------------------------------------------------------------------- */

const BatchAccordionRow = memo(function BatchAccordionRow({
  tool,
  shortNameOverride,
  transcriptView = "normal",
  workspaceRoot,
  expandedMap,
  onSetExpanded,
  onOpenFile,
}: {
  tool: ToolCallItem;
  shortNameOverride?: string;
  transcriptView?: TranscriptViewMode;
  workspaceRoot?: string | null;
  expandedMap?: ReadonlyMap<string, boolean>;
  onSetExpanded?: (key: string, expanded: boolean) => void;
  onOpenFile?: (path: string, line?: number) => void;
}) {
  const isError = tool.status === "error" || Boolean(tool.isError);
  const isRunning = tool.status === "pending" || tool.status === "running";
  const parsedArgs = useMemo(() => safeParseToolArgs(tool), [tool]);
  const summary = useMemo(
    () => summarizeToolCall(tool, parsedArgs, shortNameOverride),
    [parsedArgs, shortNameOverride, tool],
  );
  const defaultExpanded =
    transcriptView === "verbose" ||
    isError ||
    (Boolean(summary.isShell) && isRunning);
  const [expanded, setExpanded] = usePersistentExpanded(
    `batch-tool:${tool.id}`,
    defaultExpanded,
    transcriptView,
    expandedMap,
    onSetExpanded,
  );
  const diffs = useMemo(() => extractToolDiffs(tool), [tool]);
  const diffTotals = useMemo(() => computeDiffTotals(diffs), [diffs]);
  const shellMeta = useMemo(
    () => (summary.isShell ? formatShellMeta(tool) : null),
    [summary.isShell, tool],
  );

  const hasDetails = Boolean(
    summary.command ||
      summary.filePath ||
      tool.outputText.trim().length > 0 ||
      tool.argumentsText.trim().length > 0,
  );

  return (
    <div className="flex min-w-0 flex-col">
      <div className="group/batchrow flex min-w-0 items-center justify-between gap-2 px-3 py-1.5 transition-colors hover:bg-[var(--cds-fill-ghost-hover,rgba(11,11,11,0.03))]">
        <button
          type="button"
          onClick={() => hasDetails && setExpanded((v) => !v)}
          aria-expanded={expanded}
          title={summary.command ?? summary.filePath ?? summary.label}
          className={`flex min-w-0 flex-1 items-center gap-1.5 text-left text-[13px] leading-[1.45] font-normal select-none outline-none ${
            hasDetails
              ? isError
                ? "cursor-pointer text-[var(--cds-text-danger,#8e2626)]"
                : "cursor-pointer text-[var(--cds-text-secondary,#52514e)]"
              : "cursor-default text-[var(--cds-text-muted,#898781)]"
          }`}
        >
          {isRunning && (
            <span className="mare-dot-clay mr-0.5 inline-block size-1.5 shrink-0 rounded-full bg-[var(--cds-clay,#d97757)]" />
          )}

          {summary.verb && summary.target ? (
            <span
              className={`min-w-0 truncate ${
                isRunning ? "cds-shimmer-text cds-shimmer-text-active" : ""
              }`}
            >
              <span className="text-[var(--cds-text-muted,#898781)]">
                {summary.verb}{" "}
              </span>
              <span className="font-normal text-[var(--cds-text-secondary,#3d3d3a)]">
                {summary.target}
              </span>
            </span>
          ) : (
            <span
              className={`min-w-0 truncate ${
                isRunning ? "cds-shimmer-text cds-shimmer-text-active" : ""
              }`}
            >
              {summary.label}
            </span>
          )}

          {diffTotals && (
            <span className="ml-1 flex shrink-0 items-center gap-1 font-mono text-[11.5px] tabular-nums">
              {diffTotals.additions > 0 && (
                <span className="text-[var(--cds-text-git-added,#1e9e3c)]">
                  +{diffTotals.additions}
                </span>
              )}
              {diffTotals.deletions > 0 && (
                <span className="text-[var(--cds-text-git-removed,#cd2054)]">
                  -{diffTotals.deletions}
                </span>
              )}
            </span>
          )}

          {shellMeta ? (
            <span
              className={`ml-1 shrink-0 font-mono text-[11px] tabular-nums ${
                shellMeta.isNonZeroExit
                  ? "text-[var(--cds-text-danger,#8e2626)]"
                  : "text-[var(--cds-text-muted,#898781)]"
              }`}
            >
              {shellMeta.text}
            </span>
          ) : (
            typeof tool.details?.exitCode === "number" &&
            tool.details.exitCode !== 0 && (
              <span className="ml-1 shrink-0 font-mono text-[11.5px] tabular-nums text-[var(--cds-text-danger,#8e2626)]">
                exit {tool.details.exitCode}
              </span>
            )
          )}

          {hasDetails && (
            <ChevronRight
              className={`size-3 shrink-0 text-[var(--cds-text-muted,#898781)] opacity-75 transition-transform duration-150 ${
                expanded ? "rotate-90" : ""
              }`}
              strokeWidth={1.75}
            />
          )}
        </button>

        {summary.filePath && onOpenFile && (
          <button
            type="button"
            onClick={() => onOpenFile(summary.filePath!)}
            title={`Open ${summary.filePath}`}
            className="shrink-0 cursor-pointer rounded-[var(--cds-radius,6px)] px-1.5 py-0.5 text-[11px] font-normal text-[var(--cds-text-muted,#898781)] opacity-0 transition-opacity hover:bg-[var(--cds-fill-ghost-hover,rgba(11,11,11,0.06))] hover:text-[var(--cds-text-primary,#0b0b0b)] group-hover/batchrow:opacity-100 focus-visible:opacity-100"
          >
            Open
          </button>
        )}
      </div>

      {hasDetails && (
        <div
          className={`grid transition-[grid-template-rows,opacity] duration-200 ease-[var(--cds-ease-expand,cubic-bezier(0.19,1,0.22,1))] ${
            expanded ? "grid-rows-[1fr] opacity-100" : "grid-rows-[0fr] opacity-0"
          }`}
        >
          <div className="overflow-hidden">
            {expanded && (
              <div
                className={
                  summary.isShell
                    ? ""
                    : "border-t border-[var(--cds-border,rgba(11,11,11,0.08))]"
                }
              >
                <ToolDetailBody
                  tool={tool}
                  args={parsedArgs}
                  summary={summary}
                  embedded
                  expandedMap={expandedMap}
                  onSetExpanded={onSetExpanded}
                  onOpenFile={onOpenFile}
                />
                {diffs.length > 0 && (
                  <div className="p-2">
                    {diffs.map((diff, idx) => (
                      <InlineDiffCard
                        key={`${diff.path}-${idx}`}
                        diff={diff}
                        workspaceRoot={workspaceRoot}
                        onOpenFile={onOpenFile}
                      />
                    ))}
                  </div>
                )}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
});

/* --------------------------------------------------------------------------
 * Collapsible Standalone Tool Call Line (Flush Full-Width Card, Zero Left Rail)
 * -------------------------------------------------------------------------- */

export interface ToolCallRowProps {
  tool: ToolCallItem;
  transcriptView?: TranscriptViewMode;
  workspaceRoot?: string | null;
  expandedMap?: ReadonlyMap<string, boolean>;
  onSetExpanded?: (key: string, expanded: boolean) => void;
  onOpenFile?: (path: string, line?: number) => void;
}

export const ToolCallRow = memo(function ToolCallRow({
  tool,
  transcriptView = "normal",
  workspaceRoot,
  expandedMap,
  onSetExpanded,
  onOpenFile,
}: ToolCallRowProps) {
  const parsedArgs = useMemo(() => safeParseToolArgs(tool), [tool]);
  const summary = useMemo(
    () => summarizeToolCall(tool, parsedArgs),
    [tool, parsedArgs],
  );
  const isRunning = tool.status === "pending" || tool.status === "running";
  // Auto-expand actively running shell calls so live tail output stays visible;
  // do NOT auto-expand awaiting_approval rows (ApprovalCard displays the command).
  const defaultExpanded =
    transcriptView === "verbose" ||
    tool.status === "error" ||
    (Boolean(summary.isShell) && isRunning);
  const [expanded, setExpanded] = usePersistentExpanded(
    `tool:${tool.id}`,
    defaultExpanded,
    transcriptView,
    expandedMap,
    onSetExpanded,
  );
  const diffs = useMemo(() => extractToolDiffs(tool), [tool]);
  const diffTotals = useMemo(() => computeDiffTotals(diffs), [diffs]);
  const shellMeta = useMemo(
    () => (summary.isShell ? formatShellMeta(tool) : null),
    [summary.isShell, tool],
  );

  const hasExpandableDetails = Boolean(
    summary.command ||
      summary.filePath ||
      tool.outputText.trim().length > 0 ||
      tool.argumentsText.trim().length > 0,
  );

  const isError = tool.status === "error" || Boolean(tool.isError);

  return (
    <div data-cds="TurnStatusStep" className="group/step flex w-full min-w-0 flex-col">
      {/* Pure iconless muted text line + tiny inline > chevron */}
      <div className="flex min-w-0 items-center gap-1.5">
        <button
          type="button"
          onClick={() => hasExpandableDetails && setExpanded((v) => !v)}
          aria-expanded={expanded}
          className={`inline-flex min-w-0 max-w-full items-center gap-1 rounded-[var(--cds-radius,6px)] py-0.5 text-left text-[13.5px] leading-[1.45] font-normal select-none outline-none transition-colors focus-visible:[box-shadow:inset_0_0_0_1px_var(--cds-fill-accent,#2a78d6)] ${
            hasExpandableDetails
              ? isError
                ? "cursor-pointer text-[var(--cds-text-danger,#8e2626)]"
                : "cursor-pointer text-[var(--cds-text-muted,#898781)] hover:text-[var(--cds-text-secondary,#52514e)]"
              : "cursor-default text-[var(--cds-text-muted,#898781)]"
          }`}
        >
          {isRunning && (
            <span className="mare-dot-clay mr-1 inline-block size-1.5 shrink-0 rounded-full bg-[var(--cds-clay,#d97757)]" />
          )}

          {summary.verb && summary.target ? (
            <span
              className={`min-w-0 truncate ${
                isRunning ? "cds-shimmer-text cds-shimmer-text-active" : ""
              }`}
              title={summary.command ?? summary.filePath ?? summary.label}
            >
              <span>{summary.verb} </span>
              <span className="font-normal text-[var(--cds-text-secondary,#3d3d3a)]">
                {summary.target}
              </span>
            </span>
          ) : (
            <span
              className={`min-w-0 truncate ${
                isRunning ? "cds-shimmer-text cds-shimmer-text-active" : ""
              }`}
              title={summary.command ?? summary.filePath ?? summary.label}
            >
              {summary.label}
            </span>
          )}

          {diffTotals && (
            <span className="ml-1 flex shrink-0 items-center gap-1 font-mono text-[11.5px] tabular-nums">
              {diffTotals.additions > 0 && (
                <span className="text-[var(--cds-text-git-added,#1e9e3c)]">
                  +{diffTotals.additions}
                </span>
              )}
              {diffTotals.deletions > 0 && (
                <span className="text-[var(--cds-text-git-removed,#cd2054)]">
                  -{diffTotals.deletions}
                </span>
              )}
            </span>
          )}

          {tool.status === "denied" && (
            <span className="ml-1 shrink-0 text-[12px] text-[var(--cds-text-danger,#8e2626)]">
              (denied)
            </span>
          )}
          {tool.status === "cancelled" && (
            <span className="ml-1 shrink-0 text-[12px] text-[var(--cds-text-muted,#898781)]">
              (cancelled)
            </span>
          )}
          {shellMeta ? (
            <span
              className={`ml-1 shrink-0 font-mono text-[11px] tabular-nums ${
                shellMeta.isNonZeroExit
                  ? "text-[var(--cds-text-danger,#8e2626)]"
                  : "text-[var(--cds-text-muted,#898781)]"
              }`}
            >
              {shellMeta.text}
            </span>
          ) : (
            typeof tool.details?.exitCode === "number" &&
            tool.details.exitCode !== 0 && (
              <span className="ml-1 shrink-0 font-mono text-[11.5px] tabular-nums text-[var(--cds-text-danger,#8e2626)]">
                exit {tool.details.exitCode}
              </span>
            )
          )}

          {hasExpandableDetails && (
            <ChevronRight
              className={`size-3 shrink-0 opacity-75 transition-transform duration-150 ${
                expanded ? "rotate-90" : ""
              }`}
              strokeWidth={1.75}
            />
          )}
        </button>

        {summary.filePath && onOpenFile && (
          <button
            type="button"
            onClick={() => onOpenFile(summary.filePath!)}
            title={`Open ${summary.filePath}`}
            className="shrink-0 cursor-pointer rounded-[var(--cds-radius,6px)] px-1.5 py-0.5 text-[11px] font-normal text-[var(--cds-text-muted,#898781)] opacity-0 transition-opacity hover:bg-[var(--cds-fill-ghost-hover,rgba(11,11,11,0.05))] hover:text-[var(--cds-text-primary,#0b0b0b)] group-hover/step:opacity-100 focus-visible:opacity-100"
          >
            Open
          </button>
        )}
      </div>

      {/* Expandable detail card — flush full width, ZERO left border/indent */}
      {hasExpandableDetails && (
        <div
          className={`grid transition-[grid-template-rows,opacity] duration-200 ease-[var(--cds-ease-expand,cubic-bezier(0.19,1,0.22,1))] ${
            expanded ? "grid-rows-[1fr] opacity-100" : "grid-rows-[0fr] opacity-0"
          }`}
        >
          <div className="overflow-hidden">
            {expanded && (
              <div className="my-1.5">
                <ToolDetailBody
                  tool={tool}
                  args={parsedArgs}
                  summary={summary}
                  expandedMap={expandedMap}
                  onSetExpanded={onSetExpanded}
                  onOpenFile={onOpenFile}
                />
              </div>
            )}
          </div>
        </div>
      )}

      {/* Inline diffs rendered cleanly below the tool call row */}
      {diffs.length > 0 && (
        <div className="mt-1 pb-1">
          {diffs.map((diff, idx) => (
            <InlineDiffCard
              key={`${diff.path}-${idx}`}
              diff={diff}
              workspaceRoot={workspaceRoot}
              onOpenFile={onOpenFile}
            />
          ))}
        </div>
      )}
    </div>
  );
});

/* --------------------------------------------------------------------------
 * Merged Same-File Operations Row ("Edited utf8-buffer.ts · 3 ops +12 -3 >")
 * -------------------------------------------------------------------------- */

const FileOperationBatch = memo(function FileOperationBatch({
  batchKey,
  filePath,
  tools,
  transcriptView = "normal",
  workspaceRoot,
  expandedMap,
  onSetExpanded,
  onOpenFile,
}: {
  batchKey: string;
  filePath: string;
  tools: ToolCallItem[];
  transcriptView?: TranscriptViewMode;
  workspaceRoot?: string | null;
  expandedMap?: ReadonlyMap<string, boolean>;
  onSetExpanded?: (key: string, expanded: boolean) => void;
  onOpenFile?: (path: string, line?: number) => void;
}) {
  const hasError = tools.some((t) => t.status === "error" || Boolean(t.isError));
  const isRunning = tools.some(
    (t) => t.status === "pending" || t.status === "running",
  );
  const defaultExpanded = transcriptView === "verbose" || hasError;
  const [expanded, setExpanded] = usePersistentExpanded(
    `file-batch:${batchKey}`,
    defaultExpanded,
    transcriptView,
    expandedMap,
    onSetExpanded,
  );

  const verb = useMemo(() => getMergedFileOpVerb(tools), [tools]);
  const displayName = useMemo(() => getFileDisplayName(filePath), [filePath]);
  const diffTotals = useMemo(() => {
    const allDiffs = tools.flatMap((t) => extractToolDiffs(t));
    return computeDiffTotals(allDiffs);
  }, [tools]);

  return (
    <div data-cds="TurnStatusStep" className="group/step flex w-full min-w-0 flex-col">
      <div className="flex min-w-0 items-center gap-1.5">
        <button
          type="button"
          onClick={() => setExpanded((v) => !v)}
          aria-expanded={expanded}
          title={filePath}
          className={`inline-flex min-w-0 max-w-full cursor-pointer items-center gap-1 rounded-[var(--cds-radius,6px)] py-0.5 text-left text-[13.5px] leading-[1.45] font-normal select-none outline-none transition-colors focus-visible:[box-shadow:inset_0_0_0_1px_var(--cds-fill-accent,#2a78d6)] ${
            hasError
              ? "text-[var(--cds-text-danger,#8e2626)]"
              : "text-[var(--cds-text-muted,#898781)] hover:text-[var(--cds-text-secondary,#52514e)]"
          }`}
        >
          {isRunning && (
            <span className="mare-dot-clay mr-1 inline-block size-1.5 shrink-0 rounded-full bg-[var(--cds-clay,#d97757)]" />
          )}

          <span
            className={`min-w-0 truncate ${
              isRunning ? "cds-shimmer-text cds-shimmer-text-active" : ""
            }`}
          >
            <span>{verb} </span>
            <span className="font-normal text-[var(--cds-text-secondary,#3d3d3a)]">
              {displayName}
            </span>
          </span>

          {tools.length > 1 && (
            <span className="shrink-0 text-[12px] tabular-nums opacity-80">
              · {tools.length} ops
            </span>
          )}

          {diffTotals && (
            <span className="ml-1 flex shrink-0 items-center gap-1 font-mono text-[11.5px] tabular-nums">
              {diffTotals.additions > 0 && (
                <span className="text-[var(--cds-text-git-added,#1e9e3c)]">
                  +{diffTotals.additions}
                </span>
              )}
              {diffTotals.deletions > 0 && (
                <span className="text-[var(--cds-text-git-removed,#cd2054)]">
                  -{diffTotals.deletions}
                </span>
              )}
            </span>
          )}

          <ChevronRight
            className={`size-3 shrink-0 opacity-75 transition-transform duration-150 ${
              expanded ? "rotate-90" : ""
            }`}
            strokeWidth={1.75}
          />
        </button>

        {onOpenFile && (
          <button
            type="button"
            onClick={() => onOpenFile(filePath)}
            title={`Open ${filePath}`}
            className="shrink-0 cursor-pointer rounded-[var(--cds-radius,6px)] px-1.5 py-0.5 text-[11px] font-normal text-[var(--cds-text-muted,#898781)] opacity-0 transition-opacity hover:bg-[var(--cds-fill-ghost-hover,rgba(11,11,11,0.05))] hover:text-[var(--cds-text-primary,#0b0b0b)] group-hover/step:opacity-100 focus-visible:opacity-100"
          >
            Open
          </button>
        )}
      </div>

      {/* Flush full-width Claude 3P stacked card (zero left border/indent) */}
      <div
        className={`grid transition-[grid-template-rows,opacity] duration-200 ease-[var(--cds-ease-expand,cubic-bezier(0.19,1,0.22,1))] ${
          expanded ? "grid-rows-[1fr] opacity-100" : "grid-rows-[0fr] opacity-0"
        }`}
      >
        <div className="overflow-hidden">
          {expanded && (
            <div className="mare-tool-card my-1.5 overflow-hidden rounded-[8px] bg-[var(--cds-surface-1,#fcfcfb)] divide-y divide-[var(--cds-border,rgba(11,11,11,0.08))]">
              {tools.map((tool) => (
                <BatchAccordionRow
                  key={tool.id}
                  tool={tool}
                  shortNameOverride={displayName}
                  transcriptView={transcriptView}
                  workspaceRoot={workspaceRoot}
                  expandedMap={expandedMap}
                  onSetExpanded={onSetExpanded}
                  onOpenFile={onOpenFile}
                />
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  );
});

/* --------------------------------------------------------------------------
 * Aggregated Exploration / Command Batch ("Read 5 files", "Ran 8 commands, read 3 files")
 * Renders as a clean flush full-width Claude 3P stacked accordion card.
 * -------------------------------------------------------------------------- */

const ToolActivityBatch = memo(function ToolActivityBatch({
  batchKey,
  tools,
  transcriptView = "normal",
  workspaceRoot,
  expandedMap,
  onSetExpanded,
  onOpenFile,
}: {
  batchKey: string;
  tools: ToolCallItem[];
  transcriptView?: TranscriptViewMode;
  workspaceRoot?: string | null;
  expandedMap?: ReadonlyMap<string, boolean>;
  onSetExpanded?: (key: string, expanded: boolean) => void;
  onOpenFile?: (path: string, line?: number) => void;
}) {
  const hasError = tools.some((t) => t.status === "error" || Boolean(t.isError));
  const isRunning = tools.some(
    (t) => t.status === "pending" || t.status === "running",
  );
  const hasRunningShell = tools.some(
    (t) =>
      isShellToolName(t.name) &&
      (t.status === "pending" || t.status === "running"),
  );
  const defaultExpanded =
    transcriptView === "verbose" || hasError || hasRunningShell;
  const [expanded, setExpanded] = usePersistentExpanded(
    `tool-batch:${batchKey}`,
    defaultExpanded,
    transcriptView,
    expandedMap,
    onSetExpanded,
  );

  const summaryLabel = useMemo(() => formatToolBatchSummary(tools), [tools]);

  const disambiguatedNames = useMemo(() => {
    const filePaths: string[] = [];
    for (const tool of tools) {
      const p = extractToolFilePath(tool);
      if (p) filePaths.push(p);
    }
    return disambiguateFilePaths(filePaths);
  }, [tools]);

  return (
    <div data-cds="TurnStatusStep" className="group/step flex w-full min-w-0 flex-col">
      <button
        type="button"
        onClick={() => setExpanded((v) => !v)}
        aria-expanded={expanded}
        className={`inline-flex w-fit max-w-full cursor-pointer items-center gap-1 rounded-[var(--cds-radius,6px)] py-0.5 text-left text-[13.5px] leading-[1.45] font-normal select-none outline-none transition-colors focus-visible:[box-shadow:inset_0_0_0_1px_var(--cds-fill-accent,#2a78d6)] ${
          hasError
            ? "text-[var(--cds-text-danger,#8e2626)]"
            : "text-[var(--cds-text-muted,#898781)] hover:text-[var(--cds-text-secondary,#52514e)]"
        }`}
      >
        {isRunning && (
          <span className="mare-dot-clay mr-1 inline-block size-1.5 shrink-0 rounded-full bg-[var(--cds-clay,#d97757)]" />
        )}
        <span
          className={
            isRunning ? "cds-shimmer-text cds-shimmer-text-active" : ""
          }
        >
          {summaryLabel}
        </span>
        <ChevronRight
          className={`size-3 shrink-0 opacity-75 transition-transform duration-150 ${
            expanded ? "rotate-90" : ""
          }`}
          strokeWidth={1.75}
        />
      </button>

      {/* Flush full-width Claude 3P stacked accordion card (ZERO left border/indent!) */}
      <div
        className={`grid transition-[grid-template-rows,opacity] duration-200 ease-[var(--cds-ease-expand,cubic-bezier(0.19,1,0.22,1))] ${
          expanded ? "grid-rows-[1fr] opacity-100" : "grid-rows-[0fr] opacity-0"
        }`}
      >
        <div className="overflow-hidden">
          {expanded && (
            <div className="mare-tool-card my-1.5 overflow-hidden rounded-[8px] bg-[var(--cds-surface-1,#fcfcfb)] divide-y divide-[var(--cds-border,rgba(11,11,11,0.08))]">
              {tools.map((tool) => {
                const p = extractToolFilePath(tool);
                const shortName = p ? disambiguatedNames.get(p) : undefined;
                return (
                  <BatchAccordionRow
                    key={tool.id}
                    tool={tool}
                    shortNameOverride={shortName}
                    transcriptView={transcriptView}
                    workspaceRoot={workspaceRoot}
                    expandedMap={expandedMap}
                    onSetExpanded={onSetExpanded}
                    onOpenFile={onOpenFile}
                  />
                );
              })}
            </div>
          )}
        </div>
      </div>
    </div>
  );
});

/* --------------------------------------------------------------------------
 * TurnStatus Container (Whole-Turn Process Collapse for >= 4 Settled Entries)
 * -------------------------------------------------------------------------- */

export const TURN_PROCESS_COLLAPSE_THRESHOLD = 4;

/**
 * Determines whether a `TurnStatus` block should collapse into a single summary
 * row (inspired by DSH `turn-process.ts` + Claude 3P):
 * - Only in `transcriptView === "normal"`
 * - Only when `entriesCount >= 4` (short 1–3 entry turns remain directly visible)
 * - Never while any item is still active (`streaming`/`pending`/`running`/`awaiting_approval`).
 * - Settled blocks collapse even if one or more tool calls inside errored.
 */
export function shouldCollapseTurnProcess(
  items: readonly TurnStatusItem[],
  entriesCount: number,
  transcriptView: TranscriptViewMode = "normal",
): boolean {
  if (transcriptView !== "normal") return false;
  if (entriesCount < TURN_PROCESS_COLLAPSE_THRESHOLD) return false;
  for (const item of items) {
    if (item.kind === "reasoning") {
      if (item.streaming) return false;
    } else {
      const s = item.tool.status;
      if (s === "pending" || s === "running" || s === "awaiting_approval") {
        return false;
      }
    }
  }
  return true;
}

export const TurnStatus = memo(function TurnStatus({
  items,
  transcriptView = "normal",
  workspaceRoot,
  expandedMap,
  onSetExpanded,
  onOpenFile,
  onOpenExternal,
}: TurnStatusProps) {
  const entries = useMemo(() => groupStatusItems(items), [items]);
  const firstItemId = items[0]?.id ?? "empty";
  const collapseTurn = useMemo(
    () => shouldCollapseTurnProcess(items, entries.length, transcriptView),
    [entries.length, items, transcriptView],
  );
  const [turnExpanded, setTurnExpanded] = usePersistentExpanded(
    `turn-process:${firstItemId}`,
    false,
    transcriptView,
    expandedMap,
    onSetExpanded,
  );
  const turnSummaryLabel = useMemo(
    () => (collapseTurn ? formatTurnProcessSummary(items, entries.length) : ""),
    [collapseTurn, entries.length, items],
  );

  if (entries.length === 0) return null;

  const renderEntries = () =>
    entries.map((entry) => {
      if (entry.kind === "reasoning") {
        return (
          <ThinkingBlock
            key={entry.item.id}
            item={entry.item}
            transcriptView={transcriptView}
            expandedMap={expandedMap}
            onSetExpanded={onSetExpanded}
            onOpenFile={onOpenFile}
            onOpenExternal={onOpenExternal}
          />
        );
      }
      if (entry.kind === "shell_batch" || entry.kind === "tool_batch") {
        return (
          <ToolActivityBatch
            key={entry.key}
            batchKey={entry.key}
            tools={entry.tools}
            transcriptView={transcriptView}
            workspaceRoot={workspaceRoot}
            expandedMap={expandedMap}
            onSetExpanded={onSetExpanded}
            onOpenFile={onOpenFile}
          />
        );
      }
      if (entry.kind === "file_batch") {
        return (
          <FileOperationBatch
            key={entry.key}
            batchKey={entry.key}
            filePath={entry.filePath}
            tools={entry.tools}
            transcriptView={transcriptView}
            workspaceRoot={workspaceRoot}
            expandedMap={expandedMap}
            onSetExpanded={onSetExpanded}
            onOpenFile={onOpenFile}
          />
        );
      }
      return (
        <ToolCallRow
          key={entry.item.id}
          tool={entry.item.tool}
          transcriptView={transcriptView}
          workspaceRoot={workspaceRoot}
          expandedMap={expandedMap}
          onSetExpanded={onSetExpanded}
          onOpenFile={onOpenFile}
        />
      );
    });

  if (collapseTurn) {
    return (
      <div
        data-cds="TurnStatus"
        className="group/status flex w-full min-w-0 flex-col gap-1.5 pl-[var(--cds-assistant-message-text-inset,0px)]"
      >
        <button
          type="button"
          data-cds="TurnProcessSummary"
          aria-expanded={turnExpanded}
          onClick={() => setTurnExpanded((v) => !v)}
          className="inline-flex w-fit max-w-full cursor-pointer items-center gap-1 rounded-[var(--cds-radius,6px)] py-0.5 text-left text-[13.5px] leading-[1.45] font-normal text-[var(--cds-text-muted,#898781)] select-none outline-none transition-colors hover:text-[var(--cds-text-secondary,#52514e)] focus-visible:[box-shadow:inset_0_0_0_1px_var(--cds-fill-accent,#2a78d6)]"
        >
          <span className="min-w-0 truncate">{turnSummaryLabel}</span>
          <ChevronRight
            className={`size-3 shrink-0 opacity-75 transition-transform duration-150 ${
              turnExpanded ? "rotate-90" : ""
            }`}
            strokeWidth={1.75}
          />
        </button>

        <div
          className={`grid transition-[grid-template-rows,opacity] duration-200 ease-[var(--cds-ease-expand,cubic-bezier(0.19,1,0.22,1))] ${
            turnExpanded
              ? "grid-rows-[1fr] opacity-100"
              : "grid-rows-[0fr] opacity-0"
          }`}
        >
          <div className="overflow-hidden">
            {turnExpanded && (
              <div className="mt-1 flex flex-col gap-1.5 border-l border-[var(--cds-border,rgba(11,11,11,0.08))] pl-3">
                {renderEntries()}
              </div>
            )}
          </div>
        </div>
      </div>
    );
  }

  return (
    <div
      data-cds="TurnStatus"
      className="group/status flex w-full min-w-0 flex-col gap-1.5 pl-[var(--cds-assistant-message-text-inset,0px)]"
    >
      {renderEntries()}
    </div>
  );
});

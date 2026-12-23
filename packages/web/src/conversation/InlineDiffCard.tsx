import type { InlineDiffData } from "@mare-gui/contracts";
import {
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  FileCode2,
  FilePlus2,
  FileX2,
  AlertTriangle,
} from "lucide-react";
import { memo, useCallback, useEffect, useMemo, useState } from "react";
import {
  buildDiffFromTexts,
  parseUnifiedPatch,
  type DiffLine,
  type ParsedDiff,
} from "./diffUtils.js";
import {
  getCachedHljs,
  highlightCodeHtml,
  inferLanguageFromPath,
  loadHljs,
  splitHighlightedHtmlByLine,
  type HljsApi,
} from "./highlight.js";

export interface InlineDiffCardProps {
  diff: InlineDiffData;
  /** Optional active workspace root (`cwd`) used to normalize absolute diff paths into workspace-relative paths. */
  workspaceRoot?: string | null;
  onOpenFile?: (path: string, line?: number) => void;
  defaultExpanded?: boolean;
  maxLinesCollapsed?: number;
}

/**
 * Normalizes an absolute file path inside `workspaceRoot` into a clean
 * workspace-relative path (e.g. `/Users/a/repo/src/calc.py` -> `src/calc.py`)
 * so completed tool diffs match `ApprovalCard` path formatting (V-3).
 */
export function normalizeDiffDisplayPath(
  filePath: string,
  workspaceRoot?: string | null,
): string {
  const normalized = filePath.replace(/\\/g, "/");
  if (workspaceRoot) {
    const normRoot = workspaceRoot.replace(/\\/g, "/").replace(/\/+$/, "");
    if (normRoot && normalized.startsWith(`${normRoot}/`)) {
      return normalized.slice(normRoot.length + 1);
    }
  }
  return normalized.replace(/^\.\/+/, "");
}

function splitPathParts(filePath: string): { dir: string; base: string } {
  const normalized = filePath.replace(/\\/g, "/");
  const idx = normalized.lastIndexOf("/");
  if (idx === -1) return { dir: "", base: normalized };
  return {
    dir: normalized.slice(0, idx + 1),
    base: normalized.slice(idx + 1),
  };
}

/**
 * Overlays word-level diff background highlight spans onto a single line of
 * highlight.js HTML while keeping all syntax `<span>` tags balanced and all
 * HTML entities intact.
 */
export function applyWordDiffSegmentsToHighlightedHtml(
  highlightedLineHtml: string,
  segments: NonNullable<DiffLine["segments"]>,
  highlightClass: string,
): string {
  if (!segments.length || !segments.some((s) => s.changed)) {
    return highlightedLineHtml;
  }

  // Build plain-text changed ranges [start, end)
  const ranges: Array<[number, number]> = [];
  let offset = 0;
  for (const seg of segments) {
    const end = offset + seg.text.length;
    if (seg.changed && seg.text.length > 0) {
      ranges.push([offset, end]);
    }
    offset = end;
  }
  if (ranges.length === 0) return highlightedLineHtml;

  const isChangedAt = (pos: number): boolean => {
    for (const [start, end] of ranges) {
      if (pos >= start && pos < end) return true;
      if (pos < start) return false;
    }
    return false;
  };

  let out = "";
  let textPos = 0;
  let inHighlight = false;
  let i = 0;
  const len = highlightedLineHtml.length;

  while (i < len) {
    const ch = highlightedLineHtml[i];

    // HTML tag (`<span ...>` or `</span>`): close word highlight across tag boundary for strict nesting
    if (ch === "<") {
      const gt = highlightedLineHtml.indexOf(">", i + 1);
      if (gt !== -1) {
        if (inHighlight) {
          out += "</span>";
          inHighlight = false;
        }
        out += highlightedLineHtml.slice(i, gt + 1);
        i = gt + 1;
        continue;
      }
    }

    // HTML entity (`&lt;`, `&#x27;`, etc.) counts as 1 visible text character
    let token: string;
    if (ch === "&") {
      const semi = highlightedLineHtml.indexOf(";", i + 1);
      if (semi !== -1 && semi - i <= 10) {
        token = highlightedLineHtml.slice(i, semi + 1);
        i = semi + 1;
      } else {
        token = ch;
        i += 1;
      }
    } else {
      token = ch;
      i += 1;
    }

    const shouldHighlight = isChangedAt(textPos);
    if (shouldHighlight && !inHighlight) {
      out += `<span class="${highlightClass}">`;
      inHighlight = true;
    } else if (!shouldHighlight && inHighlight) {
      out += "</span>";
      inHighlight = false;
    }

    out += token;
    textPos += 1;
  }

  if (inHighlight) {
    out += "</span>";
  }

  return out;
}

function renderDiffLineContent(line: DiffLine, highlightedHtml?: string) {
  const highlightClass =
    line.kind === "add" ? "epitaxy-diff-word-add" : "epitaxy-diff-word-del";

  if (highlightedHtml !== undefined) {
    const finalHtml =
      line.segments && line.segments.length > 0
        ? applyWordDiffSegmentsToHighlightedHtml(
            highlightedHtml,
            line.segments,
            highlightClass,
          )
        : highlightedHtml;
    return (
      <code
        className="hljs"
        // Safe: highlight.js escapes all source HTML entities before wrapping spans
        dangerouslySetInnerHTML={{ __html: finalHtml || "&nbsp;" }}
      />
    );
  }

  if (!line.segments || line.segments.length === 0) {
    return line.content.length > 0 ? line.content : " ";
  }
  return line.segments.map((seg, idx) =>
    seg.changed ? (
      <span key={idx} className={highlightClass}>
        {seg.text}
      </span>
    ) : (
      <span key={idx}>{seg.text}</span>
    ),
  );
}

export const InlineDiffCard = memo(function InlineDiffCard({
  diff,
  workspaceRoot,
  onOpenFile,
  defaultExpanded = true,
  maxLinesCollapsed = 40,
}: InlineDiffCardProps) {
  const [expanded, setExpanded] = useState(defaultExpanded);
  const [showAllLines, setShowAllLines] = useState(false);
  const [copied, setCopied] = useState(false);
  const [hljsApi, setHljsApi] = useState<HljsApi | null>(() => getCachedHljs());

  const diffLanguage = useMemo(() => inferLanguageFromPath(diff.path), [diff.path]);

  useEffect(() => {
    if (!expanded || hljsApi || !diffLanguage) return;
    let cancelled = false;
    void loadHljs().then((loaded) => {
      if (!cancelled && loaded) setHljsApi(loaded);
    });
    return () => {
      cancelled = true;
    };
  }, [diffLanguage, expanded, hljsApi]);

  const parsed: ParsedDiff = useMemo(() => {
    if (typeof diff.patch === "string" && diff.patch.length > 0) {
      return parseUnifiedPatch(diff.patch);
    }
    if (diff.oldText !== undefined || diff.newText !== undefined) {
      return buildDiffFromTexts(diff.oldText, diff.newText);
    }
    return {
      hunks: [],
      additions: diff.additions ?? 0,
      deletions: diff.deletions ?? 0,
      isBinary: false,
      isNewFile: false,
      isDeletedFile: false,
      emptyNotice: "No inline diff patch provided — open the file to inspect changes.",
    };
  }, [diff.patch, diff.oldText, diff.newText, diff.additions, diff.deletions]);

  const additions =
    typeof diff.additions === "number" ? diff.additions : parsed.additions;
  const deletions =
    typeof diff.deletions === "number" ? diff.deletions : parsed.deletions;

  const totalLines = useMemo(
    () => parsed.hunks.reduce((sum, hunk) => sum + hunk.lines.length, 0),
    [parsed.hunks],
  );

  const isFolded = !showAllLines && totalLines > maxLinesCollapsed;

  const visibleHunks = useMemo(() => {
    if (!isFolded) return parsed.hunks;
    let remaining = maxLinesCollapsed;
    const sliced = [];
    for (const hunk of parsed.hunks) {
      if (remaining <= 0) break;
      if (hunk.lines.length <= remaining) {
        sliced.push(hunk);
        remaining -= hunk.lines.length;
      } else {
        sliced.push({
          ...hunk,
          lines: hunk.lines.slice(0, remaining),
        });
        remaining = 0;
      }
    }
    return sliced;
  }, [isFolded, maxLinesCollapsed, parsed.hunks]);

  const highlightedVisibleHunks = useMemo(() => {
    if (!hljsApi || !diffLanguage || visibleHunks.length === 0) return null;
    const allLines: string[] = [];
    for (const hunk of visibleHunks) {
      for (const line of hunk.lines) {
        allLines.push(line.content);
      }
    }
    if (allLines.length === 0) return null;
    const html = highlightCodeHtml(hljsApi, allLines.join("\n"), diffLanguage);
    if (!html) return null;
    const split = splitHighlightedHtmlByLine(html);
    if (split.length !== allLines.length) return null;
    const byHunk: string[][] = [];
    let cursor = 0;
    for (const hunk of visibleHunks) {
      byHunk.push(split.slice(cursor, cursor + hunk.lines.length));
      cursor += hunk.lines.length;
    }
    return byHunk;
  }, [diffLanguage, hljsApi, visibleHunks]);

  const copyPayload = useMemo(() => {
    if (diff.patch) return diff.patch;
    if (parsed.hunks.length > 0) {
      return parsed.hunks
        .map((h) => {
          const body = h.lines
            .map((l) => `${l.kind === "add" ? "+" : l.kind === "del" ? "-" : " "}${l.content}`)
            .join("\n");
          return `${h.header}\n${body}`;
        })
        .join("\n");
    }
    return diff.newText ?? diff.oldText ?? diff.path;
  }, [diff.newText, diff.oldText, diff.patch, diff.path, parsed.hunks]);

  const handleCopy = useCallback(async () => {
    try {
      await navigator.clipboard.writeText(copyPayload);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2500);
    } catch {
      // Ignore clipboard failures
    }
  }, [copyPayload]);

  const displayPath = useMemo(
    () => normalizeDiffDisplayPath(diff.path, workspaceRoot),
    [diff.path, workspaceRoot],
  );
  const { dir, base } = useMemo(() => splitPathParts(displayPath), [displayPath]);

  const FileIcon = parsed.isNewFile
    ? FilePlus2
    : parsed.isDeletedFile
      ? FileX2
      : FileCode2;

  return (
    <div className="mare-diff-card mt-2" data-cds="FileDiff">
      {/* Header bar — compact 32px matching Claude 3P FileDiff */}
      <div className="flex h-8 items-center justify-between gap-2 border-b border-[var(--cds-border,rgba(11,11,11,0.1))] bg-[var(--cds-surface-2,#ffffff)] px-2.5">
        <div className="flex min-w-0 flex-1 items-center gap-1.5">
          <button
            type="button"
            onClick={() => setExpanded((v) => !v)}
            aria-expanded={expanded}
            aria-label={expanded ? "Collapse diff" : "Expand diff"}
            className="inline-flex size-[22px] shrink-0 cursor-pointer items-center justify-center rounded-[var(--cds-radius,6px)] text-[var(--cds-text-muted,#898781)] transition-colors hover:bg-[var(--cds-fill-ghost-hover,rgba(11,11,11,0.05))] hover:text-[var(--cds-text-primary,#0b0b0b)]"
          >
            {expanded ? (
              <ChevronDown className="size-3.5" strokeWidth={1.6} />
            ) : (
              <ChevronRight className="size-3.5" strokeWidth={1.6} />
            )}
          </button>

          <FileIcon
            className="size-3.5 shrink-0 text-[var(--cds-text-muted,#898781)]"
            strokeWidth={1.6}
          />

          <button
            type="button"
            onClick={() => onOpenFile?.(diff.path)}
            title={diff.path}
            className="min-w-0 truncate text-left font-sans text-[12px] leading-4 text-[var(--cds-text-primary,#0b0b0b)] hover:underline cursor-pointer"
          >
            <span className="font-medium">{base}</span>
            {dir && (
              <span className="ml-1.5 font-mono text-[11px] text-[var(--cds-text-muted,#898781)]">
                {dir}
              </span>
            )}
          </button>

          {parsed.isNewFile && (
            <span className="shrink-0 font-mono text-[11px] font-medium text-[var(--cds-text-git-added,#1e9e3c)]">
              A
            </span>
          )}
          {parsed.isDeletedFile && (
            <span className="shrink-0 font-mono text-[11px] font-medium text-[var(--cds-text-git-removed,#cd2054)]">
              D
            </span>
          )}
          {parsed.isBinary && (
            <span className="shrink-0 font-sans text-[11px] text-[var(--cds-text-muted,#898781)]">
              Binary
            </span>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          <div className="flex items-center gap-1 font-mono text-[11px] font-medium tabular-nums">
            {additions > 0 && (
              <span className="text-[var(--cds-text-git-added,#1e9e3c)]">
                +{additions}
              </span>
            )}
            {deletions > 0 && (
              <span className="text-[var(--cds-text-git-removed,#cd2054)]">
                -{deletions}
              </span>
            )}
          </div>

          <button
            type="button"
            onClick={() => void handleCopy()}
            title={copied ? "Copied diff" : "Copy diff"}
            aria-label={copied ? "Copied diff" : "Copy diff"}
            className="inline-flex size-[22px] cursor-pointer items-center justify-center rounded-[var(--cds-radius,6px)] text-[var(--cds-text-muted,#898781)] transition-colors hover:bg-[var(--cds-fill-ghost-hover,rgba(11,11,11,0.05))] hover:text-[var(--cds-text-primary,#0b0b0b)]"
          >
            {copied ? (
              <Check className="mare-saved-check size-3 text-[var(--cds-text-success,#006300)]" />
            ) : (
              <Copy className="size-3" />
            )}
          </button>
        </div>
      </div>

      {/* Diff body */}
      {expanded && (
        <div className="epitaxy-diff">
          {parsed.hunks.length === 0 ? (
            <div className="flex items-center gap-2 px-3 py-2.5 font-sans text-xs text-[var(--cds-text-muted,var(--text-400,#898781))]">
              <AlertTriangle className="size-3.5 shrink-0 opacity-75" />
              <span>{parsed.emptyNotice ?? "No inline diff available."}</span>
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full border-collapse">
                <tbody>
                  {visibleHunks.map((hunk, hunkIdx) => (
                    <DiffHunkRows
                      key={`${hunk.header}-${hunkIdx}`}
                      hunkHeader={hunk.header}
                      lines={hunk.lines}
                      highlightedLines={highlightedVisibleHunks?.[hunkIdx]}
                      showHeader={parsed.hunks.length > 1 || hunk.oldStart > 1}
                      onClickLine={(lineNum) => onOpenFile?.(diff.path, lineNum)}
                    />
                  ))}
                </tbody>
              </table>
            </div>
          )}

          {isFolded && (
            <button
              type="button"
              onClick={() => setShowAllLines(true)}
              className="flex w-full cursor-pointer items-center justify-center gap-1 border-t border-[var(--cds-border,var(--border-100,rgba(11,11,11,0.08)))] bg-[var(--cds-surface-2,var(--bg-200,#ffffff))] py-1.5 font-sans text-[11px] font-medium text-[var(--cds-text-secondary,var(--text-300,#52514e))] transition-colors hover:bg-[var(--cds-fill-ghost-hover,rgba(11,11,11,0.05))] hover:text-[var(--cds-text-primary,var(--text-100,#0b0b0b))]"
            >
              Show all {totalLines} lines ({totalLines - maxLinesCollapsed} more)
            </button>
          )}

          {diff.truncated && (
            <div className="flex items-center gap-1.5 border-t border-[var(--cds-border,var(--border-100,rgba(11,11,11,0.08)))] bg-[var(--cds-alpha-1,rgba(11,11,11,0.04))] px-3 py-1.5 font-sans text-[11px] text-[var(--cds-text-muted,var(--text-400,#898781))]">
              <AlertTriangle className="size-3 shrink-0 text-[var(--cds-text-warning,var(--status-warning,#b4690e))]" />
              <span>Patch truncated for display — open file to view full diff.</span>
            </div>
          )}
        </div>
      )}
    </div>
  );
});

interface DiffHunkRowsProps {
  hunkHeader: string;
  lines: DiffLine[];
  highlightedLines?: string[];
  showHeader: boolean;
  onClickLine?: (lineNum: number) => void;
}

const DiffHunkRows = memo(function DiffHunkRows({
  hunkHeader,
  lines,
  highlightedLines,
  showHeader,
  onClickLine,
}: DiffHunkRowsProps) {
  return (
    <>
      {showHeader && (
        <tr>
          <td colSpan={4} className="epitaxy-diff-hunk">
            {hunkHeader}
          </td>
        </tr>
      )}
      {lines.map((line, idx) => {
        const rowClass =
          line.kind === "add"
            ? "epitaxy-diff-row-add"
            : line.kind === "del"
              ? "epitaxy-diff-row-del"
              : "";
        const gutterColor =
          line.kind === "add"
            ? "text-[var(--diffs-addition-color)]"
            : line.kind === "del"
              ? "text-[var(--diffs-deletion-color)]"
              : "text-[var(--cds-text-muted,var(--text-400,#898781))]";
        const marker = line.kind === "add" ? "+" : line.kind === "del" ? "-" : " ";
        const targetLine = line.newLine ?? line.oldLine;

        return (
          <tr key={idx} className={rowClass}>
            <td
              className={`w-[3.25ch] select-none px-1.5 text-right align-top tabular-nums opacity-70 ${gutterColor}`}
            >
              {line.oldLine ?? ""}
            </td>
            <td
              onClick={() => {
                if (targetLine && onClickLine) onClickLine(targetLine);
              }}
              className={`w-[3.25ch] select-none px-1.5 text-right align-top tabular-nums opacity-70 ${gutterColor} ${
                targetLine && onClickLine ? "cursor-pointer hover:underline" : ""
              }`}
            >
              {line.newLine ?? ""}
            </td>
            <td
              className={`w-[2ch] select-none px-1 text-center align-top font-semibold ${gutterColor}`}
            >
              {marker}
            </td>
            <td className="whitespace-pre pr-3 align-top text-[var(--cds-text-primary,var(--text-100,#0b0b0b))]">
              {renderDiffLineContent(line, highlightedLines?.[idx])}
            </td>
          </tr>
        );
      })}
    </>
  );
});

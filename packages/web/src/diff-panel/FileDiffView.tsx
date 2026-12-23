import {
  useEffect,
  useMemo,
  useState,
  type CSSProperties,
} from "react";
import type { ChangedFileEntry, FilePatchResult } from "@mare-gui/contracts";
import {
  AlertTriangle,
  AlignJustify,
  ClipboardCopy,
  Columns2,
  Copy,
  ExternalLink,
  FileText,
  FileWarning,
  MessageSquarePlus,
  MoreHorizontal,
  RefreshCw,
  RotateCcw,
  Rows3,
  Undo2,
} from "lucide-react";
import {
  getCachedHljs,
  inferLanguageFromPath,
  loadHljs,
  type HljsApi,
} from "../conversation/highlight.js";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "../primitives/index.js";
import {
  MAX_DIFF_HIGHLIGHT_CHARS,
  applyInlineHighlightsToHtml,
  highlightDiffHunks,
  type HighlightedHunkLines,
} from "./diffHighlight.js";
import {
  buildSingleHunkPatch,
  buildSplitDiffRows,
  parseUnifiedDiff,
  type DiffHunk,
  type DiffLine,
} from "./parseDiff.js";

export type DiffViewMode = "unified" | "split";

export interface FileDiffViewProps {
  file: ChangedFileEntry;
  workspaceRoot?: string;
  patchResult: FilePatchResult | null;
  loading: boolean;
  error?: string | null;
  viewMode: DiffViewMode;
  onChangeViewMode?: (mode: DiffViewMode) => void;
  onRefresh?: () => void;
  refreshing?: boolean;
  /** When true, includes Split/Unified toggle & Refresh inside the compact `⋮` menu (single-file mode). */
  showViewControlsInMenu?: boolean;
  onOpenFile?: (path: string, line?: number) => void;
  onOpenInFiles?: (path: string) => void;
  onDiscardFile?: () => Promise<void>;
  onDiscardHunk?: (patch: string) => Promise<void>;
}

const PATCH_SKELETON_WIDTHS = ["82%", "64%", "91%", "56%"];

export function getStatusLetter(status: ChangedFileEntry["status"]): string {
  switch (status) {
    case "added":
      return "A";
    case "deleted":
      return "D";
    case "renamed":
      return "R";
    case "copied":
      return "C";
    case "conflicted":
      return "U";
    case "untracked":
      return "?";
    case "modified":
    default:
      return "M";
  }
}

/**
 * Normalizes a file path to a clean workspace-relative POSIX path
 * (e.g. `/Users/me/repo/src/calc.py` -> `src/calc.py`).
 */
export function normalizeDisplayPath(
  filePath: string,
  workspaceRoot?: string,
): string {
  let normalized = filePath;
  if (workspaceRoot) {
    const cleanRoot = workspaceRoot.replace(/\/+$/, "");
    if (cleanRoot && normalized.startsWith(`${cleanRoot}/`)) {
      normalized = normalized.slice(cleanRoot.length + 1);
    }
  }
  while (normalized.startsWith("./")) {
    normalized = normalized.slice(2);
  }
  return normalized;
}

export function formatHunkLineRange(
  hunk: Pick<DiffHunk, "oldStart" | "oldCount" | "newStart" | "newCount">,
): string {
  const start = hunk.newCount > 0 ? hunk.newStart : hunk.oldStart;
  const count = hunk.newCount > 0 ? hunk.newCount : hunk.oldCount;
  if (start <= 0) return "";
  const end = Math.max(start, start + Math.max(1, count) - 1);
  return end > start ? `:L${start}-L${end}` : `:L${start}`;
}

export function buildAskDiffText(
  displayPath: string,
  hunk?: Pick<DiffHunk, "oldStart" | "oldCount" | "newStart" | "newCount">,
): string {
  const lineRange = hunk ? formatHunkLineRange(hunk) : "";
  return `@${displayPath}${lineRange} `;
}

export function dispatchInsertComposerText(text: string): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(
    new CustomEvent("mare:insert-composer-text", {
      detail: { text, focus: true },
    }),
  );
}

function emitCopyToast(message: string): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(
    new CustomEvent("mare:toast", {
      detail: {
        id: "changes-copy",
        message,
        tone: "info",
        durationMs: 1600,
      },
    }),
  );
}

function splitDirBase(filePath: string): { dir: string; base: string } {
  const idx = filePath.lastIndexOf("/");
  if (idx === -1) return { dir: "", base: filePath };
  return { dir: filePath.slice(0, idx + 1), base: filePath.slice(idx + 1) };
}

function formatByteSize(bytes?: number): string | null {
  if (bytes === undefined) return null;
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
}

function renderLineContent(line: DiffLine, highlightedHtml?: string) {
  const markClass =
    line.kind === "add"
      ? "epitaxy-word-add"
      : line.kind === "del"
        ? "epitaxy-word-del"
        : "";

  if (highlightedHtml !== undefined) {
    if (line.content.length === 0) {
      return <code className="hljs"> </code>;
    }
    const finalHtml =
      line.inlineSpans && line.inlineSpans.length > 0 && markClass
        ? applyInlineHighlightsToHtml(
            highlightedHtml,
            line.inlineSpans,
            markClass,
          )
        : highlightedHtml;
    return (
      <code
        className="hljs"
        // Safe: highlight.js escapes all source HTML entities before wrapping spans
        dangerouslySetInnerHTML={{ __html: finalHtml.length > 0 ? finalHtml : " " }}
      />
    );
  }

  if (!line.inlineSpans || line.inlineSpans.length === 0) {
    return line.content.length > 0 ? line.content : " ";
  }

  return line.inlineSpans.map((span, idx) =>
    span.changed && markClass ? (
      <mark key={idx} className={markClass}>
        {span.text}
      </mark>
    ) : (
      <span key={idx}>{span.text}</span>
    ),
  );
}

function HunkHeaderBar({
  hunk,
  displayPath,
  staged,
  canDiscardHunk,
  isConfirmingDiscard,
  isDiscarding,
  onStartDiscard,
  onCancelDiscard,
  onConfirmDiscard,
}: {
  hunk: DiffHunk;
  displayPath: string;
  staged: boolean;
  canDiscardHunk: boolean;
  isConfirmingDiscard: boolean;
  isDiscarding: boolean;
  onStartDiscard: () => void;
  onCancelDiscard: () => void;
  onConfirmDiscard: () => void;
}) {
  const rangeLabel = `@@ -${hunk.oldStart},${hunk.oldCount} +${hunk.newStart},${hunk.newCount} @@`;
  const actionLabel = staged ? "Unstage" : "Discard";
  return (
    <div className="epitaxy-hunk-header group/hunk">
      <div className="flex min-w-0 items-center gap-1.5">
        <Rows3 className="h-3 w-3 shrink-0 opacity-65" />
        <div className="flex min-w-0 items-center gap-2 truncate">
          <span className="font-mono text-[11px]">{rangeLabel}</span>
          {hunk.sectionHeading && (
            <span className="truncate opacity-80">{hunk.sectionHeading}</span>
          )}
        </div>
      </div>

      {/* Hidden at rest; revealed on hunk hover, keyboard focus, or active 2-step confirm */}
      <div
        className="epitaxy-hunk-actions"
        data-confirming={isConfirmingDiscard ? "true" : undefined}
      >
        <button
          type="button"
          className="epitaxy-action-pill"
          onClick={() =>
            dispatchInsertComposerText(buildAskDiffText(displayPath, hunk))
          }
          title={`Ask about ${displayPath}${formatHunkLineRange(hunk)}`}
          aria-label={`Ask about hunk ${formatHunkLineRange(hunk)}`}
        >
          <MessageSquarePlus className="h-3 w-3" />
          <span>Ask</span>
        </button>

        {canDiscardHunk &&
          (isConfirmingDiscard ? (
            <span className="inline-flex items-center gap-1">
              <button
                type="button"
                className="epitaxy-confirm-danger"
                onClick={onConfirmDiscard}
                disabled={isDiscarding}
              >
                {isDiscarding
                  ? staged
                    ? "Unstaging…"
                    : "Discarding…"
                  : "Confirm"}
              </button>
              <button
                type="button"
                className="epitaxy-action-pill"
                onClick={onCancelDiscard}
                disabled={isDiscarding}
              >
                Cancel
              </button>
            </span>
          ) : (
            <button
              type="button"
              className="epitaxy-action-pill epitaxy-action-pill-danger"
              onClick={onStartDiscard}
              disabled={isDiscarding}
              title={staged ? "Unstage this hunk" : "Discard this hunk"}
              aria-label={staged ? "Unstage hunk" : "Discard hunk"}
            >
              {staged ? (
                <Undo2 className="h-3 w-3" />
              ) : (
                <RotateCcw className="h-3 w-3" />
              )}
              <span>{actionLabel}</span>
            </button>
          ))}
      </div>
    </div>
  );
}

function UnifiedHunkView({
  hunk,
  highlightedHunk,
  filePath,
  displayPath,
  staged,
  onOpenFile,
  canDiscardHunk,
  isConfirmingDiscard,
  isDiscarding,
  onStartDiscard,
  onCancelDiscard,
  onConfirmDiscard,
}: {
  hunk: DiffHunk;
  highlightedHunk?: HighlightedHunkLines;
  filePath: string;
  displayPath: string;
  staged: boolean;
  onOpenFile?: (path: string, line?: number) => void;
  canDiscardHunk: boolean;
  isConfirmingDiscard: boolean;
  isDiscarding: boolean;
  onStartDiscard: () => void;
  onCancelDiscard: () => void;
  onConfirmDiscard: () => void;
}) {
  return (
    <div>
      <HunkHeaderBar
        hunk={hunk}
        displayPath={displayPath}
        staged={staged}
        canDiscardHunk={canDiscardHunk}
        isConfirmingDiscard={isConfirmingDiscard}
        isDiscarding={isDiscarding}
        onStartDiscard={onStartDiscard}
        onCancelDiscard={onCancelDiscard}
        onConfirmDiscard={onConfirmDiscard}
      />
      <table className="epitaxy-diff-table">
        <tbody>
          {hunk.lines.map((line, idx) => {
            const sign =
              line.kind === "add"
                ? "+"
                : line.kind === "del"
                  ? "-"
                  : line.kind === "meta"
                    ? ""
                    : " ";
            const targetLine = line.newLineNumber ?? line.oldLineNumber ?? undefined;
            const clickable = Boolean(onOpenFile && targetLine !== undefined);
            const lineHtml =
              line.kind === "del"
                ? highlightedHunk?.oldSide.get(line)
                : line.kind === "add"
                  ? highlightedHunk?.newSide.get(line)
                  : line.kind === "context"
                    ? (highlightedHunk?.newSide.get(line) ??
                      highlightedHunk?.oldSide.get(line))
                    : undefined;

            return (
              <tr
                key={idx}
                className="epitaxy-diff-row"
                data-kind={line.kind}
              >
                <td
                  className="epitaxy-gutter-num"
                  data-kind={line.kind}
                  data-clickable={clickable ? "true" : undefined}
                  onClick={
                    clickable && targetLine !== undefined
                      ? () => onOpenFile?.(filePath, targetLine)
                      : undefined
                  }
                >
                  {line.oldLineNumber ?? ""}
                </td>
                <td
                  className="epitaxy-gutter-num"
                  data-kind={line.kind}
                  data-clickable={clickable ? "true" : undefined}
                  onClick={
                    clickable && targetLine !== undefined
                      ? () => onOpenFile?.(filePath, targetLine)
                      : undefined
                  }
                >
                  {line.newLineNumber ?? ""}
                </td>
                <td className="epitaxy-gutter-sign" data-kind={line.kind}>
                  {sign}
                </td>
                <td className="epitaxy-code-cell">
                  {renderLineContent(line, lineHtml)}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

function SplitHunkView({
  hunk,
  highlightedHunk,
  filePath,
  displayPath,
  staged,
  onOpenFile,
  canDiscardHunk,
  isConfirmingDiscard,
  isDiscarding,
  onStartDiscard,
  onCancelDiscard,
  onConfirmDiscard,
}: {
  hunk: DiffHunk;
  highlightedHunk?: HighlightedHunkLines;
  filePath: string;
  displayPath: string;
  staged: boolean;
  onOpenFile?: (path: string, line?: number) => void;
  canDiscardHunk: boolean;
  isConfirmingDiscard: boolean;
  isDiscarding: boolean;
  onStartDiscard: () => void;
  onCancelDiscard: () => void;
  onConfirmDiscard: () => void;
}) {
  const rows = useMemo(() => buildSplitDiffRows(hunk), [hunk]);

  return (
    <div>
      <HunkHeaderBar
        hunk={hunk}
        displayPath={displayPath}
        staged={staged}
        canDiscardHunk={canDiscardHunk}
        isConfirmingDiscard={isConfirmingDiscard}
        isDiscarding={isDiscarding}
        onStartDiscard={onStartDiscard}
        onCancelDiscard={onCancelDiscard}
        onConfirmDiscard={onConfirmDiscard}
      />
      <table className="epitaxy-diff-table epitaxy-diff-split">
        <colgroup>
          <col style={{ width: "40px" }} />
          <col style={{ width: "18px" }} />
          <col style={{ width: "calc(50% - 58px)" }} />
          <col style={{ width: "40px" }} />
          <col style={{ width: "18px" }} />
          <col style={{ width: "calc(50% - 58px)" }} />
        </colgroup>
        <tbody>
          {rows.map((row, idx) => {
            const left = row.left;
            const right = row.right;
            const leftKind = left?.kind ?? "empty";
            const rightKind = right?.kind ?? "empty";
            const leftCellClass =
              leftKind === "del"
                ? "epitaxy-split-cell-del"
                : leftKind === "empty"
                  ? "epitaxy-split-empty"
                  : "";
            const rightCellClass =
              rightKind === "add"
                ? "epitaxy-split-cell-add"
                : rightKind === "empty"
                  ? "epitaxy-split-empty"
                  : "";
            const leftHtml =
              left && left.kind !== "meta"
                ? highlightedHunk?.oldSide.get(left)
                : undefined;
            const rightHtml =
              right && right.kind !== "meta"
                ? highlightedHunk?.newSide.get(right)
                : undefined;

            return (
              <tr key={idx} className="epitaxy-diff-row">
                {/* Left (Old) side */}
                <td
                  className={`epitaxy-gutter-num ${leftKind === "empty" ? "epitaxy-split-empty" : ""}`}
                  data-kind={left?.kind}
                  data-clickable={
                    onOpenFile && left?.oldLineNumber ? "true" : undefined
                  }
                  onClick={
                    onOpenFile && left?.oldLineNumber
                      ? () => onOpenFile(filePath, left.oldLineNumber ?? undefined)
                      : undefined
                  }
                >
                  {left?.oldLineNumber ?? ""}
                </td>
                <td
                  className={`epitaxy-gutter-sign ${leftCellClass}`}
                  data-kind={left?.kind}
                >
                  {left?.kind === "del" ? "-" : left ? " " : ""}
                </td>
                <td
                  className={`epitaxy-code-cell epitaxy-split-divider ${leftCellClass}`}
                >
                  {left ? renderLineContent(left, leftHtml) : ""}
                </td>

                {/* Right (New) side */}
                <td
                  className={`epitaxy-gutter-num ${rightKind === "empty" ? "epitaxy-split-empty" : ""}`}
                  data-kind={right?.kind}
                  data-clickable={
                    onOpenFile && right?.newLineNumber ? "true" : undefined
                  }
                  onClick={
                    onOpenFile && right?.newLineNumber
                      ? () => onOpenFile(filePath, right.newLineNumber ?? undefined)
                      : undefined
                  }
                >
                  {right?.newLineNumber ?? ""}
                </td>
                <td
                  className={`epitaxy-gutter-sign ${rightCellClass}`}
                  data-kind={right?.kind}
                >
                  {right?.kind === "add" ? "+" : right ? " " : ""}
                </td>
                <td className={`epitaxy-code-cell ${rightCellClass}`}>
                  {right ? renderLineContent(right, rightHtml) : ""}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

export function FileDiffView({
  file,
  workspaceRoot,
  patchResult,
  loading,
  error,
  viewMode,
  onChangeViewMode,
  onRefresh,
  refreshing = false,
  showViewControlsInMenu = false,
  onOpenFile,
  onOpenInFiles,
  onDiscardFile,
  onDiscardHunk,
}: FileDiffViewProps) {
  const [confirmingFileDiscard, setConfirmingFileDiscard] = useState(false);
  const [discardingFile, setDiscardingFile] = useState(false);
  const [confirmingHunkIdx, setConfirmingHunkIdx] = useState<number | null>(null);
  const [discardingHunkIdx, setDiscardingHunkIdx] = useState<number | null>(null);
  const [hljsApi, setHljsApi] = useState<HljsApi | null>(() => getCachedHljs());

  // Reset pending discard confirmations whenever the inspected file/section/patch changes
  useEffect(() => {
    setConfirmingFileDiscard(false);
    setConfirmingHunkIdx(null);
  }, [file.path, file.section, patchResult?.patch]);

  const parsed = useMemo(
    () => parseUnifiedDiff(patchResult?.patch ?? ""),
    [patchResult?.patch],
  );

  const displayPath = normalizeDisplayPath(file.path, workspaceRoot);
  const displayOldPath = file.oldPath
    ? normalizeDisplayPath(file.oldPath, workspaceRoot)
    : undefined;
  const isBinary = file.binary || patchResult?.binary || parsed.isBinary;
  const isTruncated = file.truncated || patchResult?.truncated;
  const additions = patchResult ? patchResult.additions : file.additions;
  const deletions = patchResult ? patchResult.deletions : file.deletions;
  const formattedSize = formatByteSize(file.sizeBytes);
  const { dir, base } = splitDirBase(displayPath);
  const hasPatchText = Boolean(patchResult?.patch && !isBinary);
  const isStaged = file.section === "staged";
  const canDiscardHunk = Boolean(
    onDiscardHunk && file.section !== "untracked" && !isTruncated && !isBinary,
  );

  const diffLanguage = useMemo(() => {
    const explicit = patchResult?.language?.trim();
    if (explicit) return explicit;
    return inferLanguageFromPath(displayPath) || inferLanguageFromPath(file.path);
  }, [displayPath, file.path, patchResult?.language]);

  // Sync immediately with any pre-populated `cachedHljs` (e.g. from MarkdownView
  // or FilesPreviewView) and lazy-load `highlight.js` only when needed.
  const activeHljs = hljsApi ?? getCachedHljs();

  useEffect(() => {
    if (hljsApi) return;
    const cached = getCachedHljs();
    if (cached) {
      setHljsApi(cached);
      return;
    }
    if (
      !diffLanguage ||
      !hasPatchText ||
      (patchResult?.patch.length ?? 0) > MAX_DIFF_HIGHLIGHT_CHARS
    ) {
      return;
    }
    let cancelled = false;
    void loadHljs().then((loaded) => {
      if (!cancelled && loaded) {
        setHljsApi(loaded);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [diffLanguage, hasPatchText, hljsApi, patchResult?.patch]);

  const highlightedDiff = useMemo(() => {
    if (isBinary || !diffLanguage || parsed.hunks.length === 0) return null;
    return highlightDiffHunks(
      activeHljs,
      parsed.hunks,
      diffLanguage,
      patchResult?.patch.length,
    );
  }, [activeHljs, diffLanguage, isBinary, parsed.hunks, patchResult?.patch.length]);

  const handleCopyPath = async () => {
    try {
      await navigator.clipboard.writeText(displayPath);
      emitCopyToast(`Copied ${displayPath}`);
    } catch {
      // Clipboard unavailable in restricted contexts
    }
  };

  const handleCopyDiff = async () => {
    if (!patchResult?.patch) return;
    try {
      await navigator.clipboard.writeText(patchResult.patch);
      emitCopyToast("Copied diff");
    } catch {
      // Clipboard unavailable in restricted contexts
    }
  };

  const handleConfirmFileDiscard = async () => {
    if (!onDiscardFile || discardingFile) return;
    setDiscardingFile(true);
    try {
      await onDiscardFile();
      setConfirmingFileDiscard(false);
    } finally {
      setDiscardingFile(false);
    }
  };

  const handleConfirmHunkDiscard = async (hunk: DiffHunk, idx: number) => {
    if (!onDiscardHunk || discardingHunkIdx !== null) return;
    setDiscardingHunkIdx(idx);
    try {
      const singlePatch = buildSingleHunkPatch(displayPath, hunk, parsed);
      await onDiscardHunk(singlePatch);
      setConfirmingHunkIdx(null);
    } finally {
      setDiscardingHunkIdx(null);
    }
  };

  return (
    <div
      data-cds="FileDiff"
      className="epitaxy-card-outline flex min-w-0 flex-col"
    >
      {/* Ultra-clean 1-line 32px Diff Card Header (never wraps to 2 rows) */}
      <div
        className="epitaxy-hairline-b flex h-8 shrink-0 flex-nowrap items-center justify-between gap-2 px-2.5"
        style={{ background: "var(--diff-surface-2)" }}
      >
        <div
          className="flex min-w-0 flex-1 items-center gap-1.5 overflow-hidden"
          title={
            displayOldPath
              ? `${displayOldPath} → ${displayPath} (${file.section})`
              : `${displayPath} (${file.section})`
          }
        >
          <span
            className="epitaxy-status-badge"
            data-status={file.status}
            title={`${file.status} (${file.section})`}
          >
            {getStatusLetter(file.status)}
          </span>

          <div className="flex min-w-0 items-baseline gap-1.5 overflow-hidden text-[12px]">
            {displayOldPath && (
              <>
                <span
                  className="shrink-0 truncate text-[11px]"
                  style={{ color: "var(--diff-text-muted)" }}
                >
                  {splitDirBase(displayOldPath).base}
                </span>
                <span
                  className="shrink-0 text-[11px]"
                  style={{ color: "var(--diff-text-muted)" }}
                >
                  →
                </span>
              </>
            )}
            {onOpenFile ? (
              <button
                type="button"
                onClick={() => onOpenFile(displayPath)}
                className="shrink-0 truncate font-medium hover:underline cursor-pointer"
                style={{ color: "var(--diff-text-primary)" }}
              >
                {base}
              </button>
            ) : (
              <span
                className="shrink-0 truncate font-medium"
                style={{ color: "var(--diff-text-primary)" }}
              >
                {base}
              </span>
            )}
            {dir && (
              <span
                className="min-w-0 truncate text-[11px]"
                style={{ color: "var(--diff-text-muted)" }}
              >
                {dir}
              </span>
            )}
          </div>
        </div>

        {/* Right: compact stats + at most 2 subtle icon triggers (Discard/Unstage + ⋮ overflow menu) */}
        <div className="flex shrink-0 items-center gap-1">
          {confirmingFileDiscard && onDiscardFile ? (
            <span className="inline-flex items-center gap-1">
              <span
                className="text-[11px]"
                style={{ color: "var(--diff-text-muted)" }}
              >
                {isStaged
                  ? "Unstage?"
                  : file.section === "untracked"
                    ? "Delete?"
                    : "Discard?"}
              </span>
              <button
                type="button"
                className="epitaxy-confirm-danger"
                onClick={() => void handleConfirmFileDiscard()}
                disabled={discardingFile}
              >
                {discardingFile ? "…" : "Confirm"}
              </button>
              <button
                type="button"
                className="epitaxy-action-pill"
                onClick={() => setConfirmingFileDiscard(false)}
                disabled={discardingFile}
              >
                Cancel
              </button>
            </span>
          ) : (
            <>
              {!isBinary && (additions > 0 || deletions > 0) && (
                <span className="mr-0.5 font-mono text-[11px]">
                  {additions > 0 && (
                    <span className="epitaxy-stat-add">+{additions}</span>
                  )}
                  {additions > 0 && deletions > 0 && " "}
                  {deletions > 0 && (
                    <span className="epitaxy-stat-del">-{deletions}</span>
                  )}
                </span>
              )}

              {onDiscardFile && (
                <button
                  type="button"
                  className="epitaxy-icon-btn epitaxy-icon-btn-sm epitaxy-action-pill-danger"
                  onClick={() => setConfirmingFileDiscard(true)}
                  title={
                    isStaged
                      ? "Unstage file (keeps working-tree edits)"
                      : file.section === "untracked"
                        ? "Delete untracked file"
                        : "Discard file changes"
                  }
                  aria-label={isStaged ? "Unstage file" : "Discard file changes"}
                >
                  {isStaged ? (
                    <Undo2 className="h-3.5 w-3.5" />
                  ) : (
                    <RotateCcw className="h-3.5 w-3.5" />
                  )}
                </button>
              )}

              <DropdownMenu>
                <DropdownMenuTrigger
                  className="epitaxy-icon-btn epitaxy-icon-btn-sm"
                  title="More actions"
                  aria-label="More file actions"
                >
                  <MoreHorizontal className="h-3.5 w-3.5" />
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end" sideOffset={6}>
                  <DropdownMenuItem
                    onClick={() =>
                      dispatchInsertComposerText(buildAskDiffText(displayPath))
                    }
                  >
                    <MessageSquarePlus className="h-3.5 w-3.5 opacity-75" />
                    <span>Ask Mare about file</span>
                  </DropdownMenuItem>
                  {onOpenInFiles && (
                    <DropdownMenuItem onClick={() => onOpenInFiles(displayPath)}>
                      <FileText className="h-3.5 w-3.5 opacity-75" />
                      <span>Open in Files</span>
                    </DropdownMenuItem>
                  )}
                  {onOpenFile && (
                    <DropdownMenuItem onClick={() => onOpenFile(displayPath)}>
                      <ExternalLink className="h-3.5 w-3.5 opacity-75" />
                      <span>Open in editor</span>
                    </DropdownMenuItem>
                  )}
                  <DropdownMenuItem onClick={() => void handleCopyPath()}>
                    <Copy className="h-3.5 w-3.5 opacity-75" />
                    <span>Copy path</span>
                  </DropdownMenuItem>
                  {hasPatchText && (
                    <DropdownMenuItem onClick={() => void handleCopyDiff()}>
                      <ClipboardCopy className="h-3.5 w-3.5 opacity-75" />
                      <span>Copy diff</span>
                    </DropdownMenuItem>
                  )}
                  {showViewControlsInMenu && (onChangeViewMode || onRefresh) && (
                    <>
                      <DropdownMenuSeparator />
                      {onChangeViewMode && (
                        <DropdownMenuItem
                          onClick={() =>
                            onChangeViewMode(
                              viewMode === "unified" ? "split" : "unified",
                            )
                          }
                        >
                          {viewMode === "unified" ? (
                            <Columns2 className="h-3.5 w-3.5 opacity-75" />
                          ) : (
                            <AlignJustify className="h-3.5 w-3.5 opacity-75" />
                          )}
                          <span>
                            {viewMode === "unified"
                              ? "Switch to Split view"
                              : "Switch to Unified view"}
                          </span>
                        </DropdownMenuItem>
                      )}
                      {onRefresh && (
                        <DropdownMenuItem
                          disabled={refreshing}
                          onClick={onRefresh}
                        >
                          <RefreshCw
                            className={`h-3.5 w-3.5 opacity-75 ${refreshing ? "animate-spin" : ""}`}
                          />
                          <span>Refresh</span>
                        </DropdownMenuItem>
                      )}
                    </>
                  )}
                </DropdownMenuContent>
              </DropdownMenu>
            </>
          )}
        </div>
      </div>

      {/* Truncated Banner */}
      {isTruncated && !isBinary && (
        <div
          className="epitaxy-hairline-b flex items-center gap-2 px-2.5 py-1.5 text-[11px]"
          style={{
            background:
              "color-mix(in srgb, var(--diff-git-modified) 10%, transparent)",
            color: "var(--diff-text-secondary)",
          }}
        >
          <AlertTriangle
            className="h-3.5 w-3.5 shrink-0"
            style={{ color: "var(--diff-git-modified)" }}
          />
          <span>
            Diff truncated for performance (large file or patch
            {formattedSize ? ` · ${formattedSize}` : ""}).
          </span>
        </div>
      )}

      {/* Body */}
      {loading ? (
        <div
          className="flex flex-col gap-2 p-3"
          role="status"
          aria-label="Loading diff"
        >
          {PATCH_SKELETON_WIDTHS.map((width, idx) => (
            <div
              key={idx}
              className="cds-skeleton epitaxy-skel-row h-4"
              data-motion="wave"
              style={
                {
                  width,
                  "--cds-skel-i": idx,
                } as CSSProperties
              }
            />
          ))}
        </div>
      ) : error ? (
        <div
          className="flex items-center gap-2 p-4 text-xs"
          style={{ color: "var(--diff-git-removed)" }}
        >
          <AlertTriangle className="h-4 w-4 shrink-0" />
          <span>{error}</span>
        </div>
      ) : isBinary ? (
        <div
          className="flex flex-col items-center justify-center gap-1.5 px-4 py-10 text-center"
          style={{ color: "var(--diff-text-muted)" }}
        >
          <FileWarning className="h-5 w-5 opacity-70" />
          <p
            className="text-xs font-medium"
            style={{ color: "var(--diff-text-secondary)" }}
          >
            Binary file not shown
          </p>
          {formattedSize && <p className="text-[11px]">{formattedSize}</p>}
        </div>
      ) : parsed.hunks.length === 0 ? (
        <div
          className="px-4 py-8 text-center text-xs"
          style={{ color: "var(--diff-text-muted)" }}
        >
          {file.status === "renamed"
            ? "File renamed with no content changes."
            : file.status === "untracked"
              ? "Empty untracked file."
              : "No textual diff hunks available."}
        </div>
      ) : (
        <div
          className="epitaxy-diff mare-syntax epitaxy-changes-scroll pb-2"
          data-syntax-highlighted={highlightedDiff ? "true" : "false"}
          data-language={diffLanguage || undefined}
        >
          {parsed.hunks.map((hunk, idx) =>
            viewMode === "split" ? (
              <SplitHunkView
                key={`${hunk.header}-${idx}`}
                hunk={hunk}
                highlightedHunk={highlightedDiff?.hunks[idx]}
                filePath={displayPath}
                displayPath={displayPath}
                staged={isStaged}
                onOpenFile={onOpenFile}
                canDiscardHunk={canDiscardHunk}
                isConfirmingDiscard={confirmingHunkIdx === idx}
                isDiscarding={discardingHunkIdx === idx}
                onStartDiscard={() => setConfirmingHunkIdx(idx)}
                onCancelDiscard={() => setConfirmingHunkIdx(null)}
                onConfirmDiscard={() => void handleConfirmHunkDiscard(hunk, idx)}
              />
            ) : (
              <UnifiedHunkView
                key={`${hunk.header}-${idx}`}
                hunk={hunk}
                highlightedHunk={highlightedDiff?.hunks[idx]}
                filePath={displayPath}
                displayPath={displayPath}
                staged={isStaged}
                onOpenFile={onOpenFile}
                canDiscardHunk={canDiscardHunk}
                isConfirmingDiscard={confirmingHunkIdx === idx}
                isDiscarding={discardingHunkIdx === idx}
                onStartDiscard={() => setConfirmingHunkIdx(idx)}
                onCancelDiscard={() => setConfirmingHunkIdx(null)}
                onConfirmDiscard={() => void handleConfirmHunkDiscard(hunk, idx)}
              />
            ),
          )}
        </div>
      )}
    </div>
  );
}

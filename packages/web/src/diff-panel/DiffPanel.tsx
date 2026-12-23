import { useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import type {
  ChangedFileEntry,
  ChangesSource,
  FilePatchResult,
  WorkspaceChangesSnapshot,
} from "@mare-gui/contracts";
import {
  AlertTriangle,
  AlignJustify,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Columns2,
  File as FileIcon,
  FolderGit2,
  RefreshCw,
  X,
} from "lucide-react";
import {
  FileDiffView,
  getStatusLetter,
  normalizeDisplayPath,
  type DiffViewMode,
} from "./FileDiffView.js";
import "./diff.css";

export type ChangeFilterTab = "all" | "staged" | "unstaged";

export interface DiffPanelProps {
  snapshot: WorkspaceChangesSnapshot | null;
  loading: boolean;
  changesSource: ChangesSource;
  onRefresh: () => void;
  onOpenFile?: (path: string, line?: number) => void;
  onOpenInFiles?: (path: string) => void;
  onClose?: () => void;
  /** When true, omits the outer 44px "Changes" title + close row for embedding inside WorkspaceRightPane. */
  embedded?: boolean;
}

export type WorkspaceChangesPanelProps = DiffPanelProps;

const SNAPSHOT_SKELETON_WIDTHS = ["74%", "58%", "86%", "66%"];

function fileEntryKey(file: ChangedFileEntry): string {
  return `${file.section}:${file.path}`;
}

function splitFilePath(filePath: string): { dir: string; base: string } {
  const lastSlash = filePath.lastIndexOf("/");
  if (lastSlash === -1) {
    return { dir: "", base: filePath };
  }
  return {
    dir: filePath.slice(0, lastSlash + 1),
    base: filePath.slice(lastSlash + 1),
  };
}

function emitChangesToast(message: string, tone: "success" | "error"): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(
    new CustomEvent("mare:toast", {
      detail: {
        id: "changes-discard",
        message,
        tone,
        durationMs: tone === "error" ? 3800 : 2200,
      },
    }),
  );
}

export function DiffPanel({
  snapshot,
  loading,
  changesSource,
  onRefresh,
  onOpenFile,
  onOpenInFiles,
  onClose,
  embedded = false,
}: DiffPanelProps) {
  const [filterTab, setFilterTab] = useState<ChangeFilterTab>("all");
  const [viewMode, setViewMode] = useState<DiffViewMode>("unified");
  const [fileListOpen, setFileListOpen] = useState(true);
  const [selectedKey, setSelectedKey] = useState<string | null>(null);

  const [patchResult, setPatchResult] = useState<FilePatchResult | null>(null);
  const [patchLoading, setPatchLoading] = useState(false);
  const [patchError, setPatchError] = useState<string | null>(null);

  // Cache loaded patches per snapshot revision so switching back to an inspected file is instant.
  const patchCacheRef = useRef<Map<string, FilePatchResult>>(new Map());
  const lastSnapshotIdRef = useRef<string>("");

  const snapshotId = snapshot
    ? `${snapshot.workspaceRoot}:${snapshot.generatedAtMs}`
    : "";

  useEffect(() => {
    if (lastSnapshotIdRef.current !== snapshotId) {
      patchCacheRef.current.clear();
      lastSnapshotIdRef.current = snapshotId;
    }
  }, [snapshotId]);

  const counts = useMemo(() => {
    const files = snapshot?.files ?? [];
    let staged = 0;
    let unstaged = 0;
    for (const f of files) {
      if (f.section === "staged") staged++;
      else unstaged++; // includes both `unstaged` and `untracked` working-tree files
    }
    return { all: files.length, staged, unstaged };
  }, [snapshot?.files]);

  const showFilterStrip = counts.staged > 0 && counts.unstaged > 0;

  // Reset filter to "all" if the active bucket becomes empty on snapshot update
  useEffect(() => {
    if (!showFilterStrip && filterTab !== "all") {
      setFilterTab("all");
    }
  }, [showFilterStrip, filterTab]);

  const filteredFiles = useMemo(() => {
    const files = snapshot?.files ?? [];
    if (filterTab === "all") return files;
    if (filterTab === "staged") {
      return files.filter((f) => f.section === "staged");
    }
    return files.filter(
      (f) => f.section === "unstaged" || f.section === "untracked",
    );
  }, [snapshot?.files, filterTab]);

  const selectedFile = useMemo(() => {
    if (filteredFiles.length === 0) return null;
    if (selectedKey) {
      const match = filteredFiles.find((f) => fileEntryKey(f) === selectedKey);
      if (match) return match;
    }
    return filteredFiles[0] ?? null;
  }, [filteredFiles, selectedKey]);

  // Keep selectedKey synced to the resolved visible file
  useEffect(() => {
    const nextKey = selectedFile ? fileEntryKey(selectedFile) : null;
    if (nextKey !== selectedKey) {
      setSelectedKey(nextKey);
    }
  }, [selectedFile, selectedKey]);

  const hasChanges = Boolean(
    snapshot?.isGitRepo && !snapshot.error && counts.all > 0,
  );

  // In single-file mode (no filter tabs needed), omit the redundant outer toolbar completely:
  // Split/Unified & Refresh live quietly inside FileDiffView's `⋮` overflow menu.
  const isSingleFileCompact =
    embedded && hasChanges && filteredFiles.length === 1 && !showFilterStrip;

  // Never show a redundant 1-row file list right on top of the same file's diff card header.
  const showFileListDrawer = fileListOpen && filteredFiles.length > 1;

  // Lazily fetch patch ONLY for the active selected file
  useEffect(() => {
    if (!snapshot || !selectedFile || snapshot.notGitRepo) {
      setPatchResult(null);
      setPatchError(null);
      setPatchLoading(false);
      return;
    }

    const cacheKey = `${snapshotId}:${fileEntryKey(selectedFile)}`;
    const cached = patchCacheRef.current.get(cacheKey);
    if (cached) {
      setPatchResult(cached);
      setPatchError(null);
      setPatchLoading(false);
      return;
    }

    let cancelled = false;
    setPatchLoading(true);
    setPatchError(null);

    void changesSource
      .getFilePatch(
        snapshot.workspaceRoot,
        selectedFile.path,
        selectedFile.section === "staged",
      )
      .then((res) => {
        if (cancelled) return;
        patchCacheRef.current.set(cacheKey, res);
        setPatchResult(res);
        setPatchLoading(false);
      })
      .catch((err) => {
        if (cancelled) return;
        setPatchResult(null);
        setPatchError(
          err instanceof Error ? err.message : "Failed to load file diff.",
        );
        setPatchLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [snapshot, snapshotId, selectedFile, changesSource]);

  const handleDiscardFile =
    snapshot && selectedFile && changesSource.discardFile
      ? async () => {
          const displayPath = normalizeDisplayPath(
            selectedFile.path,
            snapshot.workspaceRoot,
          );
          try {
            await changesSource.discardFile!(
              snapshot.workspaceRoot,
              selectedFile.path,
              selectedFile.section,
            );
            patchCacheRef.current.delete(
              `${snapshotId}:${fileEntryKey(selectedFile)}`,
            );
            onRefresh();
            emitChangesToast(
              selectedFile.section === "staged"
                ? `Unstaged ${displayPath}`
                : selectedFile.section === "untracked"
                  ? `Deleted ${displayPath}`
                  : `Discarded changes in ${displayPath}`,
              "success",
            );
          } catch (err) {
            emitChangesToast(
              err instanceof Error
                ? err.message
                : selectedFile.section === "staged"
                  ? `Failed to unstage ${displayPath}`
                  : `Failed to discard ${displayPath}`,
              "error",
            );
          }
        }
      : undefined;

  const handleDiscardHunk =
    snapshot && selectedFile && changesSource.discardHunk
      ? async (hunkPatch: string) => {
          const displayPath = normalizeDisplayPath(
            selectedFile.path,
            snapshot.workspaceRoot,
          );
          const isStaged = selectedFile.section === "staged";
          try {
            await changesSource.discardHunk!(
              snapshot.workspaceRoot,
              selectedFile.path,
              hunkPatch,
              isStaged,
            );
            patchCacheRef.current.delete(
              `${snapshotId}:${fileEntryKey(selectedFile)}`,
            );
            onRefresh();
            emitChangesToast(
              isStaged
                ? `Unstaged hunk in ${displayPath}`
                : `Discarded hunk in ${displayPath}`,
              "success",
            );
          } catch (err) {
            emitChangesToast(
              err instanceof Error
                ? err.message
                : isStaged
                  ? `Failed to unstage hunk in ${displayPath}`
                  : `Failed to discard hunk in ${displayPath}`,
              "error",
            );
          }
        }
      : undefined;

  const layoutAndRefreshControls = (
    <>
      <div
        className="epitaxy-segmented-track"
        role="group"
        aria-label="Diff layout mode"
      >
        <button
          type="button"
          className="epitaxy-segmented-tab"
          data-active={viewMode === "unified" ? "true" : "false"}
          onClick={() => setViewMode("unified")}
          title="Unified diff view"
          aria-label="Unified diff view"
          aria-pressed={viewMode === "unified"}
        >
          <AlignJustify className="h-3.5 w-3.5" />
        </button>
        <button
          type="button"
          className="epitaxy-segmented-tab"
          data-active={viewMode === "split" ? "true" : "false"}
          onClick={() => setViewMode("split")}
          title="Side-by-side split diff view"
          aria-label="Split diff view"
          aria-pressed={viewMode === "split"}
        >
          <Columns2 className="h-3.5 w-3.5" />
        </button>
      </div>

      <button
        type="button"
        className="epitaxy-icon-btn"
        onClick={onRefresh}
        disabled={loading}
        title="Refresh workspace changes"
        aria-label="Refresh workspace changes"
      >
        <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />
      </button>
    </>
  );

  return (
    <section
      className="epitaxy-changes-panel"
      aria-label="Workspace Changes"
    >
      {/* Embedded mode: zero top strip when empty/clean or in single-file compact mode */}
      {embedded ? (
        hasChanges && !isSingleFileCompact ? (
          <div className="epitaxy-hairline-b flex h-[32px] shrink-0 items-center justify-between gap-2 bg-surface-1 px-2.5">
            <div className="flex min-w-0 flex-1 items-center gap-2 overflow-hidden">
              {showFilterStrip && (
                <div
                  className="flex shrink-0 items-stretch gap-2.5"
                  role="tablist"
                  aria-label="Filter changed files"
                >
                  {(
                    [
                      { id: "all", label: "All", count: counts.all },
                      { id: "staged", label: "Staged", count: counts.staged },
                      { id: "unstaged", label: "Unstaged", count: counts.unstaged },
                    ] as const
                  ).map((tab) => (
                    <button
                      key={tab.id}
                      type="button"
                      role="tab"
                      aria-selected={filterTab === tab.id}
                      className="epitaxy-filter-tab"
                      data-active={filterTab === tab.id ? "true" : "false"}
                      onClick={() => setFilterTab(tab.id)}
                    >
                      <span>{tab.label}</span>
                      <span className="font-mono text-[10.5px] opacity-65">
                        {tab.count}
                      </span>
                    </button>
                  ))}
                </div>
              )}

              <div className="flex min-w-0 items-center gap-1.5">
                {filteredFiles.length > 1 && (
                  <button
                    type="button"
                    onClick={() => setFileListOpen((open) => !open)}
                    className="inline-flex shrink-0 items-center gap-0.5 rounded px-1 py-0.5 text-[11px] cursor-pointer transition-colors"
                    style={{ color: "var(--diff-text-muted)" }}
                    title={
                      fileListOpen ? "Collapse file list" : "Expand file list"
                    }
                  >
                    {fileListOpen ? (
                      <ChevronDown className="h-3 w-3" />
                    ) : (
                      <ChevronRight className="h-3 w-3" />
                    )}
                    <span>{filteredFiles.length} files</span>
                  </button>
                )}
                <span className="inline-flex shrink-0 items-center gap-1 font-mono text-[11px]">
                  <span className="epitaxy-stat-add">
                    +{snapshot!.totalAdditions}
                  </span>
                  <span className="epitaxy-stat-del">
                    -{snapshot!.totalDeletions}
                  </span>
                </span>
              </div>
            </div>

            <div className="flex shrink-0 items-center gap-1">
              {layoutAndRefreshControls}
            </div>
          </div>
        ) : null
      ) : (
        <header className="epitaxy-changes-header cds-drag-region">
          <div className="flex min-w-0 flex-1 items-center gap-2 overflow-hidden">
            <span
              className="shrink-0 text-[13px] font-medium tracking-[-0.01em]"
              style={{ color: "var(--diff-text-primary)" }}
              title={
                snapshot?.branch
                  ? `Branch: ${snapshot.branch}${snapshot.headSha ? ` (${snapshot.headSha.slice(0, 7)})` : ""}`
                  : undefined
              }
            >
              Changes
            </span>

            {hasChanges && (
              <>
                <span className="inline-flex shrink-0 items-center gap-1 font-mono text-[11px]">
                  <span className="epitaxy-stat-add">
                    +{snapshot!.totalAdditions}
                  </span>
                  <span className="epitaxy-stat-del">
                    -{snapshot!.totalDeletions}
                  </span>
                </span>

                {filteredFiles.length > 1 && (
                  <button
                    type="button"
                    onClick={() => setFileListOpen((open) => !open)}
                    className="cds-no-drag inline-flex shrink-0 items-center gap-0.5 rounded px-1 py-0.5 text-[11px] cursor-pointer transition-colors"
                    style={{ color: "var(--diff-text-muted)" }}
                    title={
                      fileListOpen ? "Collapse file list" : "Expand file list"
                    }
                  >
                    {fileListOpen ? (
                      <ChevronDown className="h-3 w-3" />
                    ) : (
                      <ChevronRight className="h-3 w-3" />
                    )}
                    <span>{filteredFiles.length} files</span>
                  </button>
                )}
              </>
            )}
          </div>

          <div className="cds-no-drag flex shrink-0 items-center gap-1">
            {hasChanges && layoutAndRefreshControls}

            {/* Optional Close Button */}
            {onClose && (
              <button
                type="button"
                className="epitaxy-icon-btn"
                onClick={onClose}
                title="Close changes panel"
                aria-label="Close changes panel"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            )}
          </div>
        </header>
      )}

      {/* Main Panel Content */}
      {!snapshot && loading ? (
        <div
          className="flex flex-1 flex-col gap-2.5 p-3"
          role="status"
          aria-label="Inspecting workspace changes"
        >
          {SNAPSHOT_SKELETON_WIDTHS.map((width, idx) => (
            <div
              key={idx}
              className="cds-skeleton epitaxy-skel-row h-6"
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
      ) : !snapshot ? (
        <div
          className="flex flex-1 flex-col items-center justify-center gap-2 p-6 text-center"
          style={{ color: "var(--diff-text-muted)" }}
        >
          <FolderGit2 className="h-6 w-6 opacity-60" />
          <p
            className="text-xs font-medium"
            style={{ color: "var(--diff-text-secondary)" }}
          >
            No workspace selected
          </p>
          <p className="max-w-[240px] text-[11px]">
            Select or create a session to inspect modified files and diffs.
          </p>
        </div>
      ) : snapshot.notGitRepo ? (
        <div
          className="flex flex-1 flex-col items-center justify-center gap-2 p-6 text-center"
          style={{ color: "var(--diff-text-muted)" }}
        >
          <FolderGit2 className="h-6 w-6 opacity-60" />
          <p
            className="text-xs font-medium"
            style={{ color: "var(--diff-text-secondary)" }}
          >
            Not a Git repository
          </p>
          <p className="max-w-[260px] text-[11px]">
            {snapshot.error
              ? snapshot.error
              : "Initialize Git in this workspace to view live staged and working tree diffs."}
          </p>
        </div>
      ) : snapshot.error ? (
        <div
          className="flex flex-1 flex-col items-center justify-center gap-2 p-6 text-center"
          style={{ color: "var(--diff-text-muted)" }}
        >
          <AlertTriangle
            className="h-5 w-5"
            style={{ color: "var(--diff-git-removed)" }}
          />
          <p
            className="text-xs font-medium"
            style={{ color: "var(--diff-text-secondary)" }}
          >
            Unable to load changes
          </p>
          <p className="max-w-[280px] text-[11px]">{snapshot.error}</p>
          <button
            type="button"
            onClick={onRefresh}
            disabled={loading}
            className="epitaxy-action-pill mt-1"
          >
            <RefreshCw
              className={`h-3 w-3 ${loading ? "animate-spin" : ""}`}
            />
            <span>Refresh</span>
          </button>
        </div>
      ) : counts.all === 0 ? (
        <div
          className="flex flex-1 flex-col items-center justify-center gap-2 p-6 text-center"
          style={{ color: "var(--diff-text-muted)" }}
        >
          <CheckCircle2
            className="h-6 w-6 opacity-75"
            style={{ color: "var(--diff-git-added)" }}
          />
          <p
            className="text-xs font-medium"
            style={{ color: "var(--diff-text-secondary)" }}
          >
            Working tree clean
          </p>
          <p className="max-w-[240px] text-[11px]">
            No staged, unstaged, or untracked changes detected.
          </p>
          <button
            type="button"
            onClick={onRefresh}
            disabled={loading}
            className="epitaxy-action-pill mt-1"
            aria-label="Refresh workspace changes"
          >
            <RefreshCw
              className={`h-3 w-3 ${loading ? "animate-spin" : ""}`}
            />
            <span>Refresh</span>
          </button>
        </div>
      ) : (
        <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
          {/* Slim 28px Underline Filter Strip (standalone mode only; embedded mode places tabs in sub-bar) */}
          {!embedded && showFilterStrip && (
            <div
              className="epitaxy-filter-strip"
              role="tablist"
              aria-label="Filter changed files"
            >
              <div className="flex items-stretch gap-3">
                {(
                  [
                    { id: "all", label: "All", count: counts.all },
                    { id: "staged", label: "Staged", count: counts.staged },
                    { id: "unstaged", label: "Unstaged", count: counts.unstaged },
                  ] as const
                ).map((tab) => (
                  <button
                    key={tab.id}
                    type="button"
                    role="tab"
                    aria-selected={filterTab === tab.id}
                    className="epitaxy-filter-tab"
                    data-active={filterTab === tab.id ? "true" : "false"}
                    onClick={() => setFilterTab(tab.id)}
                  >
                    <span>{tab.label}</span>
                    <span className="font-mono text-[10.5px] opacity-65">
                      {tab.count}
                    </span>
                  </button>
                ))}
              </div>
            </div>
          )}

          {/* Snapshot Truncation Warning */}
          {snapshot.truncated && (
            <div
              className="epitaxy-hairline-b flex shrink-0 items-center gap-1.5 px-2.5 py-1 text-[11px]"
              style={{
                background:
                  "color-mix(in srgb, var(--diff-git-modified) 10%, transparent)",
                color: "var(--diff-text-secondary)",
              }}
            >
              <AlertTriangle
                className="h-3 w-3 shrink-0"
                style={{ color: "var(--diff-git-modified)" }}
              />
              <span>File list truncated to keep the panel responsive.</span>
            </div>
          )}

          {/* Collapsible Compact 28px File List (hidden when only 1 file to eliminate duplicate header chrome) */}
          {showFileListDrawer && (
            <div className="epitaxy-hairline-b epitaxy-changes-scroll max-h-48 shrink-0 overflow-y-auto p-1.5">
              <div className="flex flex-col gap-0.5" role="listbox">
                {filteredFiles.map((file) => {
                  const key = fileEntryKey(file);
                  const isSelected =
                    selectedFile !== null && fileEntryKey(selectedFile) === key;
                  const displayPath = normalizeDisplayPath(
                    file.path,
                    snapshot.workspaceRoot,
                  );
                  const displayOldPath = file.oldPath
                    ? normalizeDisplayPath(file.oldPath, snapshot.workspaceRoot)
                    : undefined;
                  const { dir, base } = splitFilePath(displayPath);

                  return (
                    <button
                      key={key}
                      type="button"
                      role="option"
                      aria-selected={isSelected}
                      className="epitaxy-file-row"
                      data-selected={isSelected ? "true" : "false"}
                      onClick={() => {
                        if (isSelected) {
                          setFileListOpen(false);
                        } else {
                          setSelectedKey(key);
                        }
                      }}
                      title={
                        displayOldPath
                          ? `${displayOldPath} → ${displayPath} (${file.section})`
                          : `${displayPath} (${file.section})`
                      }
                    >
                      <FileIcon className="h-3.5 w-3.5 shrink-0 opacity-55" />

                      <span className="flex min-w-0 flex-1 items-baseline gap-1.5 truncate">
                        <span
                          className={`shrink-0 truncate ${isSelected ? "font-medium" : "font-normal"}`}
                          style={{ color: "var(--diff-text-primary)" }}
                        >
                          {base}
                        </span>
                        {dir && (
                          <span
                            className="min-w-0 truncate text-[11px]"
                            style={{ color: "var(--diff-text-muted)" }}
                          >
                            {dir}
                          </span>
                        )}
                      </span>

                      {!file.binary &&
                        (file.additions > 0 || file.deletions > 0) && (
                          <span className="shrink-0 font-mono text-[11px]">
                            {file.additions > 0 && (
                              <span className="epitaxy-stat-add">
                                +{file.additions}
                              </span>
                            )}
                            {file.additions > 0 && file.deletions > 0 && " "}
                            {file.deletions > 0 && (
                              <span className="epitaxy-stat-del">
                                -{file.deletions}
                              </span>
                            )}
                          </span>
                        )}

                      <span
                        className="epitaxy-status-badge"
                        data-status={file.status}
                        title={`${file.status} (${file.section})`}
                      >
                        {getStatusLetter(file.status)}
                      </span>
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          {/* Selected File Diff Viewer */}
          <div className="epitaxy-changes-scroll min-h-0 flex-1 overflow-auto p-2">
            {selectedFile ? (
              <FileDiffView
                file={selectedFile}
                workspaceRoot={snapshot.workspaceRoot}
                patchResult={patchResult}
                loading={patchLoading}
                error={patchError}
                viewMode={viewMode}
                onChangeViewMode={setViewMode}
                onRefresh={onRefresh}
                refreshing={loading}
                showViewControlsInMenu={isSingleFileCompact}
                onOpenFile={onOpenFile}
                onOpenInFiles={onOpenInFiles}
                onDiscardFile={handleDiscardFile}
                onDiscardHunk={handleDiscardHunk}
              />
            ) : (
              <div
                className="flex h-full items-center justify-center text-xs"
                style={{ color: "var(--diff-text-muted)" }}
              >
                {filteredFiles.length === 0
                  ? `No ${filterTab} changes.`
                  : "Select a file to inspect its diff."}
              </div>
            )}
          </div>
        </div>
      )}
    </section>
  );
}

export const WorkspaceChangesPanel = DiffPanel;

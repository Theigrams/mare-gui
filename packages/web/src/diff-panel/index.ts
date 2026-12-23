import "./diff.css";

export {
  DiffPanel,
  WorkspaceChangesPanel,
  type ChangeFilterTab,
  type DiffPanelProps,
  type WorkspaceChangesPanelProps,
} from "./DiffPanel.js";
export {
  FileDiffView,
  buildAskDiffText,
  dispatchInsertComposerText,
  formatHunkLineRange,
  getStatusLetter,
  normalizeDisplayPath,
  type DiffViewMode,
  type FileDiffViewProps,
} from "./FileDiffView.js";
export {
  MAX_DIFF_HIGHLIGHT_CHARS,
  MAX_DIFF_HIGHLIGHT_LINES,
  applyInlineHighlightsToHtml,
  highlightDiffHunks,
  type HighlightedDiffResult,
  type HighlightedHunkLines,
} from "./diffHighlight.js";
export {
  parseUnifiedDiff,
  buildSplitDiffRows,
  buildSingleHunkPatch,
  type DiffHunk,
  type DiffInlineSpan,
  type DiffLine,
  type ParsedDiff,
  type SplitDiffRow,
} from "./parseDiff.js";

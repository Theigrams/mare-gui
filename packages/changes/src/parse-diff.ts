import { diffWordsWithSpace } from "diff";

export interface DiffInlineSpan {
  text: string;
  changed: boolean;
}

export interface DiffLine {
  kind: "context" | "add" | "del" | "meta";
  content: string;
  oldLineNumber: number | null;
  newLineNumber: number | null;
  inlineSpans?: DiffInlineSpan[];
}

export interface DiffHunk {
  header: string;
  oldStart: number;
  oldCount: number;
  newStart: number;
  newCount: number;
  sectionHeading?: string;
  lines: DiffLine[];
}

export interface ParsedUnifiedDiff {
  oldPath?: string;
  newPath?: string;
  hunks: DiffHunk[];
  additions: number;
  deletions: number;
  isBinary: boolean;
  noNewlineAtEndOfFile: boolean;
}

export interface SplitDiffRow {
  left: DiffLine | null;
  right: DiffLine | null;
}

export interface ParseUnifiedDiffOptions {
  /** Compute word-level intra-line diff spans for paired del/add lines (default: true). */
  computeInlineDiff?: boolean;
  /** Skip intra-line word diff for lines exceeding this character length (default: 1000). */
  maxInlineDiffLineLength?: number;
}

const HUNK_HEADER_RE =
  /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(?:\s?(.*))?$/;

const DEFAULT_MAX_INLINE_LINE_LENGTH = 1000;
const MAX_PAIRED_BLOCK_SIZE = 40;

/**
 * Computes word-level intra-line highlights for a deleted/added line pair
 * using the `diff` package's `diffWordsWithSpace`.
 */
export function computeInlineWordDiff(
  oldLine: string,
  newLine: string,
  maxLineLength = DEFAULT_MAX_INLINE_LINE_LENGTH,
): { oldSpans: DiffInlineSpan[]; newSpans: DiffInlineSpan[] } | null {
  if (
    oldLine.length > maxLineLength ||
    newLine.length > maxLineLength ||
    (oldLine.length === 0 && newLine.length === 0)
  ) {
    return null;
  }

  const changes = diffWordsWithSpace(oldLine, newLine);
  const oldSpans: DiffInlineSpan[] = [];
  const newSpans: DiffInlineSpan[] = [];
  let hasChanged = false;

  for (const part of changes) {
    if (part.removed) {
      hasChanged = true;
      oldSpans.push({ text: part.value, changed: true });
    } else if (part.added) {
      hasChanged = true;
      newSpans.push({ text: part.value, changed: true });
    } else {
      oldSpans.push({ text: part.value, changed: false });
      newSpans.push({ text: part.value, changed: false });
    }
  }

  if (!hasChanged) return null;
  return { oldSpans, newSpans };
}

function annotateHunkInlineDiffs(
  lines: DiffLine[],
  maxLineLength: number,
): void {
  let i = 0;
  while (i < lines.length) {
    if (lines[i]?.kind !== "del") {
      i++;
      continue;
    }

    const delStart = i;
    while (i < lines.length && lines[i]?.kind === "del") {
      i++;
    }
    const delEnd = i;

    const addStart = i;
    while (i < lines.length && lines[i]?.kind === "add") {
      i++;
    }
    const addEnd = i;

    const delCount = delEnd - delStart;
    const addCount = addEnd - addStart;
    const pairCount = Math.min(delCount, addCount);

    if (pairCount > 0 && pairCount <= MAX_PAIRED_BLOCK_SIZE) {
      for (let k = 0; k < pairCount; k++) {
        const delLine = lines[delStart + k];
        const addLine = lines[addStart + k];
        if (!delLine || !addLine) continue;
        const inline = computeInlineWordDiff(
          delLine.content,
          addLine.content,
          maxLineLength,
        );
        if (inline) {
          delLine.inlineSpans = inline.oldSpans;
          addLine.inlineSpans = inline.newSpans;
        }
      }
    }
  }
}

function stripDiffPathPrefix(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed === "/dev/null") return "/dev/null";
  if (trimmed.startsWith("a/") || trimmed.startsWith("b/")) {
    return trimmed.slice(2);
  }
  return trimmed;
}

/**
 * Parses a raw unified diff string into structured hunks and numbered lines,
 * with optional word-level intra-line diff highlights.
 */
export function parseUnifiedDiff(
  rawPatch: string,
  options?: ParseUnifiedDiffOptions,
): ParsedUnifiedDiff {
  const computeInline = options?.computeInlineDiff ?? true;
  const maxInlineLineLength =
    options?.maxInlineDiffLineLength ?? DEFAULT_MAX_INLINE_LINE_LENGTH;

  if (!rawPatch) {
    return {
      hunks: [],
      additions: 0,
      deletions: 0,
      isBinary: false,
      noNewlineAtEndOfFile: false,
    };
  }

  const rawLines = rawPatch.replace(/\r\n/g, "\n").split("\n");
  // Drop trailing empty line caused by final `\n`
  if (rawLines.length > 0 && rawLines[rawLines.length - 1] === "") {
    rawLines.pop();
  }

  const hunks: DiffHunk[] = [];
  let currentHunk: DiffHunk | null = null;
  let oldLine = 0;
  let newLine = 0;
  let oldPath: string | undefined;
  let newPath: string | undefined;
  let additions = 0;
  let deletions = 0;
  let isBinary = false;
  let noNewlineAtEndOfFile = false;

  for (const line of rawLines) {
    if (!currentHunk) {
      if (
        (line.startsWith("Binary files ") && line.endsWith(" differ")) ||
        line === "GIT binary patch"
      ) {
        isBinary = true;
        continue;
      }
      if (line.startsWith("--- ")) {
        oldPath = stripDiffPathPrefix(line.slice(4));
        continue;
      }
      if (line.startsWith("+++ ")) {
        newPath = stripDiffPathPrefix(line.slice(4));
        continue;
      }
    }

    const hunkMatch = HUNK_HEADER_RE.exec(line);
    if (hunkMatch) {
      const oldStart = Number.parseInt(hunkMatch[1] ?? "0", 10);
      const oldCount =
        hunkMatch[2] !== undefined ? Number.parseInt(hunkMatch[2], 10) : 1;
      const newStart = Number.parseInt(hunkMatch[3] ?? "0", 10);
      const newCount =
        hunkMatch[4] !== undefined ? Number.parseInt(hunkMatch[4], 10) : 1;
      const sectionHeading = hunkMatch[5]?.trim() || undefined;

      currentHunk = {
        header: line,
        oldStart,
        oldCount,
        newStart,
        newCount,
        sectionHeading,
        lines: [],
      };
      hunks.push(currentHunk);
      oldLine = oldStart;
      newLine = newStart;
      continue;
    }

    if (!currentHunk) {
      // Skip git metadata headers (`diff --git`, `index`, `old mode`, `rename from`, etc.)
      continue;
    }

    if (line.startsWith("\\ No newline at end of file")) {
      noNewlineAtEndOfFile = true;
      currentHunk.lines.push({
        kind: "meta",
        content: line,
        oldLineNumber: null,
        newLineNumber: null,
      });
      continue;
    }

    const prefix = line[0];
    const content = line.slice(1);

    if (prefix === "+") {
      additions++;
      currentHunk.lines.push({
        kind: "add",
        content,
        oldLineNumber: null,
        newLineNumber: newLine,
      });
      newLine++;
    } else if (prefix === "-") {
      deletions++;
      currentHunk.lines.push({
        kind: "del",
        content,
        oldLineNumber: oldLine,
        newLineNumber: null,
      });
      oldLine++;
    } else if (prefix === " " || line === "") {
      currentHunk.lines.push({
        kind: "context",
        content: prefix === " " ? content : "",
        oldLineNumber: oldLine,
        newLineNumber: newLine,
      });
      oldLine++;
      newLine++;
    } else if (line.startsWith("diff --git ")) {
      // Multi-file patch boundary — reset current hunk
      currentHunk = null;
    }
  }

  if (computeInline) {
    for (const hunk of hunks) {
      annotateHunkInlineDiffs(hunk.lines, maxInlineLineLength);
    }
  }

  return {
    oldPath,
    newPath,
    hunks,
    additions,
    deletions,
    isBinary,
    noNewlineAtEndOfFile,
  };
}

/**
 * Converts a hunk's sequential unified lines into aligned side-by-side rows
 * for Split diff view.
 */
export function buildSplitDiffRows(hunk: DiffHunk): SplitDiffRow[] {
  const rows: SplitDiffRow[] = [];
  const lines = hunk.lines;
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    if (!line) {
      i++;
      continue;
    }

    if (line.kind === "context") {
      rows.push({ left: line, right: line });
      i++;
      continue;
    }

    if (line.kind === "meta") {
      rows.push({ left: line, right: line });
      i++;
      continue;
    }

    if (line.kind === "del") {
      const dels: DiffLine[] = [];
      while (i < lines.length && lines[i]?.kind === "del") {
        const item = lines[i];
        if (item) dels.push(item);
        i++;
      }
      const adds: DiffLine[] = [];
      while (i < lines.length && lines[i]?.kind === "add") {
        const item = lines[i];
        if (item) adds.push(item);
        i++;
      }

      const maxLen = Math.max(dels.length, adds.length);
      for (let k = 0; k < maxLen; k++) {
        rows.push({
          left: dels[k] ?? null,
          right: adds[k] ?? null,
        });
      }
      continue;
    }

    if (line.kind === "add") {
      rows.push({ left: null, right: line });
      i++;
      continue;
    }

    i++;
  }

  return rows;
}

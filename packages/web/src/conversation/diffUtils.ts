/**
 * Self-contained unified diff parser, Myers/LCS line diff generator, and
 * word-level inline diff highlighter for InlineDiffCard.
 */

export type DiffLineKind = "context" | "add" | "del";

export interface WordSegment {
  text: string;
  changed: boolean;
}

export interface DiffLine {
  kind: DiffLineKind;
  content: string;
  oldLine: number | null;
  newLine: number | null;
  segments?: WordSegment[];
}

export interface DiffHunk {
  header: string;
  oldStart: number;
  oldCount: number;
  newStart: number;
  newCount: number;
  lines: DiffLine[];
}

export interface ParsedDiff {
  hunks: DiffHunk[];
  additions: number;
  deletions: number;
  isBinary: boolean;
  isNewFile: boolean;
  isDeletedFile: boolean;
  emptyNotice?: string;
}

const HUNK_HEADER_RE = /^@@\s+-(\d+)(?:,(\d+))?\s+\+(\d+)(?:,(\d+))?\s+@@(.*)$/;

/**
 * Parses a unified diff patch string into structured hunks with line numbers
 * and inline word-diff segments for adjacent 1-to-1 replacements.
 */
export function parseUnifiedPatch(patch: string): ParsedDiff {
  if (!patch || !patch.trim()) {
    return {
      hunks: [],
      additions: 0,
      deletions: 0,
      isBinary: false,
      isNewFile: false,
      isDeletedFile: false,
      emptyNotice: "No diff hunks available.",
    };
  }

  if (
    patch.includes("\0") ||
    /^Binary files .+ differ$/m.test(patch) ||
    /^GIT binary patch$/m.test(patch)
  ) {
    return {
      hunks: [],
      additions: 0,
      deletions: 0,
      isBinary: true,
      isNewFile: false,
      isDeletedFile: false,
      emptyNotice: "Binary file changed — inline diff preview unavailable.",
    };
  }

  const rawLines = patch.replace(/\r\n/g, "\n").split("\n");
  // Drop a single trailing empty line produced by trailing newline
  if (rawLines.length > 0 && rawLines[rawLines.length - 1] === "") {
    rawLines.pop();
  }

  let isNewFile = false;
  let isDeletedFile = false;
  const hunks: DiffHunk[] = [];
  let currentHunk: DiffHunk | null = null;
  let oldLine = 0;
  let newLine = 0;
  let additions = 0;
  let deletions = 0;

  for (const line of rawLines) {
    if (line.startsWith("--- /dev/null") || line.startsWith("new file mode")) {
      isNewFile = true;
      continue;
    }
    if (line.startsWith("+++ /dev/null") || line.startsWith("deleted file mode")) {
      isDeletedFile = true;
      continue;
    }
    if (
      line.startsWith("diff --git ") ||
      line.startsWith("index ") ||
      line.startsWith("--- ") ||
      line.startsWith("+++ ")
    ) {
      continue;
    }

    const hunkMatch = line.match(HUNK_HEADER_RE);
    if (hunkMatch) {
      oldLine = Number.parseInt(hunkMatch[1], 10);
      const oldCount = hunkMatch[2] ? Number.parseInt(hunkMatch[2], 10) : 1;
      newLine = Number.parseInt(hunkMatch[3], 10);
      const newCount = hunkMatch[4] ? Number.parseInt(hunkMatch[4], 10) : 1;
      const contextTitle = hunkMatch[5]?.trim() ?? "";
      currentHunk = {
        header: contextTitle
          ? `@@ -${oldLine},${oldCount} +${newLine},${newCount} @@ ${contextTitle}`
          : `@@ -${oldLine},${oldCount} +${newLine},${newCount} @@`,
        oldStart: oldLine,
        oldCount,
        newStart: newLine,
        newCount,
        lines: [],
      };
      hunks.push(currentHunk);
      continue;
    }

    if (line.startsWith("\\ No newline at end of file")) {
      continue;
    }

    if (!currentHunk) {
      // Fallback: patch without @@ headers
      if (line.startsWith("+") || line.startsWith("-") || line.startsWith(" ")) {
        currentHunk = {
          header: "@@ -1 +1 @@",
          oldStart: 1,
          oldCount: 0,
          newStart: 1,
          newCount: 0,
          lines: [],
        };
        oldLine = 1;
        newLine = 1;
        hunks.push(currentHunk);
      } else {
        continue;
      }
    }

    if (line.startsWith("+")) {
      currentHunk.lines.push({
        kind: "add",
        content: line.slice(1),
        oldLine: null,
        newLine: newLine++,
      });
      additions++;
    } else if (line.startsWith("-")) {
      currentHunk.lines.push({
        kind: "del",
        content: line.slice(1),
        oldLine: oldLine++,
        newLine: null,
      });
      deletions++;
    } else {
      const content = line.startsWith(" ") ? line.slice(1) : line;
      currentHunk.lines.push({
        kind: "context",
        content,
        oldLine: oldLine++,
        newLine: newLine++,
      });
    }
  }

  for (const hunk of hunks) {
    annotateInlineWordDiffs(hunk.lines);
  }

  return {
    hunks,
    additions,
    deletions,
    isBinary: false,
    isNewFile,
    isDeletedFile,
    emptyNotice:
      hunks.length === 0
        ? isNewFile
          ? "Created empty file."
          : isDeletedFile
            ? "Deleted empty file."
            : "No textual changes to display."
        : undefined,
  };
}

const MAX_LCS_LINES = 450;

/**
 * Computes a clean line-level unified diff from `oldText` and `newText`
 * (used when `toolItem.details.diff` provides before/after strings without a patch).
 */
export function buildDiffFromTexts(
  oldText: string | undefined,
  newText: string | undefined,
  contextLines = 3,
): ParsedDiff {
  const before = oldText ?? "";
  const after = newText ?? "";

  if (before.includes("\0") || after.includes("\0")) {
    return {
      hunks: [],
      additions: 0,
      deletions: 0,
      isBinary: true,
      isNewFile: false,
      isDeletedFile: false,
      emptyNotice: "Binary content — inline diff preview unavailable.",
    };
  }

  if (before === after) {
    return {
      hunks: [],
      additions: 0,
      deletions: 0,
      isBinary: false,
      isNewFile: false,
      isDeletedFile: false,
      emptyNotice: "No textual differences detected.",
    };
  }

  const oldLines = before === "" ? [] : before.replace(/\r\n/g, "\n").split("\n");
  const newLines = after === "" ? [] : after.replace(/\r\n/g, "\n").split("\n");

  const isNewFile = oldLines.length === 0 && newLines.length > 0;
  const isDeletedFile = oldLines.length > 0 && newLines.length === 0;

  if (isNewFile) {
    const lines: DiffLine[] = newLines.map((content, idx) => ({
      kind: "add",
      content,
      oldLine: null,
      newLine: idx + 1,
    }));
    return {
      hunks: [
        {
          header: `@@ -0,0 +1,${newLines.length} @@`,
          oldStart: 0,
          oldCount: 0,
          newStart: 1,
          newCount: newLines.length,
          lines,
        },
      ],
      additions: newLines.length,
      deletions: 0,
      isBinary: false,
      isNewFile: true,
      isDeletedFile: false,
    };
  }

  if (isDeletedFile) {
    const lines: DiffLine[] = oldLines.map((content, idx) => ({
      kind: "del",
      content,
      oldLine: idx + 1,
      newLine: null,
    }));
    return {
      hunks: [
        {
          header: `@@ -1,${oldLines.length} +0,0 @@`,
          oldStart: 1,
          oldCount: oldLines.length,
          newStart: 0,
          newCount: 0,
          lines,
        },
      ],
      additions: 0,
      deletions: oldLines.length,
      isBinary: false,
      isNewFile: false,
      isDeletedFile: true,
    };
  }

  // Strip common prefix and suffix to keep LCS table tiny
  let prefix = 0;
  while (
    prefix < oldLines.length &&
    prefix < newLines.length &&
    oldLines[prefix] === newLines[prefix]
  ) {
    prefix++;
  }

  let suffix = 0;
  while (
    suffix < oldLines.length - prefix &&
    suffix < newLines.length - prefix &&
    oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]
  ) {
    suffix++;
  }

  const midOld = oldLines.slice(prefix, oldLines.length - suffix);
  const midNew = newLines.slice(prefix, newLines.length - suffix);

  const ops: DiffLine[] = [];

  for (let i = 0; i < prefix; i++) {
    ops.push({
      kind: "context",
      content: oldLines[i],
      oldLine: i + 1,
      newLine: i + 1,
    });
  }

  if (midOld.length <= MAX_LCS_LINES && midNew.length <= MAX_LCS_LINES) {
    const midOps = computeLcsLines(midOld, midNew, prefix + 1, prefix + 1);
    ops.push(...midOps);
  } else {
    // Fast fallback for very large blocks: emit removed then added
    for (let i = 0; i < midOld.length; i++) {
      ops.push({
        kind: "del",
        content: midOld[i],
        oldLine: prefix + i + 1,
        newLine: null,
      });
    }
    for (let j = 0; j < midNew.length; j++) {
      ops.push({
        kind: "add",
        content: midNew[j],
        oldLine: null,
        newLine: prefix + j + 1,
      });
    }
  }

  const oldSuffixStart = oldLines.length - suffix;
  const newSuffixStart = newLines.length - suffix;
  for (let i = 0; i < suffix; i++) {
    ops.push({
      kind: "context",
      content: oldLines[oldSuffixStart + i],
      oldLine: oldSuffixStart + i + 1,
      newLine: newSuffixStart + i + 1,
    });
  }

  // Slice ops into compact hunks with `contextLines` surrounding changes
  const hunks = groupOpsIntoHunks(ops, contextLines);
  let additions = 0;
  let deletions = 0;
  for (const hunk of hunks) {
    annotateInlineWordDiffs(hunk.lines);
    for (const l of hunk.lines) {
      if (l.kind === "add") additions++;
      else if (l.kind === "del") deletions++;
    }
  }

  return {
    hunks,
    additions,
    deletions,
    isBinary: false,
    isNewFile: false,
    isDeletedFile: false,
  };
}

function computeLcsLines(
  a: string[],
  b: string[],
  oldBase: number,
  newBase: number,
): DiffLine[] {
  const m = a.length;
  const n = b.length;
  const stride = n + 1;
  const dp = new Int32Array((m + 1) * (n + 1));

  for (let i = m - 1; i >= 0; i--) {
    const rowOffset = i * stride;
    const nextRowOffset = (i + 1) * stride;
    for (let j = n - 1; j >= 0; j--) {
      if (a[i] === b[j]) {
        dp[rowOffset + j] = dp[nextRowOffset + j + 1] + 1;
      } else {
        const down = dp[nextRowOffset + j];
        const right = dp[rowOffset + j + 1];
        dp[rowOffset + j] = down >= right ? down : right;
      }
    }
  }

  const result: DiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (a[i] === b[j]) {
      result.push({
        kind: "context",
        content: a[i],
        oldLine: oldBase + i,
        newLine: newBase + j,
      });
      i++;
      j++;
    } else if (dp[(i + 1) * stride + j] >= dp[i * stride + j + 1]) {
      result.push({
        kind: "del",
        content: a[i],
        oldLine: oldBase + i,
        newLine: null,
      });
      i++;
    } else {
      result.push({
        kind: "add",
        content: b[j],
        oldLine: null,
        newLine: newBase + j,
      });
      j++;
    }
  }

  while (i < m) {
    result.push({
      kind: "del",
      content: a[i],
      oldLine: oldBase + i,
      newLine: null,
    });
    i++;
  }
  while (j < n) {
    result.push({
      kind: "add",
      content: b[j],
      oldLine: null,
      newLine: newBase + j,
    });
    j++;
  }

  return result;
}

function groupOpsIntoHunks(ops: DiffLine[], contextLines: number): DiffHunk[] {
  const changeIndices: number[] = [];
  for (let i = 0; i < ops.length; i++) {
    if (ops[i].kind !== "context") changeIndices.push(i);
  }
  if (changeIndices.length === 0) return [];

  const ranges: Array<[number, number]> = [];
  for (const idx of changeIndices) {
    const start = Math.max(0, idx - contextLines);
    const end = Math.min(ops.length - 1, idx + contextLines);
    const prev = ranges[ranges.length - 1];
    if (prev && start <= prev[1] + 1) {
      prev[1] = Math.max(prev[1], end);
    } else {
      ranges.push([start, end]);
    }
  }

  return ranges.map(([start, end]) => {
    const lines = ops.slice(start, end + 1);
    const firstOld = lines.find((l) => l.oldLine !== null)?.oldLine ?? 1;
    const firstNew = lines.find((l) => l.newLine !== null)?.newLine ?? 1;
    const oldCount = lines.filter((l) => l.kind !== "add").length;
    const newCount = lines.filter((l) => l.kind !== "del").length;
    return {
      header: `@@ -${firstOld},${oldCount} +${firstNew},${newCount} @@`,
      oldStart: firstOld,
      oldCount,
      newStart: firstNew,
      newCount,
      lines,
    };
  });
}

/**
 * Annotates adjacent equal-length del/add blocks with subtle common-prefix/suffix
 * word highlights so single-token edits stand out cleanly.
 */
function annotateInlineWordDiffs(lines: DiffLine[]): void {
  let i = 0;
  while (i < lines.length) {
    if (lines[i].kind !== "del") {
      i++;
      continue;
    }
    const delStart = i;
    while (i < lines.length && lines[i].kind === "del") i++;
    const addStart = i;
    while (i < lines.length && lines[i].kind === "add") i++;
    const delCount = addStart - delStart;
    const addCount = i - addStart;

    if (delCount === addCount && delCount <= 8) {
      for (let k = 0; k < delCount; k++) {
        const delLine = lines[delStart + k];
        const addLine = lines[addStart + k];
        const pair = computeCharSpanHighlight(delLine.content, addLine.content);
        if (pair) {
          delLine.segments = pair.oldSegments;
          addLine.segments = pair.newSegments;
        }
      }
    }
  }
}

function computeCharSpanHighlight(
  oldStr: string,
  newStr: string,
): { oldSegments: WordSegment[]; newSegments: WordSegment[] } | null {
  if (!oldStr || !newStr || oldStr === newStr) return null;
  if (oldStr.length > 400 || newStr.length > 400) return null;

  let prefix = 0;
  const maxPrefix = Math.min(oldStr.length, newStr.length);
  while (prefix < maxPrefix && oldStr[prefix] === newStr[prefix]) {
    prefix++;
  }

  let suffix = 0;
  const maxSuffix = Math.min(oldStr.length - prefix, newStr.length - prefix);
  while (
    suffix < maxSuffix &&
    oldStr[oldStr.length - 1 - suffix] === newStr[newStr.length - 1 - suffix]
  ) {
    suffix++;
  }

  // Only highlight when lines share enough common context to be a meaningful edit
  if (prefix + suffix < 3) return null;

  const oldMid = oldStr.slice(prefix, oldStr.length - suffix);
  const newMid = newStr.slice(prefix, newStr.length - suffix);

  const oldSegments: WordSegment[] = [];
  if (prefix > 0) oldSegments.push({ text: oldStr.slice(0, prefix), changed: false });
  if (oldMid.length > 0) oldSegments.push({ text: oldMid, changed: true });
  if (suffix > 0) {
    oldSegments.push({ text: oldStr.slice(oldStr.length - suffix), changed: false });
  }

  const newSegments: WordSegment[] = [];
  if (prefix > 0) newSegments.push({ text: newStr.slice(0, prefix), changed: false });
  if (newMid.length > 0) newSegments.push({ text: newMid, changed: true });
  if (suffix > 0) {
    newSegments.push({ text: newStr.slice(newStr.length - suffix), changed: false });
  }

  return { oldSegments, newSegments };
}

/**
 * Browser-safe unified diff parser with token-level intra-line diff highlights
 * and side-by-side split row builder (zero Node.js dependencies).
 */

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

export interface ParsedDiff {
  oldPath?: string;
  newPath?: string;
  hunks: DiffHunk[];
  additions: number;
  deletions: number;
  isBinary: boolean;
}

export interface SplitDiffRow {
  left: DiffLine | null;
  right: DiffLine | null;
}

const HUNK_HEADER_RE =
  /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(?:\s?(.*))?$/;

const MAX_INLINE_LINE_LEN = 800;
const MAX_INLINE_TOKENS = 160;
const MAX_PAIRED_BLOCK = 40;

/**
 * Splits a line into word, whitespace, and punctuation tokens so intra-line
 * highlights align naturally on identifier/operator boundaries.
 */
function tokenizeLine(line: string): string[] {
  return line.match(/[A-Za-z0-9_$]+|\s+|[^\sA-Za-z0-9_$]+/g) ?? [];
}

function mergeSpans(spans: DiffInlineSpan[]): DiffInlineSpan[] {
  const out: DiffInlineSpan[] = [];
  for (const span of spans) {
    if (!span.text) continue;
    const prev = out[out.length - 1];
    if (prev && prev.changed === span.changed) {
      prev.text += span.text;
    } else {
      out.push({ ...span });
    }
  }
  return out;
}

/**
 * Computes bounded LCS token-level intra-line highlights for a del/add pair.
 */
function computeTokenInlineDiff(
  oldLine: string,
  newLine: string,
): { oldSpans: DiffInlineSpan[]; newSpans: DiffInlineSpan[] } | null {
  if (
    oldLine.length > MAX_INLINE_LINE_LEN ||
    newLine.length > MAX_INLINE_LINE_LEN ||
    (oldLine.length === 0 && newLine.length === 0)
  ) {
    return null;
  }

  const a = tokenizeLine(oldLine);
  const b = tokenizeLine(newLine);
  const m = a.length;
  const n = b.length;

  if (m === 0 || n === 0 || m > MAX_INLINE_TOKENS || n > MAX_INLINE_TOKENS) {
    return null;
  }

  // Trim shared prefix & suffix to shrink the DP table
  let prefix = 0;
  while (prefix < m && prefix < n && a[prefix] === b[prefix]) {
    prefix++;
  }
  let suffix = 0;
  while (
    suffix < m - prefix &&
    suffix < n - prefix &&
    a[m - 1 - suffix] === b[n - 1 - suffix]
  ) {
    suffix++;
  }

  const aMid = a.slice(prefix, m - suffix);
  const bMid = b.slice(prefix, n - suffix);
  const rows = aMid.length;
  const cols = bMid.length;

  // LCS DP table over the middle region
  const dp: Uint16Array[] = Array.from(
    { length: rows + 1 },
    () => new Uint16Array(cols + 1),
  );

  for (let i = rows - 1; i >= 0; i--) {
    const row = dp[i]!;
    const nextRow = dp[i + 1]!;
    for (let j = cols - 1; j >= 0; j--) {
      if (aMid[i] === bMid[j]) {
        row[j] = (nextRow[j + 1] ?? 0) + 1;
      } else {
        row[j] = Math.max(nextRow[j] ?? 0, row[j + 1] ?? 0);
      }
    }
  }

  const oldSpans: DiffInlineSpan[] = [];
  const newSpans: DiffInlineSpan[] = [];

  if (prefix > 0) {
    const text = a.slice(0, prefix).join("");
    oldSpans.push({ text, changed: false });
    newSpans.push({ text, changed: false });
  }

  let i = 0;
  let j = 0;
  let hasChanged = false;
  while (i < rows && j < cols) {
    if (aMid[i] === bMid[j]) {
      oldSpans.push({ text: aMid[i]!, changed: false });
      newSpans.push({ text: bMid[j]!, changed: false });
      i++;
      j++;
    } else if ((dp[i + 1]?.[j] ?? 0) >= (dp[i]?.[j + 1] ?? 0)) {
      hasChanged = true;
      oldSpans.push({ text: aMid[i]!, changed: true });
      i++;
    } else {
      hasChanged = true;
      newSpans.push({ text: bMid[j]!, changed: true });
      j++;
    }
  }

  while (i < rows) {
    hasChanged = true;
    oldSpans.push({ text: aMid[i]!, changed: true });
    i++;
  }
  while (j < cols) {
    hasChanged = true;
    newSpans.push({ text: bMid[j]!, changed: true });
    j++;
  }

  if (suffix > 0) {
    const text = a.slice(m - suffix).join("");
    oldSpans.push({ text, changed: false });
    newSpans.push({ text, changed: false });
  }

  if (!hasChanged) return null;
  return {
    oldSpans: mergeSpans(oldSpans),
    newSpans: mergeSpans(newSpans),
  };
}

function annotateInlineDiffs(lines: DiffLine[]): void {
  let i = 0;
  while (i < lines.length) {
    if (lines[i]?.kind !== "del") {
      i++;
      continue;
    }

    const delStart = i;
    while (i < lines.length && lines[i]?.kind === "del") i++;
    const delEnd = i;

    const addStart = i;
    while (i < lines.length && lines[i]?.kind === "add") i++;
    const addEnd = i;

    const pairs = Math.min(delEnd - delStart, addEnd - addStart);
    if (pairs > 0 && pairs <= MAX_PAIRED_BLOCK) {
      for (let k = 0; k < pairs; k++) {
        const delLine = lines[delStart + k];
        const addLine = lines[addStart + k];
        if (!delLine || !addLine) continue;
        const inline = computeTokenInlineDiff(delLine.content, addLine.content);
        if (inline) {
          delLine.inlineSpans = inline.oldSpans;
          addLine.inlineSpans = inline.newSpans;
        }
      }
    }
  }
}

export function parseUnifiedDiff(rawPatch: string): ParsedDiff {
  if (!rawPatch) {
    return {
      hunks: [],
      additions: 0,
      deletions: 0,
      isBinary: false,
    };
  }

  const rawLines = rawPatch.replace(/\r\n/g, "\n").split("\n");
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
        const p = line.slice(4).trim();
        oldPath = p.startsWith("a/") ? p.slice(2) : p;
        continue;
      }
      if (line.startsWith("+++ ")) {
        const p = line.slice(4).trim();
        newPath = p.startsWith("b/") ? p.slice(2) : p;
        continue;
      }
    }

    const match = HUNK_HEADER_RE.exec(line);
    if (match) {
      const oldStart = Number.parseInt(match[1] ?? "0", 10);
      const oldCount =
        match[2] !== undefined ? Number.parseInt(match[2], 10) : 1;
      const newStart = Number.parseInt(match[3] ?? "0", 10);
      const newCount =
        match[4] !== undefined ? Number.parseInt(match[4], 10) : 1;
      const sectionHeading = match[5]?.trim() || undefined;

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

    if (!currentHunk) continue;

    if (line.startsWith("\\ No newline at end of file")) {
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
      currentHunk = null;
    }
  }

  for (const hunk of hunks) {
    annotateInlineDiffs(hunk.lines);
  }

  return {
    oldPath,
    newPath,
    hunks,
    additions,
    deletions,
    isBinary,
  };
}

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

    if (line.kind === "context" || line.kind === "meta") {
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

/**
 * Reconstructs a self-contained single-hunk unified diff patch suitable for
 * piping into `git apply --reverse` via `ChangesSource.discardHunk`.
 */
export function buildSingleHunkPatch(
  filePath: string,
  hunk: DiffHunk,
  parsed?: Pick<ParsedDiff, "oldPath" | "newPath">,
): string {
  const oldHeader =
    parsed?.oldPath === "/dev/null"
      ? "/dev/null"
      : `a/${parsed?.oldPath ?? filePath}`;
  const newHeader =
    parsed?.newPath === "/dev/null"
      ? "/dev/null"
      : `b/${parsed?.newPath ?? filePath}`;

  const bodyLines = hunk.lines.map((line) => {
    switch (line.kind) {
      case "add":
        return `+${line.content}`;
      case "del":
        return `-${line.content}`;
      case "meta":
        return line.content;
      case "context":
      default:
        return ` ${line.content}`;
    }
  });

  return `--- ${oldHeader}\n+++ ${newHeader}\n${hunk.header}\n${bodyLines.join("\n")}\n`;
}

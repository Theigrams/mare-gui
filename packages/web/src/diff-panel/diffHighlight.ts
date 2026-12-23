import {
  highlightCodeHtml,
  splitHighlightedHtmlByLine,
  type HljsApi,
} from "../conversation/highlight.js";
import type { DiffHunk, DiffInlineSpan, DiffLine } from "./parseDiff.js";

/** Maximum raw patch / code character count eligible for syntax highlighting. */
export const MAX_DIFF_HIGHLIGHT_CHARS = 150_000;

/** Maximum total diff lines across hunks eligible for syntax highlighting. */
export const MAX_DIFF_HIGHLIGHT_LINES = 3_000;

export interface HighlightedHunkLines {
  /** Highlighted HTML for lines present in the old version (`context` + `del`). */
  oldSide: Map<DiffLine, string>;
  /** Highlighted HTML for lines present in the new version (`context` + `add`). */
  newSide: Map<DiffLine, string>;
}

export interface HighlightedDiffResult {
  hunks: HighlightedHunkLines[];
  language: string;
}

const HTML_ENTITY_RE =
  /^&(?:[A-Za-z][A-Za-z0-9]{1,31}|#(\d{1,7})|#x([0-9a-fA-F]{1,6}));/;

function escapeAttr(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/"/g, "&quot;");
}

/**
 * Wraps changed plain-text character ranges from intra-line word-diff spans
 * inside `<mark class="...">` without breaking any `<span class="hljs-...">`
 * tags, while accurately counting HTML entities (`&lt;`, `&gt;`, `&amp;`,
 * `&quot;`, `&#x27;`, etc.) and surrogate pairs as visible text offsets.
 */
export function applyInlineHighlightsToHtml(
  highlightedHtml: string,
  spans: readonly DiffInlineSpan[],
  markClass: string,
): string {
  if (!highlightedHtml || !markClass || spans.length === 0) {
    return highlightedHtml;
  }

  // Build sorted plain-text changed intervals [start, end) in UTF-16 code units
  const ranges: Array<[number, number]> = [];
  let offset = 0;
  for (const span of spans) {
    const end = offset + span.text.length;
    if (span.changed && span.text.length > 0) {
      const prev = ranges[ranges.length - 1];
      if (prev && prev[1] === offset) {
        prev[1] = end;
      } else {
        ranges.push([offset, end]);
      }
    }
    offset = end;
  }

  if (ranges.length === 0) {
    return highlightedHtml;
  }

  const openMark = `<mark class="${escapeAttr(markClass)}">`;
  let rangeIdx = 0;
  const isChangedAt = (pos: number): boolean => {
    while (rangeIdx < ranges.length && ranges[rangeIdx]![1] <= pos) {
      rangeIdx++;
    }
    const current = ranges[rangeIdx];
    return current !== undefined && pos >= current[0] && pos < current[1];
  };

  let out = "";
  let textPos = 0;
  let inMark = false;
  let i = 0;
  const len = highlightedHtml.length;

  while (i < len) {
    const ch = highlightedHtml[i]!;

    // HTML tag (`<span ...>` / `</span>`): close `<mark>` before any tag boundary
    // so `<mark>` never crosses a syntax `<span>` element.
    if (ch === "<") {
      const gt = highlightedHtml.indexOf(">", i + 1);
      if (gt !== -1) {
        if (inMark) {
          out += "</mark>";
          inMark = false;
        }
        out += highlightedHtml.slice(i, gt + 1);
        i = gt + 1;
        continue;
      }
    }

    let token: string;
    let visibleUnits = 1;

    if (ch === "&") {
      const match = HTML_ENTITY_RE.exec(highlightedHtml.slice(i, i + 36));
      if (match) {
        token = match[0];
        i += token.length;
        // Non-BMP numeric entities correspond to a 2-unit UTF-16 surrogate pair in JS strings
        if (match[1]) {
          const cp = Number.parseInt(match[1], 10);
          visibleUnits = cp > 0xffff ? 2 : 1;
        } else if (match[2]) {
          const cp = Number.parseInt(match[2], 16);
          visibleUnits = cp > 0xffff ? 2 : 1;
        }
      } else {
        token = ch;
        i += 1;
      }
    } else {
      const code = highlightedHtml.charCodeAt(i);
      if (code >= 0xd800 && code <= 0xdbff && i + 1 < len) {
        token = highlightedHtml.slice(i, i + 2);
        visibleUnits = 2;
        i += 2;
      } else {
        token = ch;
        i += 1;
      }
    }

    const shouldMark = isChangedAt(textPos);
    if (shouldMark && !inMark) {
      out += openMark;
      inMark = true;
    } else if (!shouldMark && inMark) {
      out += "</mark>";
      inMark = false;
    }

    out += token;
    textPos += visibleUnits;
  }

  if (inMark) {
    out += "</mark>";
  }

  return out;
}

function highlightSideLines(
  hljsApi: HljsApi,
  lines: readonly DiffLine[],
  language: string,
): { map: Map<DiffLine, string>; highlighted: boolean } {
  const map = new Map<DiffLine, string>();
  if (lines.length === 0) {
    return { map, highlighted: false };
  }

  const joined = lines.map((line) => line.content).join("\n");
  if (joined.length === 0) {
    // Single empty line (`""`): populate empty entry without calling highlight.js
    map.set(lines[0]!, "");
    return { map, highlighted: false };
  }

  const html = highlightCodeHtml(
    hljsApi,
    joined,
    language,
    MAX_DIFF_HIGHLIGHT_CHARS,
  );
  if (html === null) {
    return { map, highlighted: false };
  }

  const split = splitHighlightedHtmlByLine(html);
  if (split.length !== lines.length) {
    return { map, highlighted: false };
  }

  for (let i = 0; i < lines.length; i++) {
    map.set(lines[i]!, split[i]!);
  }
  return { map, highlighted: true };
}

/**
 * Syntax-highlights parsed diff hunks by highlighting each hunk's old side
 * (`context + del`) and new side (`context + add`) separately so multiline
 * comments and strings remain balanced on both sides.
 *
 * Returns `null` when `hljsApi` is unavailable, `language` is unsupported, or
 * the diff exceeds safe size guards (`MAX_DIFF_HIGHLIGHT_CHARS` / `MAX_DIFF_HIGHLIGHT_LINES`).
 */
export function highlightDiffHunks(
  hljsApi: HljsApi | null,
  hunks: readonly DiffHunk[],
  language: string,
  rawPatchLength?: number,
): HighlightedDiffResult | null {
  if (!hljsApi || !language || hunks.length === 0) {
    return null;
  }

  if (
    rawPatchLength !== undefined &&
    rawPatchLength > MAX_DIFF_HIGHLIGHT_CHARS
  ) {
    return null;
  }

  let totalLines = 0;
  let totalChars = 0;
  for (const hunk of hunks) {
    totalLines += hunk.lines.length;
    if (totalLines > MAX_DIFF_HIGHLIGHT_LINES) {
      return null;
    }
    for (const line of hunk.lines) {
      totalChars += line.content.length + 1;
      if (totalChars > MAX_DIFF_HIGHLIGHT_CHARS) {
        return null;
      }
    }
  }

  let didHighlightAny = false;
  const highlightedHunks: HighlightedHunkLines[] = [];

  for (const hunk of hunks) {
    const oldLines: DiffLine[] = [];
    const newLines: DiffLine[] = [];

    for (const line of hunk.lines) {
      if (line.kind === "context") {
        oldLines.push(line);
        newLines.push(line);
      } else if (line.kind === "del") {
        oldLines.push(line);
      } else if (line.kind === "add") {
        newLines.push(line);
      }
    }

    const oldRes = highlightSideLines(hljsApi, oldLines, language);
    const newRes = highlightSideLines(hljsApi, newLines, language);
    if (oldRes.highlighted || newRes.highlighted) {
      didHighlightAny = true;
    }

    highlightedHunks.push({
      oldSide: oldRes.map,
      newSide: newRes.map,
    });
  }

  if (!didHighlightAny) {
    return null;
  }

  return {
    hunks: highlightedHunks,
    language,
  };
}

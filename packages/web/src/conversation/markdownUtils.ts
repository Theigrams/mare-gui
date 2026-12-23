/**
 * Utilities for safely normalizing incomplete streaming markdown and
 * classifying code languages without crashing react-markdown / rehype-katex.
 */

export interface NormalizedStreamingMarkdown {
  text: string;
  hasUnclosedFence: boolean;
  /** Raw body of the trailing unclosed fenced code block when streaming, if any. */
  unclosedFenceCode: string | null;
}

/**
 * Counts unescaped `$$` delimiters on a single line, ignoring inline code
 * backtick spans and backslash-escaped characters (`\\`, `\$`).
 */
function countUnescapedDisplayMathDelimiters(line: string): number {
  let count = 0;
  let inInlineCode = false;
  let inlineTickLen = 0;
  let i = 0;

  while (i < line.length) {
    const ch = line[i];

    if (inInlineCode) {
      if (ch === "`") {
        let len = 1;
        while (i + len < line.length && line[i + len] === "`") len++;
        if (len === inlineTickLen) {
          inInlineCode = false;
          inlineTickLen = 0;
        }
        i += len;
        continue;
      }
      i++;
      continue;
    }

    // Backslash escape: skip the escaped character (handles `\\` and `\$`)
    if (ch === "\\" && i + 1 < line.length) {
      i += 2;
      continue;
    }

    if (ch === "`") {
      let len = 1;
      while (i + len < line.length && line[i + len] === "`") len++;
      inInlineCode = true;
      inlineTickLen = len;
      i += len;
      continue;
    }

    if (ch === "$" && line[i + 1] === "$") {
      count++;
      i += 2;
      continue;
    }

    i++;
  }

  return count;
}

/**
 * Counts unescaped `\[` and `\]` display math delimiters on a single line,
 * ignoring inline code backtick spans and escaped backslashes (`\\`).
 */
function scanBackslashDisplayMathLine(
  line: string,
  currentlyOpen: boolean,
): boolean {
  let open = currentlyOpen;
  let inInlineCode = false;
  let inlineTickLen = 0;
  let i = 0;

  while (i < line.length) {
    const ch = line[i];

    if (inInlineCode) {
      if (ch === "`") {
        let len = 1;
        while (i + len < line.length && line[i + len] === "`") len++;
        if (len === inlineTickLen) {
          inInlineCode = false;
          inlineTickLen = 0;
        }
        i += len;
        continue;
      }
      i++;
      continue;
    }

    if (ch === "`") {
      let len = 1;
      while (i + len < line.length && line[i + len] === "`") len++;
      inInlineCode = true;
      inlineTickLen = len;
      i += len;
      continue;
    }

    if (ch === "\\" && i + 1 < line.length) {
      const next = line[i + 1];
      if (next === "[") {
        open = true;
      } else if (next === "]") {
        open = false;
      }
      i += 2;
      continue;
    }

    i++;
  }

  return open;
}

function isIndentedCodeLine(rawLine: string): boolean {
  return rawLine.startsWith("    ") || rawLine.startsWith("\t");
}

/**
 * Balances unclosed fenced code blocks (``` / ~~~) and unclosed display math
 * blocks ($$ or \[) while an assistant response is still streaming, ignoring
 * 4-space indented code blocks and escaped `\$` / `\\` sequences.
 * Also reports whether a trailing unclosed code fence was detected so callers
 * can skip expensive syntax highlighting on the still-streaming block.
 */
export function normalizeStreamingMarkdownDetailed(
  source: string,
  streaming: boolean,
): NormalizedStreamingMarkdown {
  if (!streaming || !source) {
    return {
      text: source,
      hasUnclosedFence: false,
      unclosedFenceCode: null,
    };
  }

  const lines = source.split("\n");
  let activeFenceChar: "`" | "~" | null = null;
  let activeFenceLen = 0;
  let activeFenceIndent = 0;
  let activeFenceBodyLines: string[] = [];
  let inDisplayMath = false;
  let inBackslashDisplayMath = false;

  for (const rawLine of lines) {
    if (activeFenceChar) {
      // CommonMark closing fence: 0–3 leading spaces, >= opening length of same char
      const closeMatch = rawLine.match(/^ {0,3}(`{3,}|~{3,})[ \t]*$/);
      if (
        closeMatch &&
        closeMatch[1][0] === activeFenceChar &&
        closeMatch[1].length >= activeFenceLen
      ) {
        activeFenceChar = null;
        activeFenceLen = 0;
        activeFenceIndent = 0;
        activeFenceBodyLines = [];
      } else {
        // CommonMark strips up to opening-fence leading spaces from fenced body lines
        let stripped = rawLine;
        if (activeFenceIndent > 0) {
          let toStrip = 0;
          while (
            toStrip < activeFenceIndent &&
            toStrip < stripped.length &&
            stripped[toStrip] === " "
          ) {
            toStrip++;
          }
          if (toStrip > 0) stripped = stripped.slice(toStrip);
        }
        activeFenceBodyLines.push(stripped);
      }
      continue;
    }

    // Ignore 4-space or tab indented code blocks outside fences and math blocks
    if (!inDisplayMath && !inBackslashDisplayMath && isIndentedCodeLine(rawLine)) {
      continue;
    }

    // CommonMark opening fence: 0–3 leading spaces; backtick info string cannot contain backticks
    const openMatch = rawLine.match(/^( {0,3})(`{3,}|~{3,})(.*)$/);
    if (openMatch) {
      const indent = openMatch[1].length;
      const fence = openMatch[2];
      const info = openMatch[3];
      if (fence[0] === "`" && info.includes("`")) {
        // Inline code span on a line, not a fenced block
      } else {
        activeFenceChar = fence[0] as "`" | "~";
        activeFenceLen = fence.length;
        activeFenceIndent = indent;
        activeFenceBodyLines = [];
        continue;
      }
    }

    const mathCount = countUnescapedDisplayMathDelimiters(rawLine);
    if (mathCount % 2 === 1) {
      inDisplayMath = !inDisplayMath;
    }
    if (!inDisplayMath) {
      inBackslashDisplayMath = scanBackslashDisplayMathLine(
        rawLine,
        inBackslashDisplayMath,
      );
    }
  }

  if (activeFenceChar) {
    const closingFence = activeFenceChar.repeat(activeFenceLen);
    const text = `${source}${source.endsWith("\n") ? "" : "\n"}${closingFence}`;
    const unclosedFenceCode = activeFenceBodyLines.join("\n").replace(/\n$/, "");
    return {
      text,
      hasUnclosedFence: true,
      unclosedFenceCode,
    };
  }

  if (inDisplayMath) {
    return {
      text: `${source}${source.endsWith("\n") ? "" : "\n"}$$`,
      hasUnclosedFence: false,
      unclosedFenceCode: null,
    };
  }

  if (inBackslashDisplayMath) {
    return {
      text: `${source}${source.endsWith("\n") ? "" : "\n"}\\]`,
      hasUnclosedFence: false,
      unclosedFenceCode: null,
    };
  }

  return {
    text: source,
    hasUnclosedFence: false,
    unclosedFenceCode: null,
  };
}

/**
 * Balances unclosed fenced code blocks (``` / ~~~) and unclosed display math
 * blocks ($$ or \[) while an assistant response is still streaming.
 * Completed messages (`streaming === false`) are returned untouched.
 */
export function normalizeStreamingMarkdown(
  source: string,
  streaming: boolean,
): string {
  return normalizeStreamingMarkdownDetailed(source, streaming).text;
}

/**
 * Normalizes code text for comparing a parsed `<pre><code>` node against a
 * raw streaming unclosed-fence body even when indentation or trailing newlines
 * differ (e.g. fences nested inside blockquotes or lists).
 */
export function normalizeCodeForFenceMatch(code: string): string {
  return code
    .replace(/\r\n/g, "\n")
    .replace(/\n+$/, "")
    .split("\n")
    .map((line) => line.replace(/^[ \t]+/, ""))
    .join("\n");
}

/* --------------------------------------------------------------------------
 * Streaming Closed-Block Prefix Splitter (Eliminates O(N^2) Re-Parsing)
 * -------------------------------------------------------------------------- */

export interface StreamingMarkdownBlock {
  /** Stable top-level block index (0, 1, 2, ...). */
  index: number;
  /** Raw markdown text of this completed top-level block. */
  raw: string;
  /** Deterministic FNV-1a 32-bit hex hash for compact React keying. */
  hash: string;
}

export interface StreamingMarkdownBlocks {
  /** Completed top-level blocks that can be safely memoized while streaming. */
  completedBlocks: StreamingMarkdownBlock[];
  /** Actively streaming trailing block (may be empty if input is empty). */
  tail: string;
  /**
   * Collected valid CommonMark link reference definitions (`[label]: url ...`)
   * found outside code/math blocks so cross-block reference links resolve
   * faithfully in memoized prefix blocks and the streaming tail.
   */
  linkDefinitions: string;
}

type TopBlockKind = "paragraph" | "list" | "blockquote" | "indented" | "definition";

const LIST_ITEM_START_RE = /^ {0,3}(?:[-+*]|\d{1,9}[.)])(?:[ \t]+|$)/;
const BLOCKQUOTE_START_RE = /^ {0,3}>/;
const REFERENCE_DEF_START_RE = /^ {0,3}\[[^\]]+\]:/;
const FOOTNOTE_DEF_START_RE = /^ {0,3}\[\^[^\]\s]+\]:/;
const LINK_DEF_LABEL_RE = /^ {0,3}\[(?!\^)((?:[^\]\\]|\\.)+)\]:[ \t]*(.*)$/;
const STANDALONE_TITLE_RE =
  /^ {0,3}(?:"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|\((?:[^()\\]|\\.)*\))[ \t]*$/;
const TOP_LEVEL_ATX_HEADING_RE = /^#{1,6}(?:[ \t]|$)/;
const THEMATIC_BREAK_RE =
  /^ {0,3}(?:(?:\*[ \t]*){3,}|(?:-[ \t]*){3,}|(?:_[ \t]*){3,})$/;

function parseLinkDestinationAndOptionalTitle(
  rest: string,
): { valid: boolean; hasTitle: boolean } {
  const trimmed = rest.trim();
  if (!trimmed) {
    return { valid: false, hasTitle: false };
  }

  let pos = 0;
  if (trimmed[0] === "<") {
    pos = 1;
    let closed = false;
    while (pos < trimmed.length) {
      const ch = trimmed[pos];
      if (ch === "\\" && pos + 1 < trimmed.length) {
        pos += 2;
        continue;
      }
      if (ch === "<" || ch === "\n" || ch === "\r") {
        return { valid: false, hasTitle: false };
      }
      if (ch === ">") {
        pos += 1;
        closed = true;
        break;
      }
      pos += 1;
    }
    if (!closed) {
      return { valid: false, hasTitle: false };
    }
  } else {
    let parenDepth = 0;
    while (pos < trimmed.length) {
      const code = trimmed.charCodeAt(pos);
      if (code <= 0x20 || code === 0x7f) {
        break;
      }
      const ch = trimmed[pos];
      if (ch === "\\" && pos + 1 < trimmed.length) {
        pos += 2;
        continue;
      }
      if (ch === "(") {
        parenDepth += 1;
        if (parenDepth > 32) {
          return { valid: false, hasTitle: false };
        }
      } else if (ch === ")") {
        parenDepth -= 1;
        if (parenDepth < 0) {
          return { valid: false, hasTitle: false };
        }
      }
      pos += 1;
    }
    if (pos === 0 || parenDepth !== 0) {
      return { valid: false, hasTitle: false };
    }
  }

  const afterDest = trimmed.slice(pos);
  if (/^[ \t]*$/.test(afterDest)) {
    return { valid: true, hasTitle: false };
  }
  if (
    /^[ \t]+(?:"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|\((?:[^()\\]|\\.)*\))[ \t]*$/.test(
      afterDest,
    )
  ) {
    return { valid: true, hasTitle: true };
  }
  return { valid: false, hasTitle: false };
}

function parseLinkDefinitionAt(
  lines: string[],
  startIndex: number,
): { defText: string; endIndex: number } | null {
  const firstLine = lines[startIndex];
  const match = firstLine.match(LINK_DEF_LABEL_RE);
  if (!match) return null;

  const label = match[1];
  // CommonMark link label must contain at least one non-whitespace char and no unescaped '['
  if (label.trim().length === 0 || /(?<!\\)\[/.test(label)) {
    return null;
  }

  const rest = match[2].trim();
  let endIndex = startIndex;
  let hasTitle = false;

  if (rest.length > 0) {
    const parsed = parseLinkDestinationAndOptionalTitle(rest);
    if (!parsed.valid) return null;
    hasTitle = parsed.hasTitle;
  } else {
    if (startIndex + 1 >= lines.length) return null;
    const nextLine = lines[startIndex + 1];
    if (nextLine.trim().length === 0) return null;
    const parsed = parseLinkDestinationAndOptionalTitle(nextLine);
    if (!parsed.valid) return null;
    endIndex = startIndex + 1;
    hasTitle = parsed.hasTitle;
  }

  if (
    !hasTitle &&
    endIndex + 1 < lines.length &&
    STANDALONE_TITLE_RE.test(lines[endIndex + 1])
  ) {
    endIndex += 1;
  }

  return {
    defText: lines.slice(startIndex, endIndex + 1).join("\n"),
    endIndex,
  };
}

function classifyBlockStart(firstNonBlankLine: string): TopBlockKind {
  if (isIndentedCodeLine(firstNonBlankLine)) return "indented";
  if (
    LIST_ITEM_START_RE.test(firstNonBlankLine) &&
    !THEMATIC_BREAK_RE.test(firstNonBlankLine)
  ) {
    return "list";
  }
  if (BLOCKQUOTE_START_RE.test(firstNonBlankLine)) return "blockquote";
  if (REFERENCE_DEF_START_RE.test(firstNonBlankLine)) return "definition";
  return "paragraph";
}

function doesLineContinueBlock(blockKind: TopBlockKind, nextNonBlankLine: string): boolean {
  switch (blockKind) {
    case "list":
      // Loose lists (`- a\n\n- b`, `1. a\n\n2. b`) and indented list item continuations
      return (
        (LIST_ITEM_START_RE.test(nextNonBlankLine) &&
          !THEMATIC_BREAK_RE.test(nextNonBlankLine)) ||
        /^(?: {2,}|\t)/.test(nextNonBlankLine)
      );
    case "blockquote":
      return BLOCKQUOTE_START_RE.test(nextNonBlankLine);
    case "indented":
      return isIndentedCodeLine(nextNonBlankLine);
    case "definition":
      return /^(?: {2,}|\t)/.test(nextNonBlankLine);
    case "paragraph":
      return false;
  }
}

function fnv1aHex(input: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16);
}

/**
 * Splits a streaming markdown document into immutable completed top-level
 * blocks plus an actively streaming trailing block (`tail`).
 *
 * Safety invariants:
 * - Never splits on blank lines inside fenced code blocks (``` / ~~~, including
 *   list-indented fences), `$$...$$` display math, or `\[...\]` display math.
 * - Never splits loose lists (including paragraph-interrupted lists like
 *   `Intro\n- a\n\n- b`), multi-paragraph blockquotes, or indented code blocks
 *   across blank lines while the following line continues that construct.
 * - Collects valid CommonMark link reference definitions (`[label]: url`) outside
 *   code/math blocks so cross-block references resolve during streaming.
 * - Falls back to single-tail rendering when GFM footnote definitions (`[^id]:`)
 *   are present so footnote numbering and the footnotes section stay intact.
 * - Only commits a block once a subsequent non-blank line begins a new top-level
 *   block, preventing premature splits at trailing `\n\n` during streaming.
 */
export function splitStreamingMarkdownBlocks(
  source: string,
): StreamingMarkdownBlocks {
  if (!source) {
    return { completedBlocks: [], tail: "", linkDefinitions: "" };
  }

  const normalized = source.replace(/\r\n/g, "\n");
  const lines = normalized.split("\n");
  const completedBlocks: StreamingMarkdownBlock[] = [];
  const collectedLinkDefs: string[] = [];

  let blockLines: string[] = [];
  let pendingBlankLines: string[] = [];
  let blockKind: TopBlockKind | null = null;
  let activeFenceChar: "`" | "~" | null = null;
  let activeFenceLen = 0;
  let inDollarMath = false;
  let inBackslashMath = false;

  const commitCurrentBlock = () => {
    const raw = blockLines.join("\n").trimEnd();
    if (raw.length > 0) {
      completedBlocks.push({
        index: completedBlocks.length,
        raw,
        hash: fnv1aHex(raw),
      });
    }
    blockLines = [];
    pendingBlankLines = [];
    blockKind = null;
  };

  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i];
    const isBlank = rawLine.trim().length === 0;

    // 1. Inside an open fenced code block: consume verbatim until matching close fence
    if (activeFenceChar !== null) {
      if (pendingBlankLines.length > 0) {
        blockLines.push(...pendingBlankLines);
        pendingBlankLines = [];
      }
      blockLines.push(rawLine);

      const closePattern =
        blockKind === "list"
          ? /^ {0,6}(`{3,}|~{3,})[ \t]*$/
          : /^ {0,3}(`{3,}|~{3,})[ \t]*$/;
      const closeMatch = rawLine.match(closePattern);
      if (
        closeMatch &&
        closeMatch[1][0] === activeFenceChar &&
        closeMatch[1].length >= activeFenceLen
      ) {
        activeFenceChar = null;
        activeFenceLen = 0;
      }
      continue;
    }

    // 2. Inside open display math (`$$` or `\[`): blank lines never split the block
    if (inDollarMath || inBackslashMath) {
      if (pendingBlankLines.length > 0) {
        blockLines.push(...pendingBlankLines);
        pendingBlankLines = [];
      }
      blockLines.push(rawLine);

      if (inDollarMath) {
        if (countUnescapedDisplayMathDelimiters(rawLine) % 2 === 1) {
          inDollarMath = false;
        }
      } else {
        inBackslashMath = scanBackslashDisplayMathLine(rawLine, inBackslashMath);
      }
      continue;
    }

    // 3. Blank line outside open constructs: buffer until next non-blank line decides
    if (isBlank) {
      if (blockLines.length > 0) {
        pendingBlankLines.push(rawLine);
      }
      continue;
    }

    // 4. Non-blank line after blank line(s): decide whether to continue or commit
    if (pendingBlankLines.length > 0) {
      if (blockKind !== null && doesLineContinueBlock(blockKind, rawLine)) {
        blockLines.push(...pendingBlankLines);
        pendingBlankLines = [];
      } else {
        commitCurrentBlock();
      }
    }

    // 4b. GFM footnote definitions produce visible cross-block footnote sections;
    // keep the document unsplit during streaming so numbering & section stay exact.
    if (
      (blockLines.length === 0 || blockKind === "definition") &&
      FOOTNOTE_DEF_START_RE.test(rawLine)
    ) {
      return { completedBlocks: [], tail: source, linkDefinitions: "" };
    }

    // 4c. Collect valid top-level CommonMark link reference definitions so
    // cross-block `[text][ref]` links resolve in memoized blocks and tail.
    if (blockLines.length === 0 || blockKind === "definition") {
      const linkDef = parseLinkDefinitionAt(lines, i);
      if (linkDef) {
        collectedLinkDefs.push(linkDef.defText);
        blockKind = "definition";
        for (let k = i; k <= linkDef.endIndex; k++) {
          blockLines.push(lines[k]);
        }
        i = linkDef.endIndex;
        continue;
      }
    }

    // 4d. Track active trailing construct (handles mid-block interruptions such
    // as `Intro\n- a\n\n- b` or `Intro\n> q1\n\n> q2` without splitting loose lists).
    if (blockLines.length === 0) {
      blockKind = classifyBlockStart(rawLine);
    } else if (blockKind !== "indented") {
      if (blockKind === "paragraph" || blockKind === "definition") {
        if (
          LIST_ITEM_START_RE.test(rawLine) &&
          !THEMATIC_BREAK_RE.test(rawLine)
        ) {
          blockKind = "list";
        } else if (BLOCKQUOTE_START_RE.test(rawLine)) {
          blockKind = "blockquote";
        } else if (blockKind === "definition") {
          blockKind = classifyBlockStart(rawLine);
        }
      } else if (blockKind === "list" || blockKind === "blockquote") {
        if (TOP_LEVEL_ATX_HEADING_RE.test(rawLine)) {
          blockKind = "paragraph";
        } else if (
          blockKind === "blockquote" &&
          LIST_ITEM_START_RE.test(rawLine) &&
          !THEMATIC_BREAK_RE.test(rawLine)
        ) {
          blockKind = "list";
        } else if (
          blockKind === "list" &&
          BLOCKQUOTE_START_RE.test(rawLine) &&
          !rawLine.startsWith("  ")
        ) {
          blockKind = "blockquote";
        }
      }
    }

    blockLines.push(rawLine);

    // 5. Detect opening fenced code block (allow up to 6 spaces inside list items)
    if (blockKind !== "indented") {
      const openPattern =
        blockKind === "list"
          ? /^ {0,6}(`{3,}|~{3,})(.*)$/
          : /^ {0,3}(`{3,}|~{3,})(.*)$/;
      const openMatch = rawLine.match(openPattern);
      if (openMatch) {
        const fence = openMatch[1];
        const info = openMatch[2];
        if (!(fence[0] === "`" && info.includes("`"))) {
          activeFenceChar = fence[0] as "`" | "~";
          activeFenceLen = fence.length;
          continue;
        }
      }
    }

    // 6. Track opening `$$` or `\[` display math blocks
    if (blockKind !== "indented") {
      const dollarCount = countUnescapedDisplayMathDelimiters(rawLine);
      if (dollarCount % 2 === 1) {
        inDollarMath = true;
      } else {
        inBackslashMath = scanBackslashDisplayMathLine(rawLine, false);
      }
    }
  }

  const tailLines =
    pendingBlankLines.length > 0
      ? [...blockLines, ...pendingBlankLines]
      : blockLines;
  const tail = tailLines.join("\n");

  return {
    completedBlocks,
    tail,
    linkDefinitions: collectedLinkDefs.join("\n"),
  };
}

/* --------------------------------------------------------------------------
 * Code-Safe LaTeX Preprocessor (Claude 3P `/*claude-3p:math*\/` Parity)
 * -------------------------------------------------------------------------- */

const MAX_INLINE_MATH_CHARS = 1024;
const MAX_DISPLAY_MATH_CHARS = 8192;

// Rejects non-math code/shell/markdown operators inside single-dollar spans
const INLINE_MATH_DISALLOWED =
  /[$`]|\\\(|\\[.+*?0-9]|[=!]~|&&|\|\||[@#"]|\/\/|\*\*|__|~~|\]\(|<\/?[A-Za-z][A-Za-z0-9-]*(?:\s[^<>]*)?\/?>/;

// Rejects dangling trailing operators like `$HOME/$PATH` -> `HOME/` or `$5.28-$0.17` -> `5.28-`
const INLINE_MATH_TRAILING_OP = /(?:(?<![_^])[-+*]|[=<>/^_({[,:;\\])$/;

// Rejects pure numeric / currency amounts (`5.28`, `0.17`, `1,000.50`)
const PURE_NUMBER_OR_CURRENCY = /^\d+(?:[.,]\d+)*%?$/;

// Rejects currency followed by prose (`5.28 and`, `100 per month`)
const CURRENCY_PROSE_PREFIX = /^\d+(?:[.,]\d+)*\s+(?![\\^_=<>{}+\-*/|±×÷·~])/;

// Rejects shell env identifiers (`PATH`, `HOME`, `NODE_ENV`) with no math markup
const SHELL_ENV_IDENT = /^[A-Z][A-Z0-9_]{2,}$/;

// Math syntax indicator (LaTeX commands or mathematical operators/delimiters)
const HAS_MATH_SYNTAX = /[\\^{}=<>|!+_()*/:,'~-]/;

/**
 * Validates whether a single-dollar `$...$` inner span should be rendered as
 * inline LaTeX math (mirroring Claude 3P.app's `/*claude-3p:math*\/` guard).
 * Allows CJK-adjacent formulas (`公差$\varepsilon_{wp}=3.0$`, `一条$G^2$分段曲线`)
 * while rejecting currency (`$5.28`, `$0.17`), shell variables (`$HOME`, `$PATH`),
 * and prose spans.
 */
function isValidSingleDollarInlineMath(
  inner: string,
  afterCloseChar: string | undefined,
): boolean {
  if (!inner || inner.length > MAX_INLINE_MATH_CHARS) return false;
  if (/^\s|\s$/.test(inner)) return false;
  if (inner.includes("\n") || inner.includes("\r")) return false;
  if (!/[A-Za-z0-9\\]/.test(inner)) return false;
  if (INLINE_MATH_DISALLOWED.test(inner)) return false;
  if (INLINE_MATH_TRAILING_OP.test(inner)) return false;
  if (PURE_NUMBER_OR_CURRENCY.test(inner)) return false;
  if (CURRENCY_PROSE_PREFIX.test(inner)) return false;
  if (SHELL_ENV_IDENT.test(inner)) return false;

  // Reject closing `$` immediately followed by ASCII digit or another `$`/opening code delim
  // (e.g. `$5.28-$0.17` or `$a$2`), while permitting CJK characters and punctuation.
  if (afterCloseChar !== undefined && /[0-9$({/=]/.test(afterCloseChar)) {
    return false;
  }

  // Multi-word spans without any LaTeX backslash or math operator are prose, not math
  if (/\s/.test(inner) && !HAS_MATH_SYNTAX.test(inner)) {
    return false;
  }

  // Plain ASCII words >= 4 letters without math syntax (e.g. `$hello$`) are not math
  if (/^[A-Za-z]{4,}$/.test(inner)) {
    return false;
  }

  return true;
}

function isValidBackslashMath(inner: string, maxLen: number): boolean {
  if (!inner || inner.length > maxLen) return false;
  const trimmed = inner.trim();
  if (!trimmed) return false;
  if (/[$`]|\\\(|\\[.+*?0-9]/.test(trimmed)) return false;
  return /[A-Za-z0-9\\]/.test(trimmed);
}

/**
 * Processes a contiguous non-code markdown segment:
 * - Converts `\[...\]` -> `\n$$\n...\n$$\n`
 * - Converts `\(...\)` -> `$...$`
 * - Preserves `$$...$$` display math untouched
 * - Guards single-dollar `$...$` spans and escapes non-math `$` as `\$`
 * - Skips inline backtick code spans verbatim
 */
function preprocessProseSegment(segment: string): string {
  if (!segment.includes("$") && !segment.includes("\\")) {
    return segment;
  }

  const out: string[] = [];
  const len = segment.length;
  let i = 0;

  while (i < len) {
    const ch = segment[i];

    // 1. Inline code span (`...`, ``...``, etc.) — preserve verbatim
    if (ch === "`") {
      let tickLen = 1;
      while (i + tickLen < len && segment[i + tickLen] === "`") tickLen++;
      let closeIdx = -1;
      let j = i + tickLen;
      while (j < len) {
        if (segment[j] === "`") {
          let run = 1;
          while (j + run < len && segment[j + run] === "`") run++;
          if (run === tickLen) {
            closeIdx = j + run;
            break;
          }
          j += run;
          continue;
        }
        j++;
      }
      if (closeIdx !== -1) {
        out.push(segment.slice(i, closeIdx));
        i = closeIdx;
        continue;
      }
      // Unclosed backtick run: emit verbatim
      out.push(segment.slice(i, i + tickLen));
      i += tickLen;
      continue;
    }

    // 2. Backslash escapes & `\[...\]` / `\(...\)`
    if (ch === "\\" && i + 1 < len) {
      const next = segment[i + 1];

      // Display math: \[ ... \]
      if (next === "[") {
        let j = i + 2;
        let closeIdx = -1;
        while (j < len - 1) {
          if (segment[j] === "\\") {
            if (segment[j + 1] === "]") {
              closeIdx = j;
              break;
            }
            j += 2;
            continue;
          }
          j++;
        }
        if (closeIdx !== -1) {
          const inner = segment.slice(i + 2, closeIdx);
          if (isValidBackslashMath(inner, MAX_DISPLAY_MATH_CHARS)) {
            const prevChar = out.length > 0 ? out[out.length - 1].slice(-1) : "";
            const nextChar = segment[closeIdx + 2];
            const lead = prevChar && prevChar !== "\n" ? "\n" : "";
            const trail = nextChar && nextChar !== "\n" ? "\n" : "";
            out.push(`${lead}$$\n${inner.trim()}\n$$${trail}`);
            i = closeIdx + 2;
            continue;
          }
        }
        out.push("\\[");
        i += 2;
        continue;
      }

      // Inline math: \( ... \)
      if (next === "(") {
        let j = i + 2;
        let closeIdx = -1;
        while (j < len - 1) {
          if (segment[j] === "\n") break;
          if (segment[j] === "\\") {
            if (segment[j + 1] === ")") {
              closeIdx = j;
              break;
            }
            j += 2;
            continue;
          }
          j++;
        }
        if (closeIdx !== -1) {
          const inner = segment.slice(i + 2, closeIdx);
          if (isValidBackslashMath(inner, MAX_INLINE_MATH_CHARS)) {
            out.push(`$${inner.trim()}$`);
            i = closeIdx + 2;
            continue;
          }
        }
        out.push("\\(");
        i += 2;
        continue;
      }

      // Any other escaped sequence (`\\`, `\$`, `\*`, etc.) — preserve verbatim
      out.push(segment.slice(i, i + 2));
      i += 2;
      continue;
    }

    // 3. Dollar delimiters: `$$...$$` display math or guarded `$...$` inline math
    if (ch === "$") {
      // Display math `$$...$$` — normalize single-line `$$expr$$` into multi-line `$$\nexpr\n$$`
      // so remark-math parses it as a true display math block (`.katex-display`, centered)
      // instead of left-aligned inline math.
      if (segment[i + 1] === "$") {
        let j = i + 2;
        let closeIdx = -1;
        while (j < len - 1) {
          if (segment[j] === "\\" && j + 1 < len) {
            j += 2;
            continue;
          }
          if (segment[j] === "$" && segment[j + 1] === "$") {
            closeIdx = j + 2;
            break;
          }
          j++;
        }
        if (closeIdx !== -1) {
          const inner = segment.slice(i + 2, closeIdx - 2);
          const trimmed = inner.trim();
          const alreadyMultiline =
            /^\r?\n/.test(inner) && /\r?\n[ \t]*$/.test(inner);
          if (!trimmed || alreadyMultiline) {
            out.push(segment.slice(i, closeIdx));
          } else {
            const lastNl = segment.lastIndexOf("\n", i - 1);
            const linePrefix = segment.slice(lastNl + 1, i);
            const isBlockquotePrefix = /^[ \t]*(?:>[ \t]*)+$/.test(linePrefix);
            const nextChar = segment[closeIdx];
            const trail = nextChar && nextChar !== "\n" ? "\n" : "";
            if (isBlockquotePrefix) {
              const indentedBody = trimmed
                .split("\n")
                .map((l) => `${linePrefix}${l}`)
                .join("\n");
              out.push(`$$\n${indentedBody}\n${linePrefix}$$${trail}`);
            } else {
              const prevChar =
                out.length > 0 ? out[out.length - 1].slice(-1) : "";
              const lead =
                prevChar && prevChar !== "\n" && linePrefix.trim().length > 0
                  ? "\n"
                  : "";
              out.push(`${lead}$$\n${trimmed}\n$$${trail}`);
            }
          }
          i = closeIdx;
          continue;
        }
        // Unclosed `$$`: emit verbatim
        out.push("$$");
        i += 2;
        continue;
      }

      // Single `$`: find next unescaped single `$` on the same line (skipping inline code & `$$`)
      let j = i + 1;
      let closeIdx = -1;
      let inCode = false;
      let codeTicks = 0;

      while (j < len) {
        const c = segment[j];
        if (c === "\n" || c === "\r") break;
        if (inCode) {
          if (c === "`") {
            let run = 1;
            while (j + run < len && segment[j + run] === "`") run++;
            if (run === codeTicks) {
              inCode = false;
              codeTicks = 0;
            }
            j += run;
            continue;
          }
          j++;
          continue;
        }
        if (c === "`") {
          let run = 1;
          while (j + run < len && segment[j + run] === "`") run++;
          inCode = true;
          codeTicks = run;
          j += run;
          continue;
        }
        if (c === "\\" && j + 1 < len) {
          j += 2;
          continue;
        }
        if (c === "$") {
          if (segment[j + 1] === "$") {
            // Display delimiter on same line terminates single-dollar search
            break;
          }
          closeIdx = j;
          break;
        }
        j++;
      }

      if (closeIdx !== -1) {
        const inner = segment.slice(i + 1, closeIdx);
        const afterClose = segment[closeIdx + 1];
        if (isValidSingleDollarInlineMath(inner, afterClose)) {
          out.push(segment.slice(i, closeIdx + 1));
          i = closeIdx + 1;
          continue;
        }
      }

      // Not a valid inline math span (e.g. `$5.28`, `$0.17`, `$PATH`) — escape `$` so remark-math ignores it
      out.push("\\$");
      i += 1;
      continue;
    }

    out.push(ch);
    i++;
  }

  return out.join("");
}

/**
 * Code-safe LaTeX math preprocessor matching Claude 3P.app (`inlineMath` patch):
 * - Skips fenced code blocks (except ` ```math ` / `~~~math` which become `$$...$$`),
 *   4-space/tab indented code blocks, and inline backtick spans
 * - Converts `\[...\]` -> `$$...$$` and `\(...\)` -> `$...$`
 * - Guards raw single-dollar `$...$` spans against currency (`$5.28`, `$0.17`, `$100`)
 *   and shell/code operators (`$PATH`, `$HOME`, `&&`, `=~`), while preserving CJK-adjacent math
 */
export function preprocessMathMarkdown(source: string): string {
  if (!source) return source;
  if (
    !source.includes("$") &&
    !source.includes("\\") &&
    !source.includes("```") &&
    !source.includes("~~~")
  ) {
    return source;
  }

  const lines = source.split("\n");
  const outChunks: string[] = [];
  let proseBuffer: string[] = [];

  const flushProse = () => {
    if (proseBuffer.length === 0) return;
    outChunks.push(preprocessProseSegment(proseBuffer.join("\n")));
    proseBuffer = [];
  };

  let activeFenceChar: "`" | "~" | null = null;
  let activeFenceLen = 0;
  let activeFenceIsMath = false;
  let fenceLines: string[] = [];
  let inDisplayDollarBlock = false;
  let inBackslashBlock = false;

  for (let idx = 0; idx < lines.length; idx++) {
    const rawLine = lines[idx];

    if (activeFenceChar) {
      const closeMatch = rawLine.match(/^ {0,3}(`{3,}|~{3,})[ \t]*$/);
      if (
        closeMatch &&
        closeMatch[1][0] === activeFenceChar &&
        closeMatch[1].length >= activeFenceLen
      ) {
        if (activeFenceIsMath) {
          const body = fenceLines.slice(1).join("\n").trim();
          outChunks.push(body ? `$$\n${body}\n$$` : "");
        } else {
          fenceLines.push(rawLine);
          outChunks.push(fenceLines.join("\n"));
        }
        activeFenceChar = null;
        activeFenceLen = 0;
        activeFenceIsMath = false;
        fenceLines = [];
      } else {
        fenceLines.push(rawLine);
      }
      continue;
    }

    // Track multiline `$$` and `\[` display blocks so indented lines inside them aren't treated as code
    const prevLineBlank = idx === 0 || lines[idx - 1].trim() === "";
    if (
      !inDisplayDollarBlock &&
      !inBackslashBlock &&
      isIndentedCodeLine(rawLine) &&
      (prevLineBlank || (proseBuffer.length === 0 && outChunks.length > 0))
    ) {
      flushProse();
      outChunks.push(rawLine);
      continue;
    }

    // Check opening fenced code block (``` or ~~~)
    if (!inDisplayDollarBlock && !inBackslashBlock) {
      const openMatch = rawLine.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
      if (openMatch) {
        const fence = openMatch[1];
        const info = openMatch[2];
        if (!(fence[0] === "`" && info.includes("`"))) {
          flushProse();
          activeFenceChar = fence[0] as "`" | "~";
          activeFenceLen = fence.length;
          activeFenceIsMath = /^[ \t]*math[ \t]*$/i.test(info);
          fenceLines = [rawLine];
          continue;
        }
      }
    }

    proseBuffer.push(rawLine);

    const dollarPairCount = countUnescapedDisplayMathDelimiters(rawLine);
    if (dollarPairCount % 2 === 1) {
      inDisplayDollarBlock = !inDisplayDollarBlock;
    }
    if (!inDisplayDollarBlock) {
      inBackslashBlock = scanBackslashDisplayMathLine(rawLine, inBackslashBlock);
    }
  }

  if (activeFenceChar) {
    if (activeFenceIsMath) {
      const body = fenceLines.slice(1).join("\n").trim();
      outChunks.push(body ? `$$\n${body}\n$$` : fenceLines.join("\n"));
    } else {
      outChunks.push(fenceLines.join("\n"));
    }
  }

  flushProse();
  return outChunks.join("\n");
}

const LANGUAGE_ALIASES: Record<string, string> = {
  ts: "typescript",
  tsx: "typescript",
  js: "javascript",
  jsx: "javascript",
  mjs: "javascript",
  cjs: "javascript",
  sh: "bash",
  zsh: "bash",
  shell: "bash",
  py: "python",
  rb: "ruby",
  rs: "rust",
  yml: "yaml",
  md: "markdown",
  jsonc: "json",
  cs: "csharp",
  "c++": "cpp",
  dockerfile: "dockerfile",
};

const DISPLAY_LABELS: Record<string, string> = {
  ts: "TypeScript",
  tsx: "TSX",
  typescript: "TypeScript",
  js: "JavaScript",
  jsx: "JSX",
  javascript: "JavaScript",
  bash: "Bash",
  sh: "Shell",
  zsh: "Zsh",
  shell: "Shell",
  python: "Python",
  py: "Python",
  rust: "Rust",
  rs: "Rust",
  go: "Go",
  json: "JSON",
  yaml: "YAML",
  yml: "YAML",
  css: "CSS",
  html: "HTML",
  xml: "XML",
  sql: "SQL",
  diff: "Diff",
  markdown: "Markdown",
  md: "Markdown",
  cpp: "C++",
  c: "C",
  java: "Java",
  swift: "Swift",
  kotlin: "Kotlin",
  toml: "TOML",
  text: "Text",
  plaintext: "Plain text",
};

export function extractLanguageFromClassName(className?: string): string {
  if (!className) return "";
  const match = className.match(/language-([^\s]+)/i);
  return match ? match[1].toLowerCase() : "";
}

export function resolveHighlightLanguage(rawLang: string): string {
  if (!rawLang) return "";
  return LANGUAGE_ALIASES[rawLang] ?? rawLang;
}

export function formatLanguageLabel(rawLang: string): string {
  if (!rawLang) return "Code";
  return DISPLAY_LABELS[rawLang] ?? rawLang;
}

/* --------------------------------------------------------------------------
 * Clickable File Reference Parser (file:// URIs & workspace file paths)
 * -------------------------------------------------------------------------- */

export interface ParsedFileReference {
  path: string;
  line?: number;
}

const KNOWN_FILE_EXTENSIONS = new Set([
  "md",
  "mdx",
  "markdown",
  "mdown",
  "mkd",
  "ts",
  "tsx",
  "mts",
  "cts",
  "js",
  "jsx",
  "mjs",
  "cjs",
  "json",
  "jsonc",
  "json5",
  "css",
  "scss",
  "sass",
  "less",
  "html",
  "htm",
  "xml",
  "svg",
  "png",
  "jpg",
  "jpeg",
  "gif",
  "webp",
  "avif",
  "ico",
  "bmp",
  "rs",
  "lua",
  "py",
  "pyi",
  "go",
  "c",
  "h",
  "cc",
  "cpp",
  "cxx",
  "hpp",
  "hh",
  "hxx",
  "java",
  "kt",
  "kts",
  "swift",
  "rb",
  "php",
  "cs",
  "r",
  "sh",
  "bash",
  "zsh",
  "fish",
  "yml",
  "yaml",
  "toml",
  "ini",
  "cfg",
  "conf",
  "env",
  "sql",
  "txt",
  "log",
  "csv",
  "lock",
  "diff",
  "patch",
  "graphql",
  "gql",
  "proto",
  "vue",
  "svelte",
  "astro",
  "prisma",
  "tf",
  "plist",
  "cmake",
  "mk",
]);

const KNOWN_EXTENSIONLESS_FILES = new Set([
  "makefile",
  "gnumakefile",
  "dockerfile",
  "justfile",
  "license",
  "readme",
  "changelog",
]);

const DISALLOWED_PATH_CHARS = /[*?<>|"'`()[\]{};&$]/;

/**
 * Parses a markdown link href or inline code token into a clickable file
 * reference (`{ path, line }`), or returns `null` when it is not a file path.
 *
 * - Supports `file:///abs/path/foo.ts#L42` and `#L42-L50`
 * - Supports workspace-relative or absolute paths with a recognized file
 *   extension (`mare-gui/README.md`, `./src/app.ts:18`, `/Users/.../file.tsx:100`)
 * - Rejects bare directories (`mare/`), web URLs (`https://...`), shell
 *   commands (`npx @deepseek-ai/dsh web`), and dotted code identifiers (`events.subscribe`)
 * - When `requirePathOrLine` is true (for inline `` `code` `` spans), requires
 *   either a `/` path separator or an explicit `:line` / `#L` suffix.
 */
export function parseFileReference(
  raw: string,
  opts?: { requirePathOrLine?: boolean },
): ParsedFileReference | null {
  const trimmed = raw.trim();
  if (!trimmed || /\s/.test(trimmed) || trimmed.startsWith("-")) {
    return null;
  }

  // 1. Explicit `file://` URI
  if (/^file:\/\//i.test(trimmed)) {
    let rest = trimmed.slice(7);
    if (rest.toLowerCase().startsWith("localhost/")) {
      rest = rest.slice("localhost".length);
    }

    let line: number | undefined;
    const hashMatch = rest.match(/#L(\d+)(?:-L?\d+)?$/i);
    if (hashMatch) {
      line = Number.parseInt(hashMatch[1], 10);
      rest = rest.slice(0, hashMatch.index);
    } else {
      const colonMatch = rest.match(/:(\d+)(?::\d+)?$/);
      if (colonMatch) {
        line = Number.parseInt(colonMatch[1], 10);
        rest = rest.slice(0, colonMatch.index);
      }
    }

    let decoded = rest;
    try {
      decoded = decodeURIComponent(rest);
    } catch {
      // Keep raw path if percent-encoding is malformed
    }
    if (!decoded || decoded.endsWith("/") || decoded.endsWith("\\")) {
      return null;
    }
    return line !== undefined && Number.isFinite(line) && line > 0
      ? { path: decoded, line }
      : { path: decoded };
  }

  // 2. Reject non-file URL schemes (http://, https://, mailto:, data:, etc.)
  if (trimmed.includes("://") || /^(?:mailto|tel|data|javascript|blob):/i.test(trimmed)) {
    return null;
  }

  // 3. Extract optional `#L12(-L20)` or `:12(:3)` line suffix
  let cleanPath = trimmed;
  let line: number | undefined;

  const hashMatch = cleanPath.match(/#L(\d+)(?:-L?\d+)?$/i);
  if (hashMatch) {
    line = Number.parseInt(hashMatch[1], 10);
    cleanPath = cleanPath.slice(0, hashMatch.index);
  } else {
    // Allow non-line `#heading` anchor fragments on explicit markdown links (e.g. `./guide.md#setup`)
    if (!opts?.requirePathOrLine) {
      const fragmentIdx = cleanPath.indexOf("#");
      if (fragmentIdx > 0) {
        cleanPath = cleanPath.slice(0, fragmentIdx);
      }
    }
    const colonMatch = cleanPath.match(/:(\d+)(?::\d+)?$/);
    if (colonMatch) {
      line = Number.parseInt(colonMatch[1], 10);
      cleanPath = cleanPath.slice(0, colonMatch.index);
    }
  }

  if (!cleanPath || cleanPath.endsWith("/") || cleanPath.endsWith("\\")) {
    return null;
  }
  if (DISALLOWED_PATH_CHARS.test(cleanPath)) {
    return null;
  }
  // Reject remaining colons (except Windows drive letter like `C:/...`)
  if (cleanPath.includes(":") && !/^[A-Za-z]:[/\\]/.test(cleanPath)) {
    return null;
  }

  const normalized = cleanPath.replace(/\\/g, "/");
  const hasSlash = normalized.includes("/");
  if (opts?.requirePathOrLine && !hasSlash && line === undefined) {
    return null;
  }

  const base = normalized.split("/").pop() ?? "";
  if (!base || base === "." || base === "..") {
    return null;
  }

  const lowerBase = base.toLowerCase();
  const dotIdx = lowerBase.lastIndexOf(".");
  if (dotIdx > 0 && dotIdx < lowerBase.length - 1) {
    const ext = lowerBase.slice(dotIdx + 1);
    if (!KNOWN_FILE_EXTENSIONS.has(ext)) {
      return null;
    }
  } else if (dotIdx === 0) {
    // Dotfiles like `.env`, `.gitignore` only when path-qualified
    if (!hasSlash || !/^\.[a-z0-9][a-z0-9._-]*$/i.test(lowerBase)) {
      return null;
    }
  } else {
    // Extensionless filenames only when recognized AND path-qualified or line-qualified
    if (!KNOWN_EXTENSIONLESS_FILES.has(lowerBase) || (!hasSlash && line === undefined)) {
      return null;
    }
  }

  return line !== undefined && Number.isFinite(line) && line > 0
    ? { path: cleanPath, line }
    : { path: cleanPath };
}

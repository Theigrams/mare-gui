export interface SnippetPart {
  text: string;
  match: boolean;
}

export interface HighlightedSnippet {
  text: string;
  parts: SnippetPart[];
}

/**
 * Strips raw Markdown syntax (fenced code markers, inline backticks, headings,
 * emphasis markers, links/images, blockquotes, list bullets, and HTML tags)
 * and collapses whitespace into a clean single-line preview string.
 */
export function stripMarkdownForSnippet(raw: string): string {
  if (!raw) return "";
  return (
    raw
      // Remove fenced code block opening/closing delimiters (```lang or ~~~lang) while keeping inner code
      .replace(/^[ \t]*(?:```+|~~~+)[^\n]*$/gm, " ")
      // Images: ![alt](url) -> alt
      .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
      // Links: [label](url) -> label
      .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
      // Reference links: [label][ref] -> label
      .replace(/\[([^\]]+)\]\[[^\]]*\]/g, "$1")
      // Headings at line start: ### Heading -> Heading
      .replace(/^[ \t]*#{1,6}[ \t]+/gm, "")
      // Blockquotes at line start: > quote -> quote
      .replace(/^[ \t]*(?:>[ \t]?)+/gm, "")
      // Unordered/ordered list prefixes at line start
      .replace(/^[ \t]*(?:[-*+]|\d+\.)[ \t]+/gm, "")
      // Horizontal rules
      .replace(/^[ \t]*(?:[-*_][ \t]*){3,}$/gm, " ")
      // Inline code backticks
      .replace(/`+([^`]*)`+/g, "$1")
      // Bold / italic / strikethrough markers
      .replace(/(\*\*|__|~~)(.*?)\1/g, "$2")
      .replace(/(^|[\s([{"'])\*([^*\n]+)\*(?=$|[\s)\]}"'.,;:!?])/g, "$1$2")
      .replace(/(^|[\s([{"'])_([^_\n]+)_(?=$|[\s)\]}"'.,;:!?])/g, "$1$2")
      // Remaining stray backticks or simple HTML tags
      .replace(/`+/g, "")
      .replace(/<\/?[a-zA-Z][^>]*>/g, " ")
      // Collapse whitespace
      .replace(/\s+/g, " ")
      .trim()
  );
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Strips Markdown from a search hit snippet, windows it centered around the
 * first occurrence of `query` (adding `…` ellipsis where trimmed), and splits
 * the window into highlighted and plain segments.
 */
export function buildHighlightedSnippet(
  raw: string,
  query: string,
  maxLength: number = 120,
): HighlightedSnippet {
  const clean = stripMarkdownForSnippet(raw);
  if (!clean) {
    return { text: "", parts: [] };
  }

  const trimmedQuery = query.trim();
  if (!trimmedQuery) {
    const clipped =
      clean.length > maxLength
        ? `${clean.slice(0, Math.max(1, maxLength - 1)).trimEnd()}…`
        : clean;
    return { text: clipped, parts: [{ text: clipped, match: false }] };
  }

  const lowerClean = clean.toLowerCase();
  const lowerQuery = trimmedQuery.toLowerCase();

  // Prefer contiguous query match; otherwise fall back to individual query tokens
  let firstMatchIdx = lowerClean.indexOf(lowerQuery);
  let matchTerms: string[] = [trimmedQuery];

  if (firstMatchIdx === -1) {
    const tokens = trimmedQuery
      .split(/\s+/)
      .map((t) => t.trim())
      .filter((t) => t.length > 0);
    let earliest = -1;
    for (const token of tokens) {
      const idx = lowerClean.indexOf(token.toLowerCase());
      if (idx !== -1 && (earliest === -1 || idx < earliest)) {
        earliest = idx;
      }
    }
    firstMatchIdx = earliest;
    if (tokens.length > 0) {
      matchTerms = tokens;
    }
  }

  // Center window around first match
  let windowed = clean;
  if (clean.length > maxLength) {
    const budget = Math.max(16, maxLength);
    let start = 0;
    let end = budget;

    if (firstMatchIdx !== -1) {
      const matchLen = Math.min(trimmedQuery.length, Math.floor(budget / 2));
      const idealStart = firstMatchIdx - Math.floor((budget - matchLen) / 2);
      start = Math.max(0, Math.min(idealStart, clean.length - budget));
      end = Math.min(clean.length, start + budget);
    }

    // Snap boundaries gently to whitespace when nearby
    if (start > 0) {
      const spaceAfter = clean.indexOf(" ", start);
      if (
        spaceAfter !== -1 &&
        spaceAfter - start <= 12 &&
        (firstMatchIdx === -1 || spaceAfter < firstMatchIdx)
      ) {
        start = spaceAfter + 1;
      }
    }
    if (end < clean.length) {
      const spaceBefore = clean.lastIndexOf(" ", end);
      if (
        spaceBefore !== -1 &&
        end - spaceBefore <= 12 &&
        (firstMatchIdx === -1 || spaceBefore > firstMatchIdx)
      ) {
        end = spaceBefore;
      }
    }

    const prefix = start > 0 ? "…" : "";
    const suffix = end < clean.length ? "…" : "";
    windowed = `${prefix}${clean.slice(start, end).trim()}${suffix}`;
  }

  // Highlight all occurrences of matched terms (longest first)
  const uniqueTerms = Array.from(
    new Set(matchTerms.map((t) => t.toLowerCase()).filter(Boolean)),
  ).sort((a, b) => b.length - a.length);

  if (uniqueTerms.length === 0) {
    return { text: windowed, parts: [{ text: windowed, match: false }] };
  }

  const regex = new RegExp(
    `(${uniqueTerms.map(escapeRegExp).join("|")})`,
    "gi",
  );
  const parts: SnippetPart[] = [];
  let lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = regex.exec(windowed)) !== null) {
    if (m.index > lastIndex) {
      parts.push({ text: windowed.slice(lastIndex, m.index), match: false });
    }
    if (m[0]) {
      parts.push({ text: m[0], match: true });
    }
    lastIndex = regex.lastIndex;
  }
  if (lastIndex < windowed.length) {
    parts.push({ text: windowed.slice(lastIndex), match: false });
  }

  return {
    text: windowed,
    parts: parts.length > 0 ? parts : [{ text: windowed, match: false }],
  };
}

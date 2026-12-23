/**
 * Lightweight SGR ANSI escape sequence parser for TerminalView.
 *
 * Supports:
 * - SGR 0 (reset), 1 (bold), 2 (dim), 3 (italic), 4 (underline), 7 (inverse), 9 (strikethrough)
 * - Attribute resets (22, 23, 24, 27, 29)
 * - 16 standard & bright foreground (30-37, 90-97) and background (40-47, 100-107) colors
 * - Default foreground (39) and background (49)
 * - 256-color (38;5;n / 48;5;n) and 24-bit TrueColor (38;2;r;g;b / 48;2;r;g;b)
 * - Clean stripping of non-SGR CSI, OSC, and charset escape sequences
 */

export interface AnsiStyle {
  fg?: string;
  bg?: string;
  bold?: boolean;
  dim?: boolean;
  italic?: boolean;
  underline?: boolean;
  inverse?: boolean;
  strikethrough?: boolean;
}

export interface AnsiSpan {
  text: string;
  style: AnsiStyle;
}

// Theme-adaptive 16-color palette backed by CDS tokens where possible
const ANSI_16_COLORS: readonly string[] = [
  "var(--cds-text-primary, #1f1e1d)", // 0: black
  "var(--cds-text-danger, #c62828)", // 1: red
  "var(--cds-text-git-added, #1e7e34)", // 2: green
  "var(--cds-text-warning, #a66c00)", // 3: yellow
  "var(--cds-text-accent, #1e66b4)", // 4: blue
  "var(--cds-text-pro, #8b47b3)", // 5: magenta
  "#0d8a8a", // 6: cyan
  "var(--cds-text-secondary, #52514e)", // 7: white
  "var(--cds-text-muted, #73726c)", // 8: bright black (gray)
  "var(--cds-red-400, #e34948)", // 9: bright red
  "#2ea043", // 10: bright green
  "#c99018", // 11: bright yellow
  "var(--cds-blue-300, #5b9cf2)", // 12: bright blue
  "#b875e8", // 13: bright magenta
  "#2bb5b5", // 14: bright cyan
  "var(--cds-text-primary, #f0efec)", // 15: bright white
];

function ansi256ToColor(code: number): string | undefined {
  if (!Number.isInteger(code) || code < 0 || code > 255) return undefined;
  if (code < 16) return ANSI_16_COLORS[code];
  if (code < 232) {
    const idx = code - 16;
    const r = Math.floor(idx / 36);
    const g = Math.floor((idx % 36) / 6);
    const b = idx % 6;
    const toByte = (v: number) => (v === 0 ? 0 : 55 + v * 40);
    return `rgb(${toByte(r)}, ${toByte(g)}, ${toByte(b)})`;
  }
  const gray = 8 + (code - 232) * 10;
  return `rgb(${gray}, ${gray}, ${gray})`;
}

function applySgrParams(prev: AnsiStyle, rawParams: string): AnsiStyle {
  const next: AnsiStyle = { ...prev };
  const parts = rawParams.length === 0 ? [0] : rawParams.split(";").map((s) => {
    const n = Number.parseInt(s, 10);
    return Number.isNaN(n) ? 0 : n;
  });

  let i = 0;
  while (i < parts.length) {
    const code = parts[i]!;
    if (code === 0) {
      delete next.fg;
      delete next.bg;
      delete next.bold;
      delete next.dim;
      delete next.italic;
      delete next.underline;
      delete next.inverse;
      delete next.strikethrough;
    } else if (code === 1) {
      next.bold = true;
    } else if (code === 2) {
      next.dim = true;
    } else if (code === 3) {
      next.italic = true;
    } else if (code === 4) {
      next.underline = true;
    } else if (code === 7) {
      next.inverse = true;
    } else if (code === 9) {
      next.strikethrough = true;
    } else if (code === 22) {
      delete next.bold;
      delete next.dim;
    } else if (code === 23) {
      delete next.italic;
    } else if (code === 24) {
      delete next.underline;
    } else if (code === 27) {
      delete next.inverse;
    } else if (code === 29) {
      delete next.strikethrough;
    } else if (code >= 30 && code <= 37) {
      next.fg = ANSI_16_COLORS[code - 30];
    } else if (code === 39) {
      delete next.fg;
    } else if (code >= 40 && code <= 47) {
      next.bg = ANSI_16_COLORS[code - 40];
    } else if (code === 49) {
      delete next.bg;
    } else if (code >= 90 && code <= 97) {
      next.fg = ANSI_16_COLORS[8 + (code - 90)];
    } else if (code >= 100 && code <= 107) {
      next.bg = ANSI_16_COLORS[8 + (code - 100)];
    } else if ((code === 38 || code === 48) && i + 1 < parts.length) {
      const mode = parts[i + 1];
      const isFg = code === 38;
      if (mode === 5 && i + 2 < parts.length) {
        const col = ansi256ToColor(parts[i + 2]!);
        if (col) {
          if (isFg) next.fg = col;
          else next.bg = col;
        }
        i += 2;
      } else if (mode === 2 && i + 4 < parts.length) {
        const r = Math.max(0, Math.min(255, parts[i + 2]!));
        const g = Math.max(0, Math.min(255, parts[i + 3]!));
        const b = Math.max(0, Math.min(255, parts[i + 4]!));
        const col = `rgb(${r}, ${g}, ${b})`;
        if (isFg) next.fg = col;
        else next.bg = col;
        i += 4;
      }
    }
    i += 1;
  }

  return next;
}

// Matches:
// 1. SGR CSI: \x1b[ <params> m
// 2. Non-SGR CSI: \x1b[ <private/params> <final byte>
// 3. OSC sequences: \x1b] ... (\x07 | \x1b\\)
// 4. Charset / 2-byte ESC sequences: \x1b (B, \x1b =, etc.
const ANSI_TOKEN_RE =
  // eslint-disable-next-line no-control-regex
  /\x1b\[([0-9;]*)m|\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[()][A-Za-z0-9]|\x1b[@-Z\\-_]/g;

/**
 * Normalizes carriage returns and parses ANSI SGR escape codes into styled spans.
 * Pass `initialStyle` to preserve color state across streamed chunks.
 */
export function parseAnsi(
  input: string,
  initialStyle: AnsiStyle = {},
): { spans: AnsiSpan[]; endStyle: AnsiStyle } {
  const normalized = input.replace(/\r\n/g, "\n").replace(/\r/g, "");
  const spans: AnsiSpan[] = [];
  let currentStyle: AnsiStyle = { ...initialStyle };
  let lastIndex = 0;

  ANSI_TOKEN_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = ANSI_TOKEN_RE.exec(normalized)) !== null) {
    if (match.index > lastIndex) {
      const text = normalized.slice(lastIndex, match.index);
      if (text) {
        spans.push({ text, style: { ...currentStyle } });
      }
    }
    if (match[1] !== undefined) {
      currentStyle = applySgrParams(currentStyle, match[1]);
    }
    lastIndex = ANSI_TOKEN_RE.lastIndex;
  }

  if (lastIndex < normalized.length) {
    const tail = normalized.slice(lastIndex);
    if (tail) {
      spans.push({ text: tail, style: { ...currentStyle } });
    }
  }

  return { spans, endStyle: currentStyle };
}

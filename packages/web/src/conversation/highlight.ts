import { resolveHighlightLanguage } from "./markdownUtils.js";

export type HljsApi = typeof import("highlight.js/lib/common").default;

let cachedHljs: HljsApi | null = null;
let hljsLoadPromise: Promise<HljsApi | null> | null = null;

export function getCachedHljs(): HljsApi | null {
  return cachedHljs;
}

export function loadHljs(): Promise<HljsApi | null> {
  if (cachedHljs) return Promise.resolve(cachedHljs);
  if (!hljsLoadPromise) {
    hljsLoadPromise = Promise.all([
      import("highlight.js/lib/common"),
      import("highlight.js/lib/languages/dockerfile").catch(() => null),
    ])
      .then(([commonMod, dockerfileMod]) => {
        const api = commonMod.default;
        if (dockerfileMod?.default && !api.getLanguage("dockerfile")) {
          api.registerLanguage("dockerfile", dockerfileMod.default);
        }
        cachedHljs = api;
        return cachedHljs;
      })
      .catch(() => {
        hljsLoadPromise = null;
        return null;
      });
  }
  return hljsLoadPromise;
}

const EXT_TO_LANG: Record<string, string> = {
  ts: "typescript",
  tsx: "typescript",
  mts: "typescript",
  cts: "typescript",
  js: "javascript",
  jsx: "javascript",
  mjs: "javascript",
  cjs: "javascript",
  json: "json",
  jsonc: "json",
  json5: "json",
  jsonl: "json",
  ndjson: "json",
  c: "c",
  h: "c",
  cc: "cpp",
  cpp: "cpp",
  cxx: "cpp",
  hpp: "cpp",
  hh: "cpp",
  hxx: "cpp",
  m: "objectivec",
  mm: "objectivec",
  rs: "rust",
  py: "python",
  pyi: "python",
  go: "go",
  lua: "lua",
  sh: "bash",
  bash: "bash",
  zsh: "bash",
  fish: "bash",
  ksh: "bash",
  env: "bash",
  md: "markdown",
  mdx: "markdown",
  markdown: "markdown",
  mdown: "markdown",
  mkd: "markdown",
  mkdn: "markdown",
  yml: "yaml",
  yaml: "yaml",
  toml: "ini",
  ini: "ini",
  cfg: "ini",
  conf: "ini",
  properties: "ini",
  css: "css",
  scss: "scss",
  less: "less",
  html: "xml",
  htm: "xml",
  xml: "xml",
  svg: "xml",
  plist: "xml",
  vue: "xml",
  svelte: "xml",
  astro: "xml",
  sql: "sql",
  java: "java",
  kt: "kotlin",
  kts: "kotlin",
  swift: "swift",
  rb: "ruby",
  pl: "perl",
  pm: "perl",
  php: "php",
  cs: "csharp",
  r: "r",
  diff: "diff",
  patch: "diff",
  makefile: "makefile",
  mk: "makefile",
  dockerfile: "dockerfile",
  graphql: "graphql",
  gql: "graphql",
};

const BASENAME_TO_LANG: Record<string, string> = {
  dockerfile: "dockerfile",
  makefile: "makefile",
  gnumakefile: "makefile",
  justfile: "makefile",
  "cmakelists.txt": "makefile",
  ".bashrc": "bash",
  ".zshrc": "bash",
  ".profile": "bash",
  ".bash_profile": "bash",
  ".zprofile": "bash",
  ".env": "bash",
  ".gitignore": "ini",
  ".editorconfig": "ini",
  ".npmrc": "ini",
  "cargo.toml": "ini",
  "cargo.lock": "ini",
  "package.json": "json",
  "tsconfig.json": "json",
};

/**
 * Infers a highlight.js language identifier from a file path or basename.
 */
export function inferLanguageFromPath(filePath?: string): string {
  if (!filePath) return "";
  const normalized = filePath.replace(/\\/g, "/");
  const base = (normalized.split("/").pop() ?? "").toLowerCase();
  if (!base) return "";
  if (BASENAME_TO_LANG[base]) return BASENAME_TO_LANG[base];
  if (base.startsWith("dockerfile.")) return "dockerfile";
  if (base.startsWith("makefile.")) return "makefile";
  if (base.startsWith(".env.")) return "bash";
  const dotIdx = base.lastIndexOf(".");
  if (dotIdx > 0 && dotIdx < base.length - 1) {
    const ext = base.slice(dotIdx + 1);
    if (EXT_TO_LANG[ext]) return EXT_TO_LANG[ext];
  }
  return "";
}

export const MAX_TOOL_HIGHLIGHT_CHARS = 32_000;

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

const BASH_KEYWORDS = new Set([
  "if",
  "then",
  "else",
  "elif",
  "fi",
  "for",
  "in",
  "do",
  "done",
  "while",
  "until",
  "case",
  "esac",
  "select",
  "function",
  "export",
  "local",
  "readonly",
  "declare",
  "typeset",
  "unset",
  "return",
  "exit",
  "break",
  "continue",
]);

const BASH_PREFIX_COMMANDS = new Set([
  "sudo",
  "env",
  "command",
  "builtin",
  "nohup",
  "time",
  "exec",
  "xargs",
]);

/**
 * Synchronous, Claude 3P-aligned Bash/Shell command syntax highlighter.
 * Highlights command names (including `/usr/bin/...` paths and external binaries
 * like `find`, `ls`, `du`, `grep`, `git`), single/double-quoted strings,
 * `$VAR`/`${VAR}` expansions, shell keywords, pipes/redirects, standalone numbers,
 * and comments without `highlight.js`'s mis-parsing of flags like `-type`.
 */
export function highlightBashCommandHtml(command: string): string {
  if (!command) return "";
  if (command.length > MAX_TOOL_HIGHLIGHT_CHARS) {
    return escapeHtml(command);
  }

  let out = "";
  let i = 0;
  const len = command.length;
  let expectCommand = true;

  const span = (cls: string, raw: string) =>
    `<span class="${cls}">${escapeHtml(raw)}</span>`;

  while (i < len) {
    const ch = command[i]!;

    // Whitespace
    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") {
      if (ch === "\n") {
        expectCommand = true;
      }
      out += ch;
      i++;
      continue;
    }

    // Comment (`# ...` to end of line)
    if (ch === "#") {
      let end = command.indexOf("\n", i);
      if (end === -1) end = len;
      out += span("hljs-comment", command.slice(i, end));
      i = end;
      continue;
    }

    // Single-quoted string
    if (ch === "'") {
      let j = i + 1;
      while (j < len && command[j] !== "'") j++;
      if (j < len) j++;
      out += span("hljs-string", command.slice(i, j));
      expectCommand = false;
      i = j;
      continue;
    }

    // Double-quoted string (handles `\"` escapes)
    if (ch === '"') {
      let j = i + 1;
      while (j < len) {
        if (command[j] === "\\" && j + 1 < len) {
          j += 2;
          continue;
        }
        if (command[j] === '"') {
          j++;
          break;
        }
        j++;
      }
      out += span("hljs-string", command.slice(i, j));
      expectCommand = false;
      i = j;
      continue;
    }

    // Control operators: &&, ||, |, ;, (, ), {, }
    if (
      (ch === "&" && command[i + 1] === "&") ||
      (ch === "|" && command[i + 1] === "|")
    ) {
      out += span("hljs-operator", command.slice(i, i + 2));
      expectCommand = true;
      i += 2;
      continue;
    }
    if (ch === "|" || ch === ";" || ch === "(" || ch === ")" || ch === "{" || ch === "}") {
      out += span("hljs-operator", ch);
      if (ch === "|" || ch === ";" || ch === "(" || ch === "{") {
        expectCommand = true;
      }
      i++;
      continue;
    }

    // Redirections: 2>&1, 2>/dev/null, >>, >, <, &>
    const redirMatch = command
      .slice(i)
      .match(/^(?:\d*&?>[>&]?|\d*<)(?:&\d+)?/);
    if (redirMatch) {
      out += span("hljs-punctuation", redirMatch[0]);
      i += redirMatch[0].length;
      continue;
    }

    // Shell variable `$VAR`, `${VAR}`, `$?`, `$1`
    if (ch === "$") {
      if (command[i + 1] === "{") {
        let j = i + 2;
        while (j < len && command[j] !== "}") j++;
        if (j < len) j++;
        out += span("hljs-variable", command.slice(i, j));
        expectCommand = false;
        i = j;
        continue;
      }
      if (command[i + 1] === "(") {
        out += span("hljs-operator", "$(");
        expectCommand = true;
        i += 2;
        continue;
      }
      const varMatch = command.slice(i).match(/^\$(?:[A-Za-z_][A-Za-z0-9_]*|[0-9@#?$!*-])/);
      if (varMatch) {
        out += span("hljs-variable", varMatch[0]);
        expectCommand = false;
        i += varMatch[0].length;
        continue;
      }
    }

    // Word token (up to whitespace or shell metachar)
    let j = i;
    while (j < len) {
      const c = command[j]!;
      if (
        c === " " ||
        c === "\t" ||
        c === "\r" ||
        c === "\n" ||
        c === "|" ||
        c === ";" ||
        c === "&" ||
        c === "(" ||
        c === ")" ||
        c === "{" ||
        c === "}" ||
        c === ">" ||
        c === "<" ||
        c === "'" ||
        c === '"'
      ) {
        break;
      }
      if (c === "\\" && j + 1 < len) {
        j += 2;
        continue;
      }
      j++;
    }

    const word = command.slice(i, j);
    if (!word) {
      out += escapeHtml(ch);
      i++;
      continue;
    }

    // Environment assignment prefix: `FOO=bar`
    const assignIdx = word.indexOf("=");
    if (
      expectCommand &&
      assignIdx > 0 &&
      /^[A-Za-z_][A-Za-z0-9_]*$/.test(word.slice(0, assignIdx))
    ) {
      out +=
        span("hljs-variable", word.slice(0, assignIdx)) +
        span("hljs-punctuation", "=") +
        escapeHtml(word.slice(assignIdx + 1));
      i = j;
      continue;
    }

    if (BASH_KEYWORDS.has(word)) {
      out += span("hljs-keyword", word);
      expectCommand =
        word === "then" ||
        word === "do" ||
        word === "else" ||
        word === "elif" ||
        word === "if" ||
        word === "while" ||
        word === "until";
    } else if (expectCommand) {
      out += span("hljs-built_in", word);
      expectCommand = BASH_PREFIX_COMMANDS.has(word);
    } else if (/^\d+$/.test(word)) {
      out += span("hljs-number", word);
    } else {
      out += escapeHtml(word);
    }

    i = j;
  }

  return out;
}

/**
 * Highlights a code string into HTML using highlight.js when the language is
 * registered (or falls back safely to null).
 */
export function highlightCodeHtml(
  hljsApi: HljsApi | null,
  code: string,
  language: string,
  maxChars = MAX_TOOL_HIGHLIGHT_CHARS,
): string | null {
  if (!hljsApi || !code || code.length > maxChars) {
    return null;
  }
  const resolved = resolveHighlightLanguage(language);
  try {
    if (resolved && hljsApi.getLanguage(resolved)) {
      return hljsApi.highlight(code, {
        language: resolved,
        ignoreIllegals: true,
      }).value;
    }
  } catch {
    // Gracefully fall back to plain text on highlighter errors
  }
  return null;
}

/**
 * Splits highlight.js HTML across newlines while balancing open `<span>` tags
 * across line boundaries so multiline comments/strings remain validly highlighted
 * when rendered row-by-row with line numbers.
 */
export function splitHighlightedHtmlByLine(html: string): string[] {
  const rawLines = html.split("\n");
  const openTags: string[] = [];
  const result: string[] = [];
  const tagRegex = /<(\/?)span\b([^>]*)>/gi;

  for (const rawLine of rawLines) {
    const prefix = openTags.join("");
    tagRegex.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = tagRegex.exec(rawLine)) !== null) {
      if (match[1] === "/") {
        openTags.pop();
      } else {
        openTags.push(match[0]);
      }
    }
    const suffix = "</span>".repeat(openTags.length);
    result.push(`${prefix}${rawLine}${suffix}`);
  }

  return result;
}

export interface ParsedReadContent {
  lines: Array<{ lineNumber: number; text: string }>;
  startLine: number;
  endLine: number;
  rawCode: string;
}

/**
 * Parses `read` tool output into clean numbered source lines.
 * Handles:
 * - Optional leading/trailing markdown code fences emitted by some tool adapters
 * - Optional pre-numbered lines (`  41 | code`, `41\tcode`, `41→code`)
 * - Raw source lines paired with `offset` from tool arguments
 */
export function parseReadOutput(
  outputText: string,
  args: Record<string, unknown> | null,
): ParsedReadContent {
  const rawOffset = args?.offset ?? args?.start_line ?? args?.startLine;
  const argStart =
    typeof rawOffset === "number" && Number.isFinite(rawOffset) && rawOffset >= 1
      ? Math.floor(rawOffset)
      : 1;

  let text = outputText.replace(/\r\n/g, "\n");

  // Strip outer markdown fence wrapper if the entire output is wrapped in ```...```
  const trimmed = text.trim();
  const fenceMatch = trimmed.match(/^```[^\n]*\n([\s\S]*?)\n?```$/);
  if (fenceMatch) {
    text = fenceMatch[1];
  }

  const rawLines = text.split("\n");
  // Drop a single trailing empty line produced by trailing newline
  if (rawLines.length > 1 && rawLines[rawLines.length - 1] === "") {
    rawLines.pop();
  }

  // Detect if lines carry an existing numeric gutter like `   41 | text` or `41\ttext` or `41→text`
  const nonEmpty = rawLines.filter((l) => l.length > 0);
  const numberedPattern = /^\s*(\d+)(?:\s*\|\s?|\t|→)/;
  const numberedCount = nonEmpty.filter((l) => numberedPattern.test(l)).length;
  const hasEmbeddedLineNumbers =
    nonEmpty.length > 0 && numberedCount / nonEmpty.length >= 0.7;

  const lines: Array<{ lineNumber: number; text: string }> = [];
  let runningLine = argStart;

  for (const raw of rawLines) {
    if (hasEmbeddedLineNumbers) {
      const m = raw.match(numberedPattern);
      if (m) {
        runningLine = Number.parseInt(m[1], 10);
        lines.push({
          lineNumber: runningLine,
          text: raw.slice(m[0].length),
        });
        runningLine += 1;
        continue;
      }
    }
    lines.push({ lineNumber: runningLine, text: raw });
    runningLine += 1;
  }

  const startLine = lines[0]?.lineNumber ?? argStart;
  const endLine = lines[lines.length - 1]?.lineNumber ?? startLine;
  const rawCode = lines.map((l) => l.text).join("\n");

  return { lines, startLine, endLine, rawCode };
}

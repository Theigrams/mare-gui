import type {
  SlashCommandInfo,
  TimelineItem,
  ToolTimelineItem,
  UserTimelineItem,
} from "@mare-gui/contracts";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { resolveWorkspaceFilePath } from "../app/desktopBridge.js";
import { resolveForkBeforeItemId } from "./AssistantMessage.js";
import {
  computeDiffTotals,
  disambiguateFilePaths,
  extractStreamingReasoningPreview,
  extractToolDiffs,
  extractUserTurns,
  findRowIndexForItemId,
  formatToolBatchSummary,
  formatTurnProcessSummary,
  getMergedFileOpVerb,
  groupStatusItems,
  parseLeadingSlashCommand,
  type ThreadRowNavInput,
} from "./conversationUtils.js";
import { buildDiffFromTexts, parseUnifiedPatch } from "./diffUtils.js";
import {
  highlightBashCommandHtml,
  inferLanguageFromPath,
  loadHljs,
  parseReadOutput,
  splitHighlightedHtmlByLine,
} from "./highlight.js";
import {
  applyWordDiffSegmentsToHighlightedHtml,
  InlineDiffCard,
  normalizeDiffDisplayPath,
} from "./InlineDiffCard.js";
import { isRunnableShellLanguage, MarkdownView } from "./MarkdownView.js";
import { UserMessage } from "./UserMessage.js";
import {
  computeCacheHitRate,
  formatCacheHitRate,
  formatTps,
  MessageActions,
  resolveOutputTps,
} from "./MessageActions.js";
import {
  extractLanguageFromClassName,
  formatLanguageLabel,
  normalizeCodeForFenceMatch,
  normalizeStreamingMarkdown,
  normalizeStreamingMarkdownDetailed,
  parseFileReference,
  preprocessMathMarkdown,
  resolveHighlightLanguage,
  splitStreamingMarkdownBlocks,
} from "./markdownUtils.js";
import {
  buildThreadRowsWithStructuralSharing,
  findMatchingThreadRows,
  formatRetryStatus,
  shouldInterceptThreadFind,
  ThreadView,
} from "./ThreadView.js";
import {
  formatShellMeta,
  shouldCollapseTurnProcess,
  sliceShellTailOutput,
  TurnStatus,
} from "./TurnStatus.js";
import { ApprovalCard, extractApprovalDiff } from "../interactions/ApprovalCard.js";
import { buildInteractionCardKey } from "../interactions/InteractionDock.js";
import {
  reconcileMultiSelectKeys,
  resolveSubmittedMultiIndices,
} from "../interactions/QuestionCard.js";

describe("normalizeStreamingMarkdown", () => {
  it("returns completed markdown unchanged", () => {
    const src = "```ts\nconst x = 1;";
    expect(normalizeStreamingMarkdown(src, false)).toBe(src);
  });

  it("closes an unclosed fenced code block while streaming", () => {
    const src = "Here is code:\n```ts\nconst x = 1;";
    expect(normalizeStreamingMarkdown(src, true)).toBe(
      "Here is code:\n```ts\nconst x = 1;\n```",
    );
  });

  it("does not add a fence when already balanced", () => {
    const src = "```ts\nconst x = 1;\n```\nDone";
    expect(normalizeStreamingMarkdown(src, true)).toBe(src);
  });

  it("closes an unclosed display math block while streaming", () => {
    const src = "Formula:\n$$\n\\sum_{i=1}^n i";
    expect(normalizeStreamingMarkdown(src, true)).toBe(
      "Formula:\n$$\n\\sum_{i=1}^n i\n$$",
    );
  });

  it("ignores $$ inside an open code fence", () => {
    const src = "```bash\necho $$";
    expect(normalizeStreamingMarkdown(src, true)).toBe("```bash\necho $$\n```");
  });

  it("ignores 4-space and tab indented fences and display math delimiters", () => {
    const indentedFence = "Example:\n    ```ts\n    const a = 1;";
    expect(normalizeStreamingMarkdownDetailed(indentedFence, true)).toEqual({
      text: indentedFence,
      hasUnclosedFence: false,
      unclosedFenceCode: null,
    });

    const indentedMath = "Indented:\n\t$$x + y";
    expect(normalizeStreamingMarkdownDetailed(indentedMath, true)).toEqual({
      text: indentedMath,
      hasUnclosedFence: false,
      unclosedFenceCode: null,
    });
  });

  it("ignores escaped \\$ while honoring escaped backslash before real $$", () => {
    const escapedDollar = "Price is \\$$100";
    expect(normalizeStreamingMarkdown(escapedDollar, true)).toBe(escapedDollar);

    const escapedBackslashThenMath = "Path \\\\$$\nE = mc^2";
    expect(normalizeStreamingMarkdown(escapedBackslashThenMath, true)).toBe(
      "Path \\\\$$\nE = mc^2\n$$",
    );
  });

  it("reports unclosedFenceCode so streaming hljs can skip only the open fence", () => {
    const src = "```js\nconst done = true;\n```\n\n```ts\nconst streaming = 1;";
    const detailed = normalizeStreamingMarkdownDetailed(src, true);
    expect(detailed.hasUnclosedFence).toBe(true);
    expect(detailed.unclosedFenceCode).toBe("const streaming = 1;");
    expect(detailed.text).toBe(`${src}\n\`\`\``);
  });

  it("closes an unclosed \\[ display math block while streaming and ignores \\[ inside fences", () => {
    const src = "Derivation:\n\\[\n\\nabla \\cdot \\mathbf{u} = 0";
    expect(normalizeStreamingMarkdown(src, true)).toBe(
      "Derivation:\n\\[\n\\nabla \\cdot \\mathbf{u} = 0\n\\]",
    );

    const balanced = "Derivation:\n\\[\nx = 1\n\\]";
    expect(normalizeStreamingMarkdown(balanced, true)).toBe(balanced);

    const inFence = "```tex\n\\[\nx = 1";
    expect(normalizeStreamingMarkdown(inFence, true)).toBe(
      "```tex\n\\[\nx = 1\n```",
    );
  });
});

describe("preprocessMathMarkdown (code-safe inlineMath)", () => {
  it("converts \\(...\\) inline math, \\[...\\] display math, and ```math / ~~~math fences", () => {
    expect(preprocessMathMarkdown("注意 \\(\\mathbf{J}_{TR}\\) 列")).toBe(
      "注意 $\\mathbf{J}_{TR}$ 列",
    );

    expect(
      preprocessMathMarkdown("结果：\\[ E = mc^2 \\tag{Eq. (29)} \\] 结束"),
    ).toBe("结果：\n$$\nE = mc^2 \\tag{Eq. (29)}\n$$\n 结束");

    expect(
      preprocessMathMarkdown("```math\n\\nabla \\cdot \\mathbf{u} = 0\n```"),
    ).toBe("$$\n\\nabla \\cdot \\mathbf{u} = 0\n$$");

    expect(preprocessMathMarkdown("~~~math\na^2 + b^2 = c^2\n~~~")).toBe(
      "$$\na^2 + b^2 = c^2\n$$",
    );

    // Single-line `$$...$$` must expand to multi-line display math so remark-math emits `.katex-display`
    expect(preprocessMathMarkdown("$$E = mc^2$$")).toBe("$$\nE = mc^2\n$$");
    expect(preprocessMathMarkdown("公式：$$E = mc^2$$ 结束")).toBe(
      "公式：\n$$\nE = mc^2\n$$\n 结束",
    );
    const displayHtml = renderToStaticMarkup(
      React.createElement(MarkdownView, {
        content: "$$E = mc^2$$",
        streaming: false,
      }),
    );
    expect(displayHtml).toContain("katex-display");
    expect(displayHtml).toContain('display="block"');
  });

  it("preserves CJK-adjacent single-dollar inline math formulas", () => {
    const input =
      "公差$\\varepsilon_{wp}=3.0$、$\\varepsilon_{wo} = 1.0^\\circ$；一条$G^2$分段曲线，一个 $Re$ 和 $10^2 \\sim 10^3$。";
    expect(preprocessMathMarkdown(input)).toBe(input);
  });

  it("guards currency ($5.28, $0.17, $100) and shell variables ($HOME, $PATH) from math parsing", () => {
    expect(preprocessMathMarkdown("Cost is $5.28 and $0.17 today")).toBe(
      "Cost is \\$5.28 and \\$0.17 today",
    );
    expect(preprocessMathMarkdown("Range $5.28-$0.17 or ($5/$10)")).toBe(
      "Range \\$5.28-\\$0.17 or (\\$5/\\$10)",
    );
    expect(preprocessMathMarkdown("Export $HOME and $PATH or $HOME/$PATH")).toBe(
      "Export \\$HOME and \\$PATH or \\$HOME/\\$PATH",
    );
    expect(
      preprocessMathMarkdown("Price is $100, and $x^2 + 1 = 0$ is an equation"),
    ).toBe("Price is \\$100, and $x^2 + 1 = 0$ is an equation");
    expect(preprocessMathMarkdown("Guard $a && b$ and $x =~ y$")).toBe(
      "Guard \\$a && b\\$ and \\$x =~ y\\$",
    );
  });

  it("skips fenced code blocks, indented code blocks, inline code spans, and existing $$ blocks", () => {
    const fenced = "```bash\necho $HOME \\(x\\)\n```";
    expect(preprocessMathMarkdown(fenced)).toBe(fenced);

    const inlineCode = "Run `$HOME` and `\\(x + y\\)` with \\(z_A\\)";
    expect(preprocessMathMarkdown(inlineCode)).toBe(
      "Run `$HOME` and `\\(x + y\\)` with $z_A$",
    );

    const indented = "Example:\n\n    echo $5.28 \\(x\\)";
    expect(preprocessMathMarkdown(indented)).toBe(indented);

    const displayDollar = "$$\n\\varepsilon_e = \\frac{d}{4}\\sin\\frac{\\theta}{2}\n$$";
    expect(preprocessMathMarkdown(displayDollar)).toBe(displayDollar);
  });
});

describe("applyWordDiffSegmentsToHighlightedHtml", () => {
  it("overlays word-level diff classes onto hljs HTML while keeping spans balanced and entities intact", () => {
    const hljsLine =
      '<span class="hljs-keyword">const</span> msg = <span class="hljs-string">&quot;hello world&quot;</span>;';
    const overlaid = applyWordDiffSegmentsToHighlightedHtml(
      hljsLine,
      [
        { text: 'const msg = "hello ', changed: false },
        { text: "world", changed: true },
        { text: '";', changed: false },
      ],
      "mare-diff-word-add",
    );
    expect(overlaid).toBe(
      '<span class="hljs-keyword">const</span> msg = <span class="hljs-string">&quot;hello <span class="mare-diff-word-add">world</span>&quot;</span>;',
    );
  });
});

describe("parseFileReference", () => {
  it("parses file:// URIs with line ranges and workspace file paths with optional line numbers", () => {
    expect(parseFileReference("file:///Users/dev/project/a.ts#L12-L20")).toEqual({
      path: "/Users/dev/project/a.ts",
      line: 12,
    });
    expect(parseFileReference("file:///Users/dev/my%20app/foo.md#L7")).toEqual({
      path: "/Users/dev/my app/foo.md",
      line: 7,
    });
    expect(parseFileReference("mare-gui/README.md")).toEqual({
      path: "mare-gui/README.md",
    });
    expect(parseFileReference("src/app.ts:42")).toEqual({
      path: "src/app.ts",
      line: 42,
    });
    expect(
      parseFileReference("mare-gui/README.md", { requirePathOrLine: true }),
    ).toEqual({ path: "mare-gui/README.md" });
    expect(
      parseFileReference("app.ts:42", { requirePathOrLine: true }),
    ).toEqual({ path: "app.ts", line: 42 });
  });

  it("rejects directories, dotted identifiers, CLI commands, web URLs, and unqualified inline names", () => {
    expect(parseFileReference("mare/")).toBeNull();
    expect(parseFileReference("mare-gui/")).toBeNull();
    expect(parseFileReference("events.subscribe")).toBeNull();
    expect(parseFileReference("snapshot.seq")).toBeNull();
    expect(parseFileReference("npx @example/demo-cli web")).toBeNull();
    expect(parseFileReference("https://example.com/a.md")).toBeNull();
    expect(parseFileReference("demo-cli")).toBeNull();
    expect(parseFileReference("node_modules")).toBeNull();
    expect(
      parseFileReference("package.json", { requirePathOrLine: true }),
    ).toBeNull();
  });
});

describe("language helpers", () => {
  it("extracts and maps common language aliases", () => {
    expect(extractLanguageFromClassName("language-tsx")).toBe("tsx");
    expect(resolveHighlightLanguage("tsx")).toBe("typescript");
    expect(formatLanguageLabel("tsx")).toBe("TSX");
    expect(formatLanguageLabel("")).toBe("Code");
  });
});

describe("parseUnifiedPatch & buildDiffFromTexts", () => {
  it("parses unified diff hunks with accurate line numbers and stats", () => {
    const patch = `--- a/src/a.ts
+++ b/src/a.ts
@@ -1,4 +1,5 @@
 export function add(a: number, b: number) {
-  return a - b;
+  const sum = a + b;
+  return sum;
 }`;
    const parsed = parseUnifiedPatch(patch);
    expect(parsed.isBinary).toBe(false);
    expect(parsed.additions).toBe(2);
    expect(parsed.deletions).toBe(1);
    expect(parsed.hunks).toHaveLength(1);
    expect(parsed.hunks[0].lines[1]).toMatchObject({
      kind: "del",
      oldLine: 2,
      newLine: null,
    });
    expect(parsed.hunks[0].lines[2]).toMatchObject({
      kind: "add",
      oldLine: null,
      newLine: 2,
    });
  });

  it("detects binary patches cleanly", () => {
    const parsed = parseUnifiedPatch("Binary files a/icon.png and b/icon.png differ");
    expect(parsed.isBinary).toBe(true);
    expect(parsed.hunks).toHaveLength(0);
    expect(parsed.emptyNotice).toContain("Binary");
  });

  it("builds a line diff with word-level segments from oldText/newText", () => {
    const parsed = buildDiffFromTexts(
      "const a = 1;\nconst greeting = 'hello';\nexport { a, greeting };",
      "const a = 1;\nconst greeting = 'hello world';\nexport { a, greeting };",
    );
    expect(parsed.additions).toBe(1);
    expect(parsed.deletions).toBe(1);
    expect(parsed.hunks).toHaveLength(1);
    const addLine = parsed.hunks[0].lines.find((l) => l.kind === "add");
    expect(addLine?.segments?.some((s) => s.changed && s.text.includes("world"))).toBe(
      true,
    );
  });

  it("handles newly created files from empty oldText", () => {
    const parsed = buildDiffFromTexts("", "line1\nline2");
    expect(parsed.isNewFile).toBe(true);
    expect(parsed.additions).toBe(2);
    expect(parsed.deletions).toBe(0);
  });
});

describe("resolveForkBeforeItemId", () => {
  it("returns confirmed mareItemId for persisted historical or live entries", () => {
    expect(
      resolveForkBeforeItemId({
        id: "entry-42:text:0",
        mareItemId: "entry-42",
      }),
    ).toBe("entry-42");
    expect(
      resolveForkBeforeItemId({
        id: "  ephemeral-ui-row  ",
        mareItemId: "  entry-persisted-7  ",
      }),
    ).toBe("entry-persisted-7");
  });

  it("strictly returns undefined when mareItemId is absent or blank (never falls back to synthetic or ephemeral row IDs)", () => {
    expect(resolveForkBeforeItemId({ id: "pre-aborted-hex:text" })).toBeUndefined();
    expect(resolveForkBeforeItemId({ id: "entry-99:text:2" })).toBeUndefined();
    expect(resolveForkBeforeItemId({ id: "entry-99:reasoning:0" })).toBeUndefined();
    expect(resolveForkBeforeItemId({ id: "sys-12345" })).toBeUndefined();
    expect(resolveForkBeforeItemId({ id: "local-draft-1" })).toBeUndefined();
    expect(
      resolveForkBeforeItemId({ id: "entry-99:text:0", mareItemId: "   " }),
    ).toBeUndefined();
  });
});

function makeToolItem(
  id: string,
  name: string,
  opts: {
    path?: string;
    command?: string;
    status?: ToolTimelineItem["tool"]["status"];
    additions?: number;
    deletions?: number;
    mareItemId?: string;
  } = {},
): ToolTimelineItem {
  return {
    kind: "tool",
    id,
    mareItemId: opts.mareItemId,
    createdAtMs: 1000,
    tool: {
      id,
      toolCallId: `call_${id}`,
      name,
      status: opts.status ?? "completed",
      argumentsText: JSON.stringify(
        opts.path
          ? { path: opts.path }
          : opts.command
            ? { command: opts.command }
            : {},
      ),
      outputText: "",
      details: {
        path: opts.path,
        command: opts.command,
        diff:
          opts.path &&
          (typeof opts.additions === "number" ||
            typeof opts.deletions === "number")
            ? {
                path: opts.path,
                additions: opts.additions ?? 0,
                deletions: opts.deletions ?? 0,
              }
            : undefined,
      },
    },
  };
}

describe("groupStatusItems (same-file merging & shell batching)", () => {
  it("merges consecutive file operations targeting the exact same path with cumulative diff stats", () => {
    const items = [
      makeToolItem("t1", "read", { path: "packages/web/src/app.ts" }),
      makeToolItem("t2", "edit", {
        path: "packages/web/src/app.ts",
        additions: 10,
        deletions: 2,
      }),
      makeToolItem("t3", "edit_file", {
        path: "packages/web/src/app.ts",
        additions: 4,
        deletions: 1,
      }),
    ];

    const grouped = groupStatusItems(items);
    expect(grouped).toHaveLength(1);
    expect(grouped[0]).toMatchObject({
      kind: "file_batch",
      key: "file-batch:t1",
      filePath: "packages/web/src/app.ts",
    });
    if (grouped[0].kind === "file_batch") {
      expect(grouped[0].tools).toHaveLength(3);
      expect(getMergedFileOpVerb(grouped[0].tools)).toBe("Edited");
      const allDiffs = grouped[0].tools.flatMap(extractToolDiffs);
      expect(computeDiffTotals(allDiffs)).toEqual({
        additions: 14,
        deletions: 3,
      });
    }
  });

  it("aggregates mixed exploration calls while preserving same-file edit batches", () => {
    const items = [
      makeToolItem("s1", "bash", { command: "git status" }),
      makeToolItem("s2", "bash", { command: "npm test" }),
      makeToolItem("f1", "read", { path: "src/a.ts" }),
      makeToolItem("f2", "edit", { path: "src/b.ts", additions: 2, deletions: 0 }),
      makeToolItem("f3", "read", { path: "src/c.ts" }),
      makeToolItem("f4", "write_file", { path: "src/c.ts", additions: 8, deletions: 0 }),
    ];

    const grouped = groupStatusItems(items);
    expect(grouped.map((g) => g.kind)).toEqual([
      "tool_batch",
      "tool",
      "file_batch",
    ]);
    if (grouped[0].kind === "tool_batch") {
      expect(formatToolBatchSummary(grouped[0].tools)).toBe(
        "Ran 2 commands, read 1 file",
      );
    }
    if (grouped[2].kind === "file_batch") {
      expect(grouped[2].filePath).toBe("src/c.ts");
      expect(getMergedFileOpVerb(grouped[2].tools)).toBe("Wrote");
    }
  });

  it("batches consecutive read, list, and pure shell tool runs cleanly", () => {
    const reads = [
      makeToolItem("r1", "read", { path: "/repo/mare/README.md" }),
      makeToolItem("r2", "read", { path: "/repo/pi/README.md" }),
      makeToolItem("r3", "read", { path: "/repo/mare-gui/README.md" }),
    ];
    const groupedReads = groupStatusItems(reads);
    expect(groupedReads).toHaveLength(1);
    expect(groupedReads[0].kind).toBe("tool_batch");
    if (groupedReads[0].kind === "tool_batch") {
      expect(formatToolBatchSummary(groupedReads[0].tools)).toBe("Read 3 files");
    }

    const shells = [
      makeToolItem("c1", "bash", { command: "ls -la" }),
      makeToolItem("c2", "bash", { command: "git status" }),
    ];
    const groupedShells = groupStatusItems(shells);
    expect(groupedShells).toHaveLength(1);
    expect(groupedShells[0].kind).toBe("shell_batch");
    if (groupedShells[0].kind === "shell_batch") {
      expect(formatToolBatchSummary(groupedShells[0].tools)).toBe(
        "Ran 2 commands",
      );
    }

    const lists = [
      makeToolItem("l1", "list_dir", { path: "/repo/mare" }),
      makeToolItem("l2", "list_dir", { path: "/repo/pi" }),
    ];
    const groupedLists = groupStatusItems(lists);
    expect(groupedLists).toHaveLength(1);
    expect(groupedLists[0].kind).toBe("tool_batch");
    if (groupedLists[0].kind === "tool_batch") {
      expect(formatToolBatchSummary(groupedLists[0].tools)).toBe(
        "Listed 2 directories",
      );
    }
  });

  it("disambiguates colliding basenames using minimal parent segments", () => {
    const map = disambiguateFilePaths([
      "/Users/dev/CCH/mare/README.md",
      "/Users/dev/CCH/pi/README.md",
      "/Users/dev/CCH/src/f_rockusb.c",
    ]);
    expect(map.get("/Users/dev/CCH/mare/README.md")).toBe("mare/README.md");
    expect(map.get("/Users/dev/CCH/pi/README.md")).toBe("pi/README.md");
    expect(map.get("/Users/dev/CCH/src/f_rockusb.c")).toBe("f_rockusb.c");
  });

  it("infers languages, balances multiline hljs spans, and parses read line numbers", () => {
    expect(inferLanguageFromPath("/tmp/next-dev/f_rockusb.c")).toBe("c");
    expect(inferLanguageFromPath("/repo/mare/README.md")).toBe("markdown");
    expect(inferLanguageFromPath("/repo/Cargo.toml")).toBe("ini");

    const balanced = splitHighlightedHtmlByLine(
      '<span class="hljs-comment">/* line 1\n * line 2 */</span>\nint x = 1;',
    );
    expect(balanced).toEqual([
      '<span class="hljs-comment">/* line 1</span>',
      '<span class="hljs-comment"> * line 2 */</span>',
      "int x = 1;",
    ]);

    const parsedFenced = parseReadOutput("```md\nhello\nworld\n```", {
      offset: 41,
      limit: 170,
    });
    expect(parsedFenced.startLine).toBe(41);
    expect(parsedFenced.endLine).toBe(42);
    expect(parsedFenced.lines).toEqual([
      { lineNumber: 41, text: "hello" },
      { lineNumber: 42, text: "world" },
    ]);

    const parsedNumbered = parseReadOutput("  10 | #include <stdio.h>\n  11 | int main() {}", null);
    expect(parsedNumbered.startLine).toBe(10);
    expect(parsedNumbered.lines[0].text).toBe("#include <stdio.h>");
  });

  it("does not merge awaiting_approval file operations into a settled batch", () => {
    const items = [
      makeToolItem("f1", "read", { path: "src/a.ts" }),
      makeToolItem("f2", "edit", {
        path: "src/a.ts",
        status: "awaiting_approval",
      }),
    ];

    const grouped = groupStatusItems(items);
    expect(grouped.map((g) => g.kind)).toEqual(["tool", "tool"]);
  });
});

describe("extractUserTurns & findRowIndexForItemId", () => {
  const sampleRows: ThreadRowNavInput[] = [
    {
      kind: "user",
      key: "u1",
      item: {
        id: "u1",
        mareItemId: "entry-u1",
        text: "First\n  question   here",
        createdAtMs: 1000,
      },
    },
    {
      kind: "turn_status",
      key: "turn-status:t1",
      items: [
        makeToolItem("t1", "read", {
          path: "src/index.ts",
          mareItemId: "entry-t1",
        }),
      ],
    },
    {
      kind: "assistant",
      key: "a1:text:0",
      item: {
        id: "a1:text:0",
        mareItemId: "entry-a1",
        text: "Answer 1",
        createdAtMs: 2000,
      },
    },
    {
      kind: "user",
      key: "u2",
      item: {
        id: "u2",
        mareItemId: "entry-u2",
        text: "",
        parts: [{ type: "image", name: "screenshot.png" }],
        createdAtMs: 3000,
      },
    },
  ];

  it("extracts user turns with normalized previews and exact row indices", () => {
    const turns = extractUserTurns(sampleRows);
    expect(turns).toEqual([
      {
        turnIndex: 0,
        rowIndex: 0,
        id: "u1",
        mareItemId: "entry-u1",
        preview: "First question here",
        createdAtMs: 1000,
      },
      {
        turnIndex: 1,
        rowIndex: 3,
        id: "u2",
        mareItemId: "entry-u2",
        preview: "[screenshot.png]",
        createdAtMs: 3000,
      },
    ]);
  });

  it("resolves row indices by item id, mareItemId, and nested toolCallId", () => {
    expect(findRowIndexForItemId(sampleRows, "entry-u2")).toBe(3);
    expect(findRowIndexForItemId(sampleRows, "entry-a1")).toBe(2);
    expect(findRowIndexForItemId(sampleRows, "entry-t1")).toBe(1);
    expect(findRowIndexForItemId(sampleRows, "call_t1")).toBe(1);
    expect(findRowIndexForItemId(sampleRows, "missing")).toBe(-1);
  });
});

describe("extractStreamingReasoningPreview", () => {
  it("returns the latest 2 cleaned non-empty lines for live preview", () => {
    const raw =
      "## Step 1\n- Inspecting `utf8-buffer.ts`\n\n**Next**: verify **offset** math\n- Compare UTF-8 vs UTF-16";
    expect(extractStreamingReasoningPreview(raw, 2)).toBe(
      "Next: verify offset math\nCompare UTF-8 vs UTF-16",
    );
  });
});

describe("splitStreamingMarkdownBlocks & streaming rendering equivalence", () => {
  it("splits completed paragraphs while keeping the trailing streaming block separate and prefix hashes stable", () => {
    const step1 = "First paragraph.\n\nSecond paragraph.\n\nThird streaming";
    const split1 = splitStreamingMarkdownBlocks(step1);
    expect(split1.completedBlocks.map((b) => b.raw)).toEqual([
      "First paragraph.",
      "Second paragraph.",
    ]);
    expect(split1.tail).toBe("Third streaming");

    const step2 = `${step1} more tokens...`;
    const split2 = splitStreamingMarkdownBlocks(step2);
    expect(split2.completedBlocks).toEqual(split1.completedBlocks);
    expect(split2.tail).toBe("Third streaming more tokens...");
  });

  it("never splits on blank lines inside fenced code blocks", () => {
    const src = [
      "Intro paragraph.",
      "",
      "```ts",
      "const a = 1;",
      "",
      "const b = 2;",
      "```",
      "",
      "Trailing note",
    ].join("\n");

    const split = splitStreamingMarkdownBlocks(src);
    expect(split.completedBlocks.map((b) => b.raw)).toEqual([
      "Intro paragraph.",
      "```ts\nconst a = 1;\n\nconst b = 2;\n```",
    ]);
    expect(split.tail).toBe("Trailing note");

    // Unclosed fence with blank lines stays intact in tail
    const openFence = "Intro.\n\n```ts\nconst a = 1;\n\nconst b =";
    const splitOpen = splitStreamingMarkdownBlocks(openFence);
    expect(splitOpen.completedBlocks.map((b) => b.raw)).toEqual(["Intro."]);
    expect(splitOpen.tail).toBe("```ts\nconst a = 1;\n\nconst b =");
  });

  it("never splits on blank lines inside $$ or \\[ display math blocks", () => {
    const dollarMath = "Lead:\n\n$$\na = 1\n\nb = 2\n$$\n\nAfter dollar";
    const splitDollar = splitStreamingMarkdownBlocks(dollarMath);
    expect(splitDollar.completedBlocks.map((b) => b.raw)).toEqual([
      "Lead:",
      "$$\na = 1\n\nb = 2\n$$",
    ]);
    expect(splitDollar.tail).toBe("After dollar");

    const bracketMath = "Lead:\n\n\\[\nx = 1\n\ny = 2\n\\]\n\nAfter bracket";
    const splitBracket = splitStreamingMarkdownBlocks(bracketMath);
    expect(splitBracket.completedBlocks.map((b) => b.raw)).toEqual([
      "Lead:",
      "\\[\nx = 1\n\ny = 2\n\\]",
    ]);
    expect(splitBracket.tail).toBe("After bracket");
  });

  it("keeps GFM tables intact and merges loose lists & multi-paragraph blockquotes until a new top-level block begins", () => {
    const tableSrc = [
      "| Col A | Col B |",
      "| --- | --- |",
      "| 1 | 2 |",
      "| 3 | 4 |",
      "",
      "Summary line",
    ].join("\n");
    const splitTable = splitStreamingMarkdownBlocks(tableSrc);
    expect(splitTable.completedBlocks.map((b) => b.raw)).toEqual([
      "| Col A | Col B |\n| --- | --- |\n| 1 | 2 |\n| 3 | 4 |",
    ]);
    expect(splitTable.tail).toBe("Summary line");

    const looseList = [
      "1. First item",
      "",
      "   Continuation paragraph",
      "",
      "2. Second item",
      "",
      "After list",
    ].join("\n");
    const splitList = splitStreamingMarkdownBlocks(looseList);
    expect(splitList.completedBlocks.map((b) => b.raw)).toEqual([
      "1. First item\n\n   Continuation paragraph\n\n2. Second item",
    ]);
    expect(splitList.tail).toBe("After list");

    const multiQuote = "> Line 1\n\n> Line 2\n\nAfter quote";
    const splitQuote = splitStreamingMarkdownBlocks(multiQuote);
    expect(splitQuote.completedBlocks.map((b) => b.raw)).toEqual([
      "> Line 1\n\n> Line 2",
    ]);
    expect(splitQuote.tail).toBe("After quote");
  });

  it("normalizes indented unclosed fences cleanly for skip-highlight matching", () => {
    const indented = "  ```ts\n  const x = 1;\n  const y = 2;";
    const detailed = normalizeStreamingMarkdownDetailed(indented, true);
    expect(detailed.hasUnclosedFence).toBe(true);
    expect(detailed.unclosedFenceCode).toBe("const x = 1;\nconst y = 2;");
    expect(normalizeCodeForFenceMatch("  const x = 1;\n  const y = 2;\n")).toBe(
      normalizeCodeForFenceMatch(detailed.unclosedFenceCode ?? ""),
    );
  });

  it("produces equivalent HTML between streaming split rendering and finalized full-document rendering", async () => {
    await loadHljs();
    const doc = [
      "## Overview",
      "",
      "Formula $\\varepsilon_{wp} = 3.0\\text{ mm}$ and price $5.28.",
      "",
      "| Name | Value |",
      "| --- | --- |",
      "| Re | $10^3$ |",
      "",
      "```ts",
      "const x = 1;",
      "```",
      "",
      "Final paragraph.",
    ].join("\n");

    const streamingHtml = renderToStaticMarkup(
      React.createElement(MarkdownView, { content: doc, streaming: true }),
    );
    const finalizedHtml = renderToStaticMarkup(
      React.createElement(MarkdownView, { content: doc, streaming: false }),
    );

    // Full-document react-markdown emits inter-block '\n' text nodes between top-level siblings
    expect(streamingHtml).toBe(finalizedHtml.replace(/>\n</g, "><"));
    expect(streamingHtml).toContain("katex");
    expect(streamingHtml).toContain("$5.28");
    expect(streamingHtml).toContain("<table");
    expect(streamingHtml).toContain("hljs-keyword");
  });

  it("highlights completed prefix fences while skipping highlighting on an indented unclosed trailing fence", async () => {
    await loadHljs();
    const streamingDoc = [
      "```ts",
      "const done = true;",
      "```",
      "",
      "  ```ts",
      "  const streamingTail = 42;",
    ].join("\n");

    const html = renderToStaticMarkup(
      React.createElement(MarkdownView, {
        content: streamingDoc,
        streaming: true,
      }),
    );

    // Completed prefix code block is highlighted
    expect(html).toContain('<span class="hljs-keyword">const</span> done');
    // Unclosed indented trailing fence skips hljs cleanly
    expect(html).toContain('<code class="hljs">const streamingTail = 42;</code>');
  });

  it("keeps paragraph-interrupted loose lists (Intro\\n- a\\n\\n- b) in a single list during streaming", () => {
    const src = "Intro\n- a\n\n- b";
    const split = splitStreamingMarkdownBlocks(src);
    expect(split.completedBlocks).toEqual([]);
    expect(split.tail).toBe(src);

    const streamingHtml = renderToStaticMarkup(
      React.createElement(MarkdownView, { content: src, streaming: true }),
    );
    const finalizedHtml = renderToStaticMarkup(
      React.createElement(MarkdownView, { content: src, streaming: false }),
    );
    expect(streamingHtml).toBe(finalizedHtml);
    // Must render as a single <ul>, never split into two <ul> elements
    expect(streamingHtml.match(/<ul>/g)?.length).toBe(1);

    // Once a non-list top-level block follows, commits the entire list intact
    const withFollowup = "Intro\n- a\n\n- b\n\nAfter list";
    const splitAfter = splitStreamingMarkdownBlocks(withFollowup);
    expect(splitAfter.completedBlocks.map((b) => b.raw)).toEqual([
      "Intro\n- a\n\n- b",
    ]);
    expect(splitAfter.tail).toBe("After list");

    const streamingAfterHtml = renderToStaticMarkup(
      React.createElement(MarkdownView, {
        content: withFollowup,
        streaming: true,
      }),
    );
    const finalizedAfterHtml = renderToStaticMarkup(
      React.createElement(MarkdownView, {
        content: withFollowup,
        streaming: false,
      }),
    );
    expect(streamingAfterHtml.replace(/>\n</g, "><")).toBe(
      finalizedAfterHtml.replace(/>\n</g, "><"),
    );
    expect(streamingAfterHtml.match(/<ul>/g)?.length).toBe(1);
  });

  it("resolves cross-block link reference definitions during streaming and on finalization", () => {
    // Forward reference (definition arrives in tail)
    const forwardDoc =
      "Read the [spec][s].\n\nMiddle paragraph.\n\n[s]: https://example.com/spec";
    const forwardSplit = splitStreamingMarkdownBlocks(forwardDoc);
    expect(forwardSplit.linkDefinitions).toBe("[s]: https://example.com/spec");
    const forwardStreamingHtml = renderToStaticMarkup(
      React.createElement(MarkdownView, { content: forwardDoc, streaming: true }),
    );
    const forwardFinalizedHtml = renderToStaticMarkup(
      React.createElement(MarkdownView, {
        content: forwardDoc,
        streaming: false,
      }),
    );
    expect(forwardStreamingHtml).toContain('href="https://example.com/spec"');
    expect(forwardStreamingHtml).toBe(
      forwardFinalizedHtml.replace(/>\n</g, "><"),
    );

    // Backward reference (definition precedes usage across multiple blocks)
    const backwardDoc =
      '[s]: https://example.com/spec "Spec"\n\nIntro.\n\nSee [the spec][s].\n\nTrailing';
    const backwardStreamingHtml = renderToStaticMarkup(
      React.createElement(MarkdownView, {
        content: backwardDoc,
        streaming: true,
      }),
    );
    const backwardFinalizedHtml = renderToStaticMarkup(
      React.createElement(MarkdownView, {
        content: backwardDoc,
        streaming: false,
      }),
    );
    expect(backwardStreamingHtml).toContain('href="https://example.com/spec"');
    expect(backwardStreamingHtml).toBe(
      backwardFinalizedHtml.replace(/>\n</g, "><"),
    );

    // Ignores link-like definitions inside fenced code blocks
    const fencedDefDoc =
      "```md\n[s]: https://example.com/fake\n```\n\nLiteral [spec][s].";
    const fencedSplit = splitStreamingMarkdownBlocks(fencedDefDoc);
    expect(fencedSplit.linkDefinitions).toBe("");

    // Falls back to unsplit rendering when GFM footnote definitions are present
    const footnoteDoc = "Claim[^1].\n\nMiddle.\n\n[^1]: Footnote body.";
    const footnoteSplit = splitStreamingMarkdownBlocks(footnoteDoc);
    expect(footnoteSplit.completedBlocks).toEqual([]);
    expect(footnoteSplit.tail).toBe(footnoteDoc);
  });
});

describe("buildThreadRowsWithStructuralSharing", () => {
  it("preserves row and turn_status.items array identity for completed turns while tail assistant streams", () => {
    const user1: TimelineItem = {
      kind: "user",
      id: "u1",
      text: "Inspect files",
      createdAtMs: 1000,
    };
    const tool1 = makeToolItem("t1", "read", { path: "src/a.ts" });
    const tool2 = makeToolItem("t2", "read", { path: "src/b.ts" });
    const assistant1: TimelineItem = {
      kind: "assistant",
      id: "a1",
      text: "Done.",
      streaming: false,
      createdAtMs: 2000,
    };
    const user2: TimelineItem = {
      kind: "user",
      id: "u2",
      text: "Now explain",
      createdAtMs: 3000,
    };
    const assistant2Delta1: TimelineItem = {
      kind: "assistant",
      id: "a2",
      text: "First chunk",
      streaming: true,
      createdAtMs: 4000,
    };
    const assistant2Delta2: TimelineItem = {
      kind: "assistant",
      id: "a2",
      text: "First chunk + second chunk",
      streaming: true,
      createdAtMs: 4000,
    };

    const rows1 = buildThreadRowsWithStructuralSharing(
      [user1, tool1, tool2, assistant1, user2, assistant2Delta1],
      [],
    );
    const rows2 = buildThreadRowsWithStructuralSharing(
      [user1, tool1, tool2, assistant1, user2, assistant2Delta2],
      rows1,
    );

    expect(rows1).toHaveLength(5);
    expect(rows2).toHaveLength(5);
    // Older rows (user1, grouped turn_status, assistant1, user2) keep exact object & array refs
    expect(rows2[0]).toBe(rows1[0]);
    expect(rows2[1]).toBe(rows1[1]);
    if (rows1[1].kind === "turn_status" && rows2[1].kind === "turn_status") {
      expect(rows2[1].items).toBe(rows1[1].items);
    }
    expect(rows2[2]).toBe(rows1[2]);
    expect(rows2[3]).toBe(rows1[3]);
    // Only the actively streaming tail row changes
    expect(rows2[4]).not.toBe(rows1[4]);
  });
});

describe("resolveWorkspaceFilePath", () => {
  it("expands ~/ paths against inferred or explicit homeDir without prepending workspaceRoot", () => {
    expect(
      resolveWorkspaceFilePath(
        "/Users/alice/projects/ws",
        "~/.config/demo-tool/allowlist.json",
      ),
    ).toBe("/Users/alice/.config/demo-tool/allowlist.json");

    expect(
      resolveWorkspaceFilePath(
        "/tmp/sandbox",
        "~/.config/demo-tool/allowlist.json",
        "/Users/alice",
      ),
    ).toBe("/Users/alice/.config/demo-tool/allowlist.json");

    expect(
      resolveWorkspaceFilePath("/tmp/sandbox", "~/.config/a.json"),
    ).toBe("~/.config/a.json");
  });

  it("normalizes relative and parent-traversal paths cleanly", () => {
    expect(
      resolveWorkspaceFilePath("/Users/alice/projects/ws", "./mare-gui/README.md"),
    ).toBe("/Users/alice/projects/ws/mare-gui/README.md");

    expect(
      resolveWorkspaceFilePath("/Users/alice/projects/ws/mare-gui", "../mare/README.md"),
    ).toBe("/Users/alice/projects/ws/mare/README.md");
  });
});

describe("highlightBashCommandHtml", () => {
  it("highlights commands, strings, pipes, and numbers without breaking flags like -type", () => {
    const html = highlightBashCommandHtml(
      'find /Users/a/.claude -type f | head -n 20; echo "---"',
    );
    expect(html).toContain('<span class="hljs-built_in">find</span>');
    expect(html).toContain('<span class="hljs-built_in">head</span>');
    expect(html).toContain('<span class="hljs-built_in">echo</span>');
    expect(html).toContain('<span class="hljs-number">20</span>');
    expect(html).toContain('<span class="hljs-string">&quot;---&quot;</span>');
    expect(html).toContain('<span class="hljs-operator">|</span>');
    // Must NOT split `-type` into `-` + `built_in(type)`
    expect(html).toContain("-type");
    expect(html).not.toContain('>-<span class="hljs-built_in">type</span>');
  });
});

describe("MessageActions usage metrics (Cache hit rate & Output TPS)", () => {
  it("computes and formats cache hit rate cleanly and omits when cacheReadTokens is absent or zero", () => {
    const hitRate = computeCacheHitRate({
      inputTokens: 3855,
      cacheReadTokens: 21760,
    });
    expect(hitRate).not.toBeNull();
    expect(hitRate!).toBeCloseTo(84.95, 2);

    expect(formatCacheHitRate(84.9)).toBe("84.9%");
    expect(formatCacheHitRate(100)).toBe("100%");
    expect(
      computeCacheHitRate({
        inputTokens: 500,
        cacheReadTokens: 1500,
        cacheWriteTokens: 500,
      }),
    ).toBeCloseTo(60, 5);
    expect(formatCacheHitRate(60)).toBe("60%");

    expect(
      computeCacheHitRate({ inputTokens: 1000, cacheReadTokens: 0 }),
    ).toBeNull();
    expect(computeCacheHitRate({ inputTokens: 1000 })).toBeNull();
  });

  it("resolves and formats output TPS from outputTokensPerSecond or durationMs fallback and omits when missing", () => {
    expect(
      resolveOutputTps({
        inputTokens: 100,
        outputTokens: 500,
        outputTokensPerSecond: 118.4,
      }),
    ).toBe(118.4);
    expect(formatTps(118.4)).toBe("118 tok/s");
    expect(formatTps(42.54)).toBe("42.5 tok/s");

    // Fallback to outputTokens / (durationMs / 1000) when durationMs >= 50
    const computed = resolveOutputTps({
      inputTokens: 200,
      outputTokens: 170,
      durationMs: 4000,
    });
    expect(computed).toBeCloseTo(42.5, 5);
    expect(formatTps(computed!)).toBe("42.5 tok/s");

    // Omitted for historical messages or sub-50ms noise
    expect(
      resolveOutputTps({ inputTokens: 200, outputTokens: 170 }),
    ).toBeNull();
    expect(
      resolveOutputTps({
        inputTokens: 200,
        outputTokens: 170,
        durationMs: 40,
      }),
    ).toBeNull();
    expect(
      resolveOutputTps({
        inputTokens: 200,
        outputTokens: 0,
        durationMs: 2000,
      }),
    ).toBeNull();
  });

  it("renders Cache hit, Speed, and optional reasoningTokens while omitting Context row in MessageActions", () => {
    const liveHtml = renderToStaticMarkup(
      React.createElement(MessageActions, {
        copyText: "Hello",
        modelRef: "deepseek/deepseek-flash",
        usage: {
          inputTokens: 3855,
          outputTokens: 136,
          reasoningTokens: 38,
          cacheReadTokens: 21760,
          contextWindow: 200_000,
          durationMs: 10000,
          outputTokensPerSecond: 120.2,
        },
      }),
    );
    expect(liveHtml).toContain("136");
    expect(liveHtml).toContain("(38 reasoning)");
    expect(liveHtml).toContain("Cache hit");
    expect(liveHtml).toContain("85%");
    expect(liveHtml).toContain("Speed");
    expect(liveHtml).toContain("120 tok/s");
    // Context row must NOT appear in per-message usage popover or tooltip
    expect(liveHtml).not.toContain("Context");

    // Explicit 0 reasoningTokens is preserved distinctly from undefined
    const zeroReasoningHtml = renderToStaticMarkup(
      React.createElement(MessageActions, {
        copyText: "Hello",
        usage: {
          inputTokens: 1200,
          outputTokens: 136,
          reasoningTokens: 0,
        },
      }),
    );
    expect(zeroReasoningHtml).toContain("(0 reasoning)");
    expect(zeroReasoningHtml).not.toContain("Context");

    // Undefined reasoningTokens & historical missing timing omit cleanly
    const historicalHtml = renderToStaticMarkup(
      React.createElement(MessageActions, {
        copyText: "Hello",
        usage: {
          inputTokens: 1200,
          outputTokens: 300,
          contextWindow: 128_000,
        },
      }),
    );
    expect(historicalHtml).not.toContain("reasoning");
    expect(historicalHtml).not.toContain("Cache hit");
    expect(historicalHtml).not.toContain("Speed");
    expect(historicalHtml).not.toContain("Context");
  });
});

describe("formatRetryStatus", () => {
  it("formats retry status across maxAttempts and delayMs combinations", () => {
    expect(
      formatRetryStatus({ attempt: 2, maxAttempts: 5, delayMs: 3000 }),
    ).toBe("Retrying (2/5) in 3s…");
    expect(formatRetryStatus({ attempt: 2, maxAttempts: 5 })).toBe(
      "Retrying (2/5)…",
    );
    expect(formatRetryStatus({ attempt: 2, delayMs: 3000 })).toBe(
      "Retrying attempt 2 in 3s…",
    );
    expect(formatRetryStatus({ attempt: 2 })).toBe("Retrying attempt 2…");
    expect(
      formatRetryStatus({ attempt: 1, maxAttempts: 3, delayMs: 400 }),
    ).toBe("Retrying (1/3) in 1s…");
    expect(formatRetryStatus(null)).toBeNull();
    expect(formatRetryStatus(undefined)).toBeNull();
    expect(formatRetryStatus({ attempt: 0 })).toBeNull();
  });
});

describe("ApprovalCard diff preview, QuestionCard multi-select & InteractionDock keying", () => {
  it("extracts InlineDiffData from edit, write, apply_patch, and explicit diff approvals", () => {
    expect(
      extractApprovalDiff({
        tool: "edit",
        arguments: {
          file_path: "src/app.ts",
          old_string: "const a = 1;",
          new_string: "const a = 2;",
        },
      }),
    ).toEqual({
      path: "src/app.ts",
      oldText: "const a = 1;",
      newText: "const a = 2;",
    });

    expect(
      extractApprovalDiff({
        tool: "write",
        arguments: { path: "src/new.ts", content: "export const ok = true;\n" },
      }),
    ).toEqual({
      path: "src/new.ts",
      oldText: "",
      newText: "export const ok = true;\n",
    });

    expect(
      extractApprovalDiff({
        tool: "apply_patch",
        arguments: { patch: "--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-old\n+new" },
      }),
    ).toEqual({
      path: "a.ts",
      patch: "--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-old\n+new",
    });

    const html = renderToStaticMarkup(
      React.createElement(ApprovalCard, {
        interaction: {
          kind: "approval",
          requestId: 7,
          sessionId: "s1",
          approvalKind: "tool",
          tool: "edit",
          cwd: "/repo",
          arguments: {
            path: "src/foo.ts",
            old_string: "oldVal",
            new_string: "newVal",
          },
          receivedAtMs: 1000,
        },
        onResolve: async () => {},
      }),
    );
    expect(html).toContain('data-testid="approval-diff-preview"');
    expect(html).toContain("Deny with reason…");
    expect(html).toContain("Allow once");
    expect(html).toMatch(/(?:⌘↵|Ctrl\+↵)/);
    expect(html).not.toContain(">↵<");
  });

  it("reconciles dynamic multi-select by stable item_id, filters disabled items, and keys cards by generation+type+id", () => {
    const prev = [
      { item_id: "a", label: "Alpha" },
      { item_id: "b", label: "Beta" },
      { item_id: "c", label: "Gamma" },
    ];
    const reordered = [
      { item_id: "x", label: "Inserted" },
      { item_id: "c", label: "Gamma", disabled: true },
      { item_id: "b", label: "Beta" },
      { item_id: "a", label: "Alpha" },
    ];
    const kept = reconcileMultiSelectKeys(["id:a", "id:c"], prev, reordered);
    expect(kept).toEqual(["id:a"]);
    expect(resolveSubmittedMultiIndices(kept, reordered)).toEqual([3]);
    expect(resolveSubmittedMultiIndices([], reordered)).toEqual([]);

    // Without item_id, mutating list shape resets selection cleanly
    const noIdPrev = [{ label: "One" }, { label: "Two" }];
    const noIdNext = [{ label: "Zero" }, { label: "One" }, { label: "Two" }];
    expect(reconcileMultiSelectKeys(["idx:0"], noIdPrev, noIdNext)).toEqual([]);

    expect(
      buildInteractionCardKey({ requestId: 42, connectionGeneration: 3 }, 1),
    ).toBe("3:number:42");
    expect(buildInteractionCardKey({ requestId: "42" }, 2)).toBe(
      "2:string:42",
    );
  });
});

describe("TurnStatus shell tail & meta + ThreadView loading/interrupted/retry UX", () => {
  it("slices running shell output to the last 20 lines and formats completed shell exit+duration", () => {
    const lines = Array.from({ length: 35 }, (_, i) => `line ${i + 1}`).join(
      "\n",
    );
    const tail = sliceShellTailOutput(lines, 20);
    expect(tail.totalLineCount).toBe(35);
    expect(tail.hiddenLineCount).toBe(15);
    expect(tail.text.startsWith("line 16")).toBe(true);
    expect(tail.text.endsWith("line 35")).toBe(true);

    expect(
      formatShellMeta({
        status: "completed",
        details: { exitCode: 0 },
        startedAtMs: 1000,
        completedAtMs: 3400,
      }),
    ).toEqual({ text: "exit 0 · 2.4s", isNonZeroExit: false });

    expect(
      formatShellMeta({
        status: "error",
        details: { exitCode: 1 },
        startedAtMs: 1000,
        completedAtMs: 1800,
      }),
    ).toEqual({ text: "exit 1 · 800ms", isNonZeroExit: true });

    expect(
      formatShellMeta({
        status: "running",
        startedAtMs: 1000,
      }),
    ).toBeNull();
  });

  it("renders ThreadLoadingSkeleton when loading an uncached session instead of empty guide cards", () => {
    const html = renderToStaticMarkup(
      React.createElement(ThreadView, {
        isLoading: true,
        conversation: {
          sessionId: "s-loading",
          cwd: "/repo",
          title: "Old session",
          status: "idle",
          items: [],
          queuedInputs: [],
          models: [],
          permissionModes: [],
        },
      }),
    );
    expect(html).toContain('data-cds="ThreadLoadingSkeleton"');
    expect(html).not.toContain("Explore this codebase");
  });

  it("renders Interrupted by user divider and Retry button on cancelled/failed turns", () => {
    const html = renderToStaticMarkup(
      React.createElement(ThreadView, {
        conversation: {
          sessionId: "s-err",
          cwd: "/repo",
          title: "Session",
          status: "error",
          items: [
            {
              kind: "user",
              id: "u1",
              text: "Run tests",
              createdAtMs: 1000,
            },
            {
              kind: "assistant",
              id: "a1",
              text: "Partial",
              streaming: false,
              stopReason: "cancelled",
              createdAtMs: 2000,
            },
          ],
          queuedInputs: [],
          models: [],
          permissionModes: [],
        },
        onRetryTurn: () => {},
      }),
    );
    expect(html).toContain('data-cds="InterruptedDivider"');
    expect(html).toContain("Interrupted by user");
    expect(html).toContain('data-cds="RetryTurnButton"');
    expect(html).toContain('data-cds="ThreadTopFade"');
  });

  it("omits redundant center workspace directory pill in EmptyThreadState (C-8)", () => {
    const html = renderToStaticMarkup(
      React.createElement(ThreadView, {
        conversation: {
          sessionId: "s-empty",
          cwd: "/Users/alice/secret-workspace-path",
          title: "New session",
          status: "idle",
          items: [],
          queuedInputs: [],
          models: [],
          permissionModes: [],
        },
      }),
    );
    expect(html).toContain("What are we building?");
    expect(html).not.toContain("/Users/alice/secret-workspace-path");
  });

  it("normalizes absolute diff paths relative to workspaceRoot (V-3) and capitalizes Allow Mare", () => {
    expect(
      normalizeDiffDisplayPath(
        "/Users/alice/repo/src/calc.py",
        "/Users/alice/repo",
      ),
    ).toBe("src/calc.py");
    expect(normalizeDiffDisplayPath("./src/calc.py", "/Users/alice/repo")).toBe(
      "src/calc.py",
    );
    expect(
      normalizeDiffDisplayPath("/opt/other/file.py", "/Users/alice/repo"),
    ).toBe("/opt/other/file.py");

    const diffHtml = renderToStaticMarkup(
      React.createElement(InlineDiffCard, {
        diff: {
          path: "/Users/alice/repo/src/calc.py",
          oldText: "a = 1",
          newText: "a = 2",
        },
        workspaceRoot: "/Users/alice/repo",
      }),
    );
    expect(diffHtml).toContain('<span class="font-medium">calc.py</span>');
    expect(diffHtml).toContain(">src/</span>");
    expect(diffHtml).not.toContain(">/Users/alice/repo/src/</span>");

    const approvalHtml = renderToStaticMarkup(
      React.createElement(ApprovalCard, {
        interaction: {
          kind: "approval",
          requestId: 9,
          sessionId: "s1",
          approvalKind: "tool",
          tool: "edit",
          cwd: "/Users/alice/repo",
          receivedAtMs: 1000,
        },
        onResolve: async () => {},
      }),
    );
    expect(approvalHtml).toContain("Allow Mare to use");
    expect(approvalHtml).not.toContain("Allow mare to use");
  });

  it("renders Run in Terminal button only on shell code blocks and searches thread rows for Cmd+F (F-2)", () => {
    expect(isRunnableShellLanguage("bash")).toBe(true);
    expect(isRunnableShellLanguage("sh")).toBe(true);
    expect(isRunnableShellLanguage("zsh")).toBe(true);
    expect(isRunnableShellLanguage("shell")).toBe(true);
    expect(isRunnableShellLanguage("console")).toBe(true);
    expect(isRunnableShellLanguage("ts")).toBe(false);
    expect(isRunnableShellLanguage("")).toBe(false);

    const bashHtml = renderToStaticMarkup(
      React.createElement(MarkdownView, {
        content: "```bash\nnpm test\n```",
        streaming: false,
      }),
    );
    expect(bashHtml).toContain('data-testid="codeblock-run-in-terminal"');

    const tsHtml = renderToStaticMarkup(
      React.createElement(MarkdownView, {
        content: "```ts\nconst x = 1;\n```",
        streaming: false,
      }),
    );
    expect(tsHtml).not.toContain('data-testid="codeblock-run-in-terminal"');

    const readTool = makeToolItem("t1", "read", { path: "src/calc.py" });
    readTool.tool.outputText = "def divide(a, b):";
    const rows = buildThreadRowsWithStructuralSharing(
      [
        { kind: "user", id: "u1", text: "Check divide function", createdAtMs: 1 },
        readTool,
        {
          kind: "assistant",
          id: "a1",
          text: "The divide helper handles divide-by-zero cleanly.",
          streaming: false,
          createdAtMs: 2,
        },
      ],
      [],
    );
    const matches = findMatchingThreadRows(rows, "divide");
    expect(matches.map((m) => ({ rowIndex: m.rowIndex, matchCount: m.matchCount }))).toEqual([
      { rowIndex: 0, matchCount: 1 },
      { rowIndex: 1, matchCount: 1 },
      { rowIndex: 2, matchCount: 2 },
    ]);
  });

  it("keeps MessageActions icon buttons hover-reveal at rest while keeping timestamp/tokens visible on settled turn (C-5)", () => {
    const html = renderToStaticMarkup(
      React.createElement(MessageActions, {
        copyText: "Done",
        alwaysVisible: true,
        showAssistantMeta: true,
        timestampMs: Date.now(),
        usage: { inputTokens: 100, outputTokens: 50 },
      }),
    );
    expect(html).toContain('data-cds="MessageActionButtons"');
    expect(html).toContain('data-cds="MessageActionButtons" class="flex items-center gap-1 opacity-0');
    expect(html).toContain("150 tok");
    // Metadata (`Just now`, `150 tok`) renders flush-left BEFORE hover-reveal action buttons (no blank left gap)
    expect(html.indexOf("150 tok")).toBeLessThan(
      html.indexOf('data-cds="MessageActionButtons"'),
    );
  });

  it("collapses long alternating thought/tool chains (>= 4 entries) into one TurnProcessSummary row in normal mode", () => {
    const longTurnItems = [
      { kind: "reasoning" as const, id: "r1", text: "Plan 1", streaming: false, durationMs: 2000, createdAtMs: 1 },
      makeToolItem("t1", "bash", { command: "ls" }),
      makeToolItem("t2", "bash", { command: "git status" }),
      { kind: "reasoning" as const, id: "r2", text: "Plan 2", streaming: false, durationMs: 3000, createdAtMs: 2 },
      makeToolItem("t3", "read", { path: "src/a.ts" }),
      makeToolItem("t4", "edit", { path: "src/a.ts" }),
    ];
    const entries = groupStatusItems(longTurnItems);
    expect(entries.length).toBeGreaterThanOrEqual(4);
    expect(shouldCollapseTurnProcess(longTurnItems, entries.length, "normal")).toBe(true);
    expect(shouldCollapseTurnProcess(longTurnItems, entries.length, "thinking")).toBe(false);
    expect(shouldCollapseTurnProcess(longTurnItems, entries.length, "verbose")).toBe(false);
    expect(shouldCollapseTurnProcess(longTurnItems.slice(0, 3), 2, "normal")).toBe(false);

    // Actively running / pending / awaiting_approval turns stay expanded
    const runningItems = [
      ...longTurnItems.slice(0, -1),
      { ...longTurnItems[5]!, tool: { ...(longTurnItems[5] as ToolTimelineItem).tool, status: "running" as const } },
    ];
    expect(shouldCollapseTurnProcess(runningItems, entries.length, "normal")).toBe(false);

    // Settled multi-step turns still collapse even when one or more tools errored
    const erroredItems = [
      ...longTurnItems.slice(0, -1),
      { ...longTurnItems[5]!, tool: { ...(longTurnItems[5] as ToolTimelineItem).tool, status: "error" as const, isError: true } },
    ];
    expect(shouldCollapseTurnProcess(erroredItems, entries.length, "normal")).toBe(true);
    expect(formatTurnProcessSummary(erroredItems, entries.length)).toBe(
      "Worked for 5.0s · edited 1 file, ran 2 commands, read 1 file · 1 error",
    );
    const erroredCollapsedHtml = renderToStaticMarkup(
      React.createElement(TurnStatus, {
        items: erroredItems,
        transcriptView: "normal",
      }),
    );
    expect(erroredCollapsedHtml).toContain('data-cds="TurnProcessSummary"');
    expect(erroredCollapsedHtml).toContain("· 1 error");
    expect(erroredCollapsedHtml).not.toContain('data-cds="TurnStatusStep"');

    const multiErrorItems = erroredItems.map((it, idx) =>
      idx === 1 && it.kind === "tool"
        ? { ...it, tool: { ...it.tool, status: "error" as const, isError: true } }
        : it,
    );
    expect(formatTurnProcessSummary(multiErrorItems, entries.length)).toBe(
      "Worked for 5.0s · edited 1 file, ran 2 commands, read 1 file · 2 errors",
    );

    const summaryWithDuration = formatTurnProcessSummary(longTurnItems, entries.length);
    expect(summaryWithDuration).toBe(
      "Worked for 5.0s · edited 1 file, ran 2 commands, read 1 file",
    );

    const noDurationItems = longTurnItems.map((it) =>
      it.kind === "reasoning" ? { ...it, durationMs: undefined } : it,
    );
    expect(formatTurnProcessSummary(noDurationItems, entries.length)).toBe(
      `Edited 1 file, ran 2 commands, read 1 file · ${entries.length} steps`,
    );

    const collapsedHtml = renderToStaticMarkup(
      React.createElement(TurnStatus, {
        items: longTurnItems,
        transcriptView: "normal",
      }),
    );
    expect(collapsedHtml).toContain('data-cds="TurnProcessSummary"');
    expect(collapsedHtml).toContain("Worked for 5.0s");
    // Individual Thought/tool rows are deferred until expanded
    expect(collapsedHtml).not.toContain('data-cds="TurnStatusStep"');

    const thinkingModeHtml = renderToStaticMarkup(
      React.createElement(TurnStatus, {
        items: longTurnItems,
        transcriptView: "thinking",
      }),
    );
    expect(thinkingModeHtml).not.toContain('data-cds="TurnProcessSummary"');
    expect(thinkingModeHtml).toContain('data-cds="TurnStatusStep"');
  });

  it("blocks Cmd+F interception inside inputs, docked right pane, xterm, and dialogs while allowing canvas and FindBar", () => {
    const makeNode = (opts: {
      inFindBar?: boolean;
      editable?: boolean;
      matchedSelector?: boolean;
    }) => ({
      isContentEditable: Boolean(opts.editable),
      matches: () => Boolean(opts.matchedSelector),
      closest: (sel: string) => {
        if (sel.includes("ThreadFindBar")) return opts.inFindBar ? {} : null;
        return opts.matchedSelector ? {} : null;
      },
    });

    // Normal canvas element -> intercept
    expect(shouldInterceptThreadFind(makeNode({}) as unknown as EventTarget)).toBe(true);
    // Already inside ThreadFindBar input -> keep intercepting (re-select query)
    expect(
      shouldInterceptThreadFind(
        makeNode({ inFindBar: true, matchedSelector: true }) as unknown as EventTarget,
      ),
    ).toBe(true);
    // Input / docked right pane / xterm / dialog -> DO NOT intercept
    expect(
      shouldInterceptThreadFind(
        makeNode({ matchedSelector: true }) as unknown as EventTarget,
      ),
    ).toBe(false);
    expect(
      shouldInterceptThreadFind(
        makeNode({}) as unknown as EventTarget,
        makeNode({ editable: true }) as unknown as Element,
      ),
    ).toBe(false);
  });

  it("wraps multi-column CJK/English GFM tables in a horizontal-scroll .mare-table-wrap container", () => {
    const md = [
      "| 字段 | 类型 | 默认值 | 说明 |",
      "| --- | --- | --- | --- |",
      "| `timeoutMs` | `number` | `30000` | 请求超时时间（毫秒） |",
      "| `retries` | `number` | `3` | 失败后的最大重试次数 |",
    ].join("\n");
    const html = renderToStaticMarkup(
      React.createElement(MarkdownView, { content: md, streaming: false }),
    );
    expect(html).toContain('class="mare-table-wrap max-w-full overflow-x-auto"');
    expect(html).toContain('data-cds="Table"');
    expect(html).toContain("<table>");
    expect(html).toContain("请求超时时间（毫秒）");
  });
});

describe("parseLeadingSlashCommand & UserMessage slash command pill", () => {
  const sampleCommands: Array<SlashCommandInfo & { source?: string }> = [
    {
      name: "skill:zot",
      description: "Query, read, and annotate the local Zotero research library.",
      source: "skill",
    },
    {
      name: "btw",
      description: "Ask a quick ephemeral side question without interrupting the main turn.",
      args: "[question]",
      source: "built-in",
    },
    {
      name: "deploy",
      description: "Trigger workspace deployment checks.",
      source: "plugin",
    },
  ];

  it("parses /zot hi and /skill:zot hi against registered skill:zot command metadata", () => {
    expect(parseLeadingSlashCommand("/zot hi", sampleCommands)).toEqual({
      displayName: "zot",
      rawName: "skill:zot",
      description:
        "Query, read, and annotate the local Zotero research library.",
      sourceLabel: "skill",
      rest: "hi",
    });

    expect(parseLeadingSlashCommand("/skill:zot hi", sampleCommands)).toEqual({
      displayName: "zot",
      rawName: "skill:zot",
      description:
        "Query, read, and annotate the local Zotero research library.",
      sourceLabel: "skill",
      rest: "hi",
    });
  });

  it("strips Mare expanded <skill> XML wrapper, derives user/project source, and preserves trailing args", () => {
    const userExpanded =
      '<skill name="zot" location="/Users/demo/.claude/skills/zot/SKILL.md">\n# Long Skill Instructions\nNever show this raw XML in the user bubble.\n</skill>\n\nhi';
    const parsedUser = parseLeadingSlashCommand(
      userExpanded,
      sampleCommands,
      "/Users/demo/projects/app",
    );
    expect(parsedUser).toEqual({
      displayName: "zot",
      rawName: "skill:zot",
      description:
        "Query, read, and annotate the local Zotero research library.",
      sourceLabel: "user",
      rest: "hi",
      isExpandedSkill: true,
    });

    const projectExpanded =
      '<skill name="zot" location="/Users/demo/projects/app/.mare/skills/zot/SKILL.md">instructions</skill>\n\nsummarize paper';
    const parsedProject = parseLeadingSlashCommand(
      projectExpanded,
      sampleCommands,
      "/Users/demo/projects/app",
    );
    expect(parsedProject?.sourceLabel).toBe("project");
    expect(parsedProject?.displayName).toBe("zot");
    expect(parsedProject?.rest).toBe("summarize paper");

    // Turn navigator preview strips raw XML into clean `/zot hi`
    const turns = extractUserTurns([
      {
        kind: "user",
        key: "u-1",
        item: { id: "u-1", text: userExpanded, createdAtMs: 1000 },
      },
    ]);
    expect(turns[0]?.preview).toBe("/zot hi");
  });

  it("parses built-in /btw quick question even without commands list and rejects file paths", () => {
    expect(parseLeadingSlashCommand("/btw quick question", sampleCommands)).toEqual({
      displayName: "btw",
      rawName: "btw",
      description:
        "Ask a quick ephemeral side question without interrupting the main turn.",
      sourceLabel: "built-in",
      rest: "quick question",
    });

    expect(parseLeadingSlashCommand("/btw quick question")).toEqual({
      displayName: "btw",
      rawName: "btw",
      description: undefined,
      sourceLabel: "built-in",
      rest: "quick question",
    });

    // Must never match POSIX file paths or unrecognized slash tokens
    expect(
      parseLeadingSlashCommand("/Users/demo/project/src/index.ts", sampleCommands),
    ).toBeNull();
    expect(parseLeadingSlashCommand("/etc/hosts check", sampleCommands)).toBeNull();
    expect(parseLeadingSlashCommand("/unknowncmd hello", sampleCommands)).toBeNull();
  });

  it("renders inline soft-blue slash pill in UserMessage without exposing raw <skill> XML", () => {
    const expandedText =
      '<skill name="zot" location="/Users/demo/.claude/skills/zot/SKILL.md">\nSECRET_XML_BODY\n</skill>\n\nhi';
    const item: UserTimelineItem = {
      id: "u-skill-1",
      kind: "user",
      text: expandedText,
      createdAtMs: 1_700_000_000_000,
    };
    const html = renderToStaticMarkup(
      React.createElement(UserMessage, {
        item,
        slashCommands: sampleCommands,
        workspaceRoot: "/Users/demo/projects/app",
      }),
    );
    expect(html).toContain('data-cds="SlashCommandPill"');
    expect(html).toContain('class="mare-slash-pill"');
    expect(html).toContain(">/zot<");
    expect(html).toContain("hi");
    expect(html).not.toContain("SECRET_XML_BODY");
    expect(html).not.toContain("<skill");

    // Plain file path renders normally without a slash pill
    const pathHtml = renderToStaticMarkup(
      React.createElement(UserMessage, {
        item: {
          ...item,
          id: "u-path-1",
          text: "/Users/demo/project/src/index.ts",
        },
        slashCommands: sampleCommands,
      }),
    );
    expect(pathHtml).not.toContain('data-cds="SlashCommandPill"');
    expect(pathHtml).toContain("/Users/demo/project/src/index.ts");
  });
});

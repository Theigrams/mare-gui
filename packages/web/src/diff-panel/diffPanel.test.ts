import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { ChangesSource, WorkspaceChangesSnapshot } from "@mare-gui/contracts";
import { loadHljs } from "../conversation/highlight.js";
import { DiffPanel } from "./DiffPanel.js";
import {
  FileDiffView,
  buildAskDiffText,
  formatHunkLineRange,
  normalizeDisplayPath,
} from "./FileDiffView.js";
import {
  MAX_DIFF_HIGHLIGHT_CHARS,
  MAX_DIFF_HIGHLIGHT_LINES,
  applyInlineHighlightsToHtml,
  highlightDiffHunks,
} from "./diffHighlight.js";
import { buildSingleHunkPatch, parseUnifiedDiff } from "./parseDiff.js";

describe("diff-panel helpers", () => {
  it("normalizes absolute workspace paths into clean workspace-relative paths", () => {
    expect(
      normalizeDisplayPath("/Users/alice/repo/src/calc.py", "/Users/alice/repo"),
    ).toBe("src/calc.py");
    expect(
      normalizeDisplayPath("/Users/alice/repo/src/calc.py", "/Users/alice/repo/"),
    ).toBe("src/calc.py");
    expect(normalizeDisplayPath("./src/calc.py", "/Users/alice/repo")).toBe(
      "src/calc.py",
    );
    expect(normalizeDisplayPath("src/calc.py", "/Users/alice/repo")).toBe(
      "src/calc.py",
    );
  });

  it("formats Ask composer reference strings for files and hunks", () => {
    expect(buildAskDiffText("src/calc.py")).toBe("@src/calc.py ");
    expect(
      buildAskDiffText("src/calc.py", {
        oldStart: 4,
        oldCount: 5,
        newStart: 4,
        newCount: 9,
      }),
    ).toBe("@src/calc.py:L4-L12 ");
    expect(
      formatHunkLineRange({
        oldStart: 10,
        oldCount: 1,
        newStart: 10,
        newCount: 1,
      }),
    ).toBe(":L10");
    // Pure deletion hunk falls back to oldStart/oldCount
    expect(
      formatHunkLineRange({
        oldStart: 7,
        oldCount: 3,
        newStart: 6,
        newCount: 0,
      }),
    ).toBe(":L7-L9");
  });

  it("reconstructs a valid single-hunk unified patch from a multi-hunk diff", () => {
    const raw = [
      "--- a/src/calc.py",
      "+++ b/src/calc.py",
      "@@ -1,3 +1,3 @@",
      " a",
      "-b",
      "+b2",
      " c",
      "@@ -18,3 +18,3 @@",
      " x",
      "-y",
      "+y2",
      " z",
      "",
    ].join("\n");

    const parsed = parseUnifiedDiff(raw);
    expect(parsed.hunks).toHaveLength(2);

    const secondPatch = buildSingleHunkPatch(
      "src/calc.py",
      parsed.hunks[1]!,
      parsed,
    );
    expect(secondPatch).toBe(
      [
        "--- a/src/calc.py",
        "+++ b/src/calc.py",
        "@@ -18,3 +18,3 @@",
        " x",
        "-y",
        "+y2",
        " z",
        "",
      ].join("\n"),
    );
  });

  it("omits the floating Unified/Split strip on Working tree clean and keeps Refresh in the empty state", () => {
    const cleanSnap: WorkspaceChangesSnapshot = {
      workspaceRoot: "/Users/alice/repo",
      isGitRepo: true,
      notGitRepo: false,
      branch: "main",
      files: [],
      totalAdditions: 0,
      totalDeletions: 0,
      truncated: false,
      generatedAtMs: 1,
    };
    const stubSource: ChangesSource = {
      listChanges: async () => cleanSnap,
      getFilePatch: async () => ({
        workspaceRoot: "/Users/alice/repo",
        filePath: "",
        staged: false,
        patch: "",
        binary: false,
        truncated: false,
        additions: 0,
        deletions: 0,
      }),
    };

    const html = renderToStaticMarkup(
      createElement(DiffPanel, {
        snapshot: cleanSnap,
        loading: false,
        changesSource: stubSource,
        onRefresh: () => {},
        embedded: true,
      }),
    );

    expect(html).toContain("Working tree clean");
    expect(html).not.toContain('aria-label="Diff layout mode"');
    expect(html).toContain('aria-label="Refresh workspace changes"');
  });

  it("renders a single-line decluttered FileDiffView header with at most Discard/Unstage + More actions menu", () => {
    const unstagedHtml = renderToStaticMarkup(
      createElement(FileDiffView, {
        file: {
          path: "/Users/alice/repo/src/calc.py",
          section: "unstaged",
          status: "modified",
          additions: 3,
          deletions: 1,
          binary: false,
          truncated: false,
        },
        workspaceRoot: "/Users/alice/repo",
        patchResult: {
          workspaceRoot: "/Users/alice/repo",
          filePath: "src/calc.py",
          staged: false,
          patch: "--- a/src/calc.py\n+++ b/src/calc.py\n@@ -1,2 +1,3 @@\n a\n+b\n c\n",
          binary: false,
          truncated: false,
          additions: 1,
          deletions: 0,
        },
        loading: false,
        viewMode: "unified",
        showViewControlsInMenu: true,
        onChangeViewMode: () => {},
        onRefresh: () => {},
        onOpenFile: () => {},
        onDiscardFile: async () => {},
        onDiscardHunk: async () => {},
      }),
    );

    expect(unstagedHtml).toContain("flex-nowrap");
    expect(unstagedHtml).toContain("calc.py");
    expect(unstagedHtml).toContain("src/");
    expect(unstagedHtml).not.toContain("/Users/alice/repo/");
    expect(unstagedHtml).toContain('aria-label="Discard file changes"');
    expect(unstagedHtml).toContain('aria-label="More file actions"');
    // Secondary actions must be tucked inside the overflow menu, not inline in the file header
    expect(unstagedHtml).not.toContain('aria-label="Copy file path"');
    expect(unstagedHtml).not.toContain('aria-label="Copy diff"');
    expect(unstagedHtml).not.toContain('aria-label="Open file in editor"');
    expect(unstagedHtml).not.toContain('aria-label="Diff layout mode"');

    const stagedHtml = renderToStaticMarkup(
      createElement(FileDiffView, {
        file: {
          path: "src/calc.py",
          section: "staged",
          status: "modified",
          additions: 1,
          deletions: 0,
          binary: false,
          truncated: false,
        },
        workspaceRoot: "/Users/alice/repo",
        patchResult: null,
        loading: false,
        viewMode: "unified",
        onDiscardFile: async () => {},
      }),
    );
    expect(stagedHtml).toContain('aria-label="Unstage file"');
    expect(stagedHtml).not.toContain('aria-label="Discard file changes"');
  });
});

describe("diff-panel syntax highlighting", () => {
  it("wraps intraline word-diff ranges over syntax HTML with entities without breaking spans", () => {
    const highlighted =
      '<span class="hljs-keyword">const</span> ok = a &lt;= b &amp;&amp; c &gt;= d &amp;&amp; s === <span class="hljs-string">&quot;it&#x27;s&quot;</span>;';
    const spans = [
      { text: "const ok = a ", changed: false },
      { text: "<=", changed: true },
      { text: " b && c ", changed: false },
      { text: ">=", changed: true },
      { text: ' d && s === "it\'', changed: false },
      { text: "s", changed: true },
      { text: '";', changed: false },
    ];

    const wrapped = applyInlineHighlightsToHtml(
      highlighted,
      spans,
      "epitaxy-word-add",
    );

    expect(wrapped).toBe(
      '<span class="hljs-keyword">const</span> ok = a <mark class="epitaxy-word-add">&lt;=</mark> b &amp;&amp; c <mark class="epitaxy-word-add">&gt;=</mark> d &amp;&amp; s === <span class="hljs-string">&quot;it&#x27;<mark class="epitaxy-word-add">s</mark>&quot;</span>;',
    );

    // Cross-tag changed range closes and reopens <mark> cleanly around <span> boundaries
    const crossTagHtml =
      '<span class="hljs-keyword">let</span> count = <span class="hljs-number">42</span>;';
    const crossTagWrapped = applyInlineHighlightsToHtml(
      crossTagHtml,
      [
        { text: "let count", changed: true },
        { text: " = 42;", changed: false },
      ],
      "epitaxy-word-add",
    );
    expect(crossTagWrapped).toBe(
      '<span class="hljs-keyword"><mark class="epitaxy-word-add">let</mark></span><mark class="epitaxy-word-add"> count</mark> = <span class="hljs-number">42</span>;',
    );
  });

  it("renders syntax highlighting in both Unified and Split views with balanced multiline comments and word diffs", async () => {
    const hljs = await loadHljs();
    expect(hljs).not.toBeNull();

    const tsPatch = [
      "--- a/src/example.ts",
      "+++ b/src/example.ts",
      "@@ -1,5 +1,6 @@",
      " /*",
      "  * Multiline header comment",
      "  */",
      "-const limit = a < b && c > d;",
      "+const maxLimit = a <= b && c >= d;",
      '+const label = "ready";',
      " export { maxLimit };",
      "",
    ].join("\n");

    const file = {
      path: "/Users/alice/repo/src/example.ts",
      section: "unstaged" as const,
      status: "modified" as const,
      additions: 2,
      deletions: 1,
      binary: false,
      truncated: false,
    };
    const patchResult = {
      workspaceRoot: "/Users/alice/repo",
      filePath: "src/example.ts",
      staged: false,
      patch: tsPatch,
      binary: false,
      truncated: false,
      additions: 2,
      deletions: 1,
    };

    const unifiedHtml = renderToStaticMarkup(
      createElement(FileDiffView, {
        file,
        workspaceRoot: "/Users/alice/repo",
        patchResult,
        loading: false,
        viewMode: "unified",
      }),
    );

    expect(unifiedHtml).toContain("mare-syntax");
    expect(unifiedHtml).toContain('data-syntax-highlighted="true"');
    expect(unifiedHtml).toContain('data-language="typescript"');
    expect(unifiedHtml).toContain("hljs-keyword");
    expect(unifiedHtml).toContain("hljs-comment");
    expect(unifiedHtml).toContain("hljs-string");
    expect(unifiedHtml).toContain('<mark class="epitaxy-word-del">');
    expect(unifiedHtml).toContain('<mark class="epitaxy-word-add">');
    expect(unifiedHtml).toContain("&lt;=");
    expect(unifiedHtml).toContain("&gt;=");

    const splitHtml = renderToStaticMarkup(
      createElement(FileDiffView, {
        file,
        workspaceRoot: "/Users/alice/repo",
        patchResult,
        loading: false,
        viewMode: "split",
      }),
    );

    expect(splitHtml).toContain("mare-syntax");
    expect(splitHtml).toContain('data-syntax-highlighted="true"');
    expect(splitHtml).toContain('data-language="typescript"');
    expect(splitHtml).toContain("epitaxy-diff-split");
    expect(splitHtml).toContain("hljs-keyword");
    expect(splitHtml).toContain("hljs-comment");
    expect(splitHtml).toContain("hljs-string");
    expect(splitHtml).toContain('<mark class="epitaxy-word-del">');
    expect(splitHtml).toContain('<mark class="epitaxy-word-add">');
  });

  it("falls back cleanly to plain text for oversized patches exceeding char or line limits", async () => {
    const hljs = await loadHljs();
    expect(hljs).not.toBeNull();

    // 1. Oversized character patch (> MAX_DIFF_HIGHLIGHT_CHARS)
    const hugeLine = `const payload = "${"a".repeat(MAX_DIFF_HIGHLIGHT_CHARS + 32)}";`;
    const hugePatch = [
      "--- a/src/huge.ts",
      "+++ b/src/huge.ts",
      "@@ -1,1 +1,1 @@",
      `-${hugeLine}`,
      `+${hugeLine}`,
      "",
    ].join("\n");

    const hugeParsed = parseUnifiedDiff(hugePatch);
    expect(
      highlightDiffHunks(hljs, hugeParsed.hunks, "typescript", hugePatch.length),
    ).toBeNull();

    const hugeHtml = renderToStaticMarkup(
      createElement(FileDiffView, {
        file: {
          path: "src/huge.ts",
          section: "unstaged",
          status: "modified",
          additions: 1,
          deletions: 1,
          binary: false,
          truncated: false,
        },
        patchResult: {
          workspaceRoot: "/Users/alice/repo",
          filePath: "src/huge.ts",
          staged: false,
          patch: hugePatch,
          binary: false,
          truncated: false,
          additions: 1,
          deletions: 1,
        },
        loading: false,
        viewMode: "unified",
      }),
    );
    expect(hugeHtml).toContain('data-syntax-highlighted="false"');
    expect(hugeHtml).not.toContain("hljs-keyword");

    // 2. Oversized line count (> MAX_DIFF_HIGHLIGHT_LINES)
    const manyLinesCount = MAX_DIFF_HIGHLIGHT_LINES + 5;
    const manyLinesBody = Array.from(
      { length: manyLinesCount },
      (_, idx) => `+const x${idx} = ${idx};`,
    ).join("\n");
    const manyLinesPatch = `--- /dev/null\n+++ b/src/many.ts\n@@ -0,0 +1,${manyLinesCount} @@\n${manyLinesBody}\n`;
    const manyParsed = parseUnifiedDiff(manyLinesPatch);
    expect(
      highlightDiffHunks(hljs, manyParsed.hunks, "typescript", manyLinesPatch.length),
    ).toBeNull();
  });
});

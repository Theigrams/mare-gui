import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { MarkdownView } from "../conversation/MarkdownView.js";
import { inferLanguageFromPath, loadHljs } from "../conversation/highlight.js";
import { parseFileReference } from "../conversation/markdownUtils.js";
import {
  buildFallbackFileCandidates,
  buildSiblingRepoCandidates,
  classifyFileReadError,
  findFileBySuffixBfs,
  getDefaultMarkdownViewMode,
  getSafeParentForSiblingLookup,
  highlightFileLines,
  isFileNotFoundError,
  isMarkdownFilePath,
  MAX_FILE_HIGHLIGHT_CHARS,
  MAX_FILE_HIGHLIGHT_LINES,
  parseFileFilterQuery,
  parseMarkdownFrontmatter,
  resolveMarkdownRelativeLink,
} from "./markdownFilePreview.js";
import { resolvePreviewSandboxPolicy } from "./WebPreviewView.js";
import { WorkspaceRightPane } from "./WorkspaceRightPane.js";

describe("isMarkdownFilePath & getDefaultMarkdownViewMode", () => {
  it("matches all markdown extensions case-insensitively and rejects non-markdown files", () => {
    expect(isMarkdownFilePath("README.md")).toBe(true);
    expect(isMarkdownFilePath("/repo/docs/GUIDE.MD")).toBe(true);
    expect(isMarkdownFilePath("notes/spec.markdown")).toBe(true);
    expect(isMarkdownFilePath("pages/home.mdx")).toBe(true);
    expect(isMarkdownFilePath("draft.mdown")).toBe(true);
    expect(isMarkdownFilePath("docs\\overview.MKD")).toBe(true);

    expect(isMarkdownFilePath("src/index.ts")).toBe(false);
    expect(isMarkdownFilePath("README.md.bak")).toBe(false);
    expect(isMarkdownFilePath(".md")).toBe(false);
    expect(isMarkdownFilePath("markdown")).toBe(false);
    expect(isMarkdownFilePath(null)).toBe(false);
  });

  it("defaults markdown files to preview unless an explicit target line is requested", () => {
    expect(getDefaultMarkdownViewMode("/repo/README.md")).toBe("preview");
    expect(getDefaultMarkdownViewMode("/repo/README.md", null)).toBe("preview");
    expect(getDefaultMarkdownViewMode("/repo/README.md", 42)).toBe("code");
    expect(getDefaultMarkdownViewMode("/repo/src/app.ts")).toBe("code");
    expect(getDefaultMarkdownViewMode("/repo/src/app.ts", 10)).toBe("code");
  });
});

describe("parseMarkdownFrontmatter", () => {
  it("extracts valid YAML frontmatter key-value pairs, lists, and body cleanly", () => {
    const src = [
      "---",
      'title: "Architecture Guide"',
      "author: Alice",
      "tags: [design, markdown]",
      "reviewers:",
      "  - Bob",
      "  - Carol",
      "---",
      "",
      "# Architecture Guide",
      "",
      "Body content here.",
    ].join("\n");

    const parsed = parseMarkdownFrontmatter(src);
    expect(parsed.frontmatter).toEqual([
      { key: "title", value: "Architecture Guide" },
      { key: "author", value: "Alice" },
      { key: "tags", value: "design, markdown" },
      { key: "reviewers", value: "Bob, Carol" },
    ]);
    expect(parsed.body).toBe("# Architecture Guide\n\nBody content here.");
  });

  it("does not mistake a leading horizontal rule (---) for YAML frontmatter", () => {
    const hrDoc = [
      "---",
      "",
      "First section text",
      "",
      "---",
      "",
      "Second section text",
    ].join("\n");

    const parsed = parseMarkdownFrontmatter(hrDoc);
    expect(parsed.frontmatter).toBeNull();
    expect(parsed.rawFrontmatter).toBeNull();
    expect(parsed.body).toBe(hrDoc);
  });

  it("does not treat unclosed --- delimiters or empty --- blocks as frontmatter", () => {
    const unclosed = "---\ntitle: Draft\nauthor: Alice\n\n# Heading";
    expect(parseMarkdownFrontmatter(unclosed).frontmatter).toBeNull();
    expect(parseMarkdownFrontmatter(unclosed).body).toBe(unclosed);

    const emptyBlock = "---\n\n---\n\n# Heading";
    expect(parseMarkdownFrontmatter(emptyBlock).frontmatter).toBeNull();
    expect(parseMarkdownFrontmatter(emptyBlock).body).toBe(emptyBlock);
  });

  it("renders extracted body cleanly via MarkdownView without stray <hr> from frontmatter", () => {
    const doc = "---\ntitle: Spec\n---\n\n# Spec\n\nFormula $E = mc^2$.";
    const parsed = parseMarkdownFrontmatter(doc);
    const html = renderToStaticMarkup(
      React.createElement(MarkdownView, {
        content: parsed.body,
        streaming: false,
      }),
    );
    expect(html).not.toContain("<hr");
    expect(html).toContain("<h1>Spec</h1>");
    expect(html).toContain("katex");
  });
});

describe("resolveMarkdownRelativeLink", () => {
  const currentFile = "/Users/alice/repo/docs/guides/intro.md";
  const workspaceRoot = "/Users/alice/repo";

  it("resolves sibling, parent, and nested relative links from a nested markdown file", () => {
    expect(
      resolveMarkdownRelativeLink(currentFile, "./other.md", workspaceRoot),
    ).toEqual({ path: "/Users/alice/repo/docs/guides/other.md" });

    expect(
      resolveMarkdownRelativeLink(currentFile, "../README.md", workspaceRoot),
    ).toEqual({ path: "/Users/alice/repo/docs/README.md" });

    expect(
      resolveMarkdownRelativeLink(
        currentFile,
        "../../packages/web/src/App.tsx:42",
        workspaceRoot,
      ),
    ).toEqual({
      path: "/Users/alice/repo/packages/web/src/App.tsx",
      line: 42,
    });

    expect(
      resolveMarkdownRelativeLink(
        currentFile,
        "api/rpc.md#L18-L25",
        workspaceRoot,
      ),
    ).toEqual({
      path: "/Users/alice/repo/docs/guides/api/rpc.md",
      line: 18,
    });
  });

  it("handles heading anchors, percent-encoded paths, repo-root paths, and file:// URIs", () => {
    expect(
      resolveMarkdownRelativeLink(
        currentFile,
        "./setup.md#installation",
        workspaceRoot,
      ),
    ).toEqual({ path: "/Users/alice/repo/docs/guides/setup.md" });

    expect(
      resolveMarkdownRelativeLink(
        currentFile,
        "./My%20Notes.md",
        workspaceRoot,
      ),
    ).toEqual({ path: "/Users/alice/repo/docs/guides/My Notes.md" });

    expect(
      resolveMarkdownRelativeLink(currentFile, "/README.md", workspaceRoot),
    ).toEqual({ path: "/Users/alice/repo/README.md" });

    expect(
      resolveMarkdownRelativeLink(
        currentFile,
        "file:///Users/alice/repo/CHANGELOG.md#L10",
        workspaceRoot,
      ),
    ).toEqual({ path: "/Users/alice/repo/CHANGELOG.md", line: 10 });
  });

  it("returns null for external URLs and same-document anchors", () => {
    expect(
      resolveMarkdownRelativeLink(
        currentFile,
        "https://example.com/docs",
        workspaceRoot,
      ),
    ).toBeNull();
    expect(
      resolveMarkdownRelativeLink(
        currentFile,
        "mailto:test@example.com",
        workspaceRoot,
      ),
    ).toBeNull();
    expect(
      resolveMarkdownRelativeLink(currentFile, "#overview", workspaceRoot),
    ).toBeNull();

    // MarkdownView's parseFileReference recognizes markdown anchors & image links cleanly
    expect(parseFileReference("./setup.md#installation")).toEqual({
      path: "./setup.md",
    });
    expect(parseFileReference("./notes.mdown")).toEqual({
      path: "./notes.mdown",
    });
    expect(parseFileReference("./diagram.png")).toEqual({
      path: "./diagram.png",
    });
  });
});

describe("buildFallbackFileCandidates & isFileNotFoundError", () => {
  it("walks upward strictly within repo scope (max 2 levels) and never probes user container/home dirs", () => {
    const root = "/Users/alice/projects/umbrella/mare-gui/apps/desktop";
    const target = `${root}/packages/web/src/store/liveController.ts`;
    const candidates = buildFallbackFileCandidates(target, root);

    expect(candidates).toEqual([
      "/Users/alice/projects/umbrella/mare-gui/apps/packages/web/src/store/liveController.ts",
      "/Users/alice/projects/umbrella/mare-gui/packages/web/src/store/liveController.ts",
    ]);

    // Never probes `/Users/alice/projects/...`, `/Users/alice/...`, or `/Users/...`
    const shallowRoot = "/Users/alice/projects/umbrella";
    const shallowTarget = `${shallowRoot}/packages/web/src/store/liveController.ts`;
    const shallowCandidates = buildFallbackFileCandidates(
      shallowTarget,
      shallowRoot,
    );
    expect(shallowCandidates).toEqual([]);
  });

  it("disables fallback probing on explicit file-tree clicks and explicit absolute paths", () => {
    const root = "/Users/alice/projects/umbrella/mare-gui/apps/desktop";
    const target = `${root}/packages/web/src/store/liveController.ts`;
    expect(buildFallbackFileCandidates(target, root, ["sub"], "tree")).toEqual(
      [],
    );
    expect(
      buildFallbackFileCandidates(target, root, ["sub"], "absolute"),
    ).toEqual([]);
  });

  it("appends non-hidden 1-level child directory candidates for umbrella workspaces", () => {
    const root = "/Users/alice/projects/umbrella";
    const target = `${root}/packages/web/src/store/liveController.ts`;
    const candidates = buildFallbackFileCandidates(target, root, [
      ".git",
      "node_modules",
      "mare",
      "mare-gui",
    ]);

    expect(candidates).toContain(
      "/Users/alice/projects/umbrella/mare/packages/web/src/store/liveController.ts",
    );
    expect(candidates).toContain(
      "/Users/alice/projects/umbrella/mare-gui/packages/web/src/store/liveController.ts",
    );
    expect(candidates.some((c) => c.includes("/.git/"))).toBe(false);
    expect(candidates.some((c) => c.includes("/node_modules/"))).toBe(false);
  });

  it("returns empty array for absolute paths outside workspaceRoot", () => {
    expect(
      buildFallbackFileCandidates(
        "/Users/other/repo/README.md",
        "/Users/alice/projects/umbrella/mare-gui",
        ["apps", "packages"],
      ),
    ).toEqual([]);
    expect(buildFallbackFileCandidates("/tmp/foo.ts", null)).toEqual([]);
  });

  it("detects fs.not_found / ENOENT errors without matching unrelated failures", () => {
    expect(
      isFileNotFoundError(new Error("RPC fs.read failed [fs.not_found]")),
    ).toBe(true);
    expect(
      isFileNotFoundError(new Error("ENOENT: no such file or directory")),
    ).toBe(true);
    expect(isFileNotFoundError(new Error("EACCES: permission denied"))).toBe(
      false,
    );
  });
});

describe("resolvePreviewSandboxPolicy (B-13)", () => {
  it("blocks same-origin URLs and never combines allow-scripts + allow-same-origin on same origin", () => {
    const sameOrigin = resolvePreviewSandboxPolicy(
      "http://127.0.0.1:4199/settings",
      "http://127.0.0.1:4199",
    );
    expect(sameOrigin.blocked).toBe(true);
    expect(sameOrigin.sandbox).not.toContain("allow-same-origin");

    const crossOrigin = resolvePreviewSandboxPolicy(
      "http://localhost:5173",
      "http://127.0.0.1:4199",
    );
    expect(crossOrigin.blocked).toBe(false);
    expect(crossOrigin.sandbox).toContain("allow-scripts");
    expect(crossOrigin.sandbox).toContain("allow-same-origin");
  });
});

describe("parseFileFilterQuery (C-4) & WorkspaceRightPane header (C-2)", () => {
  it("parses filename filter queries vs ? in-file content search queries", () => {
    expect(parseFileFilterQuery("calc.py")).toEqual({
      mode: "filter",
      term: "calc.py",
    });
    expect(parseFileFilterQuery("? divide")).toEqual({
      mode: "content",
      term: "divide",
    });
    expect(parseFileFilterQuery("  ?   ")).toEqual({
      mode: "content",
      term: "",
    });
  });

  it("renders compact floating header with expand/restore toggle button", () => {
    const html = renderToStaticMarkup(
      React.createElement(WorkspaceRightPane, {
        activeView: "files",
        onSelectView: () => {},
        onClose: () => {},
        changesContent: null,
        workspaceRoot: "/repo",
        fs: {
          listDir: async () => [],
          readFile: async () => ({
            path: "/repo/a.txt",
            content: "",
            base64: "",
            size: 0,
            isBinary: false,
          }),
        },
      }),
    );
    expect(html).toContain('data-testid="right-pane-toggle-expand"');
    expect(html).toContain("Filter, or ? to search in files");
  });
});

describe("Deep BFS fallback, sibling-repo fallback & calm error classification", () => {
  it("resolves bare basenames and partial suffixes via bounded workspace BFS while skipping node_modules/.git", async () => {
    const tree: Record<string, Array<{ name: string; isDirectory: boolean; isFile: boolean }>> = {
      "/repo": [
        { name: ".git", isDirectory: true, isFile: false },
        { name: "node_modules", isDirectory: true, isFile: false },
        { name: "packages", isDirectory: true, isFile: false },
      ],
      "/repo/node_modules": [
        { name: "liveController.ts", isDirectory: false, isFile: true },
      ],
      "/repo/packages": [
        { name: "web", isDirectory: true, isFile: false },
      ],
      "/repo/packages/web": [
        { name: "src", isDirectory: true, isFile: false },
      ],
      "/repo/packages/web/src": [
        { name: "store", isDirectory: true, isFile: false },
      ],
      "/repo/packages/web/src/store": [
        { name: "liveController.ts", isDirectory: false, isFile: true },
      ],
    };
    const listDir = async (dir: string) =>
      (tree[dir] ?? []).map((e) => ({
        ...e,
        path: `${dir}/${e.name}`,
      }));

    expect(
      await findFileBySuffixBfs("/repo", "liveController.ts", listDir),
    ).toBe("/repo/packages/web/src/store/liveController.ts");

    expect(
      await findFileBySuffixBfs("/repo", "store/liveController.ts", listDir),
    ).toBe("/repo/packages/web/src/store/liveController.ts");

    expect(await findFileBySuffixBfs("/repo", "nonexistent.ts", listDir)).toBeNull();
  });

  it("builds sibling-repo candidates under safe parent container and refuses shallow user folders", () => {
    expect(
      getSafeParentForSiblingLookup("/Users/alice/projects/umbrella/mare-gui"),
    ).toBe("/Users/alice/projects/umbrella");
    expect(
      getSafeParentForSiblingLookup("/Users/alice/projects/umbrella"),
    ).toBeNull();

    const siblings = buildSiblingRepoCandidates(
      "/Users/alice/projects/umbrella/mare-gui/crates/mare-protocol/schema.json",
      "/Users/alice/projects/umbrella/mare-gui",
      [".git", "mare-gui", "mare", "node_modules"],
    );
    expect(siblings).toEqual([
      "/Users/alice/projects/umbrella/mare/crates/mare-protocol/schema.json",
    ]);
  });

  it("classifies raw RPC fs.read errors into calm human-readable states", () => {
    const notFound = classifyFileReadError(
      new Error("RPC fs.read failed [fs.not_found]: fs.read '/x/foo.ts' (os error 2)"),
    );
    expect(notFound.kind).toBe("not_found");
    expect(notFound.title).toBe("File not found in this workspace");
    expect(notFound.detail).not.toContain("RPC fs.read failed");

    const denied = classifyFileReadError(
      new Error("RPC fs.read failed [EACCES]: permission denied"),
    );
    expect(denied.kind).toBe("denied");
    expect(denied.title).toBe("Access to this file is restricted");
  });
});

describe("FilesPreviewView syntax highlighting (highlightFileLines & inferLanguageFromPath)", () => {
  it("infers languages across common extensions, markdown variants, and Dockerfile/Makefile basenames", () => {
    const cases: Array<[string, string]> = [
      ["src/liveController.ts", "typescript"],
      ["src/App.tsx", "typescript"],
      ["scripts/build.mjs", "javascript"],
      ["scripts/check.cjs", "javascript"],
      ["server.py", "python"],
      ["crates/core/src/lib.rs", "rust"],
      ["init.lua", "lua"],
      ["main.go", "go"],
      ["package.json", "json"],
      ["config.yaml", "yaml"],
      ["Cargo.toml", "ini"],
      ["styles/prose.css", "css"],
      ["styles/theme.scss", "scss"],
      ["index.html", "xml"],
      ["schema.sql", "sql"],
      ["scripts/deploy.zsh", "bash"],
      ["README.md", "markdown"],
      ["notes/spec.mdown", "markdown"],
      ["notes/guide.mkd", "markdown"],
      ["src/main.cpp", "cpp"],
      ["include/api.h", "c"],
      ["App.swift", "swift"],
      ["Dockerfile", "dockerfile"],
      ["Dockerfile.prod", "dockerfile"],
      ["docker/app.dockerfile", "dockerfile"],
      [".env.local", "bash"],
    ];
    for (const [filePath, expected] of cases) {
      expect(inferLanguageFromPath(filePath)).toBe(expected);
    }
  });

  it("produces balanced per-line highlighted HTML for TypeScript, Markdown, and Dockerfile", async () => {
    const hljs = await loadHljs();
    expect(hljs).not.toBeNull();

    // TypeScript with multiline comment crossing line boundaries
    const tsCode = [
      "/*",
      " * Multiline doc",
      " */",
      'export const answer: number = 42;',
    ].join("\n");
    const tsRes = highlightFileLines(hljs, "packages/web/src/demo.ts", tsCode);
    expect(tsRes.highlighted).toBe(true);
    expect(tsRes.language).toBe("typescript");
    expect(tsRes.rawLines).toBeNull();
    expect(tsRes.htmlLines).toHaveLength(4);
    expect(tsRes.htmlLines![1]).toContain('class="hljs-comment"');
    expect(tsRes.htmlLines![3]).toContain('class="hljs-keyword"');
    expect(tsRes.htmlLines![3]).toContain('class="hljs-number"');

    // Markdown source in Code mode
    const mdRes = highlightFileLines(
      hljs,
      "/repo/README.md",
      "# Title\n\n- item one\n",
    );
    expect(mdRes.highlighted).toBe(true);
    expect(mdRes.language).toBe("markdown");
    expect(mdRes.htmlLines![0]).toContain("hljs-section");

    // Dockerfile registered lazily inside loadHljs()
    const dockerRes = highlightFileLines(
      hljs,
      "/repo/Dockerfile",
      "FROM node:22-alpine\nRUN npm ci\n",
    );
    expect(dockerRes.highlighted).toBe(true);
    expect(dockerRes.language).toBe("dockerfile");
    expect(dockerRes.htmlLines![0]).toContain("hljs-keyword");
  });

  it("falls back cleanly to plain lines for oversized files (> 150k chars or > 3000 lines) and null hljs", async () => {
    const hljs = await loadHljs();
    const mediumCode = `const x = "${"a".repeat(60_000)}";`;
    // Medium 60k file (previously broken at 48k limit) now highlights cleanly
    const mediumRes = highlightFileLines(hljs, "src/large.ts", mediumCode);
    expect(mediumRes.highlighted).toBe(true);
    expect(mediumRes.htmlLines).toHaveLength(1);

    // Oversized by character count (> 150,000 chars)
    const hugeChars = `const s = "${"x".repeat(MAX_FILE_HIGHLIGHT_CHARS + 10)}";`;
    const hugeCharRes = highlightFileLines(hljs, "src/bundle.ts", hugeChars);
    expect(hugeCharRes.highlighted).toBe(false);
    expect(hugeCharRes.htmlLines).toBeNull();
    expect(hugeCharRes.rawLines).toHaveLength(1);

    // Oversized by line count (> 3,000 lines)
    const hugeLines = Array.from(
      { length: MAX_FILE_HIGHLIGHT_LINES + 5 },
      (_, i) => `const v${i} = ${i};`,
    ).join("\n");
    const hugeLineRes = highlightFileLines(hljs, "src/generated.ts", hugeLines);
    expect(hugeLineRes.highlighted).toBe(false);
    expect(hugeLineRes.htmlLines).toBeNull();
    expect(hugeLineRes.rawLines).toHaveLength(MAX_FILE_HIGHLIGHT_LINES + 5);

    // Null hljs (before lazy chunk finishes loading) falls back cleanly
    const unloadedRes = highlightFileLines(null, "src/app.ts", "const a = 1;");
    expect(unloadedRes.highlighted).toBe(false);
    expect(unloadedRes.rawLines).toEqual(["const a = 1;"]);
  });
});

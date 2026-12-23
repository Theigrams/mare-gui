import { describe, expect, it } from "vitest";
import { buildSplitDiffRows, parseUnifiedDiff } from "../src/index.js";

const SAMPLE_DIFF = `diff --git a/src/buffer.ts b/src/buffer.ts
index 1111111..2222222 100644
--- a/src/buffer.ts
+++ b/src/buffer.ts
@@ -1,6 +1,7 @@ export class Utf8Buffer {
 export class Utf8Buffer {
-  private text = "";
+  private chunks: Uint8Array[] = [];
+  private byteLength = 0;
 
   append(offset: number, delta: string): boolean {
-    if (offset !== this.text.length) return false;
+    if (offset !== this.byteLength) return false;
     return true;
   }
`;

describe("parseUnifiedDiff & buildSplitDiffRows", () => {
  it("parses hunks, line numbers, section heading, and word-level intra-line spans", () => {
    const parsed = parseUnifiedDiff(SAMPLE_DIFF);

    expect(parsed.oldPath).toBe("src/buffer.ts");
    expect(parsed.newPath).toBe("src/buffer.ts");
    expect(parsed.isBinary).toBe(false);
    expect(parsed.additions).toBe(3);
    expect(parsed.deletions).toBe(2);
    expect(parsed.hunks).toHaveLength(1);

    const hunk = parsed.hunks[0]!;
    expect(hunk.oldStart).toBe(1);
    expect(hunk.oldCount).toBe(6);
    expect(hunk.newStart).toBe(1);
    expect(hunk.newCount).toBe(7);
    expect(hunk.sectionHeading).toBe("export class Utf8Buffer {");

    // First line: context line 1 -> 1
    expect(hunk.lines[0]).toMatchObject({
      kind: "context",
      oldLineNumber: 1,
      newLineNumber: 1,
      content: "export class Utf8Buffer {",
    });

    // Paired del/add on `if (offset !== ...)` should have word-level spans
    const oldIfLine = hunk.lines.find(
      (l) => l.kind === "del" && l.content.includes("this.text.length"),
    );
    const newIfLine = hunk.lines.find(
      (l) => l.kind === "add" && l.content.includes("this.byteLength"),
    );

    expect(oldIfLine?.oldLineNumber).toBe(5);
    expect(oldIfLine?.newLineNumber).toBeNull();
    expect(newIfLine?.oldLineNumber).toBeNull();
    expect(newIfLine?.newLineNumber).toBe(6);

    expect(oldIfLine?.inlineSpans?.some((s) => s.changed)).toBe(true);
    expect(newIfLine?.inlineSpans?.some((s) => s.changed)).toBe(true);
    expect(oldIfLine?.inlineSpans?.map((s) => s.text).join("")).toBe(
      oldIfLine?.content,
    );
    expect(newIfLine?.inlineSpans?.map((s) => s.text).join("")).toBe(
      newIfLine?.content,
    );
  });

  it("builds aligned side-by-side split rows for paired and unbalanced changes", () => {
    const parsed = parseUnifiedDiff(SAMPLE_DIFF);
    const hunk = parsed.hunks[0]!;
    const rows = buildSplitDiffRows(hunk);

    // Row 0: context on both sides
    expect(rows[0]?.left?.content).toBe("export class Utf8Buffer {");
    expect(rows[0]?.right?.content).toBe("export class Utf8Buffer {");

    // Row 1: paired del/add
    expect(rows[1]?.left?.kind).toBe("del");
    expect(rows[1]?.right?.kind).toBe("add");

    // Row 2: extra added line -> empty left, add on right
    expect(rows[2]?.left).toBeNull();
    expect(rows[2]?.right?.kind).toBe("add");
    expect(rows[2]?.right?.content).toBe("  private byteLength = 0;");
  });

  it("detects binary diff headers and no-newline markers", () => {
    const bin = parseUnifiedDiff(
      "diff --git a/a.png b/a.png\nBinary files a/a.png and b/a.png differ\n",
    );
    expect(bin.isBinary).toBe(true);
    expect(bin.hunks).toHaveLength(0);

    const noEol = parseUnifiedDiff(
      "--- /dev/null\n+++ b/a.txt\n@@ -0,0 +1,1 @@\n+hello\n\\ No newline at end of file\n",
    );
    expect(noEol.noNewlineAtEndOfFile).toBe(true);
    expect(noEol.additions).toBe(1);
    expect(noEol.hunks[0]?.lines.at(-1)?.kind).toBe("meta");
  });
});

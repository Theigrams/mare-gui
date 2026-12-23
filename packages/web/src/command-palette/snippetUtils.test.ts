import { describe, expect, it } from "vitest";
import {
  buildHighlightedSnippet,
  stripMarkdownForSnippet,
} from "./snippetUtils.js";

describe("snippetUtils", () => {
  it("strips fenced code markers, headings, bold, backticks, links, and collapses whitespace", () => {
    const raw = [
      "## Summary",
      "",
      "Updated **divide** in [`calc.py`](file:///repo/calc.py):",
      "```python",
      "def divide(a, b):",
      "    return a / b",
      "```",
    ].join("\n");

    const clean = stripMarkdownForSnippet(raw);
    expect(clean).not.toContain("##");
    expect(clean).not.toContain("```");
    expect(clean).not.toContain("**");
    expect(clean).not.toContain("`");
    expect(clean).not.toContain("file:///");
    expect(clean).toContain("Summary");
    expect(clean).toContain("Updated divide in calc.py:");
    expect(clean).toContain("def divide(a, b): return a / b");
  });

  it("centers long snippets around the first match with leading and trailing ellipses and marks matches", () => {
    const prefix = "alpha beta gamma delta epsilon zeta eta theta iota kappa ";
    const middle = "found the **ZeroDivisionError** handler right here ";
    const suffix = "lambda mu nu xi omicron pi rho sigma tau upsilon phi chi";
    const result = buildHighlightedSnippet(
      `${prefix}${prefix}${middle}${suffix}${suffix}`,
      "ZeroDivisionError",
      72,
    );

    expect(result.text.startsWith("…")).toBe(true);
    expect(result.text.endsWith("…")).toBe(true);
    expect(result.text).toContain("ZeroDivisionError");
    expect(result.text).not.toContain("**");
    const matchedParts = result.parts.filter((p) => p.match);
    expect(matchedParts).toHaveLength(1);
    expect(matchedParts[0]?.text).toBe("ZeroDivisionError");
  });

  it("handles case-insensitive multi-occurrence highlighting cleanly", () => {
    const result = buildHighlightedSnippet(
      "Use `divide(a, b)` when calling DIVIDE in tests.",
      "divide",
      120,
    );
    const matched = result.parts.filter((p) => p.match).map((p) => p.text);
    expect(matched).toEqual(["divide", "DIVIDE"]);
  });
});

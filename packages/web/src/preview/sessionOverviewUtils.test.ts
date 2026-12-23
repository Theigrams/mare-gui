import { describe, expect, it } from "vitest";
import {
  formatParentDirForDisplay,
  splitPath,
} from "./sessionOverviewUtils.js";

describe("sessionOverviewUtils", () => {
  it("splits directory and basename cleanly", () => {
    expect(splitPath("SKILL.md")).toEqual({ dir: "", base: "SKILL.md" });
    expect(splitPath("sec/03_method.tex")).toEqual({
      dir: "sec/",
      base: "03_method.tex",
    });
    expect(splitPath("/Users/alice/.claude/skills/zot/SKILL.md")).toEqual({
      dir: "/Users/alice/.claude/skills/zot/",
      base: "SKILL.md",
    });
  });

  it("keeps short relative or 2-segment paths unchanged", () => {
    expect(formatParentDirForDisplay("")).toBe("");
    expect(formatParentDirForDisplay("/")).toBe("/");
    expect(formatParentDirForDisplay("sec/")).toBe("sec/");
    expect(formatParentDirForDisplay("src/preview/")).toBe("src/preview/");
    expect(formatParentDirForDisplay("/etc/nginx/")).toBe("/etc/nginx/");
  });

  it("preserves trailing 2 parent segments for deep paths so sibling files stay distinct", () => {
    const zot = formatParentDirForDisplay("/Users/alice/.claude/skills/zot/");
    const learn = formatParentDirForDisplay(
      "/Users/alice/.claude/skills/learn/",
    );
    const scite = formatParentDirForDisplay(
      "/Users/alice/.claude/skills/scite/",
    );

    expect(zot).toBe("…/skills/zot/");
    expect(learn).toBe("…/skills/learn/");
    expect(scite).toBe("…/skills/scite/");
    expect(new Set([zot, learn, scite]).size).toBe(3);

    expect(formatParentDirForDisplay("packages/web/src/preview/")).toBe(
      "…/src/preview/",
    );
  });

  it("falls back to trailing 1 parent segment when trailing 2 segments exceed maxChars", () => {
    expect(
      formatParentDirForDisplay(
        "/Users/alice/extremely-long-monorepo-workspace-folder/sub/",
      ),
    ).toBe("…/sub/");
  });

  it("handles Windows backslashes and single-segment long paths safely", () => {
    expect(
      formatParentDirForDisplay("C:\\Users\\alice\\.claude\\skills\\zot\\"),
    ).toBe("…/skills/zot/");
    expect(
      formatParentDirForDisplay("/very-long-single-root-segment-directory-name/"),
    ).toBe("/very-long-single-root-segment-directory-name/");
  });
});

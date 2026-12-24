import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  STARTER_CUSTOM_CSS,
  ensureUserGuiStyleDir,
  getUserStyleStatus,
  resolveSafeUserAssetPath,
  resolveUserGuiConfigDir,
} from "../src/user-styles.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe("resolveUserGuiConfigDir", () => {
  it("follows MARE_GUI_CONFIG_DIR > MARE_HOME > XDG_CONFIG_HOME > ~/.config/mare/gui precedence", () => {
    expect(
      resolveUserGuiConfigDir(
        {
          MARE_GUI_CONFIG_DIR: "/opt/custom-gui",
          MARE_HOME: "/opt/mare-home",
          XDG_CONFIG_HOME: "/xdg",
        },
        "/Users/alice",
        "/work",
      ),
    ).toBe("/opt/custom-gui");

    expect(
      resolveUserGuiConfigDir(
        { MARE_GUI_CONFIG_DIR: "rel-gui" },
        "/Users/alice",
        "/work",
      ),
    ).toBe(path.join("/work", "rel-gui"));

    expect(
      resolveUserGuiConfigDir(
        { MARE_HOME: "/opt/mare-home", XDG_CONFIG_HOME: "/xdg" },
        "/Users/alice",
        "/work",
      ),
    ).toBe(path.join("/opt/mare-home", "config", "gui"));

    expect(
      resolveUserGuiConfigDir(
        { MARE_HOME: "rel-mare", XDG_CONFIG_HOME: "/xdg" },
        "/Users/alice",
        "/work",
      ),
    ).toBe(path.join("/work", "rel-mare", "config", "gui"));

    expect(
      resolveUserGuiConfigDir(
        { XDG_CONFIG_HOME: "/Users/alice/.xdg" },
        "/Users/alice",
        "/work",
      ),
    ).toBe(path.join("/Users/alice/.xdg", "mare", "gui"));

    expect(resolveUserGuiConfigDir({}, "/Users/alice", "/work")).toBe(
      path.join("/Users/alice", ".config", "mare", "gui"),
    );
  });
});

describe("ensureUserGuiStyleDir & getUserStyleStatus", () => {
  it("reports absent config without creating files, creates starter template once, and never overwrites user edits", async () => {
    const root = await makeTempDir("mare-user-styles-");
    const guiDir = path.join(root, "gui");
    const env = { MARE_GUI_CONFIG_DIR: guiDir };

    // Before creation
    const initial = await getUserStyleStatus(env);
    expect(initial).toEqual({
      configDir: guiDir,
      customCssPath: path.join(guiDir, "custom.css"),
      fontsDir: path.join(guiDir, "fonts"),
      hasCustomCss: false,
      fontFiles: [],
    });

    // First ensure creates dirs + starter template
    const created = await ensureUserGuiStyleDir(env);
    expect(created.hasCustomCss).toBe(true);
    expect(created.fontFiles).toEqual([]);
    const starterContent = await readFile(created.customCssPath, "utf8");
    expect(starterContent).toBe(STARTER_CUSTOM_CSS);
    expect(starterContent).not.toMatch(/anthropic/i);

    // User edits custom.css and drops allowlisted + ignored files in fonts/
    const userCss = `:root { --cds-font-sans: "My Sans", sans-serif; }\n`;
    await writeFile(created.customCssPath, userCss, "utf8");
    await writeFile(path.join(created.fontsDir, "B-Serif.woff2"), "w2", "utf8");
    await writeFile(path.join(created.fontsDir, "A-Sans.ttf"), "ttf", "utf8");
    await writeFile(path.join(created.fontsDir, "C-Mono.otf"), "otf", "utf8");
    await writeFile(path.join(created.fontsDir, "D-Legacy.woff"), "wf", "utf8");
    await writeFile(path.join(created.fontsDir, "README.txt"), "ignore", "utf8");
    await mkdir(path.join(created.fontsDir, "nested"), { recursive: true });
    await writeFile(
      path.join(created.fontsDir, "nested", "Deep.woff2"),
      "nested",
      "utf8",
    );

    // Re-running ensureUserGuiStyleDir MUST NOT overwrite user's custom.css
    const after = await ensureUserGuiStyleDir(env);
    expect(await readFile(after.customCssPath, "utf8")).toBe(userCss);
    expect(after.hasCustomCss).toBe(true);
    expect(after.fontFiles).toEqual([
      "A-Sans.ttf",
      "B-Serif.woff2",
      "C-Mono.otf",
      "D-Legacy.woff",
    ]);
  });
});

describe("resolveSafeUserAssetPath", () => {
  it("enforces strict MIME allowlist, blocks traversal/null bytes/symlinks outside configDir, and returns 404 when absent", async () => {
    const root = await makeTempDir("mare-user-assets-");
    const guiDir = path.join(root, "gui");
    const fontsDir = path.join(guiDir, "fonts");
    const outsideSecret = path.join(root, "outside.woff2");
    await writeFile(outsideSecret, "secret-font-bytes", "utf8");

    // Absent configDir returns 404 for allowlisted files, 403 for disallowed/traversal
    expect(resolveSafeUserAssetPath(guiDir, "custom.css")).toEqual({
      ok: false,
      status: 404,
      reason: "not_found",
    });
    expect(resolveSafeUserAssetPath(guiDir, "../outside.woff2")).toEqual({
      ok: false,
      status: 403,
      reason: "forbidden",
    });
    expect(resolveSafeUserAssetPath(guiDir, "secret.txt")).toEqual({
      ok: false,
      status: 403,
      reason: "forbidden",
    });

    await mkdir(fontsDir, { recursive: true });
    await writeFile(path.join(guiDir, "custom.css"), "body {}", "utf8");
    await writeFile(path.join(fontsDir, "Custom.woff2"), "WOFF2", "utf8");
    await writeFile(path.join(fontsDir, "Custom.otf"), "OTTO", "utf8");
    await writeFile(path.join(guiDir, "payload.js"), "alert(1)", "utf8");
    await symlink(outsideSecret, path.join(fontsDir, "escape.woff2"));

    // Valid allowlisted assets resolve with exact MIME types
    const cssRes = resolveSafeUserAssetPath(guiDir, "custom.css");
    expect(cssRes.ok).toBe(true);
    if (cssRes.ok) {
      expect(cssRes.contentType).toBe("text/css; charset=utf-8");
    }

    const woff2Res = resolveSafeUserAssetPath(guiDir, "fonts/Custom.woff2");
    expect(woff2Res.ok).toBe(true);
    if (woff2Res.ok) {
      expect(woff2Res.contentType).toBe("font/woff2");
    }

    const otfRes = resolveSafeUserAssetPath(guiDir, "fonts/Custom.otf");
    expect(otfRes.ok).toBe(true);
    if (otfRes.ok) {
      expect(otfRes.contentType).toBe("font/otf");
    }

    // Missing allowlisted font -> 404
    expect(resolveSafeUserAssetPath(guiDir, "fonts/missing.woff2")).toEqual({
      ok: false,
      status: 404,
      reason: "not_found",
    });

    // Traversal, null bytes, absolute paths, backslashes, disallowed ext, symlink escape -> 403
    for (const badPath of [
      "",
      "/etc/passwd",
      "../outside.woff2",
      "fonts/../../outside.woff2",
      "fonts/Custom.woff2\0.css",
      "fonts\\Custom.woff2",
      "payload.js",
      "fonts/escape.woff2",
      "fonts",
    ]) {
      expect(resolveSafeUserAssetPath(guiDir, badPath)).toEqual({
        ok: false,
        status: 403,
        reason: "forbidden",
      });
    }
  });
});

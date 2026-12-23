import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  AUTO_TITLE_PLUGIN_FILENAME,
  MANAGED_PLUGIN_SENTINEL,
  isBundledPluginsEnabled,
  resolveBundledPluginsDir,
  resolveMareUserPluginsDir,
  syncBundledMarePlugins,
} from "../src/bundled-plugins.js";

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

describe("resolveMareUserPluginsDir", () => {
  it("follows MARE_HOME > XDG_CONFIG_HOME > ~/.config/mare precedence", () => {
    expect(
      resolveMareUserPluginsDir(
        { MARE_HOME: "/opt/mare-home", XDG_CONFIG_HOME: "/xdg" },
        "/Users/alice",
        "/work",
      ),
    ).toBe(path.join("/opt/mare-home", "config", "plugins"));

    expect(
      resolveMareUserPluginsDir(
        { MARE_HOME: "rel-mare-home", XDG_CONFIG_HOME: "/xdg" },
        "/Users/alice",
        "/work",
      ),
    ).toBe(path.join("/work", "rel-mare-home", "config", "plugins"));

    expect(
      resolveMareUserPluginsDir(
        { XDG_CONFIG_HOME: "/Users/alice/.xdg" },
        "/Users/alice",
        "/work",
      ),
    ).toBe(path.join("/Users/alice/.xdg", "mare", "plugins"));

    expect(
      resolveMareUserPluginsDir({}, "/Users/alice", "/work"),
    ).toBe(path.join("/Users/alice", ".config", "mare", "plugins"));
  });
});

describe("isBundledPluginsEnabled", () => {
  it("defaults to enabled and honors MARE_GUI_BUNDLED_PLUGINS=0 opt-out", () => {
    expect(isBundledPluginsEnabled({})).toBe(true);
    expect(isBundledPluginsEnabled({ MARE_GUI_BUNDLED_PLUGINS: "1" })).toBe(true);
    expect(isBundledPluginsEnabled({ MARE_GUI_BUNDLED_PLUGINS: "0" })).toBe(false);
    expect(isBundledPluginsEnabled({ MARE_GUI_BUNDLED_PLUGINS: "false" })).toBe(false);
    expect(isBundledPluginsEnabled({ MARE_GUI_BUNDLED_PLUGINS: "off" })).toBe(false);
    expect(
      isBundledPluginsEnabled({ MARE_GUI_BUNDLED_PLUGINS: "0" }, true),
    ).toBe(true);
    expect(
      isBundledPluginsEnabled({ MARE_GUI_BUNDLED_PLUGINS: "1" }, false),
    ).toBe(false);
  });
});

describe("syncBundledMarePlugins", () => {
  it("resolves the bundled mare-gui-auto-title.lua plugin with managed sentinel", async () => {
    const dir = resolveBundledPluginsDir();
    expect(dir).not.toBeNull();
    const content = await readFile(
      path.join(dir!, AUTO_TITLE_PLUGIN_FILENAME),
      "utf8",
    );
    expect(content.startsWith(MANAGED_PLUGIN_SENTINEL)).toBe(true);
    expect(content).toContain('name = "mare-gui-auto-title"');
    expect(content).toContain('apply = "next_op"');
    expect(content).toContain("expected_revision = 0");
  });

  it("installs into empty XDG_CONFIG_HOME, stays idempotent, updates managed files, and preserves user-edited files", async () => {
    const root = await makeTempDir("mare-bundled-plugins-");
    const xdgDir = path.join(root, "xdg");
    const customSourceDir = path.join(root, "src-plugins");
    await mkdir(customSourceDir, { recursive: true });

    const v1 = `${MANAGED_PLUGIN_SENTINEL} mare-gui-auto-title v1\nreturn { name = "mare-gui-auto-title", v = 1 }\n`;
    const v2 = `${MANAGED_PLUGIN_SENTINEL} mare-gui-auto-title v2\nreturn { name = "mare-gui-auto-title", v = 2 }\n`;
    await writeFile(path.join(customSourceDir, AUTO_TITLE_PLUGIN_FILENAME), v1, "utf8");

    // Pre-create user init.lua and another user plugin to ensure neither is touched.
    const mareConfigDir = path.join(xdgDir, "mare");
    const pluginsDir = path.join(mareConfigDir, "plugins");
    await mkdir(pluginsDir, { recursive: true });
    const initLuaPath = path.join(mareConfigDir, "init.lua");
    const otherPluginPath = path.join(pluginsDir, "my-custom-plugin.lua");
    await writeFile(initLuaPath, "-- user init.lua\n", "utf8");
    await writeFile(otherPluginPath, "-- custom plugin\n", "utf8");

    // 1. Fresh install
    const r1 = await syncBundledMarePlugins({
      env: { XDG_CONFIG_HOME: xdgDir },
      bundledPluginsDir: customSourceDir,
    });
    expect(r1.status).toBe("synced");
    expect(r1.targetDir).toBe(pluginsDir);
    expect(r1.plugins).toEqual([
      {
        filename: AUTO_TITLE_PLUGIN_FILENAME,
        targetPath: path.join(pluginsDir, AUTO_TITLE_PLUGIN_FILENAME),
        action: "installed",
      },
    ]);
    expect(
      await readFile(path.join(pluginsDir, AUTO_TITLE_PLUGIN_FILENAME), "utf8"),
    ).toBe(v1);

    // 2. Idempotent repeat -> unchanged
    const r2 = await syncBundledMarePlugins({
      env: { XDG_CONFIG_HOME: xdgDir },
      bundledPluginsDir: customSourceDir,
    });
    expect(r2.plugins[0]?.action).toBe("unchanged");

    // 3. Managed file updates cleanly to v2
    await writeFile(path.join(customSourceDir, AUTO_TITLE_PLUGIN_FILENAME), v2, "utf8");
    const r3 = await syncBundledMarePlugins({
      env: { XDG_CONFIG_HOME: xdgDir },
      bundledPluginsDir: customSourceDir,
    });
    expect(r3.plugins[0]?.action).toBe("updated");
    expect(
      await readFile(path.join(pluginsDir, AUTO_TITLE_PLUGIN_FILENAME), "utf8"),
    ).toBe(v2);

    // 4. User removes sentinel -> preserved untouched even when source changes
    const userCustomized = `-- my custom auto-title override\nreturn { name = "mare-gui-auto-title" }\n`;
    await writeFile(
      path.join(pluginsDir, AUTO_TITLE_PLUGIN_FILENAME),
      userCustomized,
      "utf8",
    );
    const r4 = await syncBundledMarePlugins({
      env: { XDG_CONFIG_HOME: xdgDir },
      bundledPluginsDir: customSourceDir,
    });
    expect(r4.plugins[0]?.action).toBe("preserved-user-file");
    expect(
      await readFile(path.join(pluginsDir, AUTO_TITLE_PLUGIN_FILENAME), "utf8"),
    ).toBe(userCustomized);

    // init.lua and other user plugins remain completely untouched
    expect(await readFile(initLuaPath, "utf8")).toBe("-- user init.lua\n");
    expect(await readFile(otherPluginPath, "utf8")).toBe("-- custom plugin\n");
  });

  it("skips installation completely when MARE_GUI_BUNDLED_PLUGINS=0", async () => {
    const root = await makeTempDir("mare-bundled-optout-");
    const mareHome = path.join(root, "mare-home");

    const res = await syncBundledMarePlugins({
      env: {
        MARE_HOME: mareHome,
        MARE_GUI_BUNDLED_PLUGINS: "0",
      },
    });
    expect(res.status).toBe("disabled");
    expect(res.plugins).toEqual([]);
    expect(res.targetDir).toBe(path.join(mareHome, "config", "plugins"));

    await expect(
      readFile(
        path.join(mareHome, "config", "plugins", AUTO_TITLE_PLUGIN_FILENAME),
        "utf8",
      ),
    ).rejects.toThrow();
  });
});

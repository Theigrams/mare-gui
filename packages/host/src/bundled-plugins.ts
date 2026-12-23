import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";

export const MANAGED_PLUGIN_SENTINEL = "-- mare-gui-managed-plugin:";
export const AUTO_TITLE_PLUGIN_FILENAME = "mare-gui-auto-title.lua";

export type BundledPluginSyncAction =
  | "installed"
  | "updated"
  | "unchanged"
  | "preserved-user-file";

export interface BundledPluginSyncEntry {
  filename: string;
  targetPath: string;
  action: BundledPluginSyncAction;
}

export interface SyncBundledPluginsResult {
  status: "synced" | "disabled" | "source-missing";
  targetDir: string;
  sourceDir: string | null;
  plugins: BundledPluginSyncEntry[];
}

export interface SyncBundledPluginsOptions {
  /** Process environment used to resolve `MARE_HOME`, `XDG_CONFIG_HOME`, and `MARE_GUI_BUNDLED_PLUGINS`. */
  env?: NodeJS.ProcessEnv;
  /** Working directory used when `MARE_HOME` is relative (defaults to `process.cwd()`). */
  cwd?: string;
  /** Override home directory (primarily for deterministic testing). */
  homeDir?: string;
  /** Explicit directory containing bundled `.lua` plugins (e.g. `Mare.app/Contents/Resources/app/plugins`). */
  bundledPluginsDir?: string;
  /** Explicit enable/disable override (takes precedence over `MARE_GUI_BUNDLED_PLUGINS`). */
  enabled?: boolean;
  /** Optional sanitized logger. */
  log?: (level: "info" | "warn" | "error", message: string) => void;
}

/**
 * Resolves Mare's `user_plugins_dir` using the exact same precedence as upstream `mare`
 * (`crates/mare-shared/src/paths.rs`):
 * 1. `$MARE_HOME/config/plugins` (relative values anchored to `cwd`)
 * 2. `$XDG_CONFIG_HOME/mare/plugins`
 * 3. `~/.config/mare/plugins`
 */
export function resolveMareUserPluginsDir(
  env: NodeJS.ProcessEnv = process.env,
  homeDir = homedir(),
  cwd = process.cwd(),
): string {
  const mareHome = env.MARE_HOME?.trim();
  if (mareHome) {
    const resolvedHome = path.isAbsolute(mareHome)
      ? mareHome
      : path.resolve(cwd, mareHome);
    return path.join(resolvedHome, "config", "plugins");
  }

  const xdgConfigHome = env.XDG_CONFIG_HOME?.trim();
  if (xdgConfigHome) {
    return path.join(xdgConfigHome, "mare", "plugins");
  }

  return path.join(homeDir, ".config", "mare", "plugins");
}

/**
 * Returns whether bundled Mare plugin installation is enabled.
 * Defaults to `true`; opt out with `MARE_GUI_BUNDLED_PLUGINS=0` (or `false`/`no`/`off`).
 */
export function isBundledPluginsEnabled(
  env: NodeJS.ProcessEnv = process.env,
  explicit?: boolean,
): boolean {
  if (explicit !== undefined) {
    return explicit;
  }
  const raw = env.MARE_GUI_BUNDLED_PLUGINS?.trim().toLowerCase();
  if (raw === "0" || raw === "false" || raw === "no" || raw === "off") {
    return false;
  }
  return true;
}

/**
 * Locates the bundled `mare-gui` Lua plugins directory across source, dist, web-gateway,
 * and packaged `Mare.app` layouts.
 */
export function resolveBundledPluginsDir(explicitDir?: string): string | null {
  const entryDir =
    typeof process.argv[1] === "string" && process.argv[1].trim()
      ? path.dirname(path.resolve(process.argv[1]))
      : null;
  const cwd = process.cwd();
  const electronProcess = process as NodeJS.Process & {
    resourcesPath?: string;
  };
  const resourcesPath =
    typeof electronProcess.resourcesPath === "string" &&
    electronProcess.resourcesPath
      ? electronProcess.resourcesPath
      : null;

  const candidates = [
    explicitDir?.trim() ? path.resolve(explicitDir.trim()) : null,
    // Relative to running script (e.g. packaged `app/dist/main.mjs`, `packages/web/dist-server/index.js`, `apps/desktop/dist/main.mjs`)
    ...(entryDir
      ? [
          path.resolve(entryDir, "../plugins"),
          path.resolve(entryDir, "../../host/plugins"),
          path.resolve(entryDir, "../../../packages/host/plugins"),
        ]
      : []),
    // Packaged Electron resources fallback
    ...(resourcesPath ? [path.resolve(resourcesPath, "app/plugins")] : []),
    // Monorepo root or workspace cwd layouts
    path.resolve(cwd, "packages/host/plugins"),
    path.resolve(cwd, "plugins"),
    path.resolve(cwd, "../host/plugins"),
    path.resolve(cwd, "../../packages/host/plugins"),
  ].filter((candidate): candidate is string => Boolean(candidate));

  const seen = new Set<string>();
  for (const candidate of candidates) {
    if (seen.has(candidate)) continue;
    seen.add(candidate);
    if (existsSync(path.join(candidate, AUTO_TITLE_PLUGIN_FILENAME))) {
      return candidate;
    }
  }
  return null;
}

function isManagedPluginFile(contents: string): boolean {
  const firstLine = contents.split(/\r?\n/, 1)[0]?.trimStart() ?? "";
  return firstLine.startsWith(MANAGED_PLUGIN_SENTINEL);
}

/**
 * Non-destructively installs or updates bundled `mare-gui` Lua plugins into Mare's
 * `user_plugins_dir`:
 * - Installs when missing.
 * - Updates ONLY when the existing file starts with `-- mare-gui-managed-plugin:`.
 * - Never overwrites user-customized plugin files and never touches `init.lua`.
 */
export async function syncBundledMarePlugins(
  options: SyncBundledPluginsOptions = {},
): Promise<SyncBundledPluginsResult> {
  const env = options.env ?? process.env;
  const cwd = options.cwd ?? process.cwd();
  const homeDir = options.homeDir ?? homedir();
  const targetDir = resolveMareUserPluginsDir(env, homeDir, cwd);

  if (!isBundledPluginsEnabled(env, options.enabled)) {
    return {
      status: "disabled",
      targetDir,
      sourceDir: null,
      plugins: [],
    };
  }

  const sourceDir = resolveBundledPluginsDir(options.bundledPluginsDir);
  if (!sourceDir) {
    options.log?.(
      "warn",
      "Bundled Mare plugins directory not found; skipping auto-title plugin sync.",
    );
    return {
      status: "source-missing",
      targetDir,
      sourceDir: null,
      plugins: [],
    };
  }

  const entries = (await readdir(sourceDir))
    .filter((name) => name.endsWith(".lua"))
    .sort();
  if (entries.length === 0) {
    return {
      status: "synced",
      targetDir,
      sourceDir,
      plugins: [],
    };
  }

  await mkdir(targetDir, { recursive: true, mode: 0o700 });

  const results: BundledPluginSyncEntry[] = [];
  for (const filename of entries) {
    const sourcePath = path.join(sourceDir, filename);
    const targetPath = path.join(targetDir, filename);
    const desired = await readFile(sourcePath, "utf8");

    let existing: string | null = null;
    try {
      existing = await readFile(targetPath, "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
        throw err;
      }
    }

    if (existing === null) {
      await writeFile(targetPath, desired, { encoding: "utf8", mode: 0o600 });
      results.push({ filename, targetPath, action: "installed" });
      options.log?.("info", `Installed bundled Mare plugin ${filename} -> ${targetPath}`);
    } else if (existing === desired) {
      results.push({ filename, targetPath, action: "unchanged" });
    } else if (isManagedPluginFile(existing)) {
      await writeFile(targetPath, desired, { encoding: "utf8", mode: 0o600 });
      results.push({ filename, targetPath, action: "updated" });
      options.log?.("info", `Updated bundled Mare plugin ${filename} -> ${targetPath}`);
    } else {
      results.push({ filename, targetPath, action: "preserved-user-file" });
      options.log?.(
        "info",
        `Preserved user-customized Mare plugin at ${targetPath}`,
      );
    }
  }

  return {
    status: "synced",
    targetDir,
    sourceDir,
    plugins: results,
  };
}

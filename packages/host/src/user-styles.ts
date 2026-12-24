import { realpathSync, statSync } from "node:fs";
import { mkdir, readdir, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import type { UserStyleStatus } from "@mare-gui/contracts";

export type { UserStyleStatus } from "@mare-gui/contracts";

export const EMPTY_CUSTOM_CSS_FALLBACK = "/* no custom.css */\n";

export const USER_ASSET_MIME_TYPES: Readonly<Record<string, string>> = {
  ".css": "text/css; charset=utf-8",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
};

const USER_FONT_EXTENSIONS = new Set([".woff2", ".woff", ".ttf", ".otf"]);

export const STARTER_CUSTOM_CSS = `/* Mare GUI — Runtime Custom Typography & Stylesheet
 *
 * Drop local font files (.woff2, .woff, .ttf, .otf) into ./fonts/ next to this file,
 * uncomment the @font-face and :root rules below, then click "Reload CSS" in
 * Settings -> Appearance (no rebuild or restart required).
 *
 * Precedence:
 *   1. Settings -> Appearance font inputs (when non-empty)
 *   2. This custom.css file (loaded at /user-assets/custom.css)
 *   3. Bundled Inter Variable + Newsreader Variable defaults
 */

/*
@font-face {
  font-family: "My Custom Sans";
  src: url("./fonts/MySans-Variable.woff2") format("woff2");
  font-weight: 100 900;
  font-style: normal;
  font-display: swap;
}

@font-face {
  font-family: "My Custom Serif";
  src: url("./fonts/MySerif-Variable.woff2") format("woff2");
  font-weight: 100 900;
  font-style: normal;
  font-display: swap;
}

:root {
  --cds-font-sans: "My Custom Sans", var(--font-sans-fallbacks);
  --cds-font-sans-display: var(--cds-font-sans);
  --cds-font-voice: "My Custom Serif", ui-serif, Georgia, "Times New Roman", var(--font-cjk-sans-fallback), serif;
  --font-ui-mono: "JetBrains Mono", "SF Mono", ui-monospace, Menlo, Consolas, monospace;
}
*/
`;

export type SafeUserAssetResolution =
  | {
      ok: true;
      filePath: string;
      contentType: string;
      ext: string;
    }
  | {
      ok: false;
      status: 403 | 404;
      reason: "forbidden" | "not_found";
    };

/**
 * Resolves Mare GUI's runtime user style configuration directory:
 * 1. `$MARE_GUI_CONFIG_DIR` (relative values anchored to `cwd`)
 * 2. `$MARE_HOME/config/gui` (relative values anchored to `cwd`)
 * 3. `$XDG_CONFIG_HOME/mare/gui`
 * 4. `~/.config/mare/gui`
 */
export function resolveUserGuiConfigDir(
  env: NodeJS.ProcessEnv = process.env,
  homeDir = homedir(),
  cwd = process.cwd(),
): string {
  const explicit = env.MARE_GUI_CONFIG_DIR?.trim();
  if (explicit) {
    return path.isAbsolute(explicit) ? explicit : path.resolve(cwd, explicit);
  }

  const mareHome = env.MARE_HOME?.trim();
  if (mareHome) {
    const resolvedHome = path.isAbsolute(mareHome)
      ? mareHome
      : path.resolve(cwd, mareHome);
    return path.join(resolvedHome, "config", "gui");
  }

  const xdgConfigHome = env.XDG_CONFIG_HOME?.trim();
  if (xdgConfigHome) {
    return path.join(xdgConfigHome, "mare", "gui");
  }

  return path.join(homeDir, ".config", "mare", "gui");
}

function isRealPathStrictlyInside(realRoot: string, realTarget: string): boolean {
  const rel = path.relative(realRoot, realTarget);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

/**
 * Inspects the runtime user style directory without creating any files.
 */
export async function getUserStyleStatus(
  env: NodeJS.ProcessEnv = process.env,
  homeDir = homedir(),
  cwd = process.cwd(),
): Promise<UserStyleStatus> {
  const configDir = resolveUserGuiConfigDir(env, homeDir, cwd);
  const customCssPath = path.join(configDir, "custom.css");
  const fontsDir = path.join(configDir, "fonts");

  let hasCustomCss = false;
  try {
    const cssStat = await stat(customCssPath);
    hasCustomCss = cssStat.isFile();
  } catch {
    hasCustomCss = false;
  }

  const fontFiles: string[] = [];
  let realConfigDir: string | null = null;
  try {
    realConfigDir = realpathSync(configDir);
  } catch {
    realConfigDir = null;
  }

  if (realConfigDir) {
    try {
      const entries = await readdir(fontsDir, { withFileTypes: true });
      for (const entry of entries) {
        const ext = path.extname(entry.name).toLowerCase();
        if (!USER_FONT_EXTENSIONS.has(ext)) continue;
        const candidate = path.join(fontsDir, entry.name);
        try {
          const realTarget = realpathSync(candidate);
          if (!isRealPathStrictlyInside(realConfigDir, realTarget)) continue;
          if (statSync(realTarget).isFile()) {
            fontFiles.push(entry.name);
          }
        } catch {
          // Ignore broken symlinks or vanished files.
        }
      }
      fontFiles.sort((a, b) => a.localeCompare(b));
    } catch {
      // fontsDir does not exist yet
    }
  }

  return {
    configDir,
    customCssPath,
    fontsDir,
    hasCustomCss,
    fontFiles,
  };
}

/**
 * Creates `configDir` and `fontsDir` if missing, and writes a commented starter
 * `custom.css` ONLY if `custom.css` does not already exist (never overwrites user edits).
 */
export async function ensureUserGuiStyleDir(
  env: NodeJS.ProcessEnv = process.env,
  homeDir = homedir(),
  cwd = process.cwd(),
): Promise<UserStyleStatus> {
  const configDir = resolveUserGuiConfigDir(env, homeDir, cwd);
  const customCssPath = path.join(configDir, "custom.css");
  const fontsDir = path.join(configDir, "fonts");

  await mkdir(configDir, { recursive: true, mode: 0o700 });
  await mkdir(fontsDir, { recursive: true, mode: 0o700 });

  try {
    await writeFile(customCssPath, STARTER_CUSTOM_CSS, {
      encoding: "utf8",
      flag: "wx",
      mode: 0o600,
    });
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== "EEXIST") {
      throw err;
    }
  }

  return getUserStyleStatus(env, homeDir, cwd);
}

/**
 * Validates and resolves a relative asset path under `configDir` for `/user-assets/*`:
 * - Rejects null bytes, backslashes, absolute paths, traversal segments, and non-allowlisted extensions (`403`).
 * - Enforces symlink-safe `realpathSync` containment strictly inside `configDir` (`403` on escape).
 * - Returns `404` when the target file (or `configDir`) does not exist yet.
 */
export function resolveSafeUserAssetPath(
  configDir: string,
  rawRelativePath: string,
): SafeUserAssetResolution {
  if (
    typeof rawRelativePath !== "string" ||
    rawRelativePath.length === 0 ||
    rawRelativePath.includes("\0") ||
    rawRelativePath.includes("\\") ||
    rawRelativePath.startsWith("/") ||
    /^[a-zA-Z]:/.test(rawRelativePath)
  ) {
    return { ok: false, status: 403, reason: "forbidden" };
  }

  const segments = rawRelativePath.split("/");
  for (const segment of segments) {
    if (segment === "" || segment === "." || segment === "..") {
      return { ok: false, status: 403, reason: "forbidden" };
    }
  }

  const ext = path.extname(segments[segments.length - 1] ?? "").toLowerCase();
  const contentType = USER_ASSET_MIME_TYPES[ext];
  if (!contentType) {
    return { ok: false, status: 403, reason: "forbidden" };
  }

  const resolvedRoot = path.resolve(configDir);
  let realRoot: string;
  try {
    realRoot = realpathSync(resolvedRoot);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT" || code === "ENOTDIR") {
      return { ok: false, status: 404, reason: "not_found" };
    }
    return { ok: false, status: 403, reason: "forbidden" };
  }

  const candidate = path.resolve(resolvedRoot, ...segments);
  const lexicalRel = path.relative(resolvedRoot, candidate);
  if (
    lexicalRel === "" ||
    lexicalRel.startsWith("..") ||
    path.isAbsolute(lexicalRel)
  ) {
    return { ok: false, status: 403, reason: "forbidden" };
  }

  let realTarget: string;
  try {
    realTarget = realpathSync(candidate);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT" || code === "ENOTDIR") {
      return { ok: false, status: 404, reason: "not_found" };
    }
    return { ok: false, status: 403, reason: "forbidden" };
  }

  if (!isRealPathStrictlyInside(realRoot, realTarget)) {
    return { ok: false, status: 403, reason: "forbidden" };
  }

  try {
    if (!statSync(realTarget).isFile()) {
      return { ok: false, status: 403, reason: "forbidden" };
    }
  } catch {
    return { ok: false, status: 404, reason: "not_found" };
  }

  return {
    ok: true,
    filePath: realTarget,
    contentType,
    ext,
  };
}

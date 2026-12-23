import { spawnSync } from "node:child_process";
import { existsSync, rmSync } from "node:fs";
import path from "node:path";

export const PRODUCT_NAME = "Mare";
export const BUNDLE_ID = "local.mare.gui";
export const ICON_ICNS_NAME = "icon.icns";
export const ICON_PNG_NAME = "icon.png";

/**
 * Execute a subprocess synchronously and throw an actionable error on failure.
 */
export function runOrThrow(cmd, args, label) {
  const result = spawnSync(cmd, args, {
    stdio: ["ignore", "pipe", "pipe"],
    encoding: "utf8",
  });
  if (result.error) {
    throw new Error(`${label} failed to spawn ${cmd}: ${result.error.message}`);
  }
  if (result.status !== 0) {
    const details = (result.stderr || result.stdout || "").trim();
    throw new Error(
      `${label} failed (${cmd} exited ${result.status})${details ? `: ${details}` : ""}`,
    );
  }
}

/**
 * Resolve the source `Electron.app` bundle directory from the `electron`
 * package's binary path (`.../Electron.app/Contents/MacOS/Electron`).
 */
export function resolveSourceElectronApp(electronBin) {
  const sourceAppDir = path.resolve(electronBin, "..", "..", "..");
  if (!sourceAppDir.endsWith(".app") || !existsSync(sourceAppDir)) {
    throw new Error(
      `Could not locate Electron.app from binary path: ${electronBin}`,
    );
  }
  return sourceAppDir;
}

/**
 * Copy a macOS `.app` bundle, preferring APFS copy-on-write clone (`cp -Rc`)
 * and falling back to standard recursive copy (`cp -R`) on non-APFS volumes.
 */
export function copyAppBundle(srcApp, destApp, label = `Copying ${path.basename(srcApp)}`) {
  const clone = spawnSync("cp", ["-Rc", srcApp, destApp], {
    stdio: ["ignore", "pipe", "pipe"],
    encoding: "utf8",
  });
  if (!clone.error && clone.status === 0) {
    return;
  }
  rmSync(destApp, { recursive: true, force: true });
  runOrThrow("cp", ["-R", srcApp, destApp], label);
}

/**
 * Patch a copied Electron bundle's `Contents/Info.plist` with Mare branding
 * and version metadata.
 */
export function patchInfoPlist(
  plistPath,
  version,
  { removeAsarIntegrity = false, iconFileName = ICON_ICNS_NAME } = {},
) {
  if (removeAsarIntegrity) {
    // Remove ElectronAsarIntegrity when default_app.asar is removed from a standalone bundle.
    spawnSync("plutil", ["-remove", "ElectronAsarIntegrity", plistPath], {
      stdio: "ignore",
    });
  }

  const entries = [
    ["CFBundleName", PRODUCT_NAME],
    ["CFBundleDisplayName", PRODUCT_NAME],
    ["CFBundleExecutable", PRODUCT_NAME],
    ["CFBundleIdentifier", BUNDLE_ID],
    ["CFBundleShortVersionString", version],
    ["CFBundleVersion", version],
  ];
  if (iconFileName) {
    entries.push(["CFBundleIconFile", iconFileName]);
  }
  for (const [key, value] of entries) {
    runOrThrow(
      "plutil",
      ["-replace", key, "-string", value, plistPath],
      `Patching Info.plist (${key})`,
    );
  }
}

/**
 * Ad-hoc sign a macOS `.app` bundle after mutating its executable, icon,
 * Info.plist, or embedded Resources.
 */
export function adHocSignAppBundle(appPath, label = `Ad-hoc signing ${PRODUCT_NAME}.app`) {
  runOrThrow("codesign", ["--force", "--deep", "--sign", "-", appPath], label);
}

/**
 * Strictly verify a macOS `.app` bundle's code signature.
 */
export function verifyAppBundleSignature(
  appPath,
  label = `Verifying ${PRODUCT_NAME}.app signature`,
) {
  runOrThrow("codesign", ["--verify", "--deep", "--strict", appPath], label);
}

/**
 * Shared ESM snippet for `.app` boot wrappers: Finder / Spotlight / Dock
 * launches start with `cwd === "/"`, so default `MARE_CWD` to the user's home
 * directory when neither `MARE_CWD` nor `INIT_CWD` was provided.
 */
export const FINDER_CWD_FALLBACK_SNIPPET = `// Finder / Spotlight / Dock launches start with cwd === "/". Fall back cleanly to
// the user's home directory when no explicit MARE_CWD or INIT_CWD was provided.
if (!process.env.MARE_CWD && !process.env.INIT_CWD) {
  const cwd = process.cwd();
  if (path.parse(cwd).root === cwd) {
    try {
      if (statSync(home).isDirectory()) {
        process.env.MARE_CWD = home;
      }
    } catch {
      // ignore
    }
  }
}`;

import { spawn } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  adHocSignAppBundle,
  BUNDLE_ID,
  copyAppBundle,
  FINDER_CWD_FALLBACK_SNIPPET,
  ICON_ICNS_NAME,
  patchInfoPlist,
  PRODUCT_NAME,
  resolveSourceElectronApp,
} from "./mac-bundle-utils.mjs";

const LAUNCHER_SCHEMA_VERSION = 2;

const require = createRequire(import.meta.url);
const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const desktopRoot = path.resolve(scriptDir, "..");
const distDir = path.join(desktopRoot, "dist");
const mainEntry = path.join(distDir, "main.mjs");
const iconIcnsPath = path.join(desktopRoot, "assets", ICON_ICNS_NAME);

function readStamp(stampPath) {
  try {
    return JSON.parse(readFileSync(stampPath, "utf8"));
  } catch {
    return null;
  }
}

function buildExpectedStamp(electronVersion, desktopVersion) {
  const iconStats = existsSync(iconIcnsPath) ? statSync(iconIcnsPath) : null;
  return {
    schemaVersion: LAUNCHER_SCHEMA_VERSION,
    productName: PRODUCT_NAME,
    bundleId: BUNDLE_ID,
    electronVersion,
    desktopVersion,
    mainEntry,
    iconMtimeMs: iconStats ? Math.trunc(iconStats.mtimeMs) : null,
    iconSize: iconStats ? iconStats.size : null,
  };
}

function stampsEqual(a, b) {
  if (!a || !b) return false;
  return (
    a.schemaVersion === b.schemaVersion &&
    a.productName === b.productName &&
    a.bundleId === b.bundleId &&
    a.electronVersion === b.electronVersion &&
    a.desktopVersion === b.desktopVersion &&
    a.mainEntry === b.mainEntry &&
    a.iconMtimeMs === b.iconMtimeMs &&
    a.iconSize === b.iconSize
  );
}

/**
 * Installs a minimal `Contents/Resources/app` bootstrapper inside `Mare.app` so
 * double-clicking `dist/Mare.app` from Finder / Spotlight / Dock / `open`
 * launches Mare directly instead of Electron's default welcome page.
 */
function writeStandaloneAppBoot(resourcesDir, desktopVersion) {
  const appBootDir = path.join(resourcesDir, "app");
  mkdirSync(appBootDir, { recursive: true });

  const appPkg = {
    name: "mare",
    version: desktopVersion,
    type: "module",
    main: "boot.mjs",
  };
  writeFileSync(
    path.join(appBootDir, "package.json"),
    `${JSON.stringify(appPkg, null, 2)}\n`,
    "utf8",
  );

  const bootSource = `import { existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const home = homedir();
const candidates = [
  path.resolve(here, "../../../../main.mjs"),
  ${JSON.stringify(mainEntry)},
];

const targetMain = candidates.find((candidate) => existsSync(candidate));
if (!targetMain) {
  throw new Error(
    "Mare desktop main bundle not found. Run \\"npm -w @mare-gui/desktop run build\\".",
  );
}

${FINDER_CWD_FALLBACK_SNIPPET}

await import(pathToFileURL(targetMain).href);
`;

  writeFileSync(path.join(appBootDir, "boot.mjs"), bootSource, "utf8");
}

function ensureBrandedMacApp(electronBin, electronVersion, desktopVersion) {
  const brandedAppDir = path.join(distDir, `${PRODUCT_NAME}.app`);
  const brandedExec = path.join(brandedAppDir, "Contents", "MacOS", PRODUCT_NAME);
  // Store cache stamp inside Contents/Resources and write it before codesign so
  // the bundle root stays clean and `codesign --verify --deep --strict` passes.
  const stampPath = path.join(
    brandedAppDir,
    "Contents",
    "Resources",
    ".mare-brand-stamp.json",
  );
  const expectedStamp = buildExpectedStamp(electronVersion, desktopVersion);

  if (
    existsSync(brandedExec) &&
    stampsEqual(readStamp(stampPath), expectedStamp)
  ) {
    return brandedExec;
  }

  const sourceAppDir = resolveSourceElectronApp(electronBin);

  mkdirSync(distDir, { recursive: true });
  const stagingAppDir = path.join(distDir, `.${PRODUCT_NAME}.app.tmp-${process.pid}`);
  rmSync(stagingAppDir, { recursive: true, force: true });

  try {
    copyAppBundle(sourceAppDir, stagingAppDir, "Copying Electron.app bundle");

    const oldExec = path.join(stagingAppDir, "Contents", "MacOS", "Electron");
    const newExec = path.join(stagingAppDir, "Contents", "MacOS", PRODUCT_NAME);
    if (!existsSync(oldExec)) {
      throw new Error(`Expected Electron binary at ${oldExec}`);
    }
    renameSync(oldExec, newExec);

    const resourcesDir = path.join(stagingAppDir, "Contents", "Resources");
    const hasIcon = existsSync(iconIcnsPath);
    if (hasIcon) {
      copyFileSync(iconIcnsPath, path.join(resourcesDir, ICON_ICNS_NAME));
      rmSync(path.join(resourcesDir, "electron.icns"), { force: true });
    }

    const plistPath = path.join(stagingAppDir, "Contents", "Info.plist");
    patchInfoPlist(plistPath, desktopVersion, {
      removeAsarIntegrity: false,
      iconFileName: hasIcon ? ICON_ICNS_NAME : null,
    });

    writeStandaloneAppBoot(resourcesDir, desktopVersion);

    writeFileSync(
      path.join(resourcesDir, ".mare-brand-stamp.json"),
      `${JSON.stringify(expectedStamp, null, 2)}\n`,
      "utf8",
    );

    // Ad-hoc re-sign after modifying executable name, icon, Info.plist, standalone boot app, and stamp.
    adHocSignAppBundle(stagingAppDir);

    rmSync(brandedAppDir, { recursive: true, force: true });
    renameSync(stagingAppDir, brandedAppDir);

    return brandedExec;
  } catch (err) {
    rmSync(stagingAppDir, { recursive: true, force: true });
    throw err;
  }
}

function main() {
  const electronBin = require("electron");
  const electronPkg = require("electron/package.json");
  const desktopPkg = require("../package.json");

  if (!existsSync(mainEntry)) {
    console.error(
      `[mare-desktop] Missing ${mainEntry}. Run "npm -w @mare-gui/desktop run build" first.`,
    );
    process.exit(1);
  }

  const execPath =
    process.platform === "darwin"
      ? ensureBrandedMacApp(electronBin, electronPkg.version, desktopPkg.version)
      : electronBin;

  if (process.env.MARE_PREPARE_ONLY === "1") {
    return;
  }

  const args = [mainEntry, ...process.argv.slice(2)];
  const child = spawn(execPath, args, {
    cwd: process.cwd(),
    env: process.env,
    stdio: "inherit",
  });

  const forwardSignal = (signal) => {
    if (!child.killed) {
      try {
        child.kill(signal);
      } catch {
        // child already exited
      }
    }
  };

  const onSigInt = () => forwardSignal("SIGINT");
  const onSigTerm = () => forwardSignal("SIGTERM");
  const onSigHup = () => forwardSignal("SIGHUP");

  process.on("SIGINT", onSigInt);
  process.on("SIGTERM", onSigTerm);
  process.on("SIGHUP", onSigHup);

  const uninstallSignalHandlers = () => {
    process.off("SIGINT", onSigInt);
    process.off("SIGTERM", onSigTerm);
    process.off("SIGHUP", onSigHup);
  };

  child.on("error", (err) => {
    uninstallSignalHandlers();
    console.error(`[mare-desktop] Failed to launch ${execPath}: ${err.message}`);
    process.exit(1);
  });

  child.on("exit", (code, signal) => {
    uninstallSignalHandlers();
    if (signal) {
      process.kill(process.pid, signal);
      return;
    }
    process.exit(code ?? 0);
  });
}

main();

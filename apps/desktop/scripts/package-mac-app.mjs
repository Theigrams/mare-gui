import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  adHocSignAppBundle,
  copyAppBundle,
  FINDER_CWD_FALLBACK_SNIPPET,
  ICON_ICNS_NAME,
  ICON_PNG_NAME,
  patchInfoPlist,
  PRODUCT_NAME,
  resolveSourceElectronApp,
  verifyAppBundleSignature,
} from "./mac-bundle-utils.mjs";

const DEFAULT_INSTALL_PATH = `/Applications/${PRODUCT_NAME}.app`;

const require = createRequire(import.meta.url);
const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const desktopRoot = path.resolve(scriptDir, "..");
const repoRoot = path.resolve(desktopRoot, "..", "..");
const distDir = path.join(desktopRoot, "dist");
const webDistDir = path.join(repoRoot, "packages", "web", "dist");
const hostPluginsDir = path.join(repoRoot, "packages", "host", "plugins");
const assetsDir = path.join(desktopRoot, "assets");
const AUTO_TITLE_PLUGIN_NAME = "mare-gui-auto-title.lua";

function parseArgs(argv) {
  let outPath = null;
  let installPath = null;
  let noSign = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--out") {
      const next = argv[i + 1];
      if (!next || next.startsWith("-")) {
        throw new Error("--out requires a target .app path");
      }
      outPath = path.resolve(next);
      i++;
    } else if (arg.startsWith("--out=")) {
      outPath = path.resolve(arg.slice("--out=".length));
    } else if (arg === "--install") {
      const next = argv[i + 1];
      if (next && !next.startsWith("-")) {
        installPath = path.resolve(next);
        i++;
      } else {
        installPath = DEFAULT_INSTALL_PATH;
      }
    } else if (arg.startsWith("--install=")) {
      const val = arg.slice("--install=".length).trim();
      installPath = val ? path.resolve(val) : DEFAULT_INSTALL_PATH;
    } else if (arg === "--no-sign") {
      noSign = true;
    } else if (arg === "-h" || arg === "--help") {
      console.log(
        "Usage: node apps/desktop/scripts/package-mac-app.mjs [--out <path>] [--install [path]] [--no-sign]",
      );
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  // When --install is passed without an explicit --out, avoid leaving a
  // second Mare.app copy inside apps/desktop/dist/ (which causes duplicate
  // entries in macOS Spotlight / Launchpad).
  if (!outPath && !installPath) {
    outPath = path.join(distDir, `${PRODUCT_NAME}.app`);
  }

  return { outPath, installPath, noSign };
}

function assertPreloadSandboxInvariant(preloadPath) {
  const source = readFileSync(preloadPath, "utf8");
  const matches = Array.from(source.matchAll(/\brequire\(([^)]+)\)/g)).map(
    (m) => m[1].trim(),
  );
  const disallowed = matches.filter(
    (arg) => arg !== '"electron"' && arg !== "'electron'",
  );
  if (matches.length === 0 || disallowed.length > 0) {
    throw new Error(
      `Preload sandbox invariant violated in ${preloadPath}: require() calls = [${matches.join(", ")}]`,
    );
  }
}

function writeStandaloneBootScript(bootPath) {
  const bootSource = `import { statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

const home = homedir();

// Finder / Spotlight / Dock launches inherit a minimal PATH (/usr/bin:/bin:/usr/sbin:/sbin).
// Prepend standard macOS tool directories so mare, rg, git, python3, and node resolve cleanly.
const standardToolDirs = [
  path.join(home, ".local", "bin"),
  "/opt/homebrew/bin",
  "/opt/homebrew/sbin",
  "/usr/local/bin",
  path.join(home, ".cargo", "bin"),
];

const existingPath = (process.env.PATH ?? "")
  .split(path.delimiter)
  .filter(Boolean);
const seen = new Set();
const mergedPath = [];
for (const dir of [...standardToolDirs, ...existingPath]) {
  if (!dir || seen.has(dir)) continue;
  seen.add(dir);
  mergedPath.push(dir);
}
process.env.PATH = mergedPath.join(path.delimiter);

${FINDER_CWD_FALLBACK_SNIPPET}

await import("./main.mjs");
`;

  writeFileSync(bootPath, bootSource, "utf8");
}

function copyRuntimeWsDependency(appDir) {
  // apps/desktop/dist/main.mjs loads `ws` dynamically via createRequire(import.meta.url)("ws").
  // Bundle `ws` inside Contents/Resources/app/node_modules/ws so Mare.app is 100% self-contained.
  const wsPkgJsonPath = require.resolve("ws/package.json");
  const wsSourceDir = path.dirname(wsPkgJsonPath);
  const wsDestDir = path.join(appDir, "node_modules", "ws");
  mkdirSync(wsDestDir, { recursive: true });

  const copyTargets = ["package.json", "index.js", "wrapper.mjs", "browser.js", "lib"];
  for (const rel of copyTargets) {
    const src = path.join(wsSourceDir, rel);
    if (existsSync(src)) {
      cpSync(src, path.join(wsDestDir, rel), { recursive: true });
    }
  }

  return wsDestDir;
}

function assertRuntimeWsDependency(appDir, wsDestDir) {
  const requiredEntries = [
    path.join(wsDestDir, "package.json"),
    path.join(wsDestDir, "index.js"),
    path.join(wsDestDir, "lib"),
  ];
  for (const entry of requiredEntries) {
    if (!existsSync(entry)) {
      throw new Error(
        `Runtime ws dependency copy is incomplete: missing ${entry}`,
      );
    }
  }

  const appRequire = createRequire(path.join(appDir, "package.json"));
  const resolvedWsEntry = appRequire.resolve("ws");
  const resolvedDestPrefix = `${path.resolve(wsDestDir)}${path.sep}`;
  if (!path.resolve(resolvedWsEntry).startsWith(resolvedDestPrefix)) {
    throw new Error(
      `Bundled ws resolved outside ${wsDestDir}: ${resolvedWsEntry}`,
    );
  }
}

function assertBundledPlugins(appPluginsDir) {
  const autoTitlePluginPath = path.join(appPluginsDir, AUTO_TITLE_PLUGIN_NAME);
  if (!existsSync(autoTitlePluginPath)) {
    throw new Error(
      `Bundled Mare plugins copy is incomplete: missing ${autoTitlePluginPath}`,
    );
  }
}

function atomicReplaceAppBundle(sourceAppDir, targetAppPath) {
  const parentDir = path.dirname(targetAppPath);
  const baseName = path.basename(targetAppPath);
  mkdirSync(parentDir, { recursive: true });

  const stagePath = path.join(parentDir, `.${baseName}.stage-${process.pid}`);
  const backupPath = path.join(parentDir, `.${baseName}.backup-${process.pid}`);
  rmSync(stagePath, { recursive: true, force: true });
  rmSync(backupPath, { recursive: true, force: true });

  copyAppBundle(sourceAppDir, stagePath);

  const hadExisting = existsSync(targetAppPath);
  try {
    if (hadExisting) {
      renameSync(targetAppPath, backupPath);
    }
    renameSync(stagePath, targetAppPath);
    if (hadExisting) {
      rmSync(backupPath, { recursive: true, force: true });
    }
  } catch (err) {
    rmSync(stagePath, { recursive: true, force: true });
    if (hadExisting && !existsSync(targetAppPath) && existsSync(backupPath)) {
      try {
        renameSync(backupPath, targetAppPath);
      } catch {
        // best-effort rollback
      }
    }
    throw err;
  }

  // Bump bundle mtime so Finder / LaunchServices refreshes icon and Info.plist metadata.
  const now = new Date();
  try {
    utimesSync(targetAppPath, now, now);
  } catch {
    // non-fatal
  }
}

function main() {
  if (process.platform !== "darwin") {
    throw new Error("package-mac-app.mjs only supports macOS (darwin)");
  }

  const { outPath, installPath, noSign } = parseArgs(process.argv.slice(2));

  const mainBundlePath = path.join(distDir, "main.mjs");
  const preloadBundlePath = path.join(distDir, "preload.cjs");
  const webIndexPath = path.join(webDistDir, "index.html");
  const autoTitlePluginSrcPath = path.join(hostPluginsDir, AUTO_TITLE_PLUGIN_NAME);
  const iconIcnsPath = path.join(assetsDir, ICON_ICNS_NAME);
  const iconPngPath = path.join(assetsDir, ICON_PNG_NAME);

  for (const [label, filePath] of [
    ["Desktop main bundle", mainBundlePath],
    ["Desktop preload bundle", preloadBundlePath],
    ["Web dist index.html", webIndexPath],
    ["Bundled auto-title plugin", autoTitlePluginSrcPath],
    ["App icon (.icns)", iconIcnsPath],
    ["App icon (.png)", iconPngPath],
  ]) {
    if (!existsSync(filePath)) {
      throw new Error(
        `Missing ${label} at ${filePath}. Run "npm run build" first.`,
      );
    }
  }

  assertPreloadSandboxInvariant(preloadBundlePath);

  const electronBin = require("electron");
  const desktopPkg = require("../package.json");
  const version = desktopPkg.version || "0.1.0";
  const sourceElectronApp = resolveSourceElectronApp(electronBin);

  const stagingParent = outPath ? path.dirname(outPath) : distDir;
  mkdirSync(stagingParent, { recursive: true });
  const stagingAppDir = path.join(
    stagingParent,
    `.${PRODUCT_NAME}.app.pkg-${process.pid}`,
  );
  rmSync(stagingAppDir, { recursive: true, force: true });

  try {
    copyAppBundle(sourceElectronApp, stagingAppDir);

    // Rename executable: Electron -> Mare
    const oldExec = path.join(stagingAppDir, "Contents", "MacOS", "Electron");
    const newExec = path.join(stagingAppDir, "Contents", "MacOS", PRODUCT_NAME);
    if (!existsSync(oldExec)) {
      throw new Error(`Expected Electron executable at ${oldExec}`);
    }
    renameSync(oldExec, newExec);

    // Replace icon & remove default_app.asar
    const resourcesDir = path.join(stagingAppDir, "Contents", "Resources");
    copyFileSync(iconIcnsPath, path.join(resourcesDir, ICON_ICNS_NAME));
    rmSync(path.join(resourcesDir, "electron.icns"), { force: true });
    rmSync(path.join(resourcesDir, "default_app.asar"), { force: true });

    // Patch Info.plist
    const plistPath = path.join(stagingAppDir, "Contents", "Info.plist");
    patchInfoPlist(plistPath, version, {
      removeAsarIntegrity: true,
      iconFileName: ICON_ICNS_NAME,
    });

    // Assemble 100% self-contained Contents/Resources/app/
    const appDir = path.join(resourcesDir, "app");
    const appDistDir = path.join(appDir, "dist");
    const appAssetsDir = path.join(appDir, "assets");
    const appWebDistDir = path.join(appDir, "web-dist");
    const appPluginsDir = path.join(appDir, "plugins");
    mkdirSync(appDistDir, { recursive: true });
    mkdirSync(appAssetsDir, { recursive: true });

    writeFileSync(
      path.join(appDir, "package.json"),
      `${JSON.stringify(
        {
          name: "mare",
          version,
          type: "module",
          main: "dist/boot.mjs",
        },
        null,
        2,
      )}\n`,
      "utf8",
    );

    writeStandaloneBootScript(path.join(appDistDir, "boot.mjs"));
    copyFileSync(mainBundlePath, path.join(appDistDir, "main.mjs"));
    copyFileSync(preloadBundlePath, path.join(appDistDir, "preload.cjs"));
    copyFileSync(iconPngPath, path.join(appAssetsDir, ICON_PNG_NAME));
    cpSync(webDistDir, appWebDistDir, { recursive: true });
    cpSync(hostPluginsDir, appPluginsDir, { recursive: true });
    assertBundledPlugins(appPluginsDir);

    const wsDestDir = copyRuntimeWsDependency(appDir);
    assertRuntimeWsDependency(appDir, wsDestDir);

    if (noSign) {
      console.log("[package-mac] Skipping ad-hoc codesign (--no-sign)");
    } else {
      adHocSignAppBundle(stagingAppDir, `Ad-hoc signing standalone ${PRODUCT_NAME}.app`);
      verifyAppBundleSignature(
        stagingAppDir,
        `Verifying standalone ${PRODUCT_NAME}.app signature`,
      );
    }

    if (outPath) {
      rmSync(outPath, { recursive: true, force: true });
      renameSync(stagingAppDir, outPath);
      console.log(`[package-mac] Packaged standalone bundle -> ${outPath}`);
    }

    if (installPath && (!outPath || path.resolve(installPath) !== path.resolve(outPath))) {
      const sourceForInstall = outPath ?? stagingAppDir;
      atomicReplaceAppBundle(sourceForInstall, installPath);
      if (!outPath) {
        rmSync(stagingAppDir, { recursive: true, force: true });
        // Remove any stale dist/Mare.app so Spotlight/Launchpad never shows duplicates.
        const staleDistApp = path.join(distDir, `${PRODUCT_NAME}.app`);
        if (path.resolve(staleDistApp) !== path.resolve(installPath)) {
          rmSync(staleDistApp, { recursive: true, force: true });
        }
      }
      if (!noSign) {
        verifyAppBundleSignature(
          installPath,
          `Verifying installed bundle signature (${installPath})`,
        );
      }
      console.log(`[package-mac] Installed standalone bundle -> ${installPath}`);
    }
  } catch (err) {
    rmSync(stagingAppDir, { recursive: true, force: true });
    throw err;
  }
}

main();

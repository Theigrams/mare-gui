import { spawnSync } from "node:child_process";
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

const PRODUCT_NAME = "Mare";
const BUNDLE_ID = "local.mare.gui";
const ICON_ICNS_NAME = "icon.icns";
const ICON_PNG_NAME = "icon.png";
const DEFAULT_INSTALL_PATH = `/Applications/${PRODUCT_NAME}.app`;

const require = createRequire(import.meta.url);
const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const desktopRoot = path.resolve(scriptDir, "..");
const repoRoot = path.resolve(desktopRoot, "..", "..");
const distDir = path.join(desktopRoot, "dist");
const webDistDir = path.join(repoRoot, "packages", "web", "dist");
const assetsDir = path.join(desktopRoot, "assets");

function parseArgs(argv) {
  let outPath = null;
  let installPath = null;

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
    } else if (arg === "-h" || arg === "--help") {
      console.log(
        "Usage: node apps/desktop/scripts/package-mac-app.mjs [--out <path>] [--install [path]]",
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

  return { outPath, installPath };
}

function runOrThrow(cmd, args, label) {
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

function copyBundle(srcApp, destApp) {
  const clone = spawnSync("cp", ["-Rc", srcApp, destApp], {
    stdio: ["ignore", "pipe", "pipe"],
    encoding: "utf8",
  });
  if (!clone.error && clone.status === 0) {
    return;
  }
  rmSync(destApp, { recursive: true, force: true });
  runOrThrow("cp", ["-R", srcApp, destApp], `Copying ${path.basename(srcApp)}`);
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

function patchInfoPlist(plistPath, version) {
  // Remove ElectronAsarIntegrity because default_app.asar is removed in the standalone bundle.
  spawnSync("plutil", ["-remove", "ElectronAsarIntegrity", plistPath], {
    stdio: "ignore",
  });

  const entries = [
    ["CFBundleName", PRODUCT_NAME],
    ["CFBundleDisplayName", PRODUCT_NAME],
    ["CFBundleExecutable", PRODUCT_NAME],
    ["CFBundleIdentifier", BUNDLE_ID],
    ["CFBundleShortVersionString", version],
    ["CFBundleVersion", version],
    ["CFBundleIconFile", ICON_ICNS_NAME],
  ];
  for (const [key, value] of entries) {
    runOrThrow(
      "plutil",
      ["-replace", key, "-string", value, plistPath],
      `Patching Info.plist (${key})`,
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

// Finder / Spotlight / Dock launches start with cwd === "/". Fall back cleanly to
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
}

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
}

function atomicReplaceAppBundle(sourceAppDir, targetAppPath) {
  const parentDir = path.dirname(targetAppPath);
  const baseName = path.basename(targetAppPath);
  mkdirSync(parentDir, { recursive: true });

  const stagePath = path.join(parentDir, `.${baseName}.stage-${process.pid}`);
  const backupPath = path.join(parentDir, `.${baseName}.backup-${process.pid}`);
  rmSync(stagePath, { recursive: true, force: true });
  rmSync(backupPath, { recursive: true, force: true });

  copyBundle(sourceAppDir, stagePath);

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

  const { outPath, installPath } = parseArgs(process.argv.slice(2));

  const mainBundlePath = path.join(distDir, "main.mjs");
  const preloadBundlePath = path.join(distDir, "preload.cjs");
  const webIndexPath = path.join(webDistDir, "index.html");
  const iconIcnsPath = path.join(assetsDir, ICON_ICNS_NAME);
  const iconPngPath = path.join(assetsDir, ICON_PNG_NAME);

  for (const [label, filePath] of [
    ["Desktop main bundle", mainBundlePath],
    ["Desktop preload bundle", preloadBundlePath],
    ["Web dist index.html", webIndexPath],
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

  const sourceElectronApp = path.resolve(electronBin, "..", "..", "..");
  if (!sourceElectronApp.endsWith(".app") || !existsSync(sourceElectronApp)) {
    throw new Error(
      `Could not locate Electron.app from binary path: ${electronBin}`,
    );
  }

  const stagingParent = outPath ? path.dirname(outPath) : distDir;
  mkdirSync(stagingParent, { recursive: true });
  const stagingAppDir = path.join(
    stagingParent,
    `.${PRODUCT_NAME}.app.pkg-${process.pid}`,
  );
  rmSync(stagingAppDir, { recursive: true, force: true });

  try {
    copyBundle(sourceElectronApp, stagingAppDir);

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
    patchInfoPlist(plistPath, version);

    // Assemble 100% self-contained Contents/Resources/app/
    const appDir = path.join(resourcesDir, "app");
    const appDistDir = path.join(appDir, "dist");
    const appAssetsDir = path.join(appDir, "assets");
    const appWebDistDir = path.join(appDir, "web-dist");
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
    copyRuntimeWsDependency(appDir);

    // Ad-hoc sign and strictly verify
    runOrThrow(
      "codesign",
      ["--force", "--deep", "--sign", "-", stagingAppDir],
      "Ad-hoc signing standalone Mare.app",
    );
    runOrThrow(
      "codesign",
      ["--verify", "--deep", "--strict", stagingAppDir],
      "Verifying standalone Mare.app signature",
    );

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
      runOrThrow(
        "codesign",
        ["--verify", "--deep", "--strict", installPath],
        `Verifying installed bundle signature (${installPath})`,
      );
      console.log(`[package-mac] Installed standalone bundle -> ${installPath}`);
    }
  } catch (err) {
    rmSync(stagingAppDir, { recursive: true, force: true });
    throw err;
  }
}

main();

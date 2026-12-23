import { execFile } from "node:child_process";
import { realpathSync } from "node:fs";
import { open, readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import type {
  WorkspaceFsEntry,
  WorkspaceFsReadResult,
  WorkspaceFsSearchMatch,
  WorkspaceFsStatResult,
} from "@mare-gui/contracts";

const DEFAULT_READ_MAX_BYTES = 2 * 1024 * 1024; // 2 MiB
const HARD_READ_MAX_BYTES = 10 * 1024 * 1024; // 10 MiB
const DEFAULT_SEARCH_LIMIT = 60;
const MAX_SEARCH_LIMIT = 200;
const MAX_MATCHES_PER_FILE = 5;
const MAX_SEARCH_FILE_BYTES = 256 * 1024; // 256 KiB
const SEARCH_TIMEOUT_MS = 3_000;
const MAX_MATCH_TEXT_LEN = 300;
const RG_MAX_BUFFER_BYTES = 2 * 1024 * 1024;

const FALLBACK_SKIP_DIRS = new Set([
  ".git",
  "node_modules",
  "dist",
  "dist-server",
  ".next",
  "target",
  "build",
  ".turbo",
  ".cache",
  ".venv",
  "__pycache__",
]);

function isRealPathInside(realRoot: string, realTarget: string): boolean {
  const rel = path.relative(realRoot, realTarget);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function collectRealRoots(authorizedRoots: Iterable<string>): string[] {
  const realRoots: string[] = [];
  for (const root of authorizedRoots) {
    const trimmed = root.trim();
    if (!trimmed) continue;
    try {
      realRoots.push(realpathSync(path.resolve(trimmed)));
    } catch {
      // Ignore non-existent roots
    }
  }
  return realRoots;
}

/**
 * Resolves `targetPath` via `realpathSync` and verifies it resides inside at least
 * one authorized workspace root (blocking path traversal and symlink escapes).
 */
export function resolveAuthorizedWorkspacePath(
  targetPath: string,
  authorizedRoots: Iterable<string>,
): string {
  if (!targetPath || targetPath.includes("\0")) {
    throw new Error("Invalid workspace path");
  }
  const realRoots = collectRealRoots(authorizedRoots);
  if (realRoots.length === 0) {
    throw new Error("No authorized workspace roots available");
  }
  let realTarget: string;
  try {
    realTarget = realpathSync(path.resolve(targetPath));
  } catch {
    throw new Error("Path does not exist or is not accessible");
  }
  for (const realRoot of realRoots) {
    if (isRealPathInside(realRoot, realTarget)) {
      return realTarget;
    }
  }
  throw new Error("Path is outside authorized workspaces");
}

function isBinaryBuffer(buf: Buffer): boolean {
  const inspectLen = Math.min(buf.byteLength, 8192);
  for (let i = 0; i < inspectLen; i++) {
    if (buf[i] === 0) return true;
  }
  return false;
}

/**
 * Lists immediate entries of an authorized directory, populating `isSymlink`
 * from `dirent.isSymbolicLink()` while resolving valid symlink targets for
 * `isFile` / `isDirectory` gracefully.
 */
export async function listWorkspaceDir(
  dirPath: string,
  authorizedRoots: Iterable<string>,
): Promise<WorkspaceFsEntry[]> {
  const realDir = resolveAuthorizedWorkspacePath(dirPath, authorizedRoots);
  const dirStat = await stat(realDir);
  if (!dirStat.isDirectory()) {
    throw new Error("Path is not a directory");
  }

  const dirents = await readdir(realDir, { withFileTypes: true });
  const entries: WorkspaceFsEntry[] = await Promise.all(
    dirents.map(async (dirent): Promise<WorkspaceFsEntry> => {
      const entryPath = path.join(realDir, dirent.name);
      const isSymlink = dirent.isSymbolicLink();
      let isFile = false;
      let isDirectory = false;

      if (isSymlink) {
        try {
          const targetStat = await stat(entryPath);
          isFile = targetStat.isFile();
          isDirectory = targetStat.isDirectory();
        } catch {
          // Dangling or inaccessible symlink: keep isSymlink: true, both flags false.
        }
      } else {
        isFile = dirent.isFile();
        isDirectory = dirent.isDirectory();
      }

      return {
        name: dirent.name,
        path: entryPath,
        isFile,
        isDirectory,
        isSymlink,
      };
    }),
  );

  entries.sort((a, b) => {
    if (a.isDirectory !== b.isDirectory) {
      return a.isDirectory ? -1 : 1;
    }
    return a.name.localeCompare(b.name, undefined, { sensitivity: "base" });
  });

  return entries;
}

export async function readWorkspaceFile(
  filePath: string,
  authorizedRoots: Iterable<string>,
  opts?: { maxBytes?: number },
): Promise<WorkspaceFsReadResult> {
  const realFile = resolveAuthorizedWorkspacePath(filePath, authorizedRoots);
  const info = await stat(realFile);
  if (!info.isFile()) {
    throw new Error("Path is not a regular file");
  }

  const requested =
    typeof opts?.maxBytes === "number" &&
    Number.isFinite(opts.maxBytes) &&
    opts.maxBytes > 0
      ? Math.floor(opts.maxBytes)
      : DEFAULT_READ_MAX_BYTES;
  const maxBytes = Math.min(requested, HARD_READ_MAX_BYTES);
  const bytesToRead = Math.min(info.size, maxBytes);

  let buf: Buffer;
  if (bytesToRead === 0) {
    buf = Buffer.alloc(0);
  } else {
    const fh = await open(realFile, "r");
    try {
      const target = Buffer.allocUnsafe(bytesToRead);
      let offset = 0;
      while (offset < bytesToRead) {
        const { bytesRead } = await fh.read(
          target,
          offset,
          bytesToRead - offset,
          offset,
        );
        if (bytesRead === 0) break;
        offset += bytesRead;
      }
      buf = offset === bytesToRead ? target : target.subarray(0, offset);
    } finally {
      await fh.close();
    }
  }

  const isBinary = isBinaryBuffer(buf);
  return {
    content: isBinary ? "" : buf.toString("utf8"),
    base64: buf.toString("base64"),
    isBinary,
    size: info.size,
  };
}

export async function statWorkspaceFile(
  filePath: string,
  authorizedRoots: Iterable<string>,
): Promise<WorkspaceFsStatResult> {
  const realTarget = resolveAuthorizedWorkspacePath(filePath, authorizedRoots);
  const info = await stat(realTarget);
  return {
    isFile: info.isFile(),
    isDirectory: info.isDirectory(),
    size: info.size,
    modifiedAtMs: Math.round(info.mtimeMs),
  };
}

function normalizeRelMatchPath(rawPath: string): string | null {
  const cleaned = rawPath
    .replace(/\\/g, "/")
    .replace(/^\.\//, "");
  if (!cleaned || cleaned.startsWith("/") || cleaned.split("/").includes("..")) {
    return null;
  }
  return cleaned;
}

export function parseRgVimgrepOutput(
  stdout: string,
  limit: number,
): WorkspaceFsSearchMatch[] {
  const matches: WorkspaceFsSearchMatch[] = [];
  if (!stdout) return matches;
  const lines = stdout.split(/\r?\n/);
  for (const rawLine of lines) {
    if (!rawLine) continue;
    const match = /^(.+?):(\d+):(\d+):(.*)$/.exec(rawLine);
    if (!match) continue;
    const relPath = normalizeRelMatchPath(match[1]);
    const lineNum = Number.parseInt(match[2], 10);
    if (!relPath || !Number.isInteger(lineNum) || lineNum < 1) continue;
    const text = match[4].replace(/\r$/, "").slice(0, MAX_MATCH_TEXT_LEN);
    matches.push({ path: relPath, line: lineNum, text });
    if (matches.length >= limit) break;
  }
  return matches;
}

async function runRipgrepSearch(
  realDir: string,
  query: string,
  limit: number,
): Promise<WorkspaceFsSearchMatch[] | null> {
  return new Promise((resolve) => {
    const args = [
      "--vimgrep",
      "--no-heading",
      "--smart-case",
      "--max-count",
      String(MAX_MATCHES_PER_FILE),
      "--max-filesize",
      "256K",
      "--",
      query,
      ".",
    ];
    execFile(
      "rg",
      args,
      {
        cwd: realDir,
        timeout: SEARCH_TIMEOUT_MS,
        maxBuffer: RG_MAX_BUFFER_BYTES,
        windowsHide: true,
        encoding: "utf8",
      },
      (err, stdout) => {
        if (!err) {
          resolve(parseRgVimgrepOutput(stdout ?? "", limit));
          return;
        }
        const code = (err as { code?: number | string }).code;
        // rg exit code 1 means "no matches found" (not an error).
        if (code === 1) {
          resolve([]);
          return;
        }
        // If rg timed out or hit maxBuffer after emitting partial matches, return them.
        if (typeof stdout === "string" && stdout.length > 0 && code !== "ENOENT") {
          resolve(parseRgVimgrepOutput(stdout, limit));
          return;
        }
        // Signal caller to use pure-Node fallback (e.g. rg not installed).
        resolve(null);
      },
    );
  });
}

async function runNodeFallbackSearch(
  realDir: string,
  query: string,
  limit: number,
): Promise<WorkspaceFsSearchMatch[]> {
  const matches: WorkspaceFsSearchMatch[] = [];
  const deadlineMs = Date.now() + SEARCH_TIMEOUT_MS;
  const caseInsensitive = query === query.toLowerCase();
  const needle = caseInsensitive ? query.toLowerCase() : query;
  const dirQueue: string[] = [realDir];

  while (
    dirQueue.length > 0 &&
    matches.length < limit &&
    Date.now() < deadlineMs
  ) {
    const current = dirQueue.shift()!;
    let entries;
    try {
      entries = await readdir(current, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const entry of entries) {
      if (matches.length >= limit || Date.now() >= deadlineMs) break;
      if (entry.isSymbolicLink()) continue;

      const fullPath = path.join(current, entry.name);
      if (entry.isDirectory()) {
        if (FALLBACK_SKIP_DIRS.has(entry.name)) continue;
        dirQueue.push(fullPath);
        continue;
      }
      if (!entry.isFile()) continue;

      let info;
      try {
        info = await stat(fullPath);
      } catch {
        continue;
      }
      if (info.size === 0 || info.size > MAX_SEARCH_FILE_BYTES) continue;

      let buf: Buffer;
      try {
        buf = await readFile(fullPath);
      } catch {
        continue;
      }
      if (isBinaryBuffer(buf)) continue;

      const relPath = normalizeRelMatchPath(path.relative(realDir, fullPath));
      if (!relPath) continue;

      const content = buf.toString("utf8");
      const lines = content.split(/\r?\n/);
      let fileMatches = 0;
      for (let i = 0; i < lines.length; i++) {
        const lineText = lines[i];
        const haystack = caseInsensitive ? lineText.toLowerCase() : lineText;
        if (haystack.includes(needle)) {
          matches.push({
            path: relPath,
            line: i + 1,
            text: lineText.slice(0, MAX_MATCH_TEXT_LEN),
          });
          fileMatches++;
          if (fileMatches >= MAX_MATCHES_PER_FILE || matches.length >= limit) {
            break;
          }
        }
      }
    }
  }

  return matches;
}

export interface SearchWorkspaceFilesOptions {
  limit?: number;
  /** Internal testing hook to exercise the pure-Node fallback path directly. */
  forceFallback?: boolean;
}

/**
 * Searches files strictly within an authorized directory (`dirPath`), preferring
 * `rg` (`execFile`, zero shell interpolation, 3s timeout) with a pure-Node
 * recursive fallback skipping `.git`/`node_modules`/`dist`.
 */
export async function searchWorkspaceFiles(
  dirPath: string,
  query: string,
  authorizedRoots: Iterable<string>,
  opts?: SearchWorkspaceFilesOptions,
): Promise<WorkspaceFsSearchMatch[]> {
  const realDir = resolveAuthorizedWorkspacePath(dirPath, authorizedRoots);
  const info = await stat(realDir);
  if (!info.isDirectory()) {
    throw new Error("Search root is not a directory");
  }

  const trimmed = query.trim();
  if (!trimmed || trimmed.length > 500) {
    return [];
  }

  const requestedLimit =
    typeof opts?.limit === "number" && Number.isFinite(opts.limit)
      ? Math.floor(opts.limit)
      : DEFAULT_SEARCH_LIMIT;
  const limit = Math.max(1, Math.min(requestedLimit, MAX_SEARCH_LIMIT));

  if (!opts?.forceFallback) {
    const rgMatches = await runRipgrepSearch(realDir, trimmed, limit);
    if (rgMatches !== null) {
      return rgMatches;
    }
  }

  return runNodeFallbackSearch(realDir, trimmed, limit);
}

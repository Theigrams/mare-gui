import fsSync from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import type {
  ChangeSection,
  ChangedFileEntry,
  ChangesSource,
  FilePatchResult,
  Unsubscribe,
  WorkspaceChangesSnapshot,
} from "@mare-gui/contracts";
import {
  execGit,
  type GitExecOptions,
  type GitExecResult,
} from "./git-exec.js";
import {
  assertSafeRelativePath,
  PathTraversalError,
  resolveWorkspaceRoot,
} from "./path-guard.js";
import { parseNumstatZ, parsePorcelainV2Z } from "./porcelain.js";

export type GitExecFn = (
  args: readonly string[],
  options: GitExecOptions,
) => Promise<GitExecResult>;

/**
 * Thrown when read-only Git filter configuration inspection fails, times out,
 * or truncates — forcing callers to fail closed rather than run unprotected
 * `git status` / `git diff` commands on an untrusted repository.
 */
export class FilterConfigError extends Error {
  readonly code = "FILTER_CONFIG_ERROR";

  constructor(message: string) {
    super(message);
    this.name = "FilterConfigError";
  }
}

export interface GitChangesSourceOptions {
  /** Authorized workspace roots allowed to be queried. */
  allowedRoots?: string[];
  /** Maximum patch byte size before marking truncated (default: 512 KiB). */
  maxPatchBytes?: number;
  /** Maximum patch line count before marking truncated (default: 4000). */
  maxPatchLines?: number;
  /** Maximum number of changed files listed before truncating snapshot (default: 1000). */
  maxFiles?: number;
  /** Maximum stdout byte buffer for `git config` filter enumeration (default: 1 MiB). */
  maxFilterConfigBytes?: number;
  /** Optional path to git binary (default: "git"). */
  gitBin?: string;
  /** Optional git executor override (primarily for unit testing). */
  execGitFn?: GitExecFn;
}

const DEFAULT_MAX_PATCH_BYTES = 512 * 1024; // 512 KiB
const DEFAULT_MAX_PATCH_LINES = 4000;
const DEFAULT_MAX_FILES = 1000;
const DEFAULT_MAX_FILTER_CONFIG_BYTES = 1024 * 1024; // 1 MiB
const BINARY_SNIFF_BYTES = 8192;
const FILE_INSPECT_CONCURRENCY = 16;

function literalPathspec(relPosix: string): string {
  return `:(literal)${relPosix}`;
}

/**
 * Queries repo-local (and included/worktree) filter driver definitions via
 * pure read-only `git config` and returns `-c <key>=` overrides that completely
 * prevent `git status` / `git diff` (`convert_to_git`) from executing arbitrary
 * clean, smudge, or process filters configured in untrusted repositories.
 *
 * Fails closed (`FilterConfigError`) on ANY outcome other than:
 * - `exitCode === 0` with empty stderr (matched filter keys), or
 * - `exitCode === 1` with empty stderr, no timeout, and no `maxBufferExceeded`
 *   (the exact Git exit status when no filter keys match).
 */
export async function collectNeutralizedFilterArgs(
  cwd: string,
  gitBin: string,
  runGit: GitExecFn = execGit,
  maxFilterConfigBytes = DEFAULT_MAX_FILTER_CONFIG_BYTES,
): Promise<string[]> {
  let res: GitExecResult;
  try {
    res = await runGit(
      [
        "config",
        "--includes",
        "--name-only",
        "--get-regexp",
        "^filter\\..*\\.(clean|smudge|process|required)$",
      ],
      {
        cwd,
        gitBin,
        maxBuffer: maxFilterConfigBytes,
        omitDefaultFilterOverrides: true,
      },
    );
  } catch (err) {
    throw new FilterConfigError(
      `Failed to inspect Git filter configuration safely: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  const stderrText = res.stderr.toString("utf8").trim();
  const stdoutText = res.stdout.toString("utf8").trim();

  if (res.maxBufferExceeded) {
    throw new FilterConfigError(
      "Failed to inspect Git filter configuration safely: git config output exceeded maximum buffer size.",
    );
  }

  if (res.timedOut) {
    throw new FilterConfigError(
      "Failed to inspect Git filter configuration safely: git config timed out.",
    );
  }

  if (res.signal) {
    throw new FilterConfigError(
      `Failed to inspect Git filter configuration safely: git config terminated by signal ${res.signal}.`,
    );
  }

  // The ONLY safe "no matching filter keys" outcome from `git config --get-regexp`:
  // numeric exitCode === 1 with empty stderr AND empty stdout.
  if (
    res.exitCode === 1 &&
    stderrText.length === 0 &&
    stdoutText.length === 0
  ) {
    return [];
  }

  if (res.exitCode !== 0 || stderrText.length > 0) {
    throw new FilterConfigError(
      `Failed to inspect Git filter configuration safely (exit ${String(res.exitCode)})${stderrText ? `: ${stderrText}` : "."}`,
    );
  }

  const seen = new Set<string>();
  const extraArgs: string[] = [];
  for (const rawLine of res.stdout.toString("utf8").split(/\r?\n/)) {
    const key = rawLine.trim();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    if (key.toLowerCase().endsWith(".required")) {
      extraArgs.push("-c", `${key}=false`);
    } else {
      extraArgs.push("-c", `${key}=`);
    }
  }
  return extraArgs;
}

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const results = new Array<R>(items.length);
  const workerCount = Math.min(Math.max(1, concurrency), items.length);
  let nextIndex = 0;

  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (true) {
        const current = nextIndex;
        nextIndex++;
        if (current >= items.length) return;
        results[current] = await worker(items[current]!, current);
      }
    }),
  );

  return results;
}

const EXTENSION_LANGUAGE_MAP: Record<string, string> = {
  ".ts": "typescript",
  ".tsx": "tsx",
  ".mts": "typescript",
  ".cts": "typescript",
  ".js": "javascript",
  ".jsx": "jsx",
  ".mjs": "javascript",
  ".cjs": "javascript",
  ".json": "json",
  ".jsonc": "json",
  ".md": "markdown",
  ".mdx": "markdown",
  ".css": "css",
  ".scss": "scss",
  ".html": "html",
  ".htm": "html",
  ".xml": "xml",
  ".svg": "xml",
  ".yaml": "yaml",
  ".yml": "yaml",
  ".toml": "toml",
  ".py": "python",
  ".rs": "rust",
  ".go": "go",
  ".sh": "bash",
  ".zsh": "bash",
  ".bash": "bash",
  ".sql": "sql",
  ".c": "c",
  ".h": "c",
  ".cpp": "cpp",
  ".hpp": "cpp",
  ".java": "java",
  ".kt": "kotlin",
  ".swift": "swift",
  ".rb": "ruby",
  ".php": "php",
  ".dockerfile": "dockerfile",
};

export function inferLanguage(filePath: string): string | undefined {
  const base = path.posix.basename(filePath).toLowerCase();
  if (base === "dockerfile") return "dockerfile";
  if (base === "makefile") return "makefile";
  const ext = path.posix.extname(base);
  return EXTENSION_LANGUAGE_MAP[ext];
}

function bufferContainsNul(buf: Buffer, maxLen = BINARY_SNIFF_BYTES): boolean {
  const limit = Math.min(buf.length, maxLen);
  for (let i = 0; i < limit; i++) {
    if (buf[i] === 0) return true;
  }
  return false;
}

function isBinaryGitDiff(patchText: string): boolean {
  const lines = patchText.split("\n", 12);
  for (const line of lines) {
    if (
      (line.startsWith("Binary files ") && line.endsWith(" differ")) ||
      line === "GIT binary patch"
    ) {
      return true;
    }
  }
  return false;
}

function countDiffAddDel(patchText: string): {
  additions: number;
  deletions: number;
} {
  let additions = 0;
  let deletions = 0;
  let inHunk = false;

  for (const line of patchText.split("\n")) {
    if (line.startsWith("@@ ")) {
      inHunk = true;
      continue;
    }
    if (line.startsWith("diff --git ")) {
      inHunk = false;
      continue;
    }
    if (!inHunk) continue;
    if (line.startsWith("+")) additions++;
    else if (line.startsWith("-")) deletions++;
  }
  return { additions, deletions };
}

function findStagedRenameSource(
  nameStatusBuf: Buffer,
  targetRelPosix: string,
  repoPrefix: string,
): string | null {
  const tokens = nameStatusBuf.toString("utf8").split("\0");
  let i = 0;
  while (i < tokens.length) {
    const status = tokens[i];
    i++;
    if (!status) continue;

    if (status.startsWith("R") || status.startsWith("C")) {
      const oldRaw = tokens[i] ?? "";
      const newRaw = tokens[i + 1] ?? "";
      i += 2;

      const newRel = repoPrefix
        ? newRaw.startsWith(repoPrefix)
          ? newRaw.slice(repoPrefix.length)
          : null
        : newRaw;
      const oldRel = repoPrefix
        ? oldRaw.startsWith(repoPrefix)
          ? oldRaw.slice(repoPrefix.length)
          : null
        : oldRaw;

      if (newRel === targetRelPosix && oldRel) {
        return oldRel;
      }
    } else {
      // Ordinary single-path status consumes 1 path token
      i += 1;
    }
  }
  return null;
}

function truncatePatch(
  rawText: string,
  maxBytes: number,
  maxLines: number,
): { patch: string; truncated: boolean } {
  let text = rawText;
  let truncated = false;

  const totalBytes = Buffer.byteLength(text, "utf8");
  if (totalBytes > maxBytes) {
    truncated = true;
    const sliced = Buffer.from(text, "utf8").subarray(0, maxBytes).toString("utf8");
    const lastNewline = sliced.lastIndexOf("\n");
    text = lastNewline > 0 ? sliced.slice(0, lastNewline + 1) : sliced;
  }

  const lines = text.split("\n");
  if (lines.length > maxLines) {
    truncated = true;
    text = lines.slice(0, maxLines).join("\n") + "\n";
  }

  return { patch: text, truncated };
}

interface UntrackedInspection {
  binary: boolean;
  truncated: boolean;
  additions: number;
  sizeBytes?: number;
  content?: string;
}

/**
 * Safely inspects an untracked file on disk with a strict byte cap so large
 * files never exhaust memory.
 */
async function inspectUntrackedFile(
  absPath: string,
  maxBytes: number,
  maxLines: number,
  includeContent: boolean,
): Promise<UntrackedInspection> {
  let stat: fsSync.Stats;
  try {
    stat = await fs.lstat(absPath);
  } catch {
    return { binary: false, truncated: false, additions: 0 };
  }

  if (stat.isSymbolicLink()) {
    try {
      const target = await fs.readlink(absPath);
      return {
        binary: false,
        truncated: false,
        additions: 1,
        sizeBytes: stat.size,
        content: includeContent ? target : undefined,
      };
    } catch {
      return { binary: false, truncated: false, additions: 0, sizeBytes: stat.size };
    }
  }

  if (!stat.isFile()) {
    return { binary: false, truncated: false, additions: 0, sizeBytes: stat.size };
  }

  const sizeBytes = stat.size;
  if (sizeBytes === 0) {
    return {
      binary: false,
      truncated: false,
      additions: 0,
      sizeBytes: 0,
      content: includeContent ? "" : undefined,
    };
  }

  const bytesToRead = Math.min(sizeBytes, maxBytes + 1);
  const handle = await fs.open(absPath, "r");
  try {
    const buf = Buffer.allocUnsafe(bytesToRead);
    const { bytesRead } = await handle.read(buf, 0, bytesToRead, 0);
    const slice = buf.subarray(0, bytesRead);

    if (bufferContainsNul(slice)) {
      return {
        binary: true,
        truncated: false,
        additions: 0,
        sizeBytes,
      };
    }

    const sizeTruncated = sizeBytes > maxBytes;
    const effectiveSlice = sizeTruncated ? slice.subarray(0, maxBytes) : slice;
    let text = effectiveSlice.toString("utf8");
    if (sizeTruncated) {
      const lastNl = text.lastIndexOf("\n");
      if (lastNl > 0) text = text.slice(0, lastNl + 1);
    }

    const normalized = text.replace(/\r\n/g, "\n");
    const rawLines = normalized.split("\n");
    if (rawLines.length > 0 && rawLines[rawLines.length - 1] === "") {
      rawLines.pop();
    }

    const linesTruncated = rawLines.length > maxLines;
    const truncated = sizeTruncated || linesTruncated;
    const limitedLines = linesTruncated ? rawLines.slice(0, maxLines) : rawLines;

    return {
      binary: false,
      truncated,
      additions: limitedLines.length,
      sizeBytes,
      content: includeContent ? limitedLines.join("\n") : undefined,
    };
  } finally {
    await handle.close();
  }
}

const INDEX_HEADER_RE = /^index [0-9a-f]+\.\.[0-9a-f]+(?: [0-7]{6})?$/;
const HUNK_HEADER_LINE_RE = /^@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@/;

/**
 * Strictly validates that a patch passed to `discardHunk` contains ONLY
 * single-file content hunks targeting `expectedRepoRelPosix` — rejecting
 * multi-file patches, second `diff --git` blocks, and any extended metadata
 * headers (mode/rename/copy/new-file/deleted-file/binary).
 */
export function assertPatchTargetsFile(
  patch: string,
  expectedRepoRelPosix: string,
): string {
  if (!patch || typeof patch !== "string" || patch.includes("\0")) {
    throw new PathTraversalError(
      "Patch must be a non-empty string without NUL bytes.",
    );
  }

  const normalized = patch.replace(/\r\n/g, "\n");
  const lines = normalized.split("\n");
  while (lines.length > 0 && lines[lines.length - 1] === "") {
    lines.pop();
  }

  let sawDiffGit = false;
  let sawIndex = false;
  let sawOldHeader = false;
  let sawNewHeader = false;
  let sawHunk = false;

  const expectedDiffGit = `diff --git a/${expectedRepoRelPosix} b/${expectedRepoRelPosix}`;
  const stripHeaderPath = (raw: string, prefix: "a/" | "b/"): string => {
    const withoutTimestamp = raw.split("\t")[0] ?? raw;
    const trimmed = withoutTimestamp.trim();
    return trimmed.startsWith(prefix) ? trimmed.slice(2) : trimmed;
  };

  for (const line of lines) {
    if (!sawHunk) {
      if (HUNK_HEADER_LINE_RE.test(line)) {
        if (!sawOldHeader || !sawNewHeader) {
          throw new PathTraversalError(
            "Invalid unified diff patch: hunk appeared before ---/+++ file headers.",
          );
        }
        sawHunk = true;
        continue;
      }

      if (line.startsWith("diff --git ")) {
        if (sawDiffGit || sawOldHeader || sawNewHeader || line !== expectedDiffGit) {
          throw new PathTraversalError(
            `Patch diff --git header does not strictly match "${expectedRepoRelPosix}".`,
          );
        }
        sawDiffGit = true;
        continue;
      }

      if (INDEX_HEADER_RE.test(line)) {
        if (sawIndex || sawOldHeader || sawNewHeader) {
          throw new PathTraversalError(
            "Unexpected duplicate or misplaced index header in patch.",
          );
        }
        sawIndex = true;
        continue;
      }

      if (line.startsWith("--- ")) {
        if (sawOldHeader || sawNewHeader) {
          throw new PathTraversalError(
            "Unexpected duplicate or misplaced --- header in patch.",
          );
        }
        const target = stripHeaderPath(line.slice(4), "a/");
        if (target !== expectedRepoRelPosix) {
          throw new PathTraversalError(
            `Patch header path "${target}" does not match requested file "${expectedRepoRelPosix}".`,
          );
        }
        sawOldHeader = true;
        continue;
      }

      if (line.startsWith("+++ ")) {
        if (!sawOldHeader || sawNewHeader) {
          throw new PathTraversalError(
            "Unexpected duplicate or misplaced +++ header in patch.",
          );
        }
        const target = stripHeaderPath(line.slice(4), "b/");
        if (target !== expectedRepoRelPosix) {
          throw new PathTraversalError(
            `Patch header path "${target}" does not match requested file "${expectedRepoRelPosix}".`,
          );
        }
        sawNewHeader = true;
        continue;
      }

      // Reject ALL extended/mode/rename/copy/new-file/deleted-file/binary or unknown headers
      throw new PathTraversalError(
        `Unsupported or unsafe extended patch header: ${line.slice(0, 80)}`,
      );
    }

    // Inside hunks: ONLY allow additional hunk headers for the same file or valid hunk lines
    if (HUNK_HEADER_LINE_RE.test(line)) {
      continue;
    }
    if (
      line.startsWith(" ") ||
      line.startsWith("+") ||
      line.startsWith("-") ||
      line.startsWith("\\ No newline at end of file")
    ) {
      continue;
    }

    throw new PathTraversalError(
      `Unexpected line or multi-file header inside patch body: ${line.slice(0, 80)}`,
    );
  }

  if (!sawHunk || !sawOldHeader || !sawNewHeader) {
    throw new Error("Invalid unified diff patch: missing file headers or hunk.");
  }

  return `${lines.join("\n")}\n`;
}

function buildSyntheticUntrackedPatch(
  relPosix: string,
  content: string,
  hasTrailingNewline: boolean,
): { patch: string; additions: number } {
  if (content.length === 0) {
    return {
      patch: `--- /dev/null\n+++ b/${relPosix}\n`,
      additions: 0,
    };
  }

  const lines = content.split("\n");
  const additions = lines.length;
  const header = `--- /dev/null\n+++ b/${relPosix}\n@@ -0,0 +1,${additions} @@\n`;
  const body = lines.map((line) => `+${line}`).join("\n");
  const footer = hasTrailingNewline ? "\n" : "\n\\ No newline at end of file\n";

  return {
    patch: header + body + footer,
    additions,
  };
}

/**
 * Creates a safe, read-only Git `ChangesSource` backed by `execFile('git', ...)`
 * with fixed argv and strict workspace-boundary path validation.
 */
export function createGitChangesSource(
  options?: GitChangesSourceOptions,
): ChangesSource {
  const maxPatchBytes = options?.maxPatchBytes ?? DEFAULT_MAX_PATCH_BYTES;
  const maxPatchLines = options?.maxPatchLines ?? DEFAULT_MAX_PATCH_LINES;
  const maxFiles = options?.maxFiles ?? DEFAULT_MAX_FILES;
  const maxFilterConfigBytes =
    options?.maxFilterConfigBytes ?? DEFAULT_MAX_FILTER_CONFIG_BYTES;
  const gitBin = options?.gitBin ?? "git";
  const runGit = options?.execGitFn ?? execGit;
  const allowedRoots = options?.allowedRoots;

  return {
    async listChanges(workspaceRoot: string): Promise<WorkspaceChangesSnapshot> {
      const now = Date.now();
      let canonicalRoot: string;
      try {
        canonicalRoot = await resolveWorkspaceRoot(workspaceRoot, allowedRoots);
      } catch (err) {
        return {
          workspaceRoot,
          isGitRepo: false,
          notGitRepo: true,
          files: [],
          totalAdditions: 0,
          totalDeletions: 0,
          truncated: false,
          generatedAtMs: now,
          error: err instanceof Error ? err.message : String(err),
        };
      }

      // 1. Check whether the directory is inside a Git work tree
      let insideRes: GitExecResult;
      try {
        insideRes = await runGit(["rev-parse", "--is-inside-work-tree"], {
          cwd: canonicalRoot,
          gitBin,
        });
      } catch (err) {
        return {
          workspaceRoot,
          isGitRepo: false,
          notGitRepo: true,
          files: [],
          totalAdditions: 0,
          totalDeletions: 0,
          truncated: false,
          generatedAtMs: Date.now(),
          error: err instanceof Error ? err.message : String(err),
        };
      }
      if (
        insideRes.exitCode !== 0 ||
        insideRes.stdout.toString("utf8").trim() !== "true"
      ) {
        return {
          workspaceRoot,
          isGitRepo: false,
          notGitRepo: true,
          files: [],
          totalAdditions: 0,
          totalDeletions: 0,
          truncated: false,
          generatedAtMs: Date.now(),
        };
      }

      // 2. Determine subdirectory prefix and neutralize any repo-configured filters (fail closed)
      let repoPrefix = "";
      let filterArgs: string[];
      try {
        const [prefixRes, collectedFilters] = await Promise.all([
          runGit(["rev-parse", "--show-prefix"], {
            cwd: canonicalRoot,
            gitBin,
          }),
          collectNeutralizedFilterArgs(
            canonicalRoot,
            gitBin,
            runGit,
            maxFilterConfigBytes,
          ),
        ]);
        repoPrefix =
          prefixRes.exitCode === 0
            ? prefixRes.stdout.toString("utf8").trim()
            : "";
        filterArgs = collectedFilters;
      } catch (err) {
        return {
          workspaceRoot,
          isGitRepo: true,
          notGitRepo: false,
          files: [],
          totalAdditions: 0,
          totalDeletions: 0,
          truncated: false,
          generatedAtMs: Date.now(),
          error: err instanceof Error ? err.message : String(err),
        };
      }

      // 3. Query porcelain status + staged & unstaged numstats in parallel
      // `--ignore-submodules=dirty` restricts status/diff strictly to superproject gitlinks
      // so Git never recurses into initialized submodule worktrees or runs submodule clean filters.
      const [statusRes, stagedNumRes, unstagedNumRes] = await Promise.all([
        runGit(
          [
            "status",
            "--porcelain=v2",
            "-z",
            "--branch",
            "--untracked-files=all",
            "--ignore-submodules=dirty",
            "--",
            ".",
          ],
          { cwd: canonicalRoot, gitBin, extraConfigArgs: filterArgs },
        ),
        runGit(
          [
            "diff",
            "--cached",
            "--numstat",
            "-z",
            "-M",
            "--no-ext-diff",
            "--no-textconv",
            "--ignore-submodules=dirty",
            "--submodule=short",
            "--",
            ".",
          ],
          {
            cwd: canonicalRoot,
            gitBin,
            extraConfigArgs: filterArgs,
          },
        ),
        runGit(
          [
            "diff",
            "--numstat",
            "-z",
            "-M",
            "--no-ext-diff",
            "--no-textconv",
            "--ignore-submodules=dirty",
            "--submodule=short",
            "--",
            ".",
          ],
          {
            cwd: canonicalRoot,
            gitBin,
            extraConfigArgs: filterArgs,
          },
        ),
      ]);

      if (statusRes.exitCode !== 0 || statusRes.maxBufferExceeded) {
        return {
          workspaceRoot,
          isGitRepo: true,
          notGitRepo: false,
          files: [],
          totalAdditions: 0,
          totalDeletions: 0,
          truncated: statusRes.maxBufferExceeded,
          generatedAtMs: Date.now(),
          error: statusRes.maxBufferExceeded
            ? "git status output exceeded maximum buffer size"
            : statusRes.stderr.toString("utf8").trim() ||
              `git status exited with code ${statusRes.exitCode}`,
        };
      }

      const parsedStatus = parsePorcelainV2Z(statusRes.stdout, repoPrefix);
      const stagedStats =
        stagedNumRes.exitCode === 0 && !stagedNumRes.maxBufferExceeded
          ? parseNumstatZ(stagedNumRes.stdout, repoPrefix)
          : new Map();
      const unstagedStats =
        unstagedNumRes.exitCode === 0 && !unstagedNumRes.maxBufferExceeded
          ? parseNumstatZ(unstagedNumRes.stdout, repoPrefix)
          : new Map();

      const snapshotTruncated = parsedStatus.items.length > maxFiles;
      const limitedItems = snapshotTruncated
        ? parsedStatus.items.slice(0, maxFiles)
        : parsedStatus.items;

      const files: ChangedFileEntry[] = await mapWithConcurrency(
        limitedItems,
        FILE_INSPECT_CONCURRENCY,
        async (item): Promise<ChangedFileEntry> => {
          if (item.section === "untracked") {
            try {
              const { absPath } = await assertSafeRelativePath(
                canonicalRoot,
                item.path,
              );
              const info = await inspectUntrackedFile(
                absPath,
                maxPatchBytes,
                maxPatchLines,
                false,
              );
              return {
                path: item.path,
                section: "untracked",
                status: "untracked",
                additions: info.additions,
                deletions: 0,
                binary: info.binary,
                truncated: info.truncated,
                sizeBytes: info.sizeBytes,
              };
            } catch {
              return {
                path: item.path,
                section: "untracked",
                status: "untracked",
                additions: 0,
                deletions: 0,
                binary: false,
                truncated: false,
              };
            }
          }

          const statMap =
            item.section === "staged" ? stagedStats : unstagedStats;
          const numstat = statMap.get(item.path);

          let sizeBytes: number | undefined;
          let sizeTruncated = false;
          if (item.status !== "deleted") {
            try {
              const { absPath } = await assertSafeRelativePath(
                canonicalRoot,
                item.path,
              );
              const st = await fs.lstat(absPath);
              if (st.isFile()) {
                sizeBytes = st.size;
                if (st.size > maxPatchBytes) {
                  sizeTruncated = true;
                }
              }
            } catch {
              // Non-fatal if file only exists in index
            }
          }

          return {
            path: item.path,
            oldPath: item.oldPath,
            section: item.section,
            status: item.status,
            additions: numstat?.additions ?? 0,
            deletions: numstat?.deletions ?? 0,
            binary: numstat?.binary ?? false,
            truncated: sizeTruncated,
            sizeBytes,
          };
        },
      );

      let totalAdditions = 0;
      let totalDeletions = 0;
      for (const f of files) {
        totalAdditions += f.additions;
        totalDeletions += f.deletions;
      }

      return {
        workspaceRoot,
        isGitRepo: true,
        notGitRepo: false,
        branch: parsedStatus.branch,
        headSha: parsedStatus.headSha,
        files,
        totalAdditions,
        totalDeletions,
        truncated: snapshotTruncated,
        generatedAtMs: Date.now(),
      };
    },

    async getFilePatch(
      workspaceRoot: string,
      filePath: string,
      staged = false,
    ): Promise<FilePatchResult> {
      const canonicalRoot = await resolveWorkspaceRoot(
        workspaceRoot,
        allowedRoots,
      );
      const { relPosix, absPath } = await assertSafeRelativePath(
        canonicalRoot,
        filePath,
      );
      const language = inferLanguage(relPosix);

      // Buffer ceiling slightly above maxPatchBytes so we can cleanly detect truncation
      // without buffering huge multi-megabyte patches into memory.
      const execMaxBuffer = Math.max(maxPatchBytes * 2, 2 * 1024 * 1024);
      const filterArgs = await collectNeutralizedFilterArgs(
        canonicalRoot,
        gitBin,
        runGit,
        maxFilterConfigBytes,
      );

      if (staged) {
        let diffRes = await runGit(
          [
            "diff",
            "--cached",
            "--no-color",
            "--no-ext-diff",
            "--no-textconv",
            "--ignore-submodules=dirty",
            "--submodule=short",
            "-M",
            "--",
            literalPathspec(relPosix),
          ],
          {
            cwd: canonicalRoot,
            gitBin,
            maxBuffer: execMaxBuffer,
            extraConfigArgs: filterArgs,
          },
        );

        // When filtering `git diff --cached -M` by a single destination pathspec,
        // Git hides the old path before rename detection. If Git reports a new file,
        // check whether it is actually a rename/copy and re-diff with both paths.
        if (
          diffRes.exitCode === 0 &&
          !diffRes.maxBufferExceeded &&
          !bufferContainsNul(diffRes.stdout) &&
          diffRes.stdout.toString("utf8").includes("\nnew file mode ")
        ) {
          const [prefixRes, nameStatusRes] = await Promise.all([
            runGit(["rev-parse", "--show-prefix"], {
              cwd: canonicalRoot,
              gitBin,
            }),
            runGit(
              [
                "diff",
                "--cached",
                "--name-status",
                "-z",
                "-M",
                "--no-ext-diff",
                "--no-textconv",
                "--ignore-submodules=dirty",
                "--submodule=short",
                "--",
                ".",
              ],
              {
                cwd: canonicalRoot,
                gitBin,
                extraConfigArgs: filterArgs,
              },
            ),
          ]);
          const repoPrefix =
            prefixRes.exitCode === 0
              ? prefixRes.stdout.toString("utf8").trim()
              : "";
          if (nameStatusRes.exitCode === 0 && !nameStatusRes.maxBufferExceeded) {
            const oldRel = findStagedRenameSource(
              nameStatusRes.stdout,
              relPosix,
              repoPrefix,
            );
            if (oldRel) {
              diffRes = await runGit(
                [
                  "diff",
                  "--cached",
                  "--no-color",
                  "--no-ext-diff",
                  "--no-textconv",
                  "--ignore-submodules=dirty",
                  "--submodule=short",
                  "-M",
                  "--",
                  literalPathspec(oldRel),
                  literalPathspec(relPosix),
                ],
                {
                  cwd: canonicalRoot,
                  gitBin,
                  maxBuffer: execMaxBuffer,
                  extraConfigArgs: filterArgs,
                },
              );
            }
          }
        }

        if (bufferContainsNul(diffRes.stdout)) {
          return {
            workspaceRoot,
            filePath: relPosix,
            staged: true,
            patch: "",
            binary: true,
            truncated: false,
            additions: 0,
            deletions: 0,
            language,
          };
        }

        const rawPatch = diffRes.stdout.toString("utf8");
        if (isBinaryGitDiff(rawPatch)) {
          return {
            workspaceRoot,
            filePath: relPosix,
            staged: true,
            patch: "",
            binary: true,
            truncated: false,
            additions: 0,
            deletions: 0,
            language,
          };
        }

        const truncatedResult = truncatePatch(
          rawPatch,
          maxPatchBytes,
          maxPatchLines,
        );
        const counts = countDiffAddDel(truncatedResult.patch);

        return {
          workspaceRoot,
          filePath: relPosix,
          staged: true,
          patch: truncatedResult.patch,
          binary: false,
          truncated: diffRes.maxBufferExceeded || truncatedResult.truncated,
          additions: counts.additions,
          deletions: counts.deletions,
          language,
        };
      }

      // Unstaged or untracked: try tracked working-tree diff first
      const diffRes = await runGit(
        [
          "diff",
          "--no-color",
          "--no-ext-diff",
          "--no-textconv",
          "--ignore-submodules=dirty",
          "--submodule=short",
          "-M",
          "--",
          literalPathspec(relPosix),
        ],
        {
          cwd: canonicalRoot,
          gitBin,
          maxBuffer: execMaxBuffer,
          extraConfigArgs: filterArgs,
        },
      );

      if (diffRes.stdout.length > 0 || diffRes.maxBufferExceeded) {
        if (bufferContainsNul(diffRes.stdout)) {
          return {
            workspaceRoot,
            filePath: relPosix,
            staged: false,
            patch: "",
            binary: true,
            truncated: false,
            additions: 0,
            deletions: 0,
            language,
          };
        }

        const rawPatch = diffRes.stdout.toString("utf8");
        if (isBinaryGitDiff(rawPatch)) {
          return {
            workspaceRoot,
            filePath: relPosix,
            staged: false,
            patch: "",
            binary: true,
            truncated: false,
            additions: 0,
            deletions: 0,
            language,
          };
        }

        const truncatedResult = truncatePatch(
          rawPatch,
          maxPatchBytes,
          maxPatchLines,
        );
        const counts = countDiffAddDel(truncatedResult.patch);

        return {
          workspaceRoot,
          filePath: relPosix,
          staged: false,
          patch: truncatedResult.patch,
          binary: false,
          truncated: diffRes.maxBufferExceeded || truncatedResult.truncated,
          additions: counts.additions,
          deletions: counts.deletions,
          language,
        };
      }

      // Only synthesize an untracked diff when `git status` confirms this exact
      // path is an untracked file (never `.git/**` metadata or `.gitignore`d files).
      const [prefixRes, untrackedStatusRes] = await Promise.all([
        runGit(["rev-parse", "--show-prefix"], {
          cwd: canonicalRoot,
          gitBin,
        }),
        runGit(
          [
            "status",
            "--porcelain=v2",
            "-z",
            "--untracked-files=all",
            "--ignore-submodules=dirty",
            "--",
            literalPathspec(relPosix),
          ],
          { cwd: canonicalRoot, gitBin, extraConfigArgs: filterArgs },
        ),
      ]);

      const repoPrefix =
        prefixRes.exitCode === 0
          ? prefixRes.stdout.toString("utf8").trim()
          : "";
      const isConfirmedUntracked =
        untrackedStatusRes.exitCode === 0 &&
        !untrackedStatusRes.maxBufferExceeded &&
        parsePorcelainV2Z(untrackedStatusRes.stdout, repoPrefix).items.some(
          (item) => item.section === "untracked" && item.path === relPosix,
        );

      if (isConfirmedUntracked) {
        const info = await inspectUntrackedFile(
          absPath,
          maxPatchBytes,
          maxPatchLines,
          true,
        );
        if (info.binary) {
          return {
            workspaceRoot,
            filePath: relPosix,
            staged: false,
            patch: "",
            binary: true,
            truncated: false,
            additions: 0,
            deletions: 0,
            language,
          };
        }

        const content = info.content ?? "";
        // Determine whether original file ended with newline (if not truncated)
        let hasTrailingNewline = true;
        if (!info.truncated && content.length > 0) {
          try {
            const st = await fs.lstat(absPath);
            if (st.isFile() && st.size > 0) {
              const fd = await fs.open(absPath, "r");
              try {
                const lastByte = Buffer.allocUnsafe(1);
                await fd.read(lastByte, 0, 1, st.size - 1);
                hasTrailingNewline = lastByte[0] === 0x0a;
              } finally {
                await fd.close();
              }
            }
          } catch {
            // Default true
          }
        }

        const synthetic = buildSyntheticUntrackedPatch(
          relPosix,
          content,
          hasTrailingNewline,
        );
        const truncatedResult = truncatePatch(
          synthetic.patch,
          maxPatchBytes,
          maxPatchLines,
        );

        return {
          workspaceRoot,
          filePath: relPosix,
          staged: false,
          patch: truncatedResult.patch,
          binary: false,
          truncated: info.truncated || truncatedResult.truncated,
          additions: synthetic.additions,
          deletions: 0,
          language,
        };
      }

      // Tracked file with no unstaged diff
      return {
        workspaceRoot,
        filePath: relPosix,
        staged: false,
        patch: "",
        binary: false,
        truncated: false,
        additions: 0,
        deletions: 0,
        language,
      };
    },

    async discardFile(
      workspaceRoot: string,
      filePath: string,
      section: ChangeSection = "unstaged",
    ): Promise<void> {
      const canonicalRoot = await resolveWorkspaceRoot(
        workspaceRoot,
        allowedRoots,
      );
      const { relPosix, absPath } = await assertSafeRelativePath(
        canonicalRoot,
        filePath,
      );
      const filterArgs = await collectNeutralizedFilterArgs(
        canonicalRoot,
        gitBin,
        runGit,
        maxFilterConfigBytes,
      );

      if (section === "untracked") {
        const [prefixRes, untrackedStatusRes] = await Promise.all([
          runGit(["rev-parse", "--show-prefix"], {
            cwd: canonicalRoot,
            gitBin,
          }),
          runGit(
            [
              "status",
              "--porcelain=v2",
              "-z",
              "--untracked-files=all",
              "--ignore-submodules=dirty",
              "--",
              literalPathspec(relPosix),
            ],
            { cwd: canonicalRoot, gitBin, extraConfigArgs: filterArgs },
          ),
        ]);
        const repoPrefix =
          prefixRes.exitCode === 0
            ? prefixRes.stdout.toString("utf8").trim()
            : "";
        const isConfirmedUntracked =
          untrackedStatusRes.exitCode === 0 &&
          !untrackedStatusRes.maxBufferExceeded &&
          parsePorcelainV2Z(untrackedStatusRes.stdout, repoPrefix).items.some(
            (item) => item.section === "untracked" && item.path === relPosix,
          );
        if (!isConfirmedUntracked) {
          throw new Error(
            `Cannot discard untracked file "${relPosix}": file is not untracked in Git.`,
          );
        }

        const st = await fs.lstat(absPath);
        if (!st.isFile() && !st.isSymbolicLink()) {
          throw new Error(
            `Cannot discard "${relPosix}": target is not a regular file.`,
          );
        }
        await fs.rm(absPath, { force: false });
        return;
      }

      if (section === "staged") {
        // Staged discard ONLY unstages the index entry — NEVER runs `git checkout --`
        // or `git rm -f` so any unstaged working-tree edits are strictly preserved.
        const headCheck = await runGit(
          ["ls-tree", "-z", "HEAD", "--", literalPathspec(relPosix)],
          { cwd: canonicalRoot, gitBin },
        );
        const existsInHead =
          headCheck.exitCode === 0 && headCheck.stdout.length > 0;

        if (!existsInHead) {
          const rmCachedRes = await runGit(
            ["rm", "--cached", "--", literalPathspec(relPosix)],
            {
              cwd: canonicalRoot,
              gitBin,
              extraConfigArgs: filterArgs,
              allowWriteLocks: true,
            },
          );
          if (rmCachedRes.exitCode !== 0) {
            throw new Error(
              rmCachedRes.stderr.toString("utf8").trim() ||
                `Failed to unstage newly added file "${relPosix}".`,
            );
          }
          return;
        }

        const resetRes = await runGit(
          ["reset", "-q", "HEAD", "--", literalPathspec(relPosix)],
          {
            cwd: canonicalRoot,
            gitBin,
            extraConfigArgs: filterArgs,
            allowWriteLocks: true,
          },
        );
        if (resetRes.exitCode !== 0) {
          throw new Error(
            resetRes.stderr.toString("utf8").trim() ||
              `Failed to unstage "${relPosix}".`,
          );
        }
        return;
      }

      // Default: section === "unstaged"
      const checkoutRes = await runGit(
        ["checkout", "--", literalPathspec(relPosix)],
        {
          cwd: canonicalRoot,
          gitBin,
          extraConfigArgs: filterArgs,
          allowWriteLocks: true,
        },
      );
      if (checkoutRes.exitCode !== 0) {
        throw new Error(
          checkoutRes.stderr.toString("utf8").trim() ||
            `Failed to discard unstaged changes for "${relPosix}".`,
        );
      }
    },

    async discardHunk(
      workspaceRoot: string,
      filePath: string,
      patch: string,
      staged = false,
    ): Promise<void> {
      const canonicalRoot = await resolveWorkspaceRoot(
        workspaceRoot,
        allowedRoots,
      );
      // Validate filePath strictly stays inside workspaceRoot first
      const { relPosix, absPath } = await assertSafeRelativePath(
        canonicalRoot,
        filePath,
      );

      // Resolve the Git repository top-level so subdirectory workspaces apply
      // repo-relative patch headers (`a/sub/dir/file.ts`) cleanly at repoRoot.
      const topLevelRes = await runGit(["rev-parse", "--show-toplevel"], {
        cwd: canonicalRoot,
        gitBin,
      });
      if (topLevelRes.exitCode !== 0) {
        throw new Error(
          topLevelRes.stderr.toString("utf8").trim() ||
            `Workspace "${workspaceRoot}" is not inside a Git repository.`,
        );
      }
      const canonicalRepoRoot = await fs.realpath(
        topLevelRes.stdout.toString("utf8").trim(),
      );
      const repoRelNative = path.relative(canonicalRepoRoot, absPath);
      const repoRelPosix =
        process.platform === "win32"
          ? repoRelNative.replace(/\\/g, "/")
          : repoRelNative;
      if (
        !repoRelPosix ||
        repoRelPosix.startsWith("..") ||
        path.isAbsolute(repoRelNative)
      ) {
        throw new PathTraversalError(
          `File path "${relPosix}" resolves outside Git repository root.`,
        );
      }

      const safePatch = assertPatchTargetsFile(patch, repoRelPosix);
      const filterArgs = await collectNeutralizedFilterArgs(
        canonicalRepoRoot,
        gitBin,
        runGit,
        maxFilterConfigBytes,
      );

      const applyArgs = [
        "apply",
        "--reverse",
        "--whitespace=nowarn",
        ...(staged ? ["--cached"] : []),
        "-",
      ];
      const applyRes = await runGit(applyArgs, {
        cwd: canonicalRepoRoot,
        gitBin,
        extraConfigArgs: filterArgs,
        stdin: safePatch,
        allowWriteLocks: true,
      });

      if (applyRes.exitCode !== 0) {
        throw new Error(
          applyRes.stderr.toString("utf8").trim() ||
            `Failed to discard hunk in "${relPosix}".`,
        );
      }
    },

    watchChanges(workspaceRoot: string, onChange: () => void): Unsubscribe {
      const watchers: fsSync.FSWatcher[] = [];
      let timer: ReturnType<typeof setTimeout> | null = null;
      let closed = false;

      const schedule = () => {
        if (closed) return;
        if (timer) clearTimeout(timer);
        timer = setTimeout(() => {
          timer = null;
          if (!closed) onChange();
        }, 250);
      };

      const tryWatch = (target: string) => {
        try {
          const w = fsSync.watch(target, { persistent: false }, schedule);
          w.on("error", () => {
            // Ignore watcher errors on deleted/unmounted dirs
          });
          watchers.push(w);
        } catch {
          // Ignore watch setup failures
        }
      };

      const resolved = path.resolve(workspaceRoot);
      tryWatch(resolved);
      tryWatch(path.join(resolved, ".git"));

      return () => {
        closed = true;
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        for (const w of watchers) {
          try {
            w.close();
          } catch {
            // ignore
          }
        }
      };
    },
  };
}

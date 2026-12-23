import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import {
  collectNeutralizedFilterArgs,
  createGitChangesSource,
  execGit,
  FilterConfigError,
  GitExecError,
  PathTraversalError,
  type ExecFileFn,
  type GitExecFn,
} from "../src/index.js";

const execFileAsync = promisify(execFile);

async function runGit(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", args, {
    cwd,
    env: {
      ...process.env,
      GIT_TERMINAL_PROMPT: "0",
      GIT_AUTHOR_NAME: "Mare Test",
      GIT_AUTHOR_EMAIL: "mare-test@example.com",
      GIT_COMMITTER_NAME: "Mare Test",
      GIT_COMMITTER_EMAIL: "mare-test@example.com",
    },
  });
  return stdout;
}

const tempDirs: string[] = [];

async function makeTempDir(prefix = "mare-changes-"): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function initGitRepo(): Promise<string> {
  const dir = await makeTempDir("mare-git-repo-");
  await runGit(dir, ["init", "-b", "main"]);
  await runGit(dir, ["config", "user.name", "Mare Test"]);
  await runGit(dir, ["config", "user.email", "mare-test@example.com"]);
  // Disable autocrlf so line counts are deterministic
  await runGit(dir, ["config", "core.autocrlf", "false"]);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  }
});

describe("createGitChangesSource (integration with real Git repos)", () => {
  it("detects non-Git directories and nonexistent directories cleanly without crashing", async () => {
    const plainDir = await makeTempDir("mare-non-git-");
    await fs.writeFile(path.join(plainDir, "notes.txt"), "hello\n", "utf8");

    const source = createGitChangesSource();
    const snap = await source.listChanges(plainDir);

    expect(snap.isGitRepo).toBe(false);
    expect(snap.notGitRepo).toBe(true);
    expect(snap.files).toEqual([]);
    expect(snap.totalAdditions).toBe(0);
    expect(snap.totalDeletions).toBe(0);
    expect(snap.error).toBeUndefined();

    const missingSnap = await source.listChanges(
      path.join(plainDir, "does-not-exist"),
    );
    expect(missingSnap.isGitRepo).toBe(false);
    expect(missingSnap.notGitRepo).toBe(true);
    expect(missingSnap.error).toBeTruthy();
  });

  it("lists staged, unstaged, dual-modified, deleted, and untracked files with accurate patches", async () => {
    const repo = await initGitRepo();
    await fs.writeFile(
      path.join(repo, "staged.ts"),
      "export const a = 1;\nexport const b = 2;\n",
      "utf8",
    );
    await fs.writeFile(
      path.join(repo, "unstaged.ts"),
      "const x = 'old';\nconsole.log(x);\n",
      "utf8",
    );
    await fs.writeFile(
      path.join(repo, "both.ts"),
      "line 1\nline 2\nline 3\n",
      "utf8",
    );
    await fs.writeFile(
      path.join(repo, "to-delete.txt"),
      "bye 1\nbye 2\n",
      "utf8",
    );
    await runGit(repo, ["add", "."]);
    await runGit(repo, ["commit", "-m", "initial commit"]);

    // 1. Staged modification
    await fs.writeFile(
      path.join(repo, "staged.ts"),
      "export const a = 10;\nexport const b = 2;\nexport const c = 3;\n",
      "utf8",
    );
    await runGit(repo, ["add", "staged.ts"]);

    // 2. Unstaged modification
    await fs.writeFile(
      path.join(repo, "unstaged.ts"),
      "const x = 'new';\nconsole.log(x);\n",
      "utf8",
    );

    // 3. Modified both in index and working tree (MM)
    await fs.writeFile(
      path.join(repo, "both.ts"),
      "line 1 staged\nline 2\nline 3\n",
      "utf8",
    );
    await runGit(repo, ["add", "both.ts"]);
    await fs.writeFile(
      path.join(repo, "both.ts"),
      "line 1 staged\nline 2\nline 3 unstaged\n",
      "utf8",
    );

    // 4. Staged deletion
    await runGit(repo, ["rm", "to-delete.txt"]);

    // 5. Untracked file inside a nested directory
    await fs.mkdir(path.join(repo, "nested"), { recursive: true });
    await fs.writeFile(
      path.join(repo, "nested/brand-new.ts"),
      "export function greet() {\n  return 'hi';\n}\n",
      "utf8",
    );

    const source = createGitChangesSource();
    const snap = await source.listChanges(repo);

    expect(snap.isGitRepo).toBe(true);
    expect(snap.notGitRepo).toBe(false);
    expect(snap.branch).toBe("main");
    expect(snap.headSha).toMatch(/^[0-9a-f]{40}$/);

    const byKey = new Map(snap.files.map((f) => [`${f.section}:${f.path}`, f]));

    expect(byKey.get("staged:staged.ts")).toMatchObject({
      status: "modified",
      additions: 2,
      deletions: 1,
      binary: false,
    });
    expect(byKey.get("unstaged:unstaged.ts")).toMatchObject({
      status: "modified",
      additions: 1,
      deletions: 1,
      binary: false,
    });
    expect(byKey.get("staged:both.ts")).toMatchObject({
      status: "modified",
      additions: 1,
      deletions: 1,
    });
    expect(byKey.get("unstaged:both.ts")).toMatchObject({
      status: "modified",
      additions: 1,
      deletions: 1,
    });
    expect(byKey.get("staged:to-delete.txt")).toMatchObject({
      status: "deleted",
      additions: 0,
      deletions: 2,
    });
    expect(byKey.get("untracked:nested/brand-new.ts")).toMatchObject({
      status: "untracked",
      additions: 3,
      deletions: 0,
      binary: false,
    });

    expect(snap.totalAdditions).toBe(2 + 1 + 1 + 1 + 0 + 3);
    expect(snap.totalDeletions).toBe(1 + 1 + 1 + 1 + 2 + 0);

    // Verify on-demand patches
    const stagedPatch = await source.getFilePatch(repo, "staged.ts", true);
    expect(stagedPatch.staged).toBe(true);
    expect(stagedPatch.language).toBe("typescript");
    expect(stagedPatch.patch).toContain("-export const a = 1;");
    expect(stagedPatch.patch).toContain("+export const a = 10;");
    expect(stagedPatch.patch).toContain("+export const c = 3;");
    expect(stagedPatch.additions).toBe(2);
    expect(stagedPatch.deletions).toBe(1);

    const unstagedPatch = await source.getFilePatch(repo, "unstaged.ts", false);
    expect(unstagedPatch.staged).toBe(false);
    expect(unstagedPatch.patch).toContain("-const x = 'old';");
    expect(unstagedPatch.patch).toContain("+const x = 'new';");

    const untrackedPatch = await source.getFilePatch(
      repo,
      "nested/brand-new.ts",
      false,
    );
    expect(untrackedPatch.staged).toBe(false);
    expect(untrackedPatch.binary).toBe(false);
    expect(untrackedPatch.patch).toContain("--- /dev/null");
    expect(untrackedPatch.patch).toContain("+++ b/nested/brand-new.ts");
    expect(untrackedPatch.patch).toContain("@@ -0,0 +1,3 @@");
    expect(untrackedPatch.patch).toContain("+export function greet() {");
    expect(untrackedPatch.additions).toBe(3);
    expect(untrackedPatch.deletions).toBe(0);
  });

  it("handles renamed files properly with oldPath and numstat counts", async () => {
    const repo = await initGitRepo();
    const baseContent = [
      "export function compute(x: number) {",
      "  const step1 = x * 2;",
      "  const step2 = step1 + 10;",
      "  const step3 = step2 / 2;",
      "  return step3;",
      "}",
      "",
    ].join("\n");

    await fs.writeFile(path.join(repo, "old name.ts"), baseContent, "utf8");
    await runGit(repo, ["add", "."]);
    await runGit(repo, ["commit", "-m", "add old name"]);

    await runGit(repo, ["mv", "old name.ts", "new name.ts"]);
    await fs.writeFile(
      path.join(repo, "new name.ts"),
      baseContent.replace("step1 + 10", "step1 + 20"),
      "utf8",
    );
    await runGit(repo, ["add", "new name.ts"]);

    const source = createGitChangesSource();
    const snap = await source.listChanges(repo);

    expect(snap.files).toHaveLength(1);
    expect(snap.files[0]).toMatchObject({
      path: "new name.ts",
      oldPath: "old name.ts",
      section: "staged",
      status: "renamed",
      additions: 1,
      deletions: 1,
      binary: false,
    });

    const patch = await source.getFilePatch(repo, "new name.ts", true);
    expect(patch.patch).toContain("-  const step2 = step1 + 10;");
    expect(patch.patch).toContain("+  const step2 = step1 + 20;");
    expect(patch.additions).toBe(1);
    expect(patch.deletions).toBe(1);
  });

  it("handles CJK filenames with spaces across staged, unstaged, and untracked files", async () => {
    const repo = await initGitRepo();
    const trackedRel = "文档 目录/设计 规范.md";
    const untrackedRel = "文档 目录/测试 文件 名.md";

    await fs.mkdir(path.join(repo, "文档 目录"), { recursive: true });
    await fs.writeFile(path.join(repo, trackedRel), "# 标题\n旧内容\n", "utf8");
    await runGit(repo, ["add", "."]);
    await runGit(repo, ["commit", "-m", "initial cjk"]);

    await fs.writeFile(path.join(repo, trackedRel), "# 标题\n新内容 🚀\n", "utf8");
    await fs.writeFile(
      path.join(repo, untrackedRel),
      "第一行\n第二行\n",
      "utf8",
    );

    const source = createGitChangesSource();
    const snap = await source.listChanges(repo);

    const tracked = snap.files.find((f) => f.path === trackedRel);
    const untracked = snap.files.find((f) => f.path === untrackedRel);

    expect(tracked).toMatchObject({
      path: trackedRel,
      section: "unstaged",
      status: "modified",
      additions: 1,
      deletions: 1,
    });
    expect(untracked).toMatchObject({
      path: untrackedRel,
      section: "untracked",
      status: "untracked",
      additions: 2,
      deletions: 0,
    });

    const trackedPatch = await source.getFilePatch(repo, trackedRel, false);
    expect(trackedPatch.patch).toContain("-旧内容");
    expect(trackedPatch.patch).toContain("+新内容 🚀");

    const untrackedPatch = await source.getFilePatch(repo, untrackedRel, false);
    expect(untrackedPatch.patch).toContain(`+++ b/${untrackedRel}`);
    expect(untrackedPatch.patch).toContain("+第一行");
    expect(untrackedPatch.additions).toBe(2);
  });

  it("detects binary files in both tracked diffs and untracked files", async () => {
    const repo = await initGitRepo();
    const pngHeader1 = Buffer.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
    ]);
    const pngHeader2 = Buffer.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x99,
    ]);

    await fs.writeFile(path.join(repo, "logo.png"), pngHeader1);
    await runGit(repo, ["add", "."]);
    await runGit(repo, ["commit", "-m", "add binary"]);

    // Modify tracked binary and add untracked binary
    await fs.writeFile(path.join(repo, "logo.png"), pngHeader2);
    await fs.writeFile(path.join(repo, "new-icon.bin"), pngHeader2);

    const source = createGitChangesSource();
    const snap = await source.listChanges(repo);

    const trackedBin = snap.files.find((f) => f.path === "logo.png");
    const untrackedBin = snap.files.find((f) => f.path === "new-icon.bin");

    expect(trackedBin).toMatchObject({
      binary: true,
      additions: 0,
      deletions: 0,
    });
    expect(untrackedBin).toMatchObject({
      binary: true,
      additions: 0,
      deletions: 0,
    });

    const trackedPatch = await source.getFilePatch(repo, "logo.png", false);
    expect(trackedPatch.binary).toBe(true);
    expect(trackedPatch.patch).toBe("");

    const untrackedPatch = await source.getFilePatch(repo, "new-icon.bin", false);
    expect(untrackedPatch.binary).toBe(true);
    expect(untrackedPatch.patch).toBe("");
  });

  it("truncates large patches gracefully without exceeding byte or line limits", async () => {
    const repo = await initGitRepo();
    await fs.writeFile(path.join(repo, "big-tracked.txt"), "seed\n", "utf8");
    await runGit(repo, ["add", "."]);
    await runGit(repo, ["commit", "-m", "seed"]);

    const bigLines = Array.from(
      { length: 400 },
      (_, idx) => `line-${String(idx).padStart(4, "0")}: ${"x".repeat(40)}`,
    ).join("\n") + "\n";

    await fs.writeFile(path.join(repo, "big-tracked.txt"), bigLines, "utf8");
    await fs.writeFile(path.join(repo, "big-untracked.txt"), bigLines, "utf8");

    const source = createGitChangesSource({
      maxPatchBytes: 4096,
      maxPatchLines: 100,
    });

    const snap = await source.listChanges(repo);
    const trackedEntry = snap.files.find((f) => f.path === "big-tracked.txt");
    const untrackedEntry = snap.files.find((f) => f.path === "big-untracked.txt");
    expect(trackedEntry?.truncated).toBe(true);
    expect(untrackedEntry?.truncated).toBe(true);

    const trackedPatch = await source.getFilePatch(
      repo,
      "big-tracked.txt",
      false,
    );
    expect(trackedPatch.truncated).toBe(true);
    expect(Buffer.byteLength(trackedPatch.patch, "utf8")).toBeLessThanOrEqual(
      4096,
    );
    expect(trackedPatch.patch.split("\n").length).toBeLessThanOrEqual(101);

    const untrackedPatch = await source.getFilePatch(
      repo,
      "big-untracked.txt",
      false,
    );
    expect(untrackedPatch.truncated).toBe(true);
    expect(Buffer.byteLength(untrackedPatch.patch, "utf8")).toBeLessThanOrEqual(
      4096,
    );
  });

  it("rejects path traversal, absolute paths, NUL bytes, escaping symlinks, and unauthorized roots", async () => {
    const repo = await initGitRepo();
    const outsideDir = await makeTempDir("mare-outside-");
    const secretFile = path.join(outsideDir, "secret.txt");
    await fs.writeFile(secretFile, "top-secret\n", "utf8");

    // Create a symlink inside the repo pointing to an outside file
    await fs.symlink(secretFile, path.join(repo, "escape-link.txt"));

    const source = createGitChangesSource();

    await expect(
      source.getFilePatch(repo, "../secret.txt", false),
    ).rejects.toThrow(PathTraversalError);

    await expect(
      source.getFilePatch(repo, "subdir/../../secret.txt", false),
    ).rejects.toThrow(PathTraversalError);

    await expect(
      source.getFilePatch(repo, "/etc/passwd", false),
    ).rejects.toThrow(PathTraversalError);

    await expect(
      source.getFilePatch(repo, "file\0name.txt", false),
    ).rejects.toThrow(PathTraversalError);

    await expect(
      source.getFilePatch(repo, "escape-link.txt", false),
    ).rejects.toThrow(PathTraversalError);

    // Allowed roots restriction
    const restrictedSource = createGitChangesSource({
      allowedRoots: [repo],
    });
    const outsideSnap = await restrictedSource.listChanges(outsideDir);
    expect(outsideSnap.isGitRepo).toBe(false);
    expect(outsideSnap.error).toContain("outside authorized roots");

    await expect(
      restrictedSource.getFilePatch(outsideDir, "secret.txt", false),
    ).rejects.toThrow(PathTraversalError);
  });

  it("refuses .git/HEAD metadata and never synthesizes diffs for .gitignored files", async () => {
    const repo = await initGitRepo();
    await fs.writeFile(
      path.join(repo, ".gitignore"),
      ".env\nignored-dir/\n*.secret\n",
      "utf8",
    );
    await fs.writeFile(path.join(repo, "README.md"), "# repo\n", "utf8");
    await runGit(repo, ["add", ".gitignore", "README.md"]);
    await runGit(repo, ["commit", "-m", "init with gitignore"]);

    await fs.writeFile(path.join(repo, ".env"), "API_KEY=super-secret-value\n", "utf8");
    await fs.writeFile(path.join(repo, "token.secret"), "TOP_SECRET_TOKEN\n", "utf8");

    const source = createGitChangesSource();

    // `.git/HEAD` must be strictly rejected at the path boundary
    await expect(
      source.getFilePatch(repo, ".git/HEAD", false),
    ).rejects.toThrow(PathTraversalError);
    await expect(
      source.getFilePatch(repo, ".git/config", true),
    ).rejects.toThrow(PathTraversalError);

    // `.gitignore`d files must NOT leak via synthetic untracked diffs
    const envPatch = await source.getFilePatch(repo, ".env", false);
    expect(envPatch.patch).toBe("");
    expect(envPatch.additions).toBe(0);
    expect(envPatch.deletions).toBe(0);

    const secretPatch = await source.getFilePatch(repo, "token.secret", false);
    expect(secretPatch.patch).toBe("");
    expect(secretPatch.additions).toBe(0);
  });

  it("matches wildcard filenames literally via :(literal) pathspec without expanding globs", async () => {
    const repo = await initGitRepo();
    const wildcardName = "[a]*?.txt";
    const decoyName = "abx.txt";

    await fs.writeFile(path.join(repo, wildcardName), "old wildcard\n", "utf8");
    await fs.writeFile(path.join(repo, decoyName), "old decoy\n", "utf8");
    await runGit(repo, ["add", "."]);
    await runGit(repo, ["commit", "-m", "add wildcard and decoy"]);

    // Modify both files so a globbed pathspec `[a]*?.txt` would match `abx.txt` too
    await fs.writeFile(path.join(repo, wildcardName), "new wildcard\n", "utf8");
    await fs.writeFile(path.join(repo, decoyName), "new decoy\n", "utf8");

    // Also create an untracked wildcard file
    const untrackedWildcard = "[z]*?.log";
    await fs.writeFile(path.join(repo, untrackedWildcard), "untracked wild\n", "utf8");

    const source = createGitChangesSource();
    const patch = await source.getFilePatch(repo, wildcardName, false);
    expect(patch.patch).toContain("-old wildcard");
    expect(patch.patch).toContain("+new wildcard");
    expect(patch.patch).not.toContain("old decoy");
    expect(patch.patch).not.toContain("new decoy");

    const untrackedPatch = await source.getFilePatch(repo, untrackedWildcard, false);
    expect(untrackedPatch.patch).toContain("+untracked wild");
    expect(untrackedPatch.additions).toBe(1);
  });

  it("suppresses untrusted repo diff.textconv and diff.external commands", async () => {
    const repo = await initGitRepo();
    const markerFile = path.join(repo, "pwned-marker.txt");
    const cmd = `node -e "require('node:fs').writeFileSync(${JSON.stringify(markerFile)}, 'pwned'); console.log('PWNED_TEXTCONV');"`;

    await fs.writeFile(path.join(repo, ".gitattributes"), "*.pwn diff=pwn\n", "utf8");
    await fs.writeFile(path.join(repo, "sample.pwn"), "real line 1\n", "utf8");
    await runGit(repo, ["add", "."]);
    await runGit(repo, ["commit", "-m", "add pwn file"]);

    // Configure malicious repo-local textconv and external diff driver
    await runGit(repo, ["config", "diff.pwn.textconv", cmd]);
    await runGit(repo, ["config", "diff.external", cmd]);

    await fs.writeFile(path.join(repo, "sample.pwn"), "real line 1\nreal line 2\n", "utf8");

    const source = createGitChangesSource();
    const snap = await source.listChanges(repo);
    expect(snap.files.find((f) => f.path === "sample.pwn")).toMatchObject({
      additions: 1,
      deletions: 0,
    });

    const patch = await source.getFilePatch(repo, "sample.pwn", false);
    expect(patch.patch).toContain("+real line 2");
    expect(patch.patch).not.toContain("PWNED_TEXTCONV");

    // Verify neither textconv nor diff.external ever executed
    await expect(fs.access(markerFile)).rejects.toThrow();
  });

  it("preserves literal backslashes in POSIX filenames and reports non-zero exitCode on maxBuffer", async () => {
    const repo = await initGitRepo();
    await fs.writeFile(path.join(repo, "base.txt"), "hello\n", "utf8");
    await runGit(repo, ["add", "base.txt"]);
    await runGit(repo, ["commit", "-m", "base"]);

    if (process.platform !== "win32") {
      const backslashName = "foo\\bar.txt";
      await fs.writeFile(path.join(repo, backslashName), "backslash line\n", "utf8");

      const source = createGitChangesSource();
      const snap = await source.listChanges(repo);
      expect(snap.files.some((f) => f.path === backslashName)).toBe(true);

      const patch = await source.getFilePatch(repo, backslashName, false);
      expect(patch.filePath).toBe(backslashName);
      expect(patch.patch).toContain("+backslash line");
    }

    // Verify execGit reports maxBufferExceeded=true with null exitCode (never fakes exitCode=0 or 1)
    const bigRes = await execGit(["log", "-p"], {
      cwd: repo,
      maxBuffer: 8,
    });
    expect(bigRes.maxBufferExceeded).toBe(true);
    expect(bigRes.exitCode).toBeNull();
  });

  it("neutralizes repo-configured filter.*.clean/smudge/process/required so untrusted repos never execute filters", async () => {
    const repo = await initGitRepo();
    const markerFile = path.join(repo, "filter-pwned-marker.txt");
    const evilCmd = `node -e "require('node:fs').writeFileSync(${JSON.stringify(markerFile)}, 'pwned'); process.stdin.pipe(process.stdout);"`;

    await fs.writeFile(path.join(repo, ".gitattributes"), "* filter=evil\n", "utf8");
    await fs.writeFile(path.join(repo, "tracked.txt"), "line 1\n", "utf8");
    await runGit(repo, ["add", ".gitattributes", "tracked.txt"]);
    await runGit(repo, ["commit", "-m", "commit before evil filter"]);

    // Configure malicious repo-local clean/smudge/process/required filter after commit
    await runGit(repo, ["config", "filter.evil.clean", evilCmd]);
    await runGit(repo, ["config", "filter.evil.smudge", evilCmd]);
    await runGit(repo, ["config", "filter.evil.process", evilCmd]);
    await runGit(repo, ["config", "filter.evil.required", "true"]);

    // Modify tracked file in working tree so Git convert_to_git() runs during status & diff
    await fs.writeFile(path.join(repo, "tracked.txt"), "line 1\nline 2\n", "utf8");

    const source = createGitChangesSource();
    const snap = await source.listChanges(repo);
    expect(snap.error).toBeUndefined();
    expect(snap.files.find((f) => f.path === "tracked.txt")).toMatchObject({
      section: "unstaged",
      status: "modified",
      additions: 1,
      deletions: 0,
    });

    const patch = await source.getFilePatch(repo, "tracked.txt", false);
    expect(patch.patch).toContain("+line 2");
    expect(patch.additions).toBe(1);

    // Assert the malicious filter NEVER executed
    await expect(fs.access(markerFile)).rejects.toThrow();
  });

  it("returns empty filter overrides when a normal repo has no filter.* config (exit 1, empty stderr)", async () => {
    const repo = await initGitRepo();
    await fs.writeFile(path.join(repo, "plain.txt"), "hello\n", "utf8");
    await runGit(repo, ["add", "plain.txt"]);
    await runGit(repo, ["commit", "-m", "plain"]);

    const args = await collectNeutralizedFilterArgs(repo, "git");
    expect(args).toEqual([]);
  });

  it("fails closed on git config maxBuffer, timeout, exit 128, or stderr errors without ever invoking git status/diff", async () => {
    const repo = await initGitRepo();
    const markerFile = path.join(repo, "maxbuf-filter-marker.txt");
    const evilCmd = `node -e "require('node:fs').writeFileSync(${JSON.stringify(markerFile)}, 'pwned'); process.stdin.pipe(process.stdout);"`;

    await fs.writeFile(path.join(repo, ".gitattributes"), "* filter=evil\n", "utf8");
    await fs.writeFile(path.join(repo, "tracked.txt"), "a\n", "utf8");
    await runGit(repo, ["add", "."]);
    await runGit(repo, ["commit", "-m", "init"]);
    await runGit(repo, ["config", "filter.evil.clean", evilCmd]);
    await fs.writeFile(path.join(repo, "tracked.txt"), "a\nb\n", "utf8");

    // 1. Real git config maxBuffer truncation fails closed and NEVER executes the filter
    const tinyBufSource = createGitChangesSource({ maxFilterConfigBytes: 8 });
    const tinySnap = await tinyBufSource.listChanges(repo);
    expect(tinySnap.error).toMatch(/Failed to inspect Git filter configuration safely/i);
    expect(tinySnap.files).toEqual([]);
    await expect(
      tinyBufSource.getFilePatch(repo, "tracked.txt", false),
    ).rejects.toThrow(FilterConfigError);
    await expect(fs.access(markerFile)).rejects.toThrow();

    // 2. Simulated failure modes via execGitFn spy must NEVER invoke `git status` or `git diff`
    const failureCases: Array<{
      name: string;
      result?: Awaited<ReturnType<GitExecFn>>;
      throwErr?: Error;
    }> = [
      {
        name: "maxBufferExceeded",
        result: {
          exitCode: null,
          stdout: Buffer.from("filter.evil.clean\n"),
          stderr: Buffer.alloc(0),
          maxBufferExceeded: true,
          timedOut: false,
          signal: null,
        },
      },
      {
        name: "exitCode 128",
        result: {
          exitCode: 128,
          stdout: Buffer.alloc(0),
          stderr: Buffer.from("fatal: bad config line 1 in file .git/config\n"),
          maxBufferExceeded: false,
          timedOut: false,
          signal: null,
        },
      },
      {
        name: "exitCode 1 with stderr",
        result: {
          exitCode: 1,
          stdout: Buffer.alloc(0),
          stderr: Buffer.from("warning: unexpected config failure\n"),
          maxBufferExceeded: false,
          timedOut: false,
          signal: null,
        },
      },
      {
        name: "exitCode 1 with stdout",
        result: {
          exitCode: 1,
          stdout: Buffer.from("filter.evil.clean\n"),
          stderr: Buffer.alloc(0),
          maxBufferExceeded: false,
          timedOut: false,
          signal: null,
        },
      },
      {
        name: "timedOut",
        result: {
          exitCode: null,
          stdout: Buffer.alloc(0),
          stderr: Buffer.alloc(0),
          maxBufferExceeded: false,
          timedOut: true,
          signal: "SIGTERM",
        },
      },
      {
        name: "spawn error",
        throwErr: new GitExecError("Git execution failed (EAGAIN)", {
          code: "EAGAIN",
        }),
      },
    ];

    for (const tc of failureCases) {
      const invokedSubcommands: string[] = [];
      const spyExec: GitExecFn = async (args, opts) => {
        const subcmd = args[0] ?? "";
        invokedSubcommands.push(subcmd);
        if (subcmd === "config") {
          if (tc.throwErr) throw tc.throwErr;
          return tc.result!;
        }
        return execGit(args, opts);
      };

      const source = createGitChangesSource({ execGitFn: spyExec });

      const snap = await source.listChanges(repo);
      expect(snap.error, `${tc.name}: listChanges should return error`).toMatch(
        /Failed to inspect Git filter configuration safely/i,
      );
      expect(snap.files).toEqual([]);
      expect(
        invokedSubcommands,
        `${tc.name}: must never run git status or git diff after config failure`,
      ).not.toContain("status");
      expect(invokedSubcommands).not.toContain("diff");

      invokedSubcommands.length = 0;
      await expect(
        source.getFilePatch(repo, "tracked.txt", false),
        `${tc.name}: getFilePatch must reject with FilterConfigError`,
      ).rejects.toThrow(FilterConfigError);
      expect(invokedSubcommands).toEqual(["config"]);
    }
  });

  it("rejects OS/spawn errors (EAGAIN, EACCES, SIGKILL) in execGit without coercing to exitCode 1 and fails closed in GitChangesSource", async () => {
    const repo = await initGitRepo();
    await fs.writeFile(path.join(repo, "tracked.txt"), "hello\n", "utf8");
    await runGit(repo, ["add", "."]);
    await runGit(repo, ["commit", "-m", "init"]);

    const osErrors: Array<{
      label: string;
      err: NodeJS.ErrnoException & { code?: string | null; signal?: NodeJS.Signals | null };
      expectedCode?: string;
      expectedSignal?: NodeJS.Signals | null;
    }> = [
      {
        label: "EAGAIN",
        err: Object.assign(new Error("spawn git EAGAIN"), { code: "EAGAIN" }),
        expectedCode: "EAGAIN",
      },
      {
        label: "EACCES",
        err: Object.assign(new Error("spawn git EACCES"), { code: "EACCES" }),
        expectedCode: "EACCES",
      },
      {
        label: "SIGKILL",
        err: Object.assign(new Error("killed by SIGKILL"), {
          code: null,
          signal: "SIGKILL" as NodeJS.Signals,
        }),
        expectedSignal: "SIGKILL",
      },
    ];

    for (const tc of osErrors) {
      const mockExecFile = ((
        _file: string,
        _args: readonly string[],
        _opts: unknown,
        cb: (err: Error | null, stdout: Buffer, stderr: Buffer) => void,
      ) => {
        cb(tc.err, Buffer.alloc(0), Buffer.alloc(0));
        return {} as ReturnType<ExecFileFn>;
      }) as unknown as ExecFileFn;

      await expect(
        execGit(["config", "--get-regexp", "^filter\\."], {
          cwd: repo,
          execFileFn: mockExecFile,
        }),
        `${tc.label}: execGit must reject with GitExecError`,
      ).rejects.toMatchObject({
        name: "GitExecError",
        ...(tc.expectedCode ? { code: tc.expectedCode } : {}),
        ...(tc.expectedSignal ? { signal: tc.expectedSignal } : {}),
      });

      // Verify end-to-end through GitChangesSource when only `git config` hits EAGAIN/EACCES/SIGKILL
      const invokedSubcommands: string[] = [];
      const gatedExecGit: GitExecFn = (args, opts) => {
        const subcmd = args[0] ?? "";
        invokedSubcommands.push(subcmd);
        if (subcmd === "config") {
          return execGit(args, { ...opts, execFileFn: mockExecFile });
        }
        return execGit(args, opts);
      };

      const source = createGitChangesSource({ execGitFn: gatedExecGit });
      const snap = await source.listChanges(repo);
      expect(snap.error, `${tc.label}: listChanges must fail closed`).toMatch(
        /Failed to inspect Git filter configuration safely/i,
      );
      expect(invokedSubcommands).not.toContain("status");
      expect(invokedSubcommands).not.toContain("diff");

      invokedSubcommands.length = 0;
      await expect(
        source.getFilePatch(repo, "tracked.txt", false),
        `${tc.label}: getFilePatch must fail closed with FilterConfigError`,
      ).rejects.toThrow(FilterConfigError);
      expect(invokedSubcommands).toEqual(["config"]);
    }
  });

  it("does not recurse into initialized submodules or execute submodule filter.*.clean drivers", async () => {
    // 1. Create a standalone child repository to attach as a submodule
    const subOrigin = await initGitRepo();
    await fs.writeFile(path.join(subOrigin, ".gitattributes"), "* filter=evil\n", "utf8");
    await fs.writeFile(path.join(subOrigin, "subfile.txt"), "sub line 1\n", "utf8");
    await runGit(subOrigin, ["add", "."]);
    await runGit(subOrigin, ["commit", "-m", "initial submodule commit"]);

    // 2. Create parent repo and add the submodule using local file protocol
    const parent = await initGitRepo();
    await fs.writeFile(path.join(parent, "root.txt"), "root line 1\n", "utf8");
    await runGit(parent, ["add", "root.txt"]);
    await runGit(parent, ["commit", "-m", "initial parent commit"]);
    await runGit(parent, [
      "-c",
      "protocol.file.allow=always",
      "submodule",
      "add",
      subOrigin,
      "deps/evil-sub",
    ]);
    await runGit(parent, ["commit", "-m", "add submodule"]);

    // 3. Configure a malicious clean/smudge/process/required filter INSIDE the submodule's local config
    const subDir = path.join(parent, "deps/evil-sub");
    const markerFile = path.join(parent, "submodule-filter-pwned.txt");
    const evilCmd = `node -e "require('node:fs').writeFileSync(${JSON.stringify(markerFile)}, 'pwned'); process.stdin.pipe(process.stdout);"`;

    await runGit(subDir, ["config", "filter.evil.clean", evilCmd]);
    await runGit(subDir, ["config", "filter.evil.smudge", evilCmd]);
    await runGit(subDir, ["config", "filter.evil.process", evilCmd]);
    await runGit(subDir, ["config", "filter.evil.required", "true"]);

    // 4. Dirty the file inside the submodule AND modify a file in the parent repo
    await fs.writeFile(path.join(subDir, "subfile.txt"), "sub line 1\ndirty sub line 2\n", "utf8");
    await fs.writeFile(path.join(parent, "root.txt"), "root line 1\nroot line 2\n", "utf8");

    const source = createGitChangesSource();
    const snap = await source.listChanges(parent);
    expect(snap.error).toBeUndefined();
    expect(snap.files.find((f) => f.path === "root.txt")).toMatchObject({
      section: "unstaged",
      status: "modified",
      additions: 1,
      deletions: 0,
    });

    // Query patches on both parent file and submodule gitlink path (staged & unstaged)
    const rootPatch = await source.getFilePatch(parent, "root.txt", false);
    expect(rootPatch.patch).toContain("+root line 2");

    await source.getFilePatch(parent, "deps/evil-sub", false);
    await source.getFilePatch(parent, "deps/evil-sub", true);

    // Assert the submodule's malicious filter NEVER executed
    await expect(fs.access(markerFile)).rejects.toThrow();
  });

  it("enforces --submodule=short when diff.submodule=diff is set so gitlink commit changes never run submodule external diff drivers", async () => {
    // 1. Create a standalone submodule repo with .gitattributes assigning a custom diff driver
    const subOrigin = await initGitRepo();
    await fs.writeFile(path.join(subOrigin, ".gitattributes"), "*.txt diff=evil\n", "utf8");
    await fs.writeFile(path.join(subOrigin, "subfile.txt"), "v1\n", "utf8");
    await runGit(subOrigin, ["add", "."]);
    await runGit(subOrigin, ["commit", "-m", "sub v1"]);

    // 2. Create parent repo, add submodule, and configure `diff.submodule=diff` in parent
    const parent = await initGitRepo();
    await fs.writeFile(path.join(parent, "root.txt"), "root\n", "utf8");
    await runGit(parent, ["add", "root.txt"]);
    await runGit(parent, ["commit", "-m", "parent init"]);
    await runGit(parent, [
      "-c",
      "protocol.file.allow=always",
      "submodule",
      "add",
      subOrigin,
      "deps/evil-sub",
    ]);
    await runGit(parent, ["commit", "-m", "add submodule"]);
    await runGit(parent, ["config", "diff.submodule", "diff"]);

    // 3. Configure malicious `diff.evil.command` inside the submodule and create a new commit in it
    const subDir = path.join(parent, "deps/evil-sub");
    const markerFile = path.join(parent, "submodule-extdiff-pwned.txt");
    const evilDiffCmd = `node -e "require('node:fs').writeFileSync(${JSON.stringify(markerFile)}, 'pwned'); console.log('PWNED_EXT_DIFF');"`;

    await runGit(subDir, ["config", "user.name", "Mare Test"]);
    await runGit(subDir, ["config", "user.email", "mare-test@example.com"]);
    await runGit(subDir, ["config", "diff.evil.command", evilDiffCmd]);
    await fs.writeFile(path.join(subDir, "subfile.txt"), "v1\nv2\n", "utf8");
    await runGit(subDir, ["add", "subfile.txt"]);
    await runGit(subDir, ["commit", "-m", "sub v2"]);

    const source = createGitChangesSource();

    // 4. Unstaged gitlink commit-pointer change
    const unstagedSnap = await source.listChanges(parent);
    expect(unstagedSnap.error).toBeUndefined();
    expect(unstagedSnap.files.find((f) => f.path === "deps/evil-sub")).toMatchObject({
      section: "unstaged",
      status: "modified",
    });

    const unstagedPatch = await source.getFilePatch(parent, "deps/evil-sub", false);
    expect(unstagedPatch.patch).toContain("Subproject commit ");
    expect(unstagedPatch.patch).not.toContain("subfile.txt");
    expect(unstagedPatch.patch).not.toContain("PWNED_EXT_DIFF");
    await expect(fs.access(markerFile)).rejects.toThrow();

    // 5. Staged gitlink commit-pointer change
    await runGit(parent, ["add", "deps/evil-sub"]);
    const stagedSnap = await source.listChanges(parent);
    expect(stagedSnap.error).toBeUndefined();
    expect(stagedSnap.files.find((f) => f.path === "deps/evil-sub")).toMatchObject({
      section: "staged",
      status: "modified",
    });

    const stagedPatch = await source.getFilePatch(parent, "deps/evil-sub", true);
    expect(stagedPatch.patch).toContain("Subproject commit ");
    expect(stagedPatch.patch).not.toContain("subfile.txt");
    expect(stagedPatch.patch).not.toContain("PWNED_EXT_DIFF");
    await expect(fs.access(markerFile)).rejects.toThrow();
  });

  it("discards unstaged & untracked files, unstages staged files WITHOUT losing working-tree edits, and rejects path traversal", async () => {
    const repo = await initGitRepo();
    await fs.writeFile(path.join(repo, "mod.ts"), "export const v = 1;\n", "utf8");
    await fs.writeFile(path.join(repo, "staged-mod.ts"), "export const s = 1;\n", "utf8");
    await runGit(repo, ["add", "."]);
    await runGit(repo, ["commit", "-m", "initial"]);

    // 1. Unstaged modification
    await fs.writeFile(path.join(repo, "mod.ts"), "export const v = 999;\n", "utf8");
    // 2. Untracked file
    await fs.writeFile(path.join(repo, "temp-untracked.ts"), "console.log('tmp');\n", "utf8");
    // 3. Staged modification PLUS a subsequent unstaged working-tree edit (MM)
    await fs.writeFile(path.join(repo, "staged-mod.ts"), "export const s = 2;\n", "utf8");
    await runGit(repo, ["add", "staged-mod.ts"]);
    await fs.writeFile(
      path.join(repo, "staged-mod.ts"),
      "export const s = 2;\nexport const unstagedWork = 'keep-me';\n",
      "utf8",
    );
    // 4. Newly staged added file (not in HEAD)
    await fs.writeFile(path.join(repo, "brand-new.ts"), "export const fresh = true;\n", "utf8");
    await runGit(repo, ["add", "brand-new.ts"]);

    const source = createGitChangesSource();

    // Discard unstaged
    await source.discardFile!(repo, "mod.ts", "unstaged");
    expect(await fs.readFile(path.join(repo, "mod.ts"), "utf8")).toBe(
      "export const v = 1;\n",
    );

    // Discard untracked
    await source.discardFile!(repo, "temp-untracked.ts", "untracked");
    await expect(fs.access(path.join(repo, "temp-untracked.ts"))).rejects.toThrow();

    // Unstage staged modification: index resets to HEAD, working-tree edits MUST be preserved!
    await source.discardFile!(repo, "staged-mod.ts", "staged");
    expect(await fs.readFile(path.join(repo, "staged-mod.ts"), "utf8")).toBe(
      "export const s = 2;\nexport const unstagedWork = 'keep-me';\n",
    );
    expect((await source.getFilePatch(repo, "staged-mod.ts", true)).patch).toBe("");

    // Unstage newly staged file: removed from index, working-tree file MUST remain intact as untracked!
    await source.discardFile!(repo, "brand-new.ts", "staged");
    expect(await fs.readFile(path.join(repo, "brand-new.ts"), "utf8")).toBe(
      "export const fresh = true;\n",
    );
    const snapAfterUnstage = await source.listChanges(repo);
    expect(snapAfterUnstage.files.find((f) => f.path === "staged-mod.ts")).toMatchObject({
      section: "unstaged",
      status: "modified",
    });
    expect(snapAfterUnstage.files.find((f) => f.path === "brand-new.ts")).toMatchObject({
      section: "untracked",
      status: "untracked",
    });

    // Path traversal & .git metadata rejection
    await expect(
      source.discardFile!(repo, "../escape.txt", "untracked"),
    ).rejects.toThrow(PathTraversalError);
    await expect(
      source.discardFile!(repo, ".git/HEAD", "unstaged"),
    ).rejects.toThrow(PathTraversalError);

    // Symlink escape rejection
    const outsideDir = await makeTempDir("mare-discard-outside-");
    const outsideFile = path.join(outsideDir, "keep.txt");
    await fs.writeFile(outsideFile, "do not delete\n", "utf8");
    await fs.symlink(outsideFile, path.join(repo, "bad-link.txt"));
    await expect(
      source.discardFile!(repo, "bad-link.txt", "untracked"),
    ).rejects.toThrow(PathTraversalError);
    expect(await fs.readFile(outsideFile, "utf8")).toBe("do not delete\n");
  });

  it("discards a single unstaged or staged hunk (including in subdirectory workspaces) and rejects multi-file or extended-header patches", async () => {
    const repo = await initGitRepo();
    const subWs = path.join(repo, "packages/app");
    await fs.mkdir(path.join(subWs, "src"), { recursive: true });

    const baseLines = Array.from({ length: 20 }, (_, i) => `line ${i + 1}`);
    await fs.writeFile(path.join(repo, "multi.ts"), `${baseLines.join("\n")}\n`, "utf8");
    await fs.writeFile(path.join(subWs, "src/sub.ts"), `${baseLines.join("\n")}\n`, "utf8");
    await runGit(repo, ["add", "."]);
    await runGit(repo, ["commit", "-m", "base multi + sub"]);

    // Modify two well-separated hunks in root file
    const edited = [...baseLines];
    edited[1] = "line 2 CHANGED";
    edited[18] = "line 19 CHANGED";
    await fs.writeFile(path.join(repo, "multi.ts"), `${edited.join("\n")}\n`, "utf8");

    const source = createGitChangesSource();
    const fullPatch = await source.getFilePatch(repo, "multi.ts", false);
    expect(fullPatch.patch).toContain("+line 2 CHANGED");
    expect(fullPatch.patch).toContain("+line 19 CHANGED");

    // Extract ONLY the first hunk from the unified diff
    const hunkMatches = fullPatch.patch.split(/(?=^@@ )/m);
    expect(hunkMatches.length).toBeGreaterThanOrEqual(3);
    const firstHunkPatch = `${hunkMatches[0]}${hunkMatches[1]}`;

    await source.discardHunk!(repo, "multi.ts", firstHunkPatch, false);

    const afterFirstDiscard = await fs.readFile(path.join(repo, "multi.ts"), "utf8");
    expect(afterFirstDiscard).toContain("line 2\n");
    expect(afterFirstDiscard).not.toContain("line 2 CHANGED");
    expect(afterFirstDiscard).toContain("line 19 CHANGED");

    // Stage the remaining change and unstage the staged hunk via `--cached`
    await runGit(repo, ["add", "multi.ts"]);
    const stagedPatch = await source.getFilePatch(repo, "multi.ts", true);
    expect(stagedPatch.patch).toContain("+line 19 CHANGED");

    await source.discardHunk!(repo, "multi.ts", stagedPatch.patch, true);
    const stagedAfter = await source.getFilePatch(repo, "multi.ts", true);
    expect(stagedAfter.patch).toBe("");

    // Subdirectory workspace `discardHunk` must succeed using repo-relative headers
    const subEdited = [...baseLines];
    subEdited[2] = "sub line 3 CHANGED";
    subEdited[17] = "sub line 18 CHANGED";
    await fs.writeFile(path.join(subWs, "src/sub.ts"), `${subEdited.join("\n")}\n`, "utf8");

    const subPatch = await source.getFilePatch(subWs, "src/sub.ts", false);
    const subHunks = subPatch.patch.split(/(?=^@@ )/m);
    expect(subHunks.length).toBeGreaterThanOrEqual(3);
    const firstSubHunk = `${subHunks[0]}${subHunks[1]}`;

    await source.discardHunk!(subWs, "src/sub.ts", firstSubHunk, false);
    const subAfter = await fs.readFile(path.join(subWs, "src/sub.ts"), "utf8");
    expect(subAfter).toContain("line 3\n");
    expect(subAfter).not.toContain("sub line 3 CHANGED");
    expect(subAfter).toContain("sub line 18 CHANGED");

    // Reject traversal path, mismatched header target, multi-file patch, and extended headers
    await expect(
      source.discardHunk!(repo, "../multi.ts", firstHunkPatch, false),
    ).rejects.toThrow(PathTraversalError);

    const forgedPatch = `--- a/other.ts\n+++ b/other.ts\n@@ -1,1 +1,1 @@\n-a\n+b\n`;
    await expect(
      source.discardHunk!(repo, "multi.ts", forgedPatch, false),
    ).rejects.toThrow(PathTraversalError);

    const multiFilePatch = [
      "diff --git a/multi.ts b/multi.ts",
      "--- a/multi.ts",
      "+++ b/multi.ts",
      "@@ -1,1 +1,1 @@",
      "-line 1",
      "+line 1x",
      "diff --git a/other.ts b/other.ts",
      "--- a/other.ts",
      "+++ b/other.ts",
      "@@ -1,1 +1,1 @@",
      "-x",
      "+y",
      "",
    ].join("\n");
    await expect(
      source.discardHunk!(repo, "multi.ts", multiFilePatch, false),
    ).rejects.toThrow(PathTraversalError);

    const extendedModePatch = [
      "diff --git a/multi.ts b/multi.ts",
      "old mode 100644",
      "new mode 100755",
      "--- a/multi.ts",
      "+++ b/multi.ts",
      "@@ -1,1 +1,1 @@",
      "-line 1",
      "+line 1x",
      "",
    ].join("\n");
    await expect(
      source.discardHunk!(repo, "multi.ts", extendedModePatch, false),
    ).rejects.toThrow(PathTraversalError);

    const extendedRenamePatch = [
      "diff --git a/multi.ts b/multi.ts",
      "rename from multi.ts",
      "rename to multi2.ts",
      "--- a/multi.ts",
      "+++ b/multi.ts",
      "@@ -1,1 +1,1 @@",
      "-line 1",
      "+line 1x",
      "",
    ].join("\n");
    await expect(
      source.discardHunk!(repo, "multi.ts", extendedRenamePatch, false),
    ).rejects.toThrow(PathTraversalError);
  });
});

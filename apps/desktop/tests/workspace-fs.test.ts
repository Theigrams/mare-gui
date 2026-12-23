import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  listWorkspaceDir,
  parseRgVimgrepOutput,
  readWorkspaceFile,
  searchWorkspaceFiles,
  statWorkspaceFile,
} from "../src/workspace-fs.js";
import { startWebGateway } from "../../../packages/web/server/index.js";

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn();
  }
});

describe("workspace-fs listDir (isSymlink) and searchFiles", () => {
  it("populates isSymlink accurately for file links, dir links, and dangling symlinks", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "mare-fs-symlink-"));
    cleanups.push(() => rm(root, { recursive: true, force: true }));

    const subDir = path.join(root, "sub");
    const realFile = path.join(root, "hello.ts");
    await mkdir(subDir);
    await writeFile(realFile, "export const greet = 'hello';\n", "utf8");
    await symlink(realFile, path.join(root, "link-file.ts"));
    await symlink(subDir, path.join(root, "link-dir"));
    await symlink(path.join(root, "does-not-exist.txt"), path.join(root, "dangling-link"));

    const entries = await listWorkspaceDir(root, [root]);
    const byName = new Map(entries.map((e) => [e.name, e]));

    expect(byName.get("hello.ts")).toMatchObject({
      isFile: true,
      isDirectory: false,
      isSymlink: false,
    });
    expect(byName.get("sub")).toMatchObject({
      isFile: false,
      isDirectory: true,
      isSymlink: false,
    });
    expect(byName.get("link-file.ts")).toMatchObject({
      isFile: true,
      isDirectory: false,
      isSymlink: true,
    });
    expect(byName.get("link-dir")).toMatchObject({
      isFile: false,
      isDirectory: true,
      isSymlink: true,
    });
    expect(byName.get("dangling-link")).toMatchObject({
      isFile: false,
      isDirectory: false,
      isSymlink: true,
    });

    // Stat & read inside authorized root succeed, while outside root is rejected.
    const readRes = await readWorkspaceFile(realFile, [root]);
    expect(readRes.isBinary).toBe(false);
    expect(readRes.content).toContain("greet");
    const statRes = await statWorkspaceFile(realFile, [root]);
    expect(statRes.isFile).toBe(true);
    await expect(listWorkspaceDir(tmpdir(), [root])).rejects.toThrow(
      /outside authorized/,
    );
  });

  it("searches files via rg and pure-Node fallback while skipping .git/node_modules/dist and respecting limit", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "mare-fs-search-"));
    cleanups.push(() => rm(root, { recursive: true, force: true }));

    await mkdir(path.join(root, "src"), { recursive: true });
    await mkdir(path.join(root, "node_modules", "pkg"), { recursive: true });
    await mkdir(path.join(root, "dist"), { recursive: true });
    await mkdir(path.join(root, ".git"), { recursive: true });

    await writeFile(
      path.join(root, "src", "calc.ts"),
      "export function divide(a: number, b: number) {\n  return a / b;\n}\n// divide helper\n",
      "utf8",
    );
    await writeFile(
      path.join(root, "node_modules", "pkg", "index.js"),
      "function divide() {}\n",
      "utf8",
    );
    await writeFile(
      path.join(root, "dist", "bundle.js"),
      "function divide() {}\n",
      "utf8",
    );
    await writeFile(
      path.join(root, ".git", "HEAD"),
      "ref: refs/heads/divide\n",
      "utf8",
    );

    // Pure-Node fallback path
    const fallbackMatches = await searchWorkspaceFiles(root, "divide", [root], {
      limit: 10,
      forceFallback: true,
    });
    expect(fallbackMatches).toEqual([
      {
        path: "src/calc.ts",
        line: 1,
        text: "export function divide(a: number, b: number) {",
      },
      {
        path: "src/calc.ts",
        line: 4,
        text: "// divide helper",
      },
    ]);

    // Limit cap
    const capped = await searchWorkspaceFiles(root, "divide", [root], {
      limit: 1,
      forceFallback: true,
    });
    expect(capped).toHaveLength(1);

    // Primary path (rg if available, or fallback)
    const primaryMatches = await searchWorkspaceFiles(root, "divide", [root], {
      limit: 10,
    });
    expect(primaryMatches.some((m) => m.path === "src/calc.ts" && m.line === 1)).toBe(
      true,
    );
    expect(primaryMatches.every((m) => !m.path.startsWith(".git/"))).toBe(true);

    // Parser unit check
    expect(
      parseRgVimgrepOutput("./src/a.ts:12:5:const x = 1;\n../escape.ts:1:1:bad\n", 10),
    ).toEqual([{ path: "src/a.ts", line: 12, text: "const x = 1;" }]);
  });

  it("enforces gateway session token auth on /api/fs/* and /api/changes/discard-* alongside workspace authorization", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "mare-gw-fs-"));
    cleanups.push(() => rm(root, { recursive: true, force: true }));

    const filePath = path.join(root, "app.ts");
    await writeFile(filePath, "const needleToken = 42;\n", "utf8");
    await symlink(filePath, path.join(root, "app-link.ts"));

    const gateway = await startWebGateway({
      host: "127.0.0.1",
      port: 0,
      mareWsUrl: "ws://127.0.0.1:65535/rpc",
      mareToken: "upstream-mare-secret-token",
      allowedRoots: [root],
      log: () => {},
    });
    cleanups.push(() => gateway.close());

    // 1. Unauthenticated requests to /api/fs/* and /api/changes/discard-* MUST return 401
    const unauthList = await fetch(
      `${gateway.url}/api/fs/list?path=${encodeURIComponent(root)}`,
    );
    expect(unauthList.status).toBe(401);

    const wrongTokenSearch = await fetch(
      `${gateway.url}/api/fs/search?dirPath=${encodeURIComponent(root)}&query=needleToken`,
      { headers: { "X-Mare-Gateway-Token": "wrong-token" } },
    );
    expect(wrongTokenSearch.status).toBe(401);

    const unauthDiscardFile = await fetch(
      `${gateway.url}/api/changes/discard-file`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ workspaceRoot: root, filePath: "app.ts" }),
      },
    );
    expect(unauthDiscardFile.status).toBe(401);

    const unauthDiscardHunk = await fetch(
      `${gateway.url}/api/changes/discard-hunk`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          workspaceRoot: root,
          filePath: "app.ts",
          patch: "@@ -1 +1 @@\n-a\n+b\n",
        }),
      },
    );
    expect(unauthDiscardHunk.status).toBe(401);

    // 2. /api/gateway/session requires bootstrap header and never exposes upstream mareToken
    const badBootstrap = await fetch(`${gateway.url}/api/gateway/session`);
    expect(badBootstrap.status).toBe(403);

    const sessionRes = await fetch(`${gateway.url}/api/gateway/session`, {
      headers: { "X-Mare-Gateway-Bootstrap": "1" },
    });
    expect(sessionRes.status).toBe(200);
    expect(sessionRes.headers.get("set-cookie")).toContain("HttpOnly");
    expect(sessionRes.headers.get("set-cookie")).toContain("SameSite=Strict");
    const sessionBody = (await sessionRes.json()) as { token: string };
    expect(sessionBody.token).toBe(gateway.sessionToken);
    expect(sessionBody.token).not.toBe("upstream-mare-secret-token");

    // 3. Authenticated /api/fs/list and /api/fs/search succeed for authorized root
    const authHeaders = { "X-Mare-Gateway-Token": sessionBody.token };
    const listRes = await fetch(
      `${gateway.url}/api/fs/list?path=${encodeURIComponent(root)}`,
      { headers: authHeaders },
    );
    expect(listRes.status).toBe(200);
    const listJson = (await listRes.json()) as Array<{
      name: string;
      isSymlink?: boolean;
    }>;
    expect(listJson.find((e) => e.name === "app-link.ts")?.isSymlink).toBe(true);

    const searchRes = await fetch(
      `${gateway.url}/api/fs/search?dirPath=${encodeURIComponent(root)}&query=needleToken&limit=10`,
      { headers: authHeaders },
    );
    expect(searchRes.status).toBe(200);
    const searchJson = (await searchRes.json()) as Array<{
      path: string;
      line: number;
      text: string;
    }>;
    expect(searchJson.some((m) => m.path === "app.ts" && m.line === 1)).toBe(true);

    // 4. Unauthorized root is still blocked with 403 even with a valid gateway session token
    const deniedRes = await fetch(
      `${gateway.url}/api/fs/search?dirPath=${encodeURIComponent("/etc")}&query=root`,
      { headers: authHeaders },
    );
    expect(deniedRes.status).toBe(403);
  });
});

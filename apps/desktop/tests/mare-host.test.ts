import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  MareHostManager,
  finalizeBannerState,
  parseMareStderrBanner,
  parseMareStderrLine,
  readHostToken,
  resolveLaunchCwd,
  validateLoopbackUrl,
  type MareStderrParseState,
} from "../src/mare-host.js";

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe("validateLoopbackUrl", () => {
  it("accepts loopback IPv4, IPv6, and localhost URLs", () => {
    expect(
      validateLoopbackUrl("http://127.0.0.1:54321", ["http:", "https:"]).origin,
    ).toBe("http://127.0.0.1:54321");
    expect(
      validateLoopbackUrl("ws://127.0.0.1:54321/rpc", ["ws:", "wss:"]).href,
    ).toBe("ws://127.0.0.1:54321/rpc");
    expect(
      validateLoopbackUrl("http://[::1]:7432/readyz", ["http:"]).href,
    ).toBe("http://[::1]:7432/readyz");
    expect(
      validateLoopbackUrl("ws://localhost:7432/rpc", ["ws:"]).href,
    ).toBe("ws://localhost:7432/rpc");
  });

  it("rejects wildcard, external hosts, credentials, query strings, and wrong schemes", () => {
    expect(() =>
      validateLoopbackUrl("http://0.0.0.0:7432", ["http:"]),
    ).toThrow(/Non-loopback/);
    expect(() =>
      validateLoopbackUrl("http://192.168.1.20:7432", ["http:"]),
    ).toThrow(/Non-loopback/);
    expect(() =>
      validateLoopbackUrl("ws://evil.example:7432/rpc", ["ws:"]),
    ).toThrow(/Non-loopback/);
    expect(() =>
      validateLoopbackUrl("http://user:pass@127.0.0.1:7432", ["http:"]),
    ).toThrow(/Credentials/);
    expect(() =>
      validateLoopbackUrl("ws://127.0.0.1:7432/rpc?token=secret", ["ws:"]),
    ).toThrow(/Query string/);
    expect(() =>
      validateLoopbackUrl("file:///etc/passwd", ["http:", "ws:"]),
    ).toThrow(/Disallowed protocol/);
  });
});

describe("parseMareStderrBanner", () => {
  it("parses runtime token file banner emitted by mare 1.0", () => {
    const banner = [
      "mare webserver listening on http://127.0.0.1:58123",
      "  readyz: http://127.0.0.1:58123/readyz",
      "  ws rpc: ws://127.0.0.1:58123/rpc",
      "  auth: token file /Users/alice/.local/state/mare/host/token (run `mare web url` for login URL)",
    ].join("\n");

    const parsed = parseMareStderrBanner(banner);
    expect(parsed).toEqual({
      httpUrl: "http://127.0.0.1:58123",
      readyzUrl: "http://127.0.0.1:58123/readyz",
      wsUrl: "ws://127.0.0.1:58123/rpc",
      tokenSource: "file",
      tokenFilePath: "/Users/alice/.local/state/mare/host/token",
    });
  });

  it("parses static token notice and IPv6 loopback", () => {
    const state: MareStderrParseState = {};
    parseMareStderrLine("mare webserver listening on http://[::1]:7432", state);
    expect(finalizeBannerState(state)).toBeNull();
    parseMareStderrLine("  readyz: http://[::1]:7432/readyz", state);
    parseMareStderrLine("  ws rpc: ws://[::1]:7432/rpc", state);
    parseMareStderrLine("  auth: configured static token", state);

    expect(finalizeBannerState(state)).toEqual({
      httpUrl: "http://[::1]:7432",
      readyzUrl: "http://[::1]:7432/readyz",
      wsUrl: "ws://[::1]:7432/rpc",
      tokenSource: "static",
      tokenFilePath: undefined,
    });
  });

  it("rejects stderr containing raw ?token= URLs", () => {
    expect(() =>
      parseMareStderrLine(
        "mare webserver listening on http://127.0.0.1:7432/?token=leak",
      ),
    ).toThrow(/\?token=/);
  });

  it("rejects mismatched HTTP and WS ports", () => {
    const banner = [
      "mare webserver listening on http://127.0.0.1:7432",
      "  readyz: http://127.0.0.1:7432/readyz",
      "  ws rpc: ws://127.0.0.1:9999/rpc",
      "  auth: configured static token",
    ].join("\n");

    expect(() => parseMareStderrBanner(banner)).toThrow(/mismatch/);
  });
});

describe("readHostToken", () => {
  it("reads and trims token from disk and supports static MARE_TOKEN", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "mare-token-test-"));
    tempDirs.push(dir);
    const tokenFile = path.join(dir, "token");
    await writeFile(tokenFile, "  secret-host-token-123  \n", "utf8");

    expect(
      await readHostToken({ tokenSource: "file", tokenFilePath: tokenFile }),
    ).toBe("secret-host-token-123");

    expect(
      await readHostToken({ tokenSource: "static" }, "static-secret-456"),
    ).toBe("static-secret-456");

    await expect(readHostToken({ tokenSource: "static" })).rejects.toThrow(
      /MARE_TOKEN/,
    );
  });

  it("rejects empty token file", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "mare-empty-token-"));
    tempDirs.push(dir);
    const tokenFile = path.join(dir, "token");
    await writeFile(tokenFile, "   \n", "utf8");

    await expect(
      readHostToken({ tokenSource: "file", tokenFilePath: tokenFile }),
    ).rejects.toThrow(/empty/);
  });
});

describe("resolveLaunchCwd", () => {
  it("prefers MARE_CWD, then valid INIT_CWD, falling back to process.cwd()", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "mare-launch-cwd-"));
    tempDirs.push(root);
    const mareDir = path.join(root, "mare-dir");
    const initDir = path.join(root, "init-dir");
    const fallbackDir = path.join(root, "fallback-dir");
    const notADir = path.join(root, "file.txt");
    await mkdir(mareDir);
    await mkdir(initDir);
    await mkdir(fallbackDir);
    await writeFile(notADir, "hi", "utf8");

    // 1. Prefers MARE_CWD over INIT_CWD and fallback
    expect(
      resolveLaunchCwd(
        { MARE_CWD: mareDir, INIT_CWD: initDir },
        fallbackDir,
      ),
    ).toBe(path.resolve(mareDir));

    // 2. Falls back to valid INIT_CWD when MARE_CWD is unset or non-existent
    expect(resolveLaunchCwd({ INIT_CWD: initDir }, fallbackDir)).toBe(
      path.resolve(initDir),
    );
    expect(
      resolveLaunchCwd(
        { MARE_CWD: path.join(root, "missing"), INIT_CWD: initDir },
        fallbackDir,
      ),
    ).toBe(path.resolve(initDir));

    // 3. Ignores non-existent or non-directory INIT_CWD and falls back to fallbackCwd
    expect(
      resolveLaunchCwd({ INIT_CWD: path.join(root, "does-not-exist") }, fallbackDir),
    ).toBe(path.resolve(fallbackDir));
    expect(resolveLaunchCwd({ INIT_CWD: notADir }, fallbackDir)).toBe(
      path.resolve(fallbackDir),
    );
    expect(resolveLaunchCwd({}, fallbackDir)).toBe(path.resolve(fallbackDir));

    // 4. Lifts internal @mare-gui/desktop package dir to monorepo root when INIT_CWD/fallback
    //    was shifted by nested npm --prefix, while still honoring explicit MARE_CWD.
    const fakeRepo = path.join(root, "repo");
    const fakeDesktopPkg = path.join(fakeRepo, "apps", "desktop");
    await mkdir(fakeDesktopPkg, { recursive: true });
    await writeFile(
      path.join(fakeRepo, "package.json"),
      JSON.stringify({ name: "mare-gui" }),
      "utf8",
    );
    await writeFile(
      path.join(fakeDesktopPkg, "package.json"),
      JSON.stringify({ name: "@mare-gui/desktop" }),
      "utf8",
    );

    expect(resolveLaunchCwd({ INIT_CWD: fakeDesktopPkg }, fakeDesktopPkg)).toBe(
      path.resolve(fakeRepo),
    );
    expect(resolveLaunchCwd({}, fakeDesktopPkg)).toBe(path.resolve(fakeRepo));
    expect(resolveLaunchCwd({ MARE_CWD: fakeDesktopPkg }, fallbackDir)).toBe(
      path.resolve(fakeDesktopPkg),
    );
  });
});

describe("MareHostManager lifecycle", () => {
  it("spawns with --web-listen 127.0.0.1:0, waits for /readyz, refreshes rotated token, and cleans up on stop", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "mare-host-mgr-"));
    tempDirs.push(dir);
    const tokenFile = path.join(dir, "token");
    const argsRecordFile = path.join(dir, "args.json");
    const fakeMareScript = path.join(dir, "fake-mare.mjs");

    await writeFile(tokenFile, "initial-token-abc\n", "utf8");
    await writeFile(
      fakeMareScript,
      `#!${process.execPath}
import { writeFileSync } from "node:fs";
import http from "node:http";

writeFileSync(${JSON.stringify(argsRecordFile)}, JSON.stringify(process.argv.slice(2)));

const server = http.createServer((req, res) => {
  if (req.url === "/readyz") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ status: "ready" }));
    return;
  }
  res.writeHead(404);
  res.end();
});

server.listen(0, "127.0.0.1", () => {
  const addr = server.address();
  const url = \`http://127.0.0.1:\${addr.port}\`;
  const wsUrl = \`ws://127.0.0.1:\${addr.port}/rpc\`;
  process.stderr.write(\`mare webserver listening on \${url}\\n\`);
  process.stderr.write(\`  readyz: \${url}/readyz\\n\`);
  process.stderr.write(\`  ws rpc: \${wsUrl}\\n\`);
  process.stderr.write(\`  auth: token file \${${JSON.stringify(tokenFile)}} (run \\\`mare web url\\\` for login URL)\\n\`);
});

const shutdown = () => {
  server.close(() => process.exit(0));
};
process.on("SIGTERM", shutdown);
process.stdin.on("end", shutdown);
process.stdin.resume();
`,
      "utf8",
    );
    await chmod(fakeMareScript, 0o755);

    const manager = new MareHostManager({
      mareBin: fakeMareScript,
      extraArgs: ["--no-session", "--web", "--trust"], // --no-session and --web must be filtered out
      startupTimeoutMs: 10_000,
      shutdownGraceMs: 2_000,
      log: () => {},
    });

    try {
      // Single-flight: concurrent start() calls share the same spawned process.
      expect(manager.getStatus().state).toBe("idle");
      const [ep1, ep2] = await Promise.all([manager.start(), manager.start()]);
      expect(ep1).toEqual(ep2);
      expect(ep1.token).toBe("initial-token-abc");
      expect(ep1.wsUrl).toMatch(/^ws:\/\/127\.0\.0\.1:\d+\/rpc$/);
      expect(manager.isRunning()).toBe(true);
      expect(manager.getStatus()).toMatchObject({
        state: "ready",
        error: null,
        mareBin: fakeMareScript,
      });

      // Verify exact CLI args: explicit --web-listen 127.0.0.1:0 --no-web-ui, NEVER --no-session or bare --web.
      const recordedArgs = JSON.parse(
        await import("node:fs/promises").then((m) =>
          m.readFile(argsRecordFile, "utf8"),
        ),
      ) as string[];
      expect(recordedArgs).toEqual([
        "--web-listen",
        "127.0.0.1:0",
        "--no-web-ui",
        "--trust",
      ]);

      // Simulate token rotation on disk (WS 4001 recovery).
      await writeFile(tokenFile, "rotated-token-xyz\n", "utf8");
      const refreshed = await manager.refreshToken();
      expect(refreshed).toBe("rotated-token-xyz");
      expect(manager.getEndpoint()?.token).toBe("rotated-token-xyz");

      const pid = ep1.pid;
      await manager.stop();
      expect(manager.isRunning()).toBe(false);
      expect(manager.getEndpoint()).toBeNull();
      expect(manager.getStatus().state).toBe("stopped");

      // refreshToken() must fail when stopped and never resurrect endpoint.
      await expect(manager.refreshToken()).rejects.toThrow(/not running/);
      expect(manager.getEndpoint()).toBeNull();

      // Confirm child process is truly gone (no orphan).
      let alive = true;
      try {
        process.kill(pid, 0);
      } catch {
        alive = false;
      }
      expect(alive).toBe(false);
    } finally {
      await manager.dispose();
    }
  });
});

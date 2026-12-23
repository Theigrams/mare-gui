import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  CorrelatedWorkspaceAuthorizer,
  ELECTRON_APP_ORIGIN,
  MARE_IPC,
  assertDesktopSender,
  isAllowedExternalUrl,
  isAllowedRendererOrigin,
  resolveAuthorizedFilePath,
  safelyDisposeSocket,
  type DisposableSocketLike,
} from "../src/ipc.js";

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe("assertDesktopSender", () => {
  it("allows owned main frame on mare-gui://app", () => {
    const webContents = { id: 1 };
    const mainFrame = { url: `${ELECTRON_APP_ORIGIN}/sessions/abc` };

    expect(() =>
      assertDesktopSender(
        { sender: webContents, senderFrame: mainFrame },
        {
          expectedSender: webContents,
          expectedMainFrame: mainFrame,
          devOrigin: null,
        },
      ),
    ).not.toThrow();
  });

  it("allows explicit loopback dev origin when enabled", () => {
    const webContents = { id: 2 };
    const mainFrame = { url: "http://127.0.0.1:5173/index.html" };

    expect(() =>
      assertDesktopSender(
        { sender: webContents, senderFrame: mainFrame },
        {
          expectedSender: webContents,
          expectedMainFrame: mainFrame,
          devOrigin: "http://127.0.0.1:5173",
        },
      ),
    ).not.toThrow();
  });

  it("rejects missing senderFrame or malformed URL", () => {
    expect(() => assertDesktopSender({ senderFrame: null })).toThrow(
      /without a sender frame/,
    );
    expect(() => assertDesktopSender({ senderFrame: { url: "" } })).toThrow(
      /without a sender frame/,
    );
    expect(() =>
      assertDesktopSender({ senderFrame: { url: "not-a-valid-url" } }),
    ).toThrow(/malformed sender URL/);
  });

  it("rejects subframe or unowned webContents", () => {
    const ownedContents = { id: 1 };
    const otherContents = { id: 2 };
    const mainFrame = { url: `${ELECTRON_APP_ORIGIN}/` };
    const childFrame = { url: `${ELECTRON_APP_ORIGIN}/iframe` };

    expect(() =>
      assertDesktopSender(
        { sender: otherContents, senderFrame: mainFrame },
        { expectedSender: ownedContents, expectedMainFrame: mainFrame },
      ),
    ).toThrow(/unowned webContents/);

    expect(() =>
      assertDesktopSender(
        { sender: ownedContents, senderFrame: childFrame },
        { expectedSender: ownedContents, expectedMainFrame: mainFrame },
      ),
    ).toThrow(/non-main frame/);

    // Fail closed when mainWindow is unavailable (null expectedSender / expectedMainFrame)
    expect(() =>
      assertDesktopSender(
        { sender: ownedContents, senderFrame: mainFrame },
        { expectedSender: null, expectedMainFrame: null },
      ),
    ).toThrow(/unowned webContents/);
  });

  it("rejects untrusted schemes, wrong custom hosts, and dev URLs in production", () => {
    const cases = [
      "mare-gui://evil/",
      "file:///Users/alice/index.html",
      "https://evil.example/",
      "http://127.0.0.1:5173/", // devOrigin is null!
      "about:blank",
      "data:text/html,<script>alert(1)</script>",
    ];

    for (const url of cases) {
      expect(() =>
        assertDesktopSender({ senderFrame: { url } }, { devOrigin: null }),
      ).toThrow(/untrusted origin/);
    }

    // Wrong port even when devOrigin is enabled
    expect(() =>
      assertDesktopSender(
        { senderFrame: { url: "http://127.0.0.1:9999/" } },
        { devOrigin: "http://127.0.0.1:5173" },
      ),
    ).toThrow(/untrusted origin/);
  });

  it("validates renderer origins consistently for will-navigate, will-redirect, and push guards", () => {
    expect(isAllowedRendererOrigin(`${ELECTRON_APP_ORIGIN}/`, null)).toBe(true);
    expect(isAllowedRendererOrigin(`${ELECTRON_APP_ORIGIN}/session/1`, null)).toBe(true);
    expect(isAllowedRendererOrigin("mare-gui://evil/", null)).toBe(false);
    expect(isAllowedRendererOrigin("https://evil.example/", null)).toBe(false);
    expect(isAllowedRendererOrigin("http://127.0.0.1:5173/", null)).toBe(false);
    expect(isAllowedRendererOrigin("http://127.0.0.1:5173/", "http://127.0.0.1:5173")).toBe(true);
    expect(isAllowedRendererOrigin("http://127.0.0.1:5174/", "http://127.0.0.1:5173")).toBe(false);
    expect(isAllowedRendererOrigin("", null)).toBe(false);
    expect(isAllowedRendererOrigin("not-a-url", null)).toBe(false);
    expect(MARE_IPC.rpcReset).toBe("mare:rpc:reset");
    expect(MARE_IPC.hostStatus).toBe("mare:host:status");
    expect(MARE_IPC.hostRestart).toBe("mare:host:restart");
    expect(MARE_IPC.appSetBusy).toBe("mare:app:set-busy");
    expect(MARE_IPC.powerSetKeepAwake).toBe("mare:power:setKeepAwake");
    expect(MARE_IPC.powerGetKeepAwake).toBe("mare:power:getKeepAwake");
    expect(MARE_IPC.fsSearch).toBe("mare:fs:search");
    expect(MARE_IPC.changesDiscardFile).toBe("mare:changes:discard-file");
    expect(MARE_IPC.changesDiscardHunk).toBe("mare:changes:discard-hunk");
  });
});

describe("isAllowedExternalUrl", () => {
  it("allows http, https, and mailto URLs only", () => {
    expect(isAllowedExternalUrl("https://github.com/mare")).toBe(true);
    expect(isAllowedExternalUrl("http://localhost:3000")).toBe(true);
    expect(isAllowedExternalUrl("mailto:dev@example.com")).toBe(true);

    expect(isAllowedExternalUrl("file:///etc/passwd")).toBe(false);
    expect(isAllowedExternalUrl("javascript:alert(1)")).toBe(false);
    expect(isAllowedExternalUrl("mare-gui://app/")).toBe(false);
    expect(isAllowedExternalUrl("not a url")).toBe(false);
  });
});

describe("CorrelatedWorkspaceAuthorizer", () => {
  it("never authorizes outbound params, error responses, or uncorrelated responses", () => {
    const auth = new CorrelatedWorkspaceAuthorizer();
    const granted = new Set<string>();
    const authorize = (root: string) => granted.add(path.resolve(root));

    // Outbound params.cwd / params.root must NOT authorize before a correlated success response.
    auth.trackOutboundRequest({
      jsonrpc: "2.0",
      id: 1,
      method: "session.create",
      params: { cwd: "/tmp/unverified-outbound" },
    });
    expect(granted.size).toBe(0);

    // Error response for tracked request must NOT authorize.
    auth.consumeInboundResponse(
      {
        jsonrpc: "2.0",
        id: 1,
        error: { code: -32602, message: "invalid cwd" },
      },
      authorize,
    );
    expect(granted.size).toBe(0);

    // Uncorrelated response with unknown id must NOT authorize.
    auth.consumeInboundResponse(
      {
        jsonrpc: "2.0",
        id: 999,
        result: { cwd: "/tmp/forged-uncorrelated", root: "/tmp/forged-root" },
      },
      authorize,
    );
    expect(granted.size).toBe(0);

    // Non-discovery method must NOT authorize even on success.
    auth.trackOutboundRequest({
      jsonrpc: "2.0",
      id: 2,
      method: "agent.prompt",
      params: { text: "hi" },
    });
    auth.consumeInboundResponse(
      {
        jsonrpc: "2.0",
        id: 2,
        result: { cwd: "/tmp/should-not-authorize" },
      },
      authorize,
    );
    expect(granted.size).toBe(0);
  });

  it("authorizes roots only on correlated successful discovery/session responses", () => {
    const auth = new CorrelatedWorkspaceAuthorizer();
    const granted = new Set<string>();
    const authorize = (root: string) => granted.add(path.resolve(root));

    auth.trackOutboundRequest({ jsonrpc: "2.0", id: 10, method: "session.list" });
    auth.trackOutboundRequest({ jsonrpc: "2.0", id: 11, method: "workspace.get" });
    auth.trackOutboundRequest({ jsonrpc: "2.0", id: 12, method: "session.load" });
    auth.trackOutboundRequest({ jsonrpc: "2.0", id: 13, method: "initialize" });

    auth.consumeInboundResponse(
      { jsonrpc: "2.0", id: 10, result: { data: [{ cwd: "/tmp/ws-list" }] } },
      authorize,
    );
    auth.consumeInboundResponse(
      { jsonrpc: "2.0", id: 11, result: { root: "/tmp/ws-root", dirs: [] } },
      authorize,
    );
    auth.consumeInboundResponse(
      { jsonrpc: "2.0", id: 12, result: { cwd: "/tmp/ws-load" } },
      authorize,
    );
    auth.consumeInboundResponse(
      { jsonrpc: "2.0", id: 13, result: { session: { cwd: "/tmp/ws-init" } } },
      authorize,
    );

    expect(granted).toEqual(
      new Set([
        path.resolve("/tmp/ws-list"),
        path.resolve("/tmp/ws-root"),
        path.resolve("/tmp/ws-load"),
        path.resolve("/tmp/ws-init"),
      ]),
    );

    // clear() drops pending requests so stale replies after reconnect cannot authorize.
    auth.trackOutboundRequest({ jsonrpc: "2.0", id: 14, method: "session.get" });
    auth.clear();
    auth.consumeInboundResponse(
      { jsonrpc: "2.0", id: 14, result: { cwd: "/tmp/stale-after-clear" } },
      authorize,
    );
    expect(granted.has(path.resolve("/tmp/stale-after-clear"))).toBe(false);
  });
});

describe("resolveAuthorizedFilePath", () => {
  it("resolves relative paths against authorized roots and blocks symlink escapes", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "mare-file-guard-"));
    tempDirs.push(root);
    const workspace = path.join(root, "ws");
    const outside = path.join(root, "outside");
    await mkdir(workspace, { recursive: true });
    await mkdir(outside, { recursive: true });

    const safeFile = path.join(workspace, "src.ts");
    const secretFile = path.join(outside, "secret.txt");
    const escapeLink = path.join(workspace, "escape-link.txt");
    await writeFile(safeFile, "export const ok = 1;\n", "utf8");
    await writeFile(secretFile, "top-secret\n", "utf8");
    await symlink(secretFile, escapeLink);

    const realSafe = await realpath(safeFile);
    // Relative path resolves against authorized workspace root (not process.cwd())
    expect(resolveAuthorizedFilePath("src.ts", [workspace])).toBe(realSafe);
    expect(resolveAuthorizedFilePath(safeFile, [workspace])).toBe(realSafe);

    // Symlink inside workspace pointing outside MUST be rejected via realpathSync
    expect(() => resolveAuthorizedFilePath(escapeLink, [workspace])).toThrow(
      /outside authorized workspaces/,
    );
    expect(() =>
      resolveAuthorizedFilePath("escape-link.txt", [workspace]),
    ).toThrow(/outside authorized workspaces/);
    expect(() =>
      resolveAuthorizedFilePath("../outside/secret.txt", [workspace]),
    ).toThrow(/outside authorized workspaces/);
  });
});

describe("safelyDisposeSocket", () => {
  it("absorbs next-tick ws errors emitted during terminate() or close()", async () => {
    class FakeWs extends EventEmitter implements DisposableSocketLike {
      readyState = 1;
      terminated = false;
      closed = false;
      close(): void {
        this.closed = true;
        process.nextTick(() => {
          this.emit("error", new Error("next-tick close error"));
        });
      }
      terminate(): void {
        this.terminated = true;
        process.nextTick(() => {
          this.emit("error", new Error("next-tick terminate ECONNRESET"));
        });
      }
    }

    const ws1 = new FakeWs();
    ws1.on("error", () => {
      throw new Error("old listener must have been removed");
    });
    safelyDisposeSocket(ws1, "terminate");
    expect(ws1.terminated).toBe(true);

    const ws2 = new FakeWs();
    safelyDisposeSocket(ws2, "close", 1000, "shutdown");
    expect(ws2.closed).toBe(true);

    // Wait a tick to ensure the emitted errors were swallowed without uncaughtException
    await new Promise((resolve) => setImmediate(resolve));
  });
});

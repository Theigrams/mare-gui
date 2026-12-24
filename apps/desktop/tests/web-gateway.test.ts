import { mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { createConnection, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import WebSocket, { WebSocketServer } from "ws";
import {
  GATEWAY_TOKEN_HEADER,
  MAX_PTY_WS_BACKPRESSURE_BYTES,
  MAX_PTY_WS_PAYLOAD_BYTES,
  MAX_WS_BACKPRESSURE_BYTES,
  MAX_WS_SINGLE_FRAME_BYTES,
  assertLoopbackBindHost,
  checkWsRelayLimits,
  resolveStaticAssetPath,
  startWebGateway,
  validateGatewayRequestHeaders,
  validateGatewaySessionAuth,
  type WebGatewayHandle,
} from "../../../packages/web/server/index.js";

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn();
  }
});

describe("Web gateway header & bind security", () => {
  it("refuses wildcard and non-loopback bind hosts", () => {
    expect(assertLoopbackBindHost("127.0.0.1")).toBe("127.0.0.1");
    expect(assertLoopbackBindHost("localhost")).toBe("127.0.0.1");
    expect(assertLoopbackBindHost("::1")).toBe("::1");
    expect(assertLoopbackBindHost("[::1]")).toBe("::1");

    expect(() => assertLoopbackBindHost("0.0.0.0")).toThrow(/non-loopback/);
    expect(() => assertLoopbackBindHost("::")).toThrow(/non-loopback/);
    expect(() => assertLoopbackBindHost("*")).toThrow(/non-loopback/);
    expect(() => assertLoopbackBindHost("192.168.1.50")).toThrow(/non-loopback/);
  });

  it("rejects DNS-rebinding Host, cross-site Sec-Fetch-Site, Origin: null, and cross-origin requests", () => {
    // Valid same-origin loopback
    expect(
      validateGatewayRequestHeaders(
        {
          host: "127.0.0.1:3090",
          origin: "http://127.0.0.1:3090",
          "sec-fetch-site": "same-origin",
        },
        { boundPort: 3090, isApiOrWs: true },
      ),
    ).toEqual({ ok: true });

    // Missing Host
    expect(
      validateGatewayRequestHeaders({}, { boundPort: 3090 }).ok,
    ).toBe(false);

    // DNS rebinding Host
    expect(
      validateGatewayRequestHeaders(
        { host: "evil.example:3090" },
        { boundPort: 3090 },
      ).ok,
    ).toBe(false);

    // Wrong port in Host
    expect(
      validateGatewayRequestHeaders(
        { host: "127.0.0.1:9999" },
        { boundPort: 3090 },
      ).ok,
    ).toBe(false);

    // Sec-Fetch-Site: cross-site
    expect(
      validateGatewayRequestHeaders(
        {
          host: "127.0.0.1:3090",
          "sec-fetch-site": "cross-site",
        },
        { boundPort: 3090 },
      ).ok,
    ).toBe(false);

    // Sec-Fetch-Site: same-site on API/WS (different local port)
    expect(
      validateGatewayRequestHeaders(
        {
          host: "127.0.0.1:3090",
          "sec-fetch-site": "same-site",
        },
        { boundPort: 3090, isApiOrWs: true },
      ).ok,
    ).toBe(false);

    // Origin: null
    expect(
      validateGatewayRequestHeaders(
        {
          host: "127.0.0.1:3090",
          origin: "null",
        },
        { boundPort: 3090, isApiOrWs: true },
      ).ok,
    ).toBe(false);

    // Cross-origin Origin
    expect(
      validateGatewayRequestHeaders(
        {
          host: "127.0.0.1:3090",
          origin: "http://evil.example",
        },
        { boundPort: 3090, isApiOrWs: true },
      ).ok,
    ).toBe(false);

    // Different loopback port Origin
    expect(
      validateGatewayRequestHeaders(
        {
          host: "127.0.0.1:3090",
          origin: "http://127.0.0.1:4444",
        },
        { boundPort: 3090, isApiOrWs: true },
      ).ok,
    ).toBe(false);

    // Explicit loopback dev origin allowed via extraAllowedOrigins; non-loopback extra origin ignored
    expect(
      validateGatewayRequestHeaders(
        {
          host: "127.0.0.1:3090",
          origin: "http://127.0.0.1:5173",
          "sec-fetch-site": "same-origin",
        },
        {
          boundPort: 3090,
          isApiOrWs: true,
          extraAllowedOrigins: [
            "http://127.0.0.1:5173",
            "https://evil.example",
          ],
        },
      ),
    ).toEqual({ ok: true });

    expect(
      validateGatewayRequestHeaders(
        {
          host: "127.0.0.1:3090",
          origin: "https://evil.example",
        },
        {
          boundPort: 3090,
          isApiOrWs: true,
          extraAllowedOrigins: ["https://evil.example"],
        },
      ).ok,
    ).toBe(false);
  });

  it("blocks path traversal and symlink escapes in static asset resolution", async () => {
    const root = "/tmp/fake-static-dist";
    expect(resolveStaticAssetPath(root, "/index.html")).toBe(
      path.join(root, "index.html"),
    );
    expect(resolveStaticAssetPath(root, "/../../etc/passwd")).toBeNull();
    expect(resolveStaticAssetPath(root, "/%2e%2e/%2e%2e/etc/passwd")).toBeNull();
    expect(resolveStaticAssetPath(root, "/app.js\0.png")).toBeNull();

    // Symlink pointing outside staticDir MUST be rejected via realpathSync
    const dir = await mkdtemp(path.join(tmpdir(), "mare-static-symlink-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const distDir = path.join(dir, "dist");
    const outsideFile = path.join(dir, "secret.txt");
    await import("node:fs/promises").then((fs) => fs.mkdir(distDir));
    await writeFile(outsideFile, "outside-secret", "utf8");
    await symlink(outsideFile, path.join(distDir, "leak.txt"));

    expect(resolveStaticAssetPath(distDir, "/leak.txt")).toBeNull();
  });

  it("validates per-instance gateway session tokens in constant time", () => {
    const token = "a".repeat(64);
    expect(
      validateGatewaySessionAuth({ [GATEWAY_TOKEN_HEADER]: token }, token),
    ).toEqual({ ok: true });
    expect(
      validateGatewaySessionAuth({ authorization: `Bearer ${token}` }, token),
    ).toEqual({ ok: true });
    expect(validateGatewaySessionAuth({}, token).ok).toBe(false);
    expect(
      validateGatewaySessionAuth({ [GATEWAY_TOKEN_HEADER]: "wrong" }, token).ok,
    ).toBe(false);
    expect(
      validateGatewaySessionAuth(
        { [GATEWAY_TOKEN_HEADER]: "b".repeat(64) },
        token,
      ).ok,
    ).toBe(false);
  });
});

function rawHttpRequest(
  port: number,
  requestText: string,
): Promise<string> {
  return new Promise((resolve, reject) => {
    const sock = createConnection({ host: "127.0.0.1", port }, () => {
      sock.write(requestText);
    });
    let data = "";
    sock.setEncoding("utf8");
    sock.on("data", (chunk) => {
      data += chunk;
    });
    sock.on("end", () => resolve(data));
    sock.on("error", reject);
  });
}

describe("startWebGateway integration", () => {
  it("injects Bearer token server-side on /rpc WS proxy, enforces Host/Origin, and serves /api/changes + static SPA", async () => {
    const tempDir = await mkdtemp(path.join(tmpdir(), "mare-gateway-test-"));
    cleanups.push(() => rm(tempDir, { recursive: true, force: true }));

    const staticDir = path.join(tempDir, "dist");
    const workspaceDir = path.join(tempDir, "workspace");
    const listedSessionDir = path.join(tempDir, "listed-session-ws");
    const workspaceGetDir = path.join(tempDir, "workspace-get-root");
    const rejectedSessionDir = path.join(tempDir, "rejected-session-ws");
    const outsideSecretFile = path.join(tempDir, "outside-secret.txt");
    const tokenFile = path.join(tempDir, "host-token");
    await import("node:fs/promises").then(async (fs) => {
      await fs.mkdir(staticDir, { recursive: true });
      await fs.mkdir(workspaceDir, { recursive: true });
      await fs.mkdir(listedSessionDir, { recursive: true });
      await fs.mkdir(workspaceGetDir, { recursive: true });
      await fs.mkdir(rejectedSessionDir, { recursive: true });
    });
    await writeFile(
      path.join(staticDir, "index.html"),
      "<!doctype html><html><body>mare-gui-spa</body></html>",
      "utf8",
    );
    await writeFile(outsideSecretFile, "do-not-serve", "utf8");
    await symlink(outsideSecretFile, path.join(staticDir, "escape.txt"));
    const SECRET_TOKEN = "super-secret-mare-token-999";
    await writeFile(tokenFile, `${SECRET_TOKEN}\n`, "utf8");

    // Mock local mare upstream WS server asserting Authorization: Bearer <token>
    let observedAuthHeader: string | undefined;
    const upstreamWss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await new Promise<void>((resolve) =>
      upstreamWss.once("listening", () => resolve()),
    );
    cleanups.push(
      () => new Promise<void>((resolve) => upstreamWss.close(() => resolve())),
    );
    const upstreamPort = (upstreamWss.address() as AddressInfo).port;

    upstreamWss.on("connection", (ws, req) => {
      observedAuthHeader = req.headers.authorization;
      ws.on("message", (msg) => {
        const parsed = JSON.parse(msg.toString("utf8")) as {
          id?: number;
          method?: string;
        };
        if (parsed.method === "session.list") {
          ws.send(
            JSON.stringify({
              jsonrpc: "2.0",
              id: parsed.id ?? 1,
              result: {
                data: [{ session_id: "s-1", cwd: listedSessionDir }],
              },
            }),
          );
          return;
        }
        if (parsed.method === "workspace.get") {
          ws.send(
            JSON.stringify({
              jsonrpc: "2.0",
              id: parsed.id ?? 1,
              result: {
                root: workspaceGetDir,
                dirs: [],
              },
            }),
          );
          return;
        }
        if (parsed.method === "session.create") {
          ws.send(
            JSON.stringify({
              jsonrpc: "2.0",
              id: parsed.id ?? 1,
              error: { code: -32602, message: "denied cwd" },
            }),
          );
          return;
        }
        ws.send(
          JSON.stringify({
            jsonrpc: "2.0",
            id: parsed.id ?? 1,
            result: { echoedMethod: parsed.method },
          }),
        );
      });
    });

    const gateway: WebGatewayHandle = await startWebGateway({
      host: "127.0.0.1",
      port: 0,
      staticDir,
      mareWsUrl: `ws://127.0.0.1:${upstreamPort}/rpc`,
      tokenFilePath: tokenFile,
      allowedRoots: [workspaceDir],
      log: () => {},
    });
    cleanups.push(() => gateway.close());

    // 1. Static SPA + SPA fallback works for same-origin loopback; symlink escape is blocked with 403
    const spaRes = await fetch(`${gateway.url}/sessions/42`);
    expect(spaRes.status).toBe(200);
    const spaHtml = await spaRes.text();
    expect(spaHtml).toContain("mare-gui-spa");
    expect(spaHtml).not.toContain(SECRET_TOKEN);

    const symlinkRes = await fetch(`${gateway.url}/escape.txt`);
    expect(symlinkRes.status).toBe(403);

    // 2. Reject bad Host / cross-origin / Origin: null / Sec-Fetch-Site: cross-site on HTTP
    const badHost = await rawHttpRequest(
      gateway.port,
      `GET /api/changes?workspaceRoot=${encodeURIComponent(workspaceDir)} HTTP/1.1\r\nHost: evil.example:${gateway.port}\r\nConnection: close\r\n\r\n`,
    );
    expect(badHost.startsWith("HTTP/1.1 403")).toBe(true);

    const badOrigin = await rawHttpRequest(
      gateway.port,
      `GET /api/changes?workspaceRoot=${encodeURIComponent(workspaceDir)} HTTP/1.1\r\nHost: 127.0.0.1:${gateway.port}\r\nOrigin: http://evil.example\r\nConnection: close\r\n\r\n`,
    );
    expect(badOrigin.startsWith("HTTP/1.1 403")).toBe(true);

    const nullOrigin = await rawHttpRequest(
      gateway.port,
      `GET /api/changes?workspaceRoot=${encodeURIComponent(workspaceDir)} HTTP/1.1\r\nHost: 127.0.0.1:${gateway.port}\r\nOrigin: null\r\nConnection: close\r\n\r\n`,
    );
    expect(nullOrigin.startsWith("HTTP/1.1 403")).toBe(true);

    const crossSite = await rawHttpRequest(
      gateway.port,
      `GET /api/changes?workspaceRoot=${encodeURIComponent(workspaceDir)} HTTP/1.1\r\nHost: 127.0.0.1:${gateway.port}\r\nSec-Fetch-Site: cross-site\r\nConnection: close\r\n\r\n`,
    );
    expect(crossSite.startsWith("HTTP/1.1 403")).toBe(true);

    // 3. Reject cross-origin WS upgrade on /rpc with 403
    const badWsUpgrade = await rawHttpRequest(
      gateway.port,
      [
        "GET /rpc HTTP/1.1",
        `Host: 127.0.0.1:${gateway.port}`,
        "Origin: http://evil.example",
        "Upgrade: websocket",
        "Connection: Upgrade",
        "Sec-WebSocket-Version: 13",
        "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==",
        "",
        "",
      ].join("\r\n"),
    );
    expect(badWsUpgrade.startsWith("HTTP/1.1 403")).toBe(true);

    // 4. Same-origin /rpc WS upgrade injects Bearer token server-side and relays JSON-RPC
    const clientWs = new WebSocket(`ws://127.0.0.1:${gateway.port}/rpc`, {
      headers: {
        Origin: `http://127.0.0.1:${gateway.port}`,
        "Sec-Fetch-Site": "same-origin",
      },
    });
    const reply = await new Promise<string>((resolve, reject) => {
      clientWs.once("open", () => {
        clientWs.send(
          JSON.stringify({ jsonrpc: "2.0", id: 7, method: "initialize" }),
        );
      });
      clientWs.once("message", (data) => resolve(data.toString("utf8")));
      clientWs.once("error", reject);
    });
    expect(observedAuthHeader).toBe(`Bearer ${SECRET_TOKEN}`);
    expect(JSON.parse(reply)).toEqual({
      jsonrpc: "2.0",
      id: 7,
      result: { echoedMethod: "initialize" },
    });
    expect(reply).not.toContain(SECRET_TOKEN);

    // RPC session.list { data: [{ cwd }] } and workspace.get { root } auto-authorize workspaces for /api/changes
    const sendRpc = (id: number, method: string, params?: Record<string, unknown>) =>
      new Promise<void>((resolve, reject) => {
        clientWs.once("message", () => resolve());
        clientWs.once("error", reject);
        clientWs.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
      });
    await sendRpc(8, "session.list");
    await sendRpc(9, "workspace.get");
    // Outbound session.create with unverified cwd that fails with JSON-RPC error MUST NOT authorize!
    await sendRpc(10, "session.create", { cwd: rejectedSessionDir });

    const listedChangesRes = await fetch(
      `${gateway.url}/api/changes?workspaceRoot=${encodeURIComponent(listedSessionDir)}`,
    );
    expect(listedChangesRes.status).toBe(200);
    const rootChangesRes = await fetch(
      `${gateway.url}/api/changes?workspaceRoot=${encodeURIComponent(workspaceGetDir)}`,
    );
    expect(rootChangesRes.status).toBe(200);
    const rejectedChangesRes = await fetch(
      `${gateway.url}/api/changes?workspaceRoot=${encodeURIComponent(rejectedSessionDir)}`,
    );
    expect(rejectedChangesRes.status).toBe(403);

    // /api/changes/patch preserves leading/trailing whitespace in filePath (does not `.trim()`)
    const spacedPath = " leading-trailing .txt ";
    const patchRes = await fetch(
      `${gateway.url}/api/changes/patch?workspaceRoot=${encodeURIComponent(workspaceDir)}&filePath=${encodeURIComponent(spacedPath)}`,
    );
    expect(patchRes.status).toBe(200);
    const patchJson = (await patchRes.json()) as { filePath: string };
    expect(patchJson.filePath).toBe(spacedPath);

    // Binary frame must close with 1003
    const closeCode = await new Promise<number>((resolve) => {
      clientWs.once("close", (code) => resolve(code));
      clientWs.send(Buffer.from([1, 2, 3]));
    });
    expect(closeCode).toBe(1003);

    // 5. /api/changes returns 200 for authorized workspace and 403 for unauthorized workspace
    const changesRes = await fetch(
      `${gateway.url}/api/changes?workspaceRoot=${encodeURIComponent(workspaceDir)}`,
    );
    expect(changesRes.status).toBe(200);
    const changesJson = (await changesRes.json()) as {
      workspaceRoot: string;
      notGitRepo: boolean;
    };
    expect(changesJson.workspaceRoot).toBe(path.resolve(workspaceDir));

    const unauthorizedChanges = await fetch(
      `${gateway.url}/api/changes?workspaceRoot=${encodeURIComponent("/etc")}`,
    );
    expect(unauthorizedChanges.status).toBe(403);
  });

  it("separates single-frame ceiling from queued backpressure cap", () => {
    // Single 20 MiB frame on an idle socket (bufferedAmount === 0) MUST be allowed (> 16 MiB backpressure cap, <= 32 MiB frame ceiling).
    expect(checkWsRelayLimits(0, 20 * 1024 * 1024)).toBe("ok");
    expect(checkWsRelayLimits(0, MAX_WS_SINGLE_FRAME_BYTES)).toBe("ok");

    // Single frame exceeding 32 MiB ceiling is rejected as frame_too_large.
    expect(checkWsRelayLimits(0, MAX_WS_SINGLE_FRAME_BYTES + 1)).toBe(
      "frame_too_large",
    );

    // Congested socket (bufferedAmount > 0 and pushing past 16 MiB, or already > 16 MiB) triggers backpressure.
    expect(checkWsRelayLimits(MAX_WS_BACKPRESSURE_BYTES + 1, 1024)).toBe(
      "backpressure",
    );
    expect(
      checkWsRelayLimits(12 * 1024 * 1024, 5 * 1024 * 1024),
    ).toBe("backpressure");

    // Non-empty queue within 16 MiB stays ok.
    expect(checkWsRelayLimits(4 * 1024 * 1024, 4 * 1024 * 1024)).toBe("ok");

    // PTY payload and backpressure limits are configured explicitly (5 MiB / 8 MiB).
    expect(MAX_PTY_WS_PAYLOAD_BYTES).toBe(5 * 1024 * 1024);
    expect(MAX_PTY_WS_BACKPRESSURE_BYTES).toBe(8 * 1024 * 1024);
    expect(
      checkWsRelayLimits(0, MAX_PTY_WS_PAYLOAD_BYTES + 1, {
        maxSingleFrameBytes: MAX_PTY_WS_PAYLOAD_BYTES,
        maxBackpressureBytes: MAX_PTY_WS_BACKPRESSURE_BYTES,
      }),
    ).toBe("frame_too_large");
    expect(
      checkWsRelayLimits(MAX_PTY_WS_BACKPRESSURE_BYTES + 1, 128, {
        maxSingleFrameBytes: MAX_PTY_WS_PAYLOAD_BYTES,
        maxBackpressureBytes: MAX_PTY_WS_BACKPRESSURE_BYTES,
      }),
    ).toBe("backpressure");
  });

  it("cleans up upstream WS immediately when wss.handleUpgrade rejects malformed client WS upgrade", async () => {
    const tempDir = await mkdtemp(path.join(tmpdir(), "mare-gw-upgrade-fail-"));
    cleanups.push(() => rm(tempDir, { recursive: true, force: true }));
    const tokenFile = path.join(tempDir, "host-token");
    await writeFile(tokenFile, "upgrade-test-token\n", "utf8");

    let upstreamOpened = false;
    let resolveUpstreamClosed!: () => void;
    const upstreamClosedPromise = new Promise<void>((resolve) => {
      resolveUpstreamClosed = resolve;
    });

    const upstreamWss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await new Promise<void>((resolve) =>
      upstreamWss.once("listening", () => resolve()),
    );
    cleanups.push(
      () => new Promise<void>((resolve) => upstreamWss.close(() => resolve())),
    );
    const upstreamPort = (upstreamWss.address() as AddressInfo).port;

    upstreamWss.on("connection", (ws) => {
      upstreamOpened = true;
      ws.once("close", () => resolveUpstreamClosed());
    });

    const gateway = await startWebGateway({
      host: "127.0.0.1",
      port: 0,
      mareWsUrl: `ws://127.0.0.1:${upstreamPort}/rpc`,
      tokenFilePath: tokenFile,
      log: () => {},
    });
    cleanups.push(() => gateway.close());

    // Valid Host/Origin, but invalid Sec-WebSocket-Version (12) causes wss.handleUpgrade
    // to reject with HTTP 400 after upstream has already opened — upstream must be closed cleanly!
    const badVersionRes = await rawHttpRequest(
      gateway.port,
      [
        "GET /rpc HTTP/1.1",
        `Host: 127.0.0.1:${gateway.port}`,
        `Origin: http://127.0.0.1:${gateway.port}`,
        "Upgrade: websocket",
        "Connection: Upgrade",
        "Sec-WebSocket-Version: 12",
        "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==",
        "",
        "",
      ].join("\r\n"),
    );
    expect(badVersionRes.startsWith("HTTP/1.1 400")).toBe(true);
    expect(upstreamOpened).toBe(true);

    // Upstream WS MUST close promptly rather than leaking as an orphan!
    await Promise.race([
      upstreamClosedPromise,
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error("Upstream WS leaked after handleUpgrade failure")), 2000),
      ),
    ]);
  });

  it("serves runtime /user-assets/* with strict allowlist/containment and exposes /api/user-styles endpoints", async () => {
    const tempDir = await mkdtemp(path.join(tmpdir(), "mare-gw-user-styles-"));
    cleanups.push(() => rm(tempDir, { recursive: true, force: true }));

    const staticDir = path.join(tempDir, "dist");
    const guiDir = path.join(tempDir, "gui-config");
    const outsideFont = path.join(tempDir, "outside.woff2");
    const tokenFile = path.join(tempDir, "host-token");
    await import("node:fs/promises").then((fs) => fs.mkdir(staticDir, { recursive: true }));
    await writeFile(path.join(staticDir, "index.html"), "<html>ok</html>", "utf8");
    await writeFile(outsideFont, "outside-font", "utf8");
    await writeFile(tokenFile, "user-styles-token\n", "utf8");

    const gateway = await startWebGateway({
      host: "127.0.0.1",
      port: 0,
      staticDir,
      mareWsUrl: "ws://127.0.0.1:1/rpc",
      tokenFilePath: tokenFile,
      userStyleEnv: {
        MARE_GUI_CONFIG_DIR: guiDir,
        MARE_GUI_NO_OS_OPEN: "1",
      },
      log: () => {},
    });
    cleanups.push(() => gateway.close());

    // 1. Absent custom.css returns 200 empty CSS with Cache-Control: no-store (zero 404 console noise)
    const absentCss = await fetch(`${gateway.url}/user-assets/custom.css`);
    expect(absentCss.status).toBe(200);
    expect(absentCss.headers.get("content-type")).toBe("text/css; charset=utf-8");
    expect(absentCss.headers.get("cache-control")).toBe("no-store");
    expect(await absentCss.text()).toContain("no custom.css");

    // 2. GET /api/user-styles/status reports absent config before creation
    const statusBefore = await fetch(`${gateway.url}/api/user-styles/status`, {
      headers: { Origin: gateway.url, "Sec-Fetch-Site": "same-origin" },
    });
    expect(statusBefore.status).toBe(200);
    expect(await statusBefore.json()).toEqual({
      configDir: guiDir,
      customCssPath: path.join(guiDir, "custom.css"),
      fontsDir: path.join(guiDir, "fonts"),
      hasCustomCss: false,
      fontFiles: [],
    });

    // 3. Cross-origin POST /api/user-styles/open-folder is rejected with 403
    const crossOriginOpen = await fetch(
      `${gateway.url}/api/user-styles/open-folder`,
      {
        method: "POST",
        headers: { Origin: "http://evil.example" },
      },
    );
    expect(crossOriginOpen.status).toBe(403);

    // 4. Same-origin POST /api/user-styles/open-folder initializes starter custom.css & fonts/
    const openRes = await fetch(`${gateway.url}/api/user-styles/open-folder`, {
      method: "POST",
      headers: { Origin: gateway.url, "Sec-Fetch-Site": "same-origin" },
    });
    expect(openRes.status).toBe(200);
    const openJson = (await openRes.json()) as {
      hasCustomCss: boolean;
      fontFiles: string[];
    };
    expect(openJson.hasCustomCss).toBe(true);
    expect(openJson.fontFiles).toEqual([]);

    // 5. Write real custom.css + .woff2 font + disallowed .txt + escaping symlink
    const customCssBody = `:root { --cds-font-sans: "Runtime Sans", sans-serif; }\n`;
    const fontBytes = Buffer.from("wOF2-mock-font-payload");
    await writeFile(path.join(guiDir, "custom.css"), customCssBody, "utf8");
    await writeFile(path.join(guiDir, "fonts", "RuntimeSans.woff2"), fontBytes);
    await writeFile(path.join(guiDir, "notes.txt"), "disallowed", "utf8");
    await symlink(outsideFont, path.join(guiDir, "fonts", "escape.woff2"));

    const presentCss = await fetch(`${gateway.url}/user-assets/custom.css`);
    expect(presentCss.status).toBe(200);
    expect(presentCss.headers.get("content-type")).toBe("text/css; charset=utf-8");
    expect(presentCss.headers.get("cache-control")).toBe("no-store");
    expect(await presentCss.text()).toBe(customCssBody);

    const fontRes = await fetch(
      `${gateway.url}/user-assets/fonts/RuntimeSans.woff2`,
    );
    expect(fontRes.status).toBe(200);
    expect(fontRes.headers.get("content-type")).toBe("font/woff2");
    expect(fontRes.headers.get("cache-control")).toBe("no-store");
    expect(Buffer.from(await fontRes.arrayBuffer()).equals(fontBytes)).toBe(true);

    // 6. Status now reflects custom.css + RuntimeSans.woff2 (excluding escaping symlink)
    const statusAfter = await fetch(`${gateway.url}/api/user-styles/status`, {
      headers: { Origin: gateway.url, "Sec-Fetch-Site": "same-origin" },
    });
    expect(statusAfter.status).toBe(200);
    const statusAfterJson = (await statusAfter.json()) as {
      hasCustomCss: boolean;
      fontFiles: string[];
    };
    expect(statusAfterJson.hasCustomCss).toBe(true);
    expect(statusAfterJson.fontFiles).toEqual(["RuntimeSans.woff2"]);

    // 7. Missing allowlisted font -> 404; traversal, disallowed ext, symlink escape -> 403
    const missingFont = await fetch(
      `${gateway.url}/user-assets/fonts/DoesNotExist.woff2`,
    );
    expect(missingFont.status).toBe(404);

    const disallowedExt = await fetch(`${gateway.url}/user-assets/notes.txt`);
    expect(disallowedExt.status).toBe(403);

    const symlinkEscape = await fetch(
      `${gateway.url}/user-assets/fonts/escape.woff2`,
    );
    expect(symlinkEscape.status).toBe(403);

    const encodedTraversal = await rawHttpRequest(
      gateway.port,
      [
        "GET /user-assets/%2e%2e/outside.woff2 HTTP/1.1",
        `Host: 127.0.0.1:${gateway.port}`,
        "Connection: close",
        "",
        "",
      ].join("\r\n"),
    );
    expect(encodedTraversal.startsWith("HTTP/1.1 403")).toBe(true);
  });
});

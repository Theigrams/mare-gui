import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import {
  accessSync,
  constants as fsConstants,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createConnection } from "node:net";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import WebSocket from "ws";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../..");
const GATEWAY_ENTRY = path.join(REPO_ROOT, "packages/web/dist-server/index.js");
const WEB_DIST_DIR = path.join(REPO_ROOT, "packages/web/dist");
const WEB_DIST_INDEX = path.join(WEB_DIST_DIR, "index.html");
const MARE_FAUX_PLUGIN_SRC = process.env.MARE_FAUX_PLUGIN_PATH?.trim()
  ? path.resolve(process.env.MARE_FAUX_PLUGIN_PATH.trim())
  : path.resolve(
      REPO_ROOT,
      "../mare/crates/mare-plugin/preset/plugins/provider-faux.lua",
    );

function isExecutableFile(candidate: string): boolean {
  try {
    if (!statSync(candidate).isFile()) return false;
    accessSync(candidate, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function findMareBinary(): string | null {
  const configured = process.env.MARE_BIN?.trim();
  const exeName = process.platform === "win32" ? "mare.exe" : "mare";

  if (configured) {
    if (configured.includes(path.sep) || configured.includes("/")) {
      const resolved = path.resolve(configured);
      return isExecutableFile(resolved) ? resolved : null;
    }
    for (const dir of (process.env.PATH ?? "").split(path.delimiter)) {
      if (!dir) continue;
      const candidate = path.join(dir, configured);
      if (isExecutableFile(candidate)) return candidate;
    }
    return null;
  }

  const searchDirs = [
    ...(process.env.PATH ?? "").split(path.delimiter).filter(Boolean),
    path.join(homedir(), ".local", "bin"),
  ];
  for (const dir of searchDirs) {
    const candidate = path.join(dir, exeName);
    if (isExecutableFile(candidate)) return candidate;
  }
  return null;
}

const hasPrereqs =
  existsSync(GATEWAY_ENTRY) &&
  existsSync(WEB_DIST_INDEX) &&
  existsSync(MARE_FAUX_PLUGIN_SRC) &&
  findMareBinary() !== null;
const skipE2e = !hasPrereqs && process.env.MARE_REQUIRE_E2E !== "1";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn();
  }
});

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Verifier",
      GIT_AUTHOR_EMAIL: "verifier@example.com",
      GIT_COMMITTER_NAME: "Verifier",
      GIT_COMMITTER_EMAIL: "verifier@example.com",
    },
  }).trim();
}

function initTempGitRepo(dir: string, seedFile: string, content: string): void {
  mkdirSync(dir, { recursive: true });
  git(dir, ["init", "-b", "main"]);
  git(dir, ["config", "user.name", "Verifier"]);
  git(dir, ["config", "user.email", "verifier@example.com"]);
  writeFileSync(path.join(dir, seedFile), content, "utf8");
  git(dir, ["add", seedFile]);
  git(dir, ["commit", "-m", "initial commit"]);
}

function rawHttpRequest(port: number, requestText: string): Promise<string> {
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

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return code === "EPERM";
  }
}

async function waitUntilDead(pid: number, timeoutMs = 5_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) return true;
    await new Promise((r) => setTimeout(r, 100));
  }
  return !isPidAlive(pid);
}

interface JsonRpcFrame {
  jsonrpc: "2.0";
  id?: string | number;
  method?: string;
  params?: Record<string, unknown>;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

class SimpleRpcClient {
  private nextId = 1;
  private readonly pending = new Map<
    number,
    { resolve: (v: unknown) => void; reject: (e: Error) => void }
  >();
  readonly incoming: JsonRpcFrame[] = [];
  private readonly listeners = new Set<(frame: JsonRpcFrame) => void>();

  constructor(private readonly ws: WebSocket) {
    ws.on("message", (data) => {
      const frame = JSON.parse(data.toString("utf8")) as JsonRpcFrame;
      this.incoming.push(frame);
      if (
        frame.id !== undefined &&
        ("result" in frame || "error" in frame) &&
        typeof frame.id === "number"
      ) {
        const entry = this.pending.get(frame.id);
        if (entry) {
          this.pending.delete(frame.id);
          if (frame.error) {
            entry.reject(
              new Error(`RPC error ${frame.error.code}: ${frame.error.message}`),
            );
          } else {
            entry.resolve(frame.result);
          }
        }
      }
      for (const listener of this.listeners) {
        listener(frame);
      }
    });
  }

  request<T = unknown>(
    method: string,
    params?: Record<string, unknown>,
  ): Promise<T> {
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, {
        resolve: resolve as (v: unknown) => void,
        reject,
      });
      this.ws.send(
        JSON.stringify({
          jsonrpc: "2.0",
          id,
          method,
          ...(params ? { params } : {}),
        }),
      );
    });
  }

  reply(id: string | number, result: unknown): void {
    this.ws.send(JSON.stringify({ jsonrpc: "2.0", id, result }));
  }

  waitFor(
    predicate: (frame: JsonRpcFrame) => boolean,
    timeoutMs = 15_000,
    label = "matching frame",
  ): Promise<JsonRpcFrame> {
    const existing = this.incoming.find(predicate);
    if (existing) return Promise.resolve(existing);

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.listeners.delete(onFrame);
        reject(new Error(`Timed out waiting for ${label} after ${timeoutMs}ms`));
      }, timeoutMs);
      const onFrame = (frame: JsonRpcFrame) => {
        if (predicate(frame)) {
          clearTimeout(timer);
          this.listeners.delete(onFrame);
          resolve(frame);
        }
      };
      this.listeners.add(onFrame);
    });
  }
}

async function startIsolatedGatewayProcess(
  env: NodeJS.ProcessEnv,
  cwd: string,
): Promise<{ child: ChildProcess; url: string; port: number }> {
  const child = spawn(process.execPath, [GATEWAY_ENTRY], {
    cwd,
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });

  let stdout = "";
  let stderr = "";
  const url = await new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(
        new Error(
          `Timed out waiting for gateway listening banner.\nstdout: ${stdout}\nstderr: ${stderr}`,
        ),
      );
    }, 15_000);

    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      stdout += chunk;
      const match = /Web gateway listening on (http:\/\/127\.0\.0\.1:\d+)/.exec(
        stdout,
      );
      if (match) {
        clearTimeout(timer);
        resolve(match[1]!);
      }
    });

    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string) => {
      stderr += chunk;
    });

    child.once("exit", (code, signal) => {
      clearTimeout(timer);
      reject(
        new Error(
          `Gateway exited early (code=${code}, signal=${signal}).\nstdout: ${stdout}\nstderr: ${stderr}`,
        ),
      );
    });
  });

  const port = Number(new URL(url).port);
  return { child, url, port };
}

async function stopProcess(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise<void>((resolve) => {
    child.once("exit", () => resolve());
  });
  child.kill("SIGTERM");
  await Promise.race([
    exited,
    new Promise<void>((resolve) => setTimeout(resolve, 6_000)),
  ]);
  if (child.exitCode === null && child.signalCode === null) {
    child.kill("SIGKILL");
    await exited;
  }
}

describe.skipIf(skipE2e)("Real mare + provider-faux Web Gateway E2E", () => {
  it(
    "drives full RPC lifecycle, multi-workspace sessions, approval, queue/steer + cancel(clear_queue:false), security 403s, git changes API, and zero orphan mare processes",
    async () => {
      expect(existsSync(GATEWAY_ENTRY)).toBe(true);
      expect(existsSync(WEB_DIST_INDEX)).toBe(true);
      expect(existsSync(MARE_FAUX_PLUGIN_SRC)).toBe(true);
      expect(findMareBinary()).toBeTruthy();

      // Isolated temp HOME / XDG_* and 2 temp Git repos (never touches real ~/.config/mare)
      const rootTmp = realpathSync(
        mkdtempSync(path.join(tmpdir(), "mare-gui-e2e-")),
      );
      cleanups.push(() => rmSync(rootTmp, { recursive: true, force: true }));

      const fakeHome = path.join(rootTmp, "home");
      const xdgConfig = path.join(rootTmp, "xdg-config");
      const xdgState = path.join(rootTmp, "xdg-state");
      const xdgCache = path.join(rootTmp, "xdg-cache");
      const marePluginsDir = path.join(xdgConfig, "mare", "plugins");
      mkdirSync(fakeHome, { recursive: true });
      mkdirSync(marePluginsDir, { recursive: true });
      mkdirSync(xdgState, { recursive: true });
      mkdirSync(xdgCache, { recursive: true });

      copyFileSync(
        MARE_FAUX_PLUGIN_SRC,
        path.join(marePluginsDir, "provider-faux.lua"),
      );
      writeFileSync(
        path.join(xdgConfig, "mare", "init.lua"),
        [
          'mare.setup { model = "faux/echo", update_check = false }',
          'mare.plugin("onboarding", { plugins = false })',
          'mare.plugin("llm", { models_dev = false })',
          "",
        ].join("\n"),
        "utf8",
      );

      const repoA = path.join(rootTmp, "repo-alpha");
      const repoB = path.join(rootTmp, "repo-beta");
      initTempGitRepo(repoA, "README.md", "# Repo Alpha\nline one\nline two\n");
      initTempGitRepo(repoB, "app.ts", "export const beta = 1;\n");

      // Prepare staged, unstaged, and untracked changes in repoA
      writeFileSync(
        path.join(repoA, "staged.txt"),
        "staged line 1\nstaged line 2\n",
        "utf8",
      );
      git(repoA, ["add", "staged.txt"]);
      writeFileSync(
        path.join(repoA, "README.md"),
        "# Repo Alpha\nline one modified\nline two\nadded unstaged line\n",
        "utf8",
      );
      writeFileSync(
        path.join(repoA, "untracked.txt"),
        "brand new untracked file\n",
        "utf8",
      );

      // Scripted turns for provider-faux:
      // Turn 1: reasoning + Chinese/emoji text + bash tool call requiring approval
      // Turn 2: reasoning + final Chinese/emoji text after approval completes
      // Turn 3: slow streaming turn (for queue/steer + agent.cancel({ clear_queue: false }))
      const fauxScript = [
        {
          reasoning: "Planning workspace check via bash with explicit approval.",
          text: "正在检查工作区 — Checking workspace 🔍",
          tool_calls: [
            {
              name: "bash",
              arguments: {
                command: "echo e2e-faux-ok > probe.txt && cat probe.txt",
                justification: "Write probe marker in temp repo",
                sandbox_permissions: "all",
              },
            },
          ],
        },
        {
          reasoning: "Approved bash command succeeded.",
          text: "完成验证！Output `e2e-faux-ok` 已确认 🚀",
        },
        {
          reasoning: "Starting a slow streaming turn so queue/steer and cancel can be tested cleanly.",
          text: "Slow streaming payload ".repeat(14),
          delay_ms: 80,
        },
      ];
      const scriptPath = path.join(rootTmp, "faux-script.json");
      writeFileSync(scriptPath, JSON.stringify(fauxScript), "utf8");

      const gatewayEnv: NodeJS.ProcessEnv = {
        ...process.env,
        HOME: fakeHome,
        XDG_CONFIG_HOME: xdgConfig,
        XDG_STATE_HOME: xdgState,
        XDG_CACHE_HOME: xdgCache,
        MARE_FAUX_SCRIPT: scriptPath,
        // Disable bundled auto-title plugin so provider-faux's deterministic FIFO turn queue is never perturbed.
        MARE_GUI_BUNDLED_PLUGINS: "0",
        PORT: "0",
      };
      // Ensure no external MARE_URL / MARE_TOKEN leaks from host environment
      delete gatewayEnv.MARE_URL;
      delete gatewayEnv.MARE_TOKEN;
      delete gatewayEnv.MARE_ALLOWED_ROOTS;

      const { child: gatewayChild, url: gatewayUrl, port } =
        await startIsolatedGatewayProcess(gatewayEnv, repoA);
      cleanups.push(() => stopProcess(gatewayChild));

      // Verify /readyz and static index.html
      const readyzRes = await fetch(`${gatewayUrl}/readyz`);
      expect(readyzRes.status).toBe(200);
      const indexRes = await fetch(`${gatewayUrl}/`);
      expect(indexRes.status).toBe(200);
      expect(await indexRes.text()).toContain('<div id="root">');

      // Security negative tests: cross-site Origin, Sec-Fetch-Site: cross-site, and bad Host -> 403
      const badHostRes = await rawHttpRequest(
        port,
        `GET /api/changes?workspaceRoot=${encodeURIComponent(repoA)} HTTP/1.1\r\nHost: evil.example:${port}\r\nConnection: close\r\n\r\n`,
      );
      expect(badHostRes.startsWith("HTTP/1.1 403")).toBe(true);

      const badOriginRes = await rawHttpRequest(
        port,
        `GET /api/changes?workspaceRoot=${encodeURIComponent(repoA)} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nOrigin: https://attacker.example\r\nConnection: close\r\n\r\n`,
      );
      expect(badOriginRes.startsWith("HTTP/1.1 403")).toBe(true);

      const crossSiteRes = await rawHttpRequest(
        port,
        `GET /api/changes?workspaceRoot=${encodeURIComponent(repoA)} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nSec-Fetch-Site: cross-site\r\nConnection: close\r\n\r\n`,
      );
      expect(crossSiteRes.startsWith("HTTP/1.1 403")).toBe(true);

      const badWsOrigin = await rawHttpRequest(
        port,
        [
          "GET /rpc HTTP/1.1",
          `Host: 127.0.0.1:${port}`,
          "Origin: https://attacker.example",
          "Upgrade: websocket",
          "Connection: Upgrade",
          "Sec-WebSocket-Version: 13",
          "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==",
          "",
          "",
        ].join("\r\n"),
      );
      expect(badWsOrigin.startsWith("HTTP/1.1 403")).toBe(true);

      // Connect same-origin /rpc WebSocket
      const ws = new WebSocket(`ws://127.0.0.1:${port}/rpc`, {
        headers: {
          Origin: `http://127.0.0.1:${port}`,
          "Sec-Fetch-Site": "same-origin",
        },
      });
      await new Promise<void>((resolve, reject) => {
        ws.once("open", () => resolve());
        ws.once("error", reject);
      });
      cleanups.push(() => {
        if (ws.readyState === WebSocket.OPEN) ws.close();
      });

      const rpc = new SimpleRpcClient(ws);

      // 1. initialize
      const initResult = (await rpc.request("initialize", {
        protocol_version: "3.2",
        client: { name: "mare-gui-e2e", version: "0.1.0" },
        capabilities: { approvals: true, ui: true },
      })) as {
        protocol_version: string;
        server: { name: string; version: string };
      };
      expect(initResult.protocol_version).toMatch(/^3\.\d+$/);
      expect(initResult.server.name).toBe("mare");
      expect(initResult.server.version).toMatch(/^1\.\d+\.\d+/);

      // 2. session.create in 2 different Git workspaces (repoA & repoB)
      const sessionA = (await rpc.request("session.create", {
        cwd: repoA,
        subscribe: false,
        name: "e2e-alpha",
      })) as { session_id: string; cwd: string };
      const sessionB = (await rpc.request("session.create", {
        cwd: repoB,
        subscribe: false,
        name: "e2e-beta",
      })) as { session_id: string; cwd: string };

      expect(sessionA.session_id).toBeTruthy();
      expect(sessionB.session_id).toBeTruthy();
      expect(sessionA.session_id).not.toBe(sessionB.session_id);
      expect(sessionA.cwd).toBe(repoA);
      expect(sessionB.cwd).toBe(repoB);

      // 3. events.subscribe for both sessions
      const subA = (await rpc.request("events.subscribe", {
        session_id: sessionA.session_id,
      })) as { mode: string };
      const subB = (await rpc.request("events.subscribe", {
        session_id: sessionB.session_id,
      })) as { mode: string };
      expect(subA.mode).toBe("baseline");
      expect(subB.mode).toBe("baseline");

      // 4. agent.prompt -> approval.request -> reply allow -> turn/completed
      let marePid: number | null = null;

      const promptStartA = (await rpc.request("agent.prompt", {
        session_id: sessionA.session_id,
        input: "Check workspace and write probe.txt.",
      })) as { status: string; turn_id: string };
      expect(promptStartA.status).toBe("started");

      const approvalFrame = await rpc.waitFor(
        (f) =>
          f.method === "approval.request" &&
          f.params?.session_id === sessionA.session_id,
        15_000,
        "approval.request",
      );
      expect(approvalFrame.id).toBeDefined();
      expect(approvalFrame.params?.tool).toBe("bash");
      expect(String(approvalFrame.params?.command)).toContain("e2e-faux-ok");

      // Reply allow to approval.request
      rpc.reply(approvalFrame.id!, { decision: "allow" });

      const turnCompletedA = await rpc.waitFor(
        (f) =>
          f.method === "event" &&
          f.params?.type === "turn/completed" &&
          f.params?.session_id === sessionA.session_id &&
          f.params?.turn_id === promptStartA.turn_id,
        15_000,
        "turn/completed for sessionA",
      );
      const completedDataA = turnCompletedA.params?.data as {
        status: string;
        text: string;
      };
      expect(completedDataA.status).toBe("completed");
      expect(completedDataA.text).toContain("完成验证");
      expect(completedDataA.text).toContain("🚀");

      // Verify reasoning + Chinese/emoji text delta events arrived
      const reasoningDeltas = rpc.incoming.filter(
        (f) =>
          f.method === "event" &&
          f.params?.type === "item/delta" &&
          f.params?.session_id === sessionA.session_id &&
          (f.params?.data as Record<string, unknown> | undefined)?.kind ===
            "reasoning",
      );
      const textDeltas = rpc.incoming.filter(
        (f) =>
          f.method === "event" &&
          f.params?.type === "item/delta" &&
          f.params?.session_id === sessionA.session_id &&
          (f.params?.data as Record<string, unknown> | undefined)?.kind ===
            "text",
      );
      expect(reasoningDeltas.length).toBeGreaterThanOrEqual(2);
      expect(
        textDeltas
          .map((f) => String((f.params?.data as Record<string, unknown>).delta))
          .join(""),
      ).toContain("正在检查工作区");

      // Capture real child mare PID from status/changed event
      const statusFrame = rpc.incoming.find(
        (f) =>
          f.method === "event" &&
          f.params?.type === "status/changed" &&
          typeof (f.params?.data as Record<string, unknown> | undefined)?.pid ===
            "number",
      );
      expect(statusFrame).toBeDefined();
      marePid = Number(
        (statusFrame!.params!.data as Record<string, unknown>).pid,
      );
      expect(marePid).toBeGreaterThan(0);
      expect(isPidAlive(marePid)).toBe(true);

      // 5. Queue / steer + agent.cancel({ clear_queue: false }) on sessionB
      const slowPrompt = (await rpc.request("agent.prompt", {
        session_id: sessionB.session_id,
        input: "Start slow turn",
      })) as { status: string; turn_id: string };
      expect(slowPrompt.status).toBe("started");

      // Wait until first delta arrives so the turn is actively streaming
      await rpc.waitFor(
        (f) =>
          f.method === "event" &&
          f.params?.type === "item/delta" &&
          f.params?.session_id === sessionB.session_id,
        10_000,
        "first delta on slow turn",
      );

      // Queue follow-up + steer while turn is running
      const queuedFollowUp = (await rpc.request("agent.prompt", {
        session_id: sessionB.session_id,
        input: "Queued follow-up after cancel",
      })) as { status: string; input_id?: string };
      expect(queuedFollowUp.status).toBe("queued");

      const queuedSteer = (await rpc.request("agent.steer", {
        session_id: sessionB.session_id,
        input: "Queued steer guidance",
      })) as { status?: string; input_id?: string };
      expect(queuedSteer).toBeTruthy();

      const queueBeforeCancel = (await rpc.request("agent.list_queue", {
        session_id: sessionB.session_id,
      })) as {
        follow_up?: unknown[];
        steer?: unknown[];
        data?: unknown[];
      };
      const totalBefore =
        (queueBeforeCancel.follow_up?.length ?? 0) +
        (queueBeforeCancel.steer?.length ?? 0) +
        (queueBeforeCancel.data?.length ?? 0);
      expect(totalBefore).toBeGreaterThanOrEqual(2);

      // Cancel active turn with clear_queue: false
      await rpc.request("agent.cancel", {
        session_id: sessionB.session_id,
        clear_queue: false,
      });

      const cancelledTurn = await rpc.waitFor(
        (f) =>
          f.method === "event" &&
          f.params?.type === "turn/completed" &&
          f.params?.session_id === sessionB.session_id &&
          f.params?.turn_id === slowPrompt.turn_id,
        10_000,
        "turn/completed after cancel",
      );
      const cancelledData = cancelledTurn.params?.data as {
        status: string;
        termination_reason?: string;
      };
      expect(cancelledData.status).toBe("cancelled");

      // Verify queued items were NOT wiped by clear_queue: false
      // (Note: mare may immediately drain or retain queued items; check queue or follow-up turn started)
      const queueAfterCancel = (await rpc.request("agent.list_queue", {
        session_id: sessionB.session_id,
      })) as {
        follow_up?: unknown[];
        steer?: unknown[];
        data?: unknown[];
      };
      const totalAfter =
        (queueAfterCancel.follow_up?.length ?? 0) +
        (queueAfterCancel.steer?.length ?? 0) +
        (queueAfterCancel.data?.length ?? 0);
      const followUpStarted = rpc.incoming.some(
        (f) =>
          f.method === "event" &&
          f.params?.type === "turn/started" &&
          f.params?.session_id === sessionB.session_id &&
          f.params?.turn_id !== slowPrompt.turn_id,
      );
      expect(totalAfter > 0 || followUpStarted).toBe(true);

      // 6. Verify /api/changes and /api/changes/patch for repoA (staged, unstaged, untracked)
      // Note: repoA also has `probe.txt` written by the approved bash tool call!
      const changesRes = await fetch(
        `${gatewayUrl}/api/changes?workspaceRoot=${encodeURIComponent(repoA)}`,
        {
          headers: {
            Origin: gatewayUrl,
            "Sec-Fetch-Site": "same-origin",
          },
        },
      );
      expect(changesRes.status).toBe(200);
      const snapshot = (await changesRes.json()) as {
        workspaceRoot: string;
        isGitRepo: boolean;
        branch?: string;
        files: Array<{
          path: string;
          section: "staged" | "unstaged" | "untracked";
          status: string;
          additions: number;
          deletions: number;
        }>;
      };
      expect(snapshot.isGitRepo).toBe(true);
      expect(snapshot.branch).toBe("main");

      const stagedEntry = snapshot.files.find(
        (f) => f.path === "staged.txt" && f.section === "staged",
      );
      const unstagedEntry = snapshot.files.find(
        (f) => f.path === "README.md" && f.section === "unstaged",
      );
      const untrackedEntry = snapshot.files.find(
        (f) => f.path === "untracked.txt" && f.section === "untracked",
      );
      const probeEntry = snapshot.files.find(
        (f) => f.path === "probe.txt" && f.section === "untracked",
      );

      expect(stagedEntry).toBeDefined();
      expect(unstagedEntry).toBeDefined();
      expect(untrackedEntry?.status).toBe("untracked");
      expect(probeEntry?.status).toBe("untracked");

      // Check /api/changes/patch for staged, unstaged, and untracked files
      const stagedPatchRes = await fetch(
        `${gatewayUrl}/api/changes/patch?workspaceRoot=${encodeURIComponent(repoA)}&filePath=staged.txt&staged=true`,
      );
      expect(stagedPatchRes.status).toBe(200);
      const stagedPatch = (await stagedPatchRes.json()) as {
        patch: string;
        additions: number;
      };
      expect(stagedPatch.patch).toContain("+staged line 1");
      expect(stagedPatch.additions).toBeGreaterThanOrEqual(2);

      const unstagedPatchRes = await fetch(
        `${gatewayUrl}/api/changes/patch?workspaceRoot=${encodeURIComponent(repoA)}&filePath=README.md&staged=false`,
      );
      expect(unstagedPatchRes.status).toBe(200);
      const unstagedPatch = (await unstagedPatchRes.json()) as {
        patch: string;
        additions: number;
        deletions: number;
      };
      expect(unstagedPatch.patch).toContain("-line one");
      expect(unstagedPatch.patch).toContain("+line one modified");
      expect(unstagedPatch.patch).toContain("+added unstaged line");

      const untrackedPatchRes = await fetch(
        `${gatewayUrl}/api/changes/patch?workspaceRoot=${encodeURIComponent(repoA)}&filePath=untracked.txt&staged=false`,
      );
      expect(untrackedPatchRes.status).toBe(200);
      const untrackedPatch = (await untrackedPatchRes.json()) as {
        patch: string;
      };
      expect(untrackedPatch.patch).toContain("+brand new untracked file");

      // Also verify repoB was auto-authorized by session.create RPC!
      const changesBRes = await fetch(
        `${gatewayUrl}/api/changes?workspaceRoot=${encodeURIComponent(repoB)}`,
      );
      expect(changesBRes.status).toBe(200);

      // 7. Stop gateway and verify ZERO orphan mare child processes
      ws.close();
      await stopProcess(gatewayChild);
      const mareExited = await waitUntilDead(marePid, 5_000);
      expect(mareExited).toBe(true);
    },
    30_000,
  );

  it(
    "auto-installs bundled mare-gui-auto-title plugin and emits session/named after the first completed reply",
    async () => {
      expect(existsSync(GATEWAY_ENTRY)).toBe(true);
      expect(existsSync(WEB_DIST_INDEX)).toBe(true);
      expect(existsSync(MARE_FAUX_PLUGIN_SRC)).toBe(true);
      expect(findMareBinary()).toBeTruthy();

      const rootTmp = realpathSync(
        mkdtempSync(path.join(tmpdir(), "mare-gui-e2e-autotitle-")),
      );
      cleanups.push(() => rmSync(rootTmp, { recursive: true, force: true }));

      const fakeHome = path.join(rootTmp, "home");
      const xdgConfig = path.join(rootTmp, "xdg-config");
      const xdgState = path.join(rootTmp, "xdg-state");
      const xdgCache = path.join(rootTmp, "xdg-cache");
      const marePluginsDir = path.join(xdgConfig, "mare", "plugins");
      mkdirSync(fakeHome, { recursive: true });
      mkdirSync(marePluginsDir, { recursive: true });
      mkdirSync(xdgState, { recursive: true });
      mkdirSync(xdgCache, { recursive: true });

      copyFileSync(
        MARE_FAUX_PLUGIN_SRC,
        path.join(marePluginsDir, "provider-faux.lua"),
      );
      writeFileSync(
        path.join(xdgConfig, "mare", "init.lua"),
        [
          'mare.setup { model = "faux/echo", update_check = false }',
          'mare.plugin("onboarding", { plugins = false })',
          'mare.plugin("llm", { models_dev = false })',
          "",
        ].join("\n"),
        "utf8",
      );

      const repo = path.join(rootTmp, "repo-autotitle");
      initTempGitRepo(repo, "cache.ts", "export const ttlMs = 5000;\n");

      // Turn 1: normal assistant reply.
      // Turn 2: consumed by mare-gui-auto-title's background ctx.llm:complete(purpose="title") call.
      const expectedTitle = "Fix cache invalidation";
      const fauxScript = [
        {
          reasoning: "Reviewing cache invalidation behavior.",
          text: "I can help diagnose and fix the cache invalidation bug.",
        },
        {
          text: expectedTitle,
        },
      ];
      const scriptPath = path.join(rootTmp, "faux-autotitle-script.json");
      writeFileSync(scriptPath, JSON.stringify(fauxScript), "utf8");

      const gatewayEnv: NodeJS.ProcessEnv = {
        ...process.env,
        HOME: fakeHome,
        XDG_CONFIG_HOME: xdgConfig,
        XDG_STATE_HOME: xdgState,
        XDG_CACHE_HOME: xdgCache,
        MARE_FAUX_SCRIPT: scriptPath,
        MARE_GUI_BUNDLED_PLUGINS: "1",
        PORT: "0",
      };
      delete gatewayEnv.MARE_URL;
      delete gatewayEnv.MARE_TOKEN;
      delete gatewayEnv.MARE_ALLOWED_ROOTS;

      const { child: gatewayChild, port } = await startIsolatedGatewayProcess(
        gatewayEnv,
        repo,
      );
      cleanups.push(() => stopProcess(gatewayChild));

      const ws = new WebSocket(`ws://127.0.0.1:${port}/rpc`, {
        headers: {
          Origin: `http://127.0.0.1:${port}`,
          "Sec-Fetch-Site": "same-origin",
        },
      });
      await new Promise<void>((resolve, reject) => {
        ws.once("open", () => resolve());
        ws.once("error", reject);
      });
      cleanups.push(() => {
        if (ws.readyState === WebSocket.OPEN) ws.close();
      });

      const rpc = new SimpleRpcClient(ws);

      const initResult = (await rpc.request("initialize", {
        protocol_version: "3.2",
        client: { name: "mare-gui-e2e-autotitle", version: "0.1.0" },
        capabilities: { approvals: true, ui: true },
      })) as {
        protocol_version: string;
        server: { name: string; version: string };
      };
      expect(initResult.protocol_version).toMatch(/^3\.\d+$/);

      // Web Gateway starts MareHostManager lazily on first /rpc connection;
      // verify the bundled plugin was non-destructively installed into isolated XDG_CONFIG_HOME.
      const installedPluginPath = path.join(
        marePluginsDir,
        "mare-gui-auto-title.lua",
      );
      expect(existsSync(installedPluginPath)).toBe(true);
      expect(readFileSync(installedPluginPath, "utf8")).toMatch(
        /^-- mare-gui-managed-plugin:/,
      );

      // Create an UNNAMED session so auto-title triggers on the first completed turn
      const session = (await rpc.request("session.create", {
        cwd: repo,
        subscribe: false,
      })) as { session_id: string; name?: string | null };
      expect(session.session_id).toBeTruthy();
      expect(session.name ?? "").toBe("");

      await rpc.request("events.subscribe", {
        session_id: session.session_id,
      });

      const promptStart = (await rpc.request("agent.prompt", {
        session_id: session.session_id,
        input: "Help me investigate and fix stale entries in our cache invalidation logic.",
      })) as { status: string; turn_id: string };
      expect(promptStart.status).toBe("started");

      const turnCompleted = await rpc.waitFor(
        (f) =>
          f.method === "event" &&
          f.params?.type === "turn/completed" &&
          f.params?.session_id === session.session_id &&
          f.params?.turn_id === promptStart.turn_id,
        15_000,
        "turn/completed for auto-title session",
      );
      expect(
        (turnCompleted.params?.data as { status?: string } | undefined)?.status,
      ).toBe("completed");

      // Wait for mare-gui-auto-title.lua to complete ctx.llm:complete and push
      // mare-gui-auto-title/session-named (expose="both") or session/named over /rpc
      const sessionNamed = await rpc.waitFor(
        (f) => {
          if (f.method !== "event") return false;
          const evType = f.params?.type;
          if (
            evType !== "mare-gui-auto-title/session-named" &&
            evType !== "session/named"
          ) {
            return false;
          }
          const data = f.params?.data as { session_id?: string } | undefined;
          const sid = f.params?.session_id ?? data?.session_id;
          return sid === session.session_id;
        },
        15_000,
        "mare-gui-auto-title/session-named or session/named event",
      );
      const namedData = sessionNamed.params?.data as { name?: string };
      expect(namedData?.name).toBe(expectedTitle);

      // Verify persisted session metadata reflects the generated title
      const sessionInfo = (await rpc.request("session.get", {
        session_id: session.session_id,
      })) as { name?: string; session?: { name?: string } };
      const persistedName = sessionInfo.name ?? sessionInfo.session?.name;
      expect(persistedName).toBe(expectedTitle);

      // Verify zero orphan mare child process on teardown
      const statusFrame = rpc.incoming.find(
        (f) =>
          f.method === "event" &&
          f.params?.type === "status/changed" &&
          typeof (f.params?.data as Record<string, unknown> | undefined)?.pid ===
            "number",
      );
      ws.close();
      await stopProcess(gatewayChild);
      if (statusFrame) {
        const marePid = Number(
          (statusFrame.params!.data as Record<string, unknown>).pid,
        );
        expect(await waitUntilDead(marePid, 5_000)).toBe(true);
      }
    },
    30_000,
  );

  it(
    "delivers conversation/{opened,stream,settled} for /btw when events.subscribe includes wildcard filter",
    async () => {
      const rootTmp = mkdtempSync(path.join(tmpdir(), "mare-gui-e2e-btw-"));
      cleanups.push(async () => {
        rmSync(rootTmp, { recursive: true, force: true });
      });

      const fakeHome = path.join(rootTmp, "home");
      const xdgConfig = path.join(rootTmp, "xdg-config");
      const xdgState = path.join(rootTmp, "xdg-state");
      const xdgCache = path.join(rootTmp, "xdg-cache");
      const marePluginsDir = path.join(xdgConfig, "mare", "plugins");
      mkdirSync(fakeHome, { recursive: true });
      mkdirSync(marePluginsDir, { recursive: true });
      mkdirSync(xdgState, { recursive: true });
      mkdirSync(xdgCache, { recursive: true });

      copyFileSync(
        MARE_FAUX_PLUGIN_SRC,
        path.join(marePluginsDir, "provider-faux.lua"),
      );
      writeFileSync(
        path.join(xdgConfig, "mare", "init.lua"),
        [
          'mare.setup { model = "faux/echo", update_check = false }',
          'mare.plugin("onboarding", { plugins = false })',
          'mare.plugin("llm", { models_dev = false })',
          "",
        ].join("\n"),
        "utf8",
      );

      const repo = path.join(rootTmp, "repo-btw");
      initTempGitRepo(repo, "app.ts", "export const ok = true;\n");

      const fauxScript = [
        {
          reasoning: "Inspecting side question.",
          text: "Side chat answer from real mare.",
        },
      ];
      const scriptPath = path.join(rootTmp, "faux-btw-script.json");
      writeFileSync(scriptPath, JSON.stringify(fauxScript), "utf8");

      const gatewayEnv: NodeJS.ProcessEnv = {
        ...process.env,
        HOME: fakeHome,
        XDG_CONFIG_HOME: xdgConfig,
        XDG_STATE_HOME: xdgState,
        XDG_CACHE_HOME: xdgCache,
        MARE_FAUX_SCRIPT: scriptPath,
        MARE_GUI_BUNDLED_PLUGINS: "0",
        PORT: "0",
      };
      delete gatewayEnv.MARE_URL;
      delete gatewayEnv.MARE_TOKEN;
      delete gatewayEnv.MARE_ALLOWED_ROOTS;

      const { child: gatewayChild, port } = await startIsolatedGatewayProcess(
        gatewayEnv,
        repo,
      );
      cleanups.push(() => stopProcess(gatewayChild));

      const ws = new WebSocket(`ws://127.0.0.1:${port}/rpc`, {
        headers: {
          Origin: `http://127.0.0.1:${port}`,
          "Sec-Fetch-Site": "same-origin",
        },
      });
      await new Promise<void>((resolve, reject) => {
        ws.once("open", () => resolve());
        ws.once("error", reject);
      });
      cleanups.push(() => {
        if (ws.readyState === WebSocket.OPEN) ws.close();
      });

      const rpc = new SimpleRpcClient(ws);
      await rpc.request("initialize", {
        protocol_version: "3.2",
        client: { name: "mare-gui-e2e-btw", version: "0.1.0" },
        capabilities: { approvals: true, ui: true },
      });

      const session = (await rpc.request("session.create", {
        cwd: repo,
        subscribe: false,
      })) as { session_id: string };
      expect(session.session_id).toBeTruthy();

      await rpc.request("events.subscribe", {
        session_id: session.session_id,
        include: ["*"],
        exclude: [
          "request/*",
          "input/*",
          "agent/step-ready",
          "session/recorded",
          "llm/usage",
        ],
      });
      await rpc.request("ui.attach", { session_id: session.session_id });

      await rpc.request("commands.run", {
        session_id: session.session_id,
        line: "/btw hello",
        input: {
          draft_text: "/btw hello",
          delivery: "prompt",
        },
      });

      const opened = await rpc.waitFor(
        (f) =>
          f.method === "event" &&
          f.params?.type === "conversation/opened" &&
          f.params?.session_id === session.session_id,
        15_000,
        "conversation/opened for /btw",
      );
      expect((opened.params?.data as { id?: string } | undefined)?.id).toBeTruthy();

      const streamed = await rpc.waitFor(
        (f) =>
          f.method === "event" &&
          f.params?.type === "conversation/stream" &&
          f.params?.session_id === session.session_id,
        15_000,
        "conversation/stream for /btw",
      );
      expect(streamed.params?.data).toBeTruthy();

      const settled = await rpc.waitFor(
        (f) =>
          f.method === "event" &&
          f.params?.type === "conversation/settled" &&
          f.params?.session_id === session.session_id,
        15_000,
        "conversation/settled for /btw",
      );
      const settledData = settled.params?.data as { text?: string; prompt?: string };
      expect(settledData?.text).toContain("Side chat answer from real mare.");

      ws.close();
      await stopProcess(gatewayChild);
    },
    30_000,
  );
});

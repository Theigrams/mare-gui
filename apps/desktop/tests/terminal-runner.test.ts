import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import type {
  TerminalChunkEvent,
  TerminalExitEvent,
} from "@mare-gui/contracts";
import { afterEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { WorkspacePtyManager } from "../src/terminal-pty.js";
import { WorkspaceTerminalRunner } from "../src/terminal-runner.js";
import {
  startWebGateway,
  type WebGatewayHandle,
} from "../../../packages/web/server/index.js";

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn();
  }
});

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

describe("WorkspaceTerminalRunner", () => {
  it("runs commands in cwd, streams stdout & stderr, and reports exit code", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "mare-term-runner-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const realDir = await realpath(dir);

    const runner = new WorkspaceTerminalRunner();
    cleanups.push(() => runner.disposeAll());

    const chunks: TerminalChunkEvent[] = [];
    let exitEvent: TerminalExitEvent | null = null;
    const done = new Promise<void>((resolve) => {
      void runner
        .runCommand(realDir, "pwd && echo hello-out && echo hello-err >&2", {
          onChunk: (ev) => chunks.push(ev),
          onExit: (ev) => {
            exitEvent = ev;
            resolve();
          },
        });
    });

    await done;
    const stdout = chunks
      .filter((c) => c.stream === "stdout")
      .map((c) => c.data)
      .join("");
    const stderr = chunks
      .filter((c) => c.stream === "stderr")
      .map((c) => c.data)
      .join("");

    expect(stdout).toContain(realDir);
    expect(stdout).toContain("hello-out");
    expect(stderr).toContain("hello-err");
    expect(exitEvent).not.toBeNull();
    expect(exitEvent!.exitCode).toBe(0);
    expect(runner.getActiveCount()).toBe(0);
  });

  it("rejects non-existent or non-directory cwd and enforces concurrency cap", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "mare-term-limits-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const filePath = path.join(dir, "not-a-dir.txt");
    await writeFile(filePath, "hi", "utf8");

    const runner = new WorkspaceTerminalRunner({ maxConcurrentRuns: 1 });
    cleanups.push(() => runner.disposeAll());

    await expect(
      runner.runCommand(path.join(dir, "missing"), "echo hi", {
        onChunk: () => {},
        onExit: () => {},
      }),
    ).rejects.toThrow(/does not exist/);

    await expect(
      runner.runCommand(filePath, "echo hi", {
        onChunk: () => {},
        onExit: () => {},
      }),
    ).rejects.toThrow(/not a directory/);

    const { runId } = await runner.runCommand(dir, "sleep 30", {
      onChunk: () => {},
      onExit: () => {},
    });
    await expect(
      runner.runCommand(dir, "echo second", {
        onChunk: () => {},
        onExit: () => {},
      }),
    ).rejects.toThrow(/Too many concurrent/);

    await runner.killCommand(runId);
    expect(runner.getActiveCount()).toBe(0);
  });

  it("truncates runaway output and terminates the process cleanly", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "mare-term-trunc-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));

    const runner = new WorkspaceTerminalRunner({
      maxOutputBytes: 512,
      killGraceMs: 500,
    });
    cleanups.push(() => runner.disposeAll());

    const chunks: TerminalChunkEvent[] = [];
    let exited = false;
    await new Promise<void>((resolve) => {
      void runner.runCommand(
        dir,
        `${JSON.stringify(process.execPath)} -e "process.stdout.write('x'.repeat(20000)); setInterval(() => {}, 1000);"`,
        {
          onChunk: (ev) => chunks.push(ev),
          onExit: () => {
            exited = true;
            resolve();
          },
        },
      );
    });

    expect(exited).toBe(true);
    expect(
      chunks.some((c) => c.stream === "system" && c.data.includes("truncated")),
    ).toBe(true);
    expect(runner.getActiveCount()).toBe(0);
  });

  it("kills long-running process groups cleanly via killCommand and disposeAll", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "mare-term-kill-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));

    const runner = new WorkspaceTerminalRunner({ killGraceMs: 500 });
    cleanups.push(() => runner.disposeAll());

    let childPid: number | null = null;
    let exited = false;
    const pidReady = new Promise<void>((resolve) => {
      void runner.runCommand(
        dir,
        `${JSON.stringify(process.execPath)} -e "console.log('PID:' + process.pid); setInterval(() => {}, 10000);"`,
        {
          onChunk: (ev) => {
            const match = /PID:(\d+)/.exec(ev.data);
            if (match) {
              childPid = Number(match[1]);
              resolve();
            }
          },
          onExit: () => {
            exited = true;
          },
        },
      );
    });

    await pidReady;
    expect(childPid).toBeGreaterThan(0);

    await runner.disposeAll();
    expect(exited).toBe(true);
    expect(runner.getActiveCount()).toBe(0);

    // Verify child subprocess is truly gone (no orphan).
    let alive = true;
    try {
      process.kill(childPid!, 0);
    } catch {
      alive = false;
    }
    expect(alive).toBe(false);
  });
});

describe("Web Gateway /api/terminal endpoints", () => {
  it("rejects cross-origin, bad Host, and unauthorized cwd, and streams NDJSON for valid same-origin requests", async () => {
    const tempDir = await mkdtemp(path.join(tmpdir(), "mare-gw-term-"));
    cleanups.push(() => rm(tempDir, { recursive: true, force: true }));
    const workspaceDir = path.join(tempDir, "workspace");
    await mkdir(workspaceDir, { recursive: true });
    const realWorkspace = await realpath(workspaceDir);

    const gateway: WebGatewayHandle = await startWebGateway({
      host: "127.0.0.1",
      port: 0,
      mareWsUrl: "ws://127.0.0.1:1/rpc",
      mareToken: "unused-for-terminal-test",
      allowedRoots: [workspaceDir],
      log: () => {},
    });
    cleanups.push(() => gateway.close());

    const body = JSON.stringify({ cwd: workspaceDir, command: "echo ok" });

    // 1. Cross-origin Origin rejected 403
    const badOrigin = await rawHttpRequest(
      gateway.port,
      [
        "POST /api/terminal/run HTTP/1.1",
        `Host: 127.0.0.1:${gateway.port}`,
        "Origin: http://evil.example",
        "Content-Type: application/json",
        `Content-Length: ${Buffer.byteLength(body)}`,
        "Connection: close",
        "",
        body,
      ].join("\r\n"),
    );
    expect(badOrigin.startsWith("HTTP/1.1 403")).toBe(true);

    // 2. Bad Host rejected 403
    const badHost = await rawHttpRequest(
      gateway.port,
      [
        "POST /api/terminal/run HTTP/1.1",
        `Host: evil.example:${gateway.port}`,
        "Content-Type: application/json",
        `Content-Length: ${Buffer.byteLength(body)}`,
        "Connection: close",
        "",
        body,
      ].join("\r\n"),
    );
    expect(badHost.startsWith("HTTP/1.1 403")).toBe(true);

    // 3. Sec-Fetch-Site: cross-site rejected 403
    const crossSite = await rawHttpRequest(
      gateway.port,
      [
        "POST /api/terminal/run HTTP/1.1",
        `Host: 127.0.0.1:${gateway.port}`,
        "Sec-Fetch-Site: cross-site",
        "Content-Type: application/json",
        `Content-Length: ${Buffer.byteLength(body)}`,
        "Connection: close",
        "",
        body,
      ].join("\r\n"),
    );
    expect(crossSite.startsWith("HTTP/1.1 403")).toBe(true);

    // 4. Unauthorized cwd rejected 403
    const unauthCwdRes = await fetch(`${gateway.url}/api/terminal/run`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: gateway.url,
        "Sec-Fetch-Site": "same-origin",
      },
      body: JSON.stringify({ cwd: "/etc", command: "pwd" }),
    });
    expect(unauthCwdRes.status).toBe(403);

    // 5. Valid same-origin loopback request streams NDJSON (started, chunk, exit)
    const runRes = await fetch(`${gateway.url}/api/terminal/run`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: gateway.url,
        "Sec-Fetch-Site": "same-origin",
      },
      body: JSON.stringify({
        cwd: workspaceDir,
        command: "pwd && echo gw-stdout && echo gw-stderr >&2",
      }),
    });
    expect(runRes.status).toBe(200);
    expect(runRes.headers.get("content-type")).toContain("application/x-ndjson");

    const ndjson = await runRes.text();
    const events = ndjson
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, unknown>);

    expect(events[0].type).toBe("started");
    expect(typeof events[0].runId).toBe("string");
    const stdoutText = events
      .filter((e) => e.type === "chunk" && e.stream === "stdout")
      .map((e) => String(e.data))
      .join("");
    const stderrText = events
      .filter((e) => e.type === "chunk" && e.stream === "stderr")
      .map((e) => String(e.data))
      .join("");
    expect(stdoutText).toContain(realWorkspace);
    expect(stdoutText).toContain("gw-stdout");
    expect(stderrText).toContain("gw-stderr");

    const exitEv = events[events.length - 1];
    expect(exitEv.type).toBe("exit");
    expect(exitEv.exitCode).toBe(0);

    // 6. POST /api/terminal/kill terminates a long-running streamed command cleanly
    const longRes = await fetch(`${gateway.url}/api/terminal/run`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: gateway.url,
        "Sec-Fetch-Site": "same-origin",
      },
      body: JSON.stringify({
        cwd: workspaceDir,
        command: "echo ready && sleep 30",
      }),
    });
    expect(longRes.status).toBe(200);
    const reader = longRes.body!.getReader();
    const decoder = new TextDecoder("utf-8");
    let buf = "";
    let longRunId: string | null = null;
    let sawExit = false;

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      const lines = buf.split("\n");
      buf = lines.pop() ?? "";
      for (const line of lines) {
        if (!line.trim()) continue;
        const ev = JSON.parse(line) as Record<string, unknown>;
        if (ev.type === "started" && typeof ev.runId === "string") {
          longRunId = ev.runId;
          const killRes = await fetch(`${gateway.url}/api/terminal/kill`, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Origin: gateway.url,
              "Sec-Fetch-Site": "same-origin",
            },
            body: JSON.stringify({ runId: longRunId }),
          });
          expect(killRes.status).toBe(200);
        } else if (ev.type === "exit") {
          sawExit = true;
        }
      }
    }
    expect(longRunId).not.toBeNull();
    expect(sawExit).toBe(true);
  });
});

describe("WorkspacePtyManager & Web Gateway /api/terminal/pty", () => {
  it("runs a real interactive POSIX PTY with persistent state, resize, and zero-orphan cleanup", async () => {
    const tempDir = await mkdtemp(path.join(tmpdir(), "mare-pty-test-"));
    cleanups.push(() => rm(tempDir, { recursive: true, force: true }));
    const subDir = path.join(tempDir, "subdir");
    await mkdir(subDir, { recursive: true });
    const realSubDir = await realpath(subDir);

    const manager = new WorkspacePtyManager({ shell: "/bin/sh" });
    cleanups.push(() => manager.disposeAll());

    let output = "";
    let exited = false;
    let exitCode: number | null = null;

    const info = await manager.openPty(
      tempDir,
      { cols: 80, rows: 24 },
      {
        onData: (ev) => {
          output += ev.data;
        },
        onExit: (ev) => {
          exited = true;
          exitCode = ev.exitCode;
        },
      },
    );

    expect(info.sessionId).toBeTruthy();
    expect(manager.getActiveCount()).toBe(1);

    const waitForOutput = async (needle: string, timeoutMs = 6_000) => {
      const start = Date.now();
      while (Date.now() - start < timeoutMs) {
        if (output.includes(needle)) return;
        await new Promise((r) => setTimeout(r, 30));
      }
      throw new Error(
        `Timed out waiting for "${needle}" in PTY output:\n${output}`,
      );
    };

    // 1. Verify genuine TTY + persistent `cd` across commands
    manager.writePty(
      info.sessionId,
      "python3 -c 'import sys; print(\"ISATTY=\" + str(sys.stdin.isatty()))'\r",
    );
    await waitForOutput("ISATTY=True");

    manager.writePty(info.sessionId, "cd subdir && pwd\r");
    await waitForOutput(realSubDir);

    // 2. Verify live TIOCSWINSZ resize updates kernel terminal geometry
    manager.resizePty(info.sessionId, 111, 33);
    await new Promise((r) => setTimeout(r, 80));
    manager.writePty(info.sessionId, "stty size\r");
    await waitForOutput("33 111");

    // 3. Verify clean exit
    manager.writePty(info.sessionId, "exit 0\r");
    const exitWaitStart = Date.now();
    while (!exited && Date.now() - exitWaitStart < 4_000) {
      await new Promise((r) => setTimeout(r, 30));
    }
    expect(exited).toBe(true);
    expect(exitCode).toBe(0);
    expect(manager.getActiveCount()).toBe(0);
  });

  it("enforces Origin/cwd authorization on WebSocket /api/terminal/pty and relays interactive I/O", async () => {
    const tempDir = await mkdtemp(path.join(tmpdir(), "mare-gw-pty-"));
    cleanups.push(() => rm(tempDir, { recursive: true, force: true }));
    const workspaceDir = path.join(tempDir, "workspace");
    await mkdir(workspaceDir, { recursive: true });

    const gateway: WebGatewayHandle = await startWebGateway({
      host: "127.0.0.1",
      port: 0,
      mareWsUrl: "ws://127.0.0.1:1/rpc",
      mareToken: "unused-for-pty-test",
      allowedRoots: [workspaceDir],
      log: () => {},
    });
    cleanups.push(() => gateway.close());

    // 1. Cross-origin WS upgrade rejected 403
    const badOriginStatus = await new Promise<number>((resolve, reject) => {
      const ws = new WebSocket(
        `ws://127.0.0.1:${gateway.port}/api/terminal/pty?cwd=${encodeURIComponent(workspaceDir)}`,
        { headers: { Origin: "http://evil.example" } },
      );
      ws.once("unexpected-response", (_req, res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      });
      ws.once("open", () => {
        ws.close();
        reject(new Error("Expected 403 for cross-origin PTY upgrade"));
      });
    });
    expect(badOriginStatus).toBe(403);

    // 2. Unauthorized cwd rejected 403
    const badCwdStatus = await new Promise<number>((resolve, reject) => {
      const ws = new WebSocket(
        `ws://127.0.0.1:${gateway.port}/api/terminal/pty?cwd=${encodeURIComponent("/etc")}`,
        { headers: { Origin: gateway.url } },
      );
      ws.once("unexpected-response", (_req, res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      });
      ws.once("open", () => {
        ws.close();
        reject(new Error("Expected 403 for unauthorized cwd PTY upgrade"));
      });
    });
    expect(badCwdStatus).toBe(403);

    // 3. Valid same-origin WS upgrade opens real PTY, handles input/resize, and exits cleanly
    const result = await new Promise<{
      readyShell: string;
      output: string;
      exitCode: number | null;
    }>((resolve, reject) => {
      const ws = new WebSocket(
        `ws://127.0.0.1:${gateway.port}/api/terminal/pty?cwd=${encodeURIComponent(workspaceDir)}&cols=90&rows=28`,
        { headers: { Origin: gateway.url } },
      );
      let readyShell = "";
      let output = "";
      let sentCmd = false;
      const timer = setTimeout(() => {
        ws.terminate();
        reject(new Error(`PTY WS timed out. Output so far:\n${output}`));
      }, 8_000);

      ws.on("message", (raw) => {
        const msg = JSON.parse(String(raw)) as Record<string, unknown>;
        if (msg.type === "ready" && typeof msg.shell === "string") {
          readyShell = msg.shell;
          if (!sentCmd) {
            sentCmd = true;
            ws.send(JSON.stringify({ type: "resize", cols: 95, rows: 30 }));
            ws.send(
              JSON.stringify({
                type: "input",
                data: "echo WS_PTY_LIVE_OK && exit 0\r",
              }),
            );
          }
        } else if (msg.type === "data" && typeof msg.data === "string") {
          output += msg.data;
        } else if (msg.type === "exit") {
          clearTimeout(timer);
          ws.close();
          resolve({
            readyShell,
            output,
            exitCode:
              typeof msg.exitCode === "number" ? msg.exitCode : null,
          });
        }
      });

      ws.once("error", (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });

    expect(result.readyShell.length).toBeGreaterThan(0);
    expect(result.output).toContain("WS_PTY_LIVE_OK");
    expect(result.exitCode).toBe(0);
  }, 15_000);

  it("terminates separate-pgid background/session children cleanly on closePty with zero orphans", async () => {
    const tempDir = await mkdtemp(path.join(tmpdir(), "mare-pty-orphan-"));
    cleanups.push(() => rm(tempDir, { recursive: true, force: true }));
    const childScript = path.join(tempDir, "orphan_worker.py");
    const pidFile = path.join(tempDir, "worker.pid");

    // Child puts itself into a brand-new process group (separate from shell leader pgid)
    // and ignores SIGHUP so teardown must sweep the session and escalate to SIGTERM/SIGKILL.
    await writeFile(
      childScript,
      [
        "import os, signal, time",
        "os.setpgid(0, 0)",
        "signal.signal(signal.SIGHUP, signal.SIG_IGN)",
        `with open(${JSON.stringify(pidFile)}, "w") as f:`,
        '    f.write(f"{os.getpid()} {os.getpgrp()}\\n")',
        'print(f"SEPARATE_PGID_READY:{os.getpid()}:{os.getpgrp()}", flush=True)',
        "while True:",
        "    time.sleep(1)",
      ].join("\n"),
      "utf8",
    );

    const manager = new WorkspacePtyManager({ shell: "/bin/sh" });
    cleanups.push(() => manager.disposeAll());

    let output = "";
    const info = await manager.openPty(
      tempDir,
      { cols: 80, rows: 24 },
      {
        onData: (ev) => {
          output += ev.data;
        },
        onExit: () => {},
      },
    );

    // Spawn the separate-pgid worker in the background inside the PTY session.
    manager.writePty(
      info.sessionId,
      `python3 ${JSON.stringify(childScript)} &\r`,
    );

    let childPid = 0;
    let childPgid = 0;
    const start = Date.now();
    while (Date.now() - start < 6_000) {
      const m = /SEPARATE_PGID_READY:(\d+):(\d+)/.exec(output);
      if (m) {
        childPid = Number(m[1]);
        childPgid = Number(m[2]);
        break;
      }
      await new Promise((r) => setTimeout(r, 30));
    }
    expect(childPid).toBeGreaterThan(1);
    expect(childPgid).toBe(childPid);

    // Verify child is genuinely alive before closePty.
    expect(() => process.kill(childPid, 0)).not.toThrow();

    await manager.closePty(info.sessionId);
    expect(manager.getActiveCount()).toBe(0);

    // Confirm separate-pgid child was terminated cleanly (no leaked process).
    let alive = true;
    const checkStart = Date.now();
    while (Date.now() - checkStart < 1_000) {
      try {
        process.kill(childPid, 0);
        await new Promise((r) => setTimeout(r, 30));
      } catch {
        alive = false;
        break;
      }
    }
    if (alive) {
      try {
        process.kill(childPid, "SIGKILL");
      } catch {
        // ignore
      }
    }
    expect(alive).toBe(false);
  });

  it("delivers >300 KiB ordered payloads completely without silent truncation and rejects over-budget writes", async () => {
    const tempDir = await mkdtemp(path.join(tmpdir(), "mare-pty-large-write-"));
    cleanups.push(() => rm(tempDir, { recursive: true, force: true }));
    const receiverScript = path.join(tempDir, "recv.py");
    const resultFile = path.join(tempDir, "result.txt");

    // Build a deterministic 320 KiB (> 300 KiB and > old 256 KiB cap) ordered payload.
    const lines: string[] = [];
    for (let i = 0; i < 5120; i++) {
      lines.push(`LINE_${String(i).padStart(5, "0")}_${"abcdefghij".repeat(5)}\n`);
    }
    const payload = lines.join("");
    const payloadBuf = Buffer.from(payload, "utf8");
    expect(payloadBuf.byteLength).toBeGreaterThan(300 * 1024);
    const expectedSha = createHash("sha256").update(payloadBuf).digest("hex");

    // Put PTY slave into raw no-echo mode and read exactly payloadBuf.byteLength bytes.
    await writeFile(
      receiverScript,
      [
        "import hashlib, os, sys, termios, tty",
        `expected = ${payloadBuf.byteLength}`,
        "fd = sys.stdin.fileno()",
        "old = termios.tcgetattr(fd)",
        "try:",
        "    tty.setraw(fd)",
        '    os.write(sys.stdout.fileno(), b"RECV_READY\\r\\n")',
        "    chunks = []",
        "    got = 0",
        "    while got < expected:",
        "        part = os.read(fd, min(16384, expected - got))",
        "        if not part:",
        "            break",
        "        chunks.append(part)",
        "        got += len(part)",
        "    data = b''.join(chunks)",
        "    digest = hashlib.sha256(data).hexdigest()",
        `    with open(${JSON.stringify(resultFile)}, "w") as f:`,
        '        f.write(f"{len(data)} {digest}\\n")',
        '    os.write(sys.stdout.fileno(), f"RECV_DONE:{len(data)}:{digest}\\r\\n".encode("ascii"))',
        "finally:",
        "    termios.tcsetattr(fd, termios.TCSADRAIN, old)",
      ].join("\n"),
      "utf8",
    );

    const manager = new WorkspacePtyManager({
      shell: "/bin/sh",
      maxInputBytes: 512 * 1024,
    });
    cleanups.push(() => manager.disposeAll());

    let output = "";
    const info = await manager.openPty(
      tempDir,
      { cols: 80, rows: 24 },
      {
        onData: (ev) => {
          output += ev.data;
        },
        onExit: () => {},
      },
    );

    const waitForOutput = async (needle: string, timeoutMs = 10_000) => {
      const start = Date.now();
      while (Date.now() - start < timeoutMs) {
        if (output.includes(needle)) return;
        await new Promise((r) => setTimeout(r, 25));
      }
      throw new Error(
        `Timed out waiting for "${needle}" in PTY output:\n${output.slice(-800)}`,
      );
    };

    // Over-budget input (> 512 KiB) must throw explicitly instead of silently truncating.
    expect(() =>
      manager.writePty(info.sessionId, "x".repeat(600 * 1024)),
    ).toThrow(/exceeds maximum allowed size/);

    manager.writePty(
      info.sessionId,
      `python3 ${JSON.stringify(receiverScript)}\r`,
    );
    await waitForOutput("RECV_READY");

    // Send the full >300 KiB payload in a single writePty call (chunked & queued in order).
    manager.writePty(info.sessionId, payload);
    await waitForOutput("RECV_DONE:");

    const recorded = (await readFile(resultFile, "utf8")).trim();
    expect(recorded).toBe(`${payloadBuf.byteLength} ${expectedSha}`);

    await manager.closePty(info.sessionId);
    expect(manager.getActiveCount()).toBe(0);
  });

  it("kills setsid() SIGHUP-ignoring grandchildren even when intermediate parents exit immediately or on round-1 SIGHUP", async () => {
    const tempDir = await mkdtemp(path.join(tmpdir(), "mare-pty-setsid-gc-"));
    cleanups.push(() => rm(tempDir, { recursive: true, force: true }));
    const immediateParentScript = path.join(tempDir, "immediate_parent.py");
    const hupParentScript = path.join(tempDir, "hup_parent.py");

    // Case A: intermediate parent spawns a setsid() SIGHUP-ignoring grandchild and exits IMMEDIATELY.
    await writeFile(
      immediateParentScript,
      [
        "import os, signal, time",
        "p = os.fork()",
        "if p == 0:",
        "    os.setsid()",
        "    signal.signal(signal.SIGHUP, signal.SIG_IGN)",
        '    print(f"GC_IMMEDIATE:{os.getpid()}", flush=True)',
        "    while True:",
        "        time.sleep(1)",
        "os._exit(0)",
      ].join("\n"),
      "utf8",
    );

    // Case B: intermediate parent spawns a setsid() SIGHUP-ignoring grandchild with stdio
    // detached to /dev/null; parent stays alive until round-1 SIGHUP kills it, proving
    // persistent (pid, lstart) tracking carries the grandchild into round-2 SIGTERM/SIGKILL.
    await writeFile(
      hupParentScript,
      [
        "import os, signal, time",
        "r_fd, w_fd = os.pipe()",
        "p = os.fork()",
        "if p == 0:",
        "    os.close(r_fd)",
        "    os.setsid()",
        "    signal.signal(signal.SIGHUP, signal.SIG_IGN)",
        "    devnull = os.open('/dev/null', os.O_RDWR)",
        "    os.dup2(devnull, 0)",
        "    os.dup2(devnull, 1)",
        "    os.dup2(devnull, 2)",
        "    if devnull > 2: os.close(devnull)",
        '    os.write(w_fd, f"{os.getpid()}\\n".encode("ascii"))',
        "    os.close(w_fd)",
        "    while True:",
        "        time.sleep(1)",
        "os.close(w_fd)",
        "gc_pid = os.read(r_fd, 64).decode('ascii').strip()",
        "os.close(r_fd)",
        'print(f"GC_HUP_PARENT:{gc_pid}", flush=True)',
        "while True:",
        "    time.sleep(1)",
      ].join("\n"),
      "utf8",
    );

    const manager = new WorkspacePtyManager({ shell: "/bin/sh" });
    cleanups.push(() => manager.disposeAll());

    let output = "";
    const info = await manager.openPty(
      tempDir,
      { cols: 80, rows: 24 },
      {
        onData: (ev) => {
          output += ev.data;
        },
        onExit: () => {},
      },
    );

    manager.writePty(
      info.sessionId,
      `python3 ${JSON.stringify(immediateParentScript)} && python3 ${JSON.stringify(hupParentScript)} &\r`,
    );

    let gcImmediatePid = 0;
    let gcHupPid = 0;
    const waitStart = Date.now();
    while (Date.now() - waitStart < 6_000) {
      const m1 = /GC_IMMEDIATE:(\d+)/.exec(output);
      const m2 = /GC_HUP_PARENT:(\d+)/.exec(output);
      if (m1) gcImmediatePid = Number(m1[1]);
      if (m2) gcHupPid = Number(m2[1]);
      if (gcImmediatePid > 1 && gcHupPid > 1) break;
      await new Promise((r) => setTimeout(r, 30));
    }

    expect(gcImmediatePid).toBeGreaterThan(1);
    expect(gcHupPid).toBeGreaterThan(1);
    expect(() => process.kill(gcImmediatePid, 0)).not.toThrow();
    expect(() => process.kill(gcHupPid, 0)).not.toThrow();

    await manager.closePty(info.sessionId);
    expect(manager.getActiveCount()).toBe(0);

    const verifyDead = async (targetPid: number): Promise<boolean> => {
      const checkStart = Date.now();
      while (Date.now() - checkStart < 1_000) {
        try {
          process.kill(targetPid, 0);
          await new Promise((r) => setTimeout(r, 30));
        } catch {
          return true;
        }
      }
      try {
        process.kill(targetPid, "SIGKILL");
      } catch {
        // ignore
      }
      return false;
    };

    expect(await verifyDead(gcImmediatePid)).toBe(true);
    expect(await verifyDead(gcHupPid)).toBe(true);
  });

  it("coalesces burst resize frames and surfaces post-ready over-budget WS error frames", async () => {
    const tempDir = await mkdtemp(path.join(tmpdir(), "mare-pty-resize-err-"));
    cleanups.push(() => rm(tempDir, { recursive: true, force: true }));
    const workspaceDir = path.join(tempDir, "workspace");
    await mkdir(workspaceDir, { recursive: true });

    // 1. Burst resize coalescing in WorkspacePtyManager
    const manager = new WorkspacePtyManager({ shell: "/bin/sh" });
    cleanups.push(() => manager.disposeAll());
    let output = "";
    const info = await manager.openPty(
      workspaceDir,
      { cols: 80, rows: 24 },
      {
        onData: (ev) => {
          output += ev.data;
        },
        onExit: () => {},
      },
    );

    for (let i = 0; i < 60; i++) {
      manager.resizePty(info.sessionId, 80 + (i % 40), 24 + (i % 10));
    }
    manager.resizePty(info.sessionId, 123, 37);
    expect(manager.getPendingControlFrameCount(info.sessionId)).toBeLessThanOrEqual(
      32,
    );

    await new Promise((r) => setTimeout(r, 120));
    manager.writePty(info.sessionId, "stty size\r");
    const start = Date.now();
    while (!output.includes("37 123") && Date.now() - start < 4_000) {
      await new Promise((r) => setTimeout(r, 30));
    }
    expect(output).toContain("37 123");
    await manager.closePty(info.sessionId);

    // 2. Post-ready over-budget write over WebSocket /api/terminal/pty emits `{ type: "error" }`
    const gateway: WebGatewayHandle = await startWebGateway({
      host: "127.0.0.1",
      port: 0,
      mareWsUrl: "ws://127.0.0.1:1/rpc",
      mareToken: "unused-for-pty-error-test",
      allowedRoots: [workspaceDir],
      log: () => {},
    });
    cleanups.push(() => gateway.close());

    const postReadyError = await new Promise<string>((resolve, reject) => {
      const ws = new WebSocket(
        `ws://127.0.0.1:${gateway.port}/api/terminal/pty?cwd=${encodeURIComponent(workspaceDir)}`,
        { headers: { Origin: gateway.url } },
      );
      const timer = setTimeout(() => {
        ws.terminate();
        reject(new Error("Timed out waiting for post-ready PTY error frame"));
      }, 6_000);
      ws.on("message", (raw) => {
        const msg = JSON.parse(String(raw)) as Record<string, unknown>;
        if (msg.type === "ready") {
          // Exceed 4 MiB input budget after ready.
          ws.send(
            JSON.stringify({
              type: "input",
              data: "a".repeat(4 * 1024 * 1024 + 1024),
            }),
          );
        } else if (msg.type === "error" && typeof msg.error === "string") {
          clearTimeout(timer);
          ws.close();
          resolve(msg.error);
        }
      });
      ws.once("error", (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });

    expect(postReadyError).toMatch(/exceeds maximum allowed size/i);
  });
});

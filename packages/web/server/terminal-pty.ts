import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { stat } from "node:fs/promises";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import type {
  TerminalPtyCallbacks,
  TerminalPtyOpenOptions,
  TerminalPtySessionInfo,
} from "@mare-gui/contracts";

export interface WorkspacePtyManagerOptions {
  /** Maximum concurrent interactive PTY sessions (default: 8). */
  maxSessions?: number;
  /** Grace period after close/SIGTERM before escalating to SIGKILL (default: 1500 ms). */
  killGraceMs?: number;
  /** Maximum pending/single input byte budget per session (default: 4 MiB). */
  maxInputBytes?: number;
  /** Override shell path (primarily for deterministic testing). */
  shell?: string;
}

interface QueuedPtyFrame {
  kind: "input" | "resize";
  frame: string;
  rawBytes: number;
}

interface ActivePtySession {
  sessionId: string;
  shell: string;
  cwd: string;
  child: ChildProcess;
  detachedGroup: boolean;
  exited: boolean;
  exitPromise: Promise<void>;
  killTimer: ReturnType<typeof setTimeout> | null;
  frameQueue: QueuedPtyFrame[];
  pendingInputBytes: number;
  pendingControlFrames: number;
  waitingForDrain: boolean;
}

const DEFAULT_MAX_SESSIONS = 8;
const DEFAULT_KILL_GRACE_MS = 1_500;
const DEFAULT_COLS = 80;
const DEFAULT_ROWS = 24;
const INPUT_CHUNK_BYTES = 16 * 1024;
const DEFAULT_MAX_INPUT_BYTES = 4 * 1024 * 1024;
const MAX_PENDING_CONTROL_FRAMES = 32;

/**
 * Self-contained POSIX PTY helper run via Python 3 stdlib (`pty`, `termios`, `fcntl`, `select`).
 * Avoids native C++ addon ABI mismatches across Node/Electron versions while delivering:
 * - Genuine kernel pseudoterminal (`setsid` + `TIOCSCTTY` + `TIOCSWINSZ` + `SIGWINCH`)
 * - Bounded ordered non-blocking input write queue integrated into `select()` (zero EAGAIN drops, zero echo deadlock)
 * - Complete session/foreground/descendant teardown (`tcgetpgrp` + leader pgid + `getsid`/tty/ppid sweep)
 */
const PTY_BRIDGE_PYTHON = String.raw`
import base64, collections, errno, fcntl, json, os, pty, select, signal, struct, subprocess, sys, termios, time

shell = sys.argv[1]
cols = max(2, min(500, int(sys.argv[2])))
rows = max(1, min(200, int(sys.argv[3])))
max_pending_write = max(65536, int(sys.argv[4])) if len(sys.argv) > 4 else 4 * 1024 * 1024

stdout_buf = sys.stdout.buffer
helper_pid = os.getpid()
try:
    helper_pgid = os.getpgrp()
except OSError:
    helper_pgid = helper_pid

def emit(obj):
    line = (json.dumps(obj, separators=(",", ":")) + "\n").encode("utf-8")
    try:
        stdout_buf.write(line)
        stdout_buf.flush()
    except BrokenPipeError:
        pass

def set_winsize(fd, r, c):
    try:
        fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", r, c, 0, 0))
    except OSError:
        pass

master_fd, slave_fd = pty.openpty()
set_winsize(slave_fd, rows, cols)

slave_name = ""
slave_tty_short = ""
try:
    slave_name = os.ttyname(slave_fd)
    if slave_name.startswith("/dev/"):
        slave_tty_short = slave_name[5:]
    else:
        slave_tty_short = slave_name
except OSError:
    slave_name = ""
    slave_tty_short = ""

pid = os.fork()
if pid == 0:
    os.close(master_fd)
    try:
        os.setsid()
    except OSError:
        pass
    try:
        fcntl.ioctl(slave_fd, termios.TIOCSCTTY, 0)
    except OSError:
        pass
    os.dup2(slave_fd, 0)
    os.dup2(slave_fd, 1)
    os.dup2(slave_fd, 2)
    if slave_fd > 2:
        os.close(slave_fd)
    for sig in (signal.SIGPIPE, signal.SIGINT, signal.SIGTERM, signal.SIGHUP, signal.SIGQUIT):
        try:
            signal.signal(sig, signal.SIG_DFL)
        except OSError:
            pass
    base = os.path.basename(shell)
    argv0 = "-" + base if base in ("zsh", "bash", "sh", "fish", "ksh", "dash") else base
    try:
        os.execv(shell, [argv0])
    except OSError:
        os.execv("/bin/sh", ["-sh"])
    os._exit(127)

os.close(slave_fd)
os.set_blocking(master_fd, False)

stdin_fd = sys.stdin.fileno()
os.set_blocking(stdin_fd, False)

closing = False

def handle_term(_signum, _frame):
    global closing
    closing = True

signal.signal(signal.SIGTERM, handle_term)
signal.signal(signal.SIGHUP, handle_term)
signal.signal(signal.SIGINT, handle_term)

def get_fg_pgid():
    try:
        fg = os.tcgetpgrp(master_fd)
        if fg > 1 and fg != helper_pgid:
            return fg
    except OSError:
        pass
    return None

def is_pid_alive(target_pid):
    if target_pid <= 1 or target_pid == helper_pid:
        return False
    try:
        os.kill(target_pid, 0)
        return True
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    except OSError:
        return False

def read_ps_snapshot():
    # Returns (by_pid, children_by_ppid) where by_pid[p] = (ppid, pgid, tty, lstart)
    by_pid = {}
    children_by_ppid = {}
    try:
        proc = subprocess.run(
            ["ps", "-axo", "pid=,ppid=,pgid=,tty=,lstart="],
            capture_output=True,
            text=True,
            timeout=1.0,
            check=False,
        )
        if proc.returncode == 0 and proc.stdout:
            for line in proc.stdout.splitlines():
                parts = line.strip().split(None, 4)
                if len(parts) < 4:
                    continue
                try:
                    p = int(parts[0])
                    pp = int(parts[1])
                    pg = int(parts[2])
                except ValueError:
                    continue
                tty = parts[3].strip()
                lstart = parts[4].strip() if len(parts) > 4 else ""
                if p <= 1 or p == helper_pid:
                    continue
                by_pid[p] = (pp, pg, tty, lstart)
                children_by_ppid.setdefault(pp, []).append(p)
    except Exception:
        pass
    return by_pid, children_by_ppid

def read_slave_fd_holders():
    holders = set()
    if not slave_name:
        return holders
    try:
        proc = subprocess.run(
            ["lsof", "-n", "-P", "-t", "--", slave_name],
            capture_output=True,
            text=True,
            timeout=0.5,
            check=False,
        )
        if proc.returncode == 0 and proc.stdout:
            for line in proc.stdout.splitlines():
                s = line.strip()
                if s.isdigit():
                    p = int(s)
                    if p > 1 and p != helper_pid:
                        holders.add(p)
    except Exception:
        pass
    return holders

def discover_session_targets(known_targets, include_fd_holders=False):
    # known_targets persists {pid: lstart} across escalation rounds so a setsid()
    # descendant whose intermediate parent exited between rounds is never forgotten,
    # while lstart verification prevents signaling a reused PID.
    pgids = set()
    pids = set()
    if is_pid_alive(pid):
        pids.add(pid)
    if pid > 1 and pid != helper_pgid:
        pgids.add(pid)
    fg = get_fg_pgid()
    if fg is not None:
        pgids.add(fg)

    by_pid, children_by_ppid = read_ps_snapshot()

    # 1. Re-verify previously confirmed targets against current lstart (anti-PID-reuse).
    stale_known = []
    for kp, known_lstart in list(known_targets.items()):
        info = by_pid.get(kp)
        if info is None or (known_lstart and info[3] != known_lstart):
            stale_known.append(kp)
            continue
        pids.add(kp)
        if info[1] > 1 and info[1] != helper_pgid:
            pgids.add(info[1])
    for kp in stale_known:
        known_targets.pop(kp, None)

    # 2. Match processes in the PTY session, controlling tty, or active foreground/leader pgids.
    for p, (_pp, pg, tty, lstart) in by_pid.items():
        in_session = False
        if p == pid or pg in pgids:
            in_session = True
        elif slave_tty_short and tty == slave_tty_short:
            in_session = True
        else:
            try:
                if os.getsid(p) == pid:
                    in_session = True
            except OSError:
                pass
        if in_session:
            pids.add(p)
            known_targets[p] = lstart
            if pg > 1 and pg != helper_pgid:
                pgids.add(pg)

    # 3. On initial teardown sweep, also catch any setsid() orphan still holding slave_name open.
    if include_fd_holders:
        for hp in read_slave_fd_holders():
            info = by_pid.get(hp)
            if info is not None:
                pids.add(hp)
                known_targets[hp] = info[3]
                if info[1] > 1 and info[1] != helper_pgid:
                    pgids.add(info[1])

    # 4. Expand full descendant tree starting from shell leader and all matched/remembered targets.
    queue = collections.deque(pids)
    if pid not in pids:
        queue.append(pid)
    visited = set(pids)
    visited.add(pid)
    while queue:
        cur = queue.popleft()
        for child_p in children_by_ppid.get(cur, ()):
            if child_p not in visited and child_p > 1 and child_p != helper_pid:
                visited.add(child_p)
                pids.add(child_p)
                queue.append(child_p)
                info = by_pid.get(child_p)
                if info is not None:
                    known_targets[child_p] = info[3]
                    if info[1] > 1 and info[1] != helper_pgid:
                        pgids.add(info[1])

    alive_pids = {p for p in pids if is_pid_alive(p)}
    return pgids, alive_pids

def try_reap_leader(current_status):
    if current_status is not None:
        return current_status, True
    try:
        wpid, status = os.waitpid(pid, os.WNOHANG)
        if wpid == pid:
            return status, True
    except ChildProcessError:
        return None, True
    return None, False

def signal_targets(pgids, pids, sig):
    for g in pgids:
        if g <= 1 or g == helper_pgid:
            continue
        try:
            os.killpg(g, sig)
        except OSError:
            pass
    for p in pids:
        if p <= 1 or p == helper_pid:
            continue
        try:
            os.kill(p, sig)
        except OSError:
            pass

def terminate_session(initial_status=None, leader_reaped=False):
    status = initial_status
    reaped = leader_reaped
    known_targets = {}

    # Do NOT return solely because waitpid(pid) succeeded if foreground/session/descendant
    # processes are still alive. Escalate SIGHUP -> SIGTERM -> SIGKILL until all exit.
    for idx, (sig, wait_s) in enumerate(((signal.SIGHUP, 0.15), (signal.SIGTERM, 0.35), (signal.SIGKILL, 0.25))):
        pgids, alive_pids = discover_session_targets(
            known_targets,
            include_fd_holders=(idx == 0 and closing),
        )
        if not reaped:
            status, reaped = try_reap_leader(status)
        if reaped and not alive_pids:
            return status
        signal_targets(pgids, alive_pids, sig)
        deadline = time.monotonic() + wait_s
        while time.monotonic() < deadline:
            if not reaped:
                status, reaped = try_reap_leader(status)
            still_alive = [p for p in alive_pids if is_pid_alive(p)]
            if reaped and not still_alive:
                # Re-check once in case a dying parent spawned/left another session child.
                pgids, remaining = discover_session_targets(known_targets, include_fd_holders=False)
                if not remaining:
                    return status
                alive_pids = remaining
                signal_targets(pgids, alive_pids, sig)
            time.sleep(0.02)

    if not reaped:
        status, _ = try_reap_leader(status)
    return status

# Bounded ordered non-blocking write queue drained cooperatively via select().
write_queue = collections.deque()
write_offset = 0
pending_write_bytes = 0

def drain_pty_write_queue():
    global write_offset, pending_write_bytes
    while write_queue:
        chunk = write_queue[0]
        view = memoryview(chunk)[write_offset:]
        try:
            n = os.write(master_fd, view)
            if n <= 0:
                break
            write_offset += n
            pending_write_bytes -= n
            if write_offset >= len(chunk):
                write_queue.popleft()
                write_offset = 0
        except BlockingIOError:
            break
        except OSError:
            write_queue.clear()
            write_offset = 0
            pending_write_bytes = 0
            break

stdin_buf = b""
stdin_open = True
final_status = None
leader_reaped = False

while not closing:
    read_fds = [master_fd]
    # Apply natural stdin backpressure if Python's pending write queue is at cap.
    if stdin_open and pending_write_bytes < max_pending_write:
        read_fds.append(stdin_fd)
    write_fds = [master_fd] if pending_write_bytes > 0 else []
    try:
        readable, writable, _ = select.select(read_fds, write_fds, [], 0.05)
    except InterruptedError:
        continue
    except (OSError, ValueError):
        break

    if master_fd in writable:
        drain_pty_write_queue()

    if master_fd in readable:
        eof_master = False
        while True:
            try:
                chunk = os.read(master_fd, 16384)
                if not chunk:
                    eof_master = True
                    break
                emit({"type": "data", "data": base64.b64encode(chunk).decode("ascii")})
            except BlockingIOError:
                break
            except OSError as e:
                if e.errno == errno.EIO:
                    eof_master = True
                break
        if eof_master:
            break

    if stdin_open and stdin_fd in readable:
        while True:
            try:
                in_chunk = os.read(stdin_fd, 16384)
                if not in_chunk:
                    stdin_open = False
                    closing = True
                    break
                stdin_buf += in_chunk
            except BlockingIOError:
                break
            except OSError:
                stdin_open = False
                closing = True
                break

        while b"\n" in stdin_buf:
            raw_line, stdin_buf = stdin_buf.split(b"\n", 1)
            if not raw_line.strip():
                continue
            try:
                msg = json.loads(raw_line.decode("utf-8"))
            except Exception:
                continue
            mtype = msg.get("type")
            if mtype == "input":
                b64 = msg.get("data", "")
                if isinstance(b64, str) and b64:
                    try:
                        decoded = base64.b64decode(b64)
                    except Exception:
                        decoded = b""
                    if decoded:
                        if pending_write_bytes + len(decoded) > max_pending_write:
                            emit({"type": "error", "error": "PTY input queue limit exceeded"})
                        else:
                            write_queue.append(decoded)
                            pending_write_bytes += len(decoded)
                            drain_pty_write_queue()
            elif mtype == "resize":
                try:
                    nc = max(2, min(500, int(msg.get("cols", cols))))
                    nr = max(1, min(200, int(msg.get("rows", rows))))
                    cols, rows = nc, nr
                    set_winsize(master_fd, rows, cols)
                    fg = get_fg_pgid()
                    for g in {pid, fg}:
                        if g is not None and g > 1 and g != helper_pgid:
                            try:
                                os.killpg(g, signal.SIGWINCH)
                            except OSError:
                                pass
                except Exception:
                    pass
            elif mtype == "close":
                closing = True
                break

    final_status, leader_reaped = try_reap_leader(final_status)
    if leader_reaped:
        # Drain any remaining buffered PTY output before exiting
        for _ in range(32):
            try:
                chunk = os.read(master_fd, 16384)
                if not chunk:
                    break
                emit({"type": "data", "data": base64.b64encode(chunk).decode("ascii")})
            except OSError:
                break
        break

# Always sweep remaining foreground/session/descendant processes on teardown.
final_status = terminate_session(final_status, leader_reaped)

try:
    os.close(master_fd)
except OSError:
    pass

exit_code = None
sig_name = None
if final_status is not None:
    if os.WIFEXITED(final_status):
        exit_code = os.WEXITSTATUS(final_status)
    elif os.WIFSIGNALED(final_status):
        sig_num = os.WTERMSIG(final_status)
        try:
            sig_name = signal.Signals(sig_num).name
        except Exception:
            sig_name = f"SIG{sig_num}"

emit({"type": "exit", "exitCode": exit_code, "signal": sig_name})
`;

function clampCols(cols?: number): number {
  if (typeof cols !== "number" || !Number.isFinite(cols)) return DEFAULT_COLS;
  return Math.max(2, Math.min(500, Math.floor(cols)));
}

function clampRows(rows?: number): number {
  if (typeof rows !== "number" || !Number.isFinite(rows)) return DEFAULT_ROWS;
  return Math.max(1, Math.min(200, Math.floor(rows)));
}

function resolveInteractiveShell(override?: string): string {
  const candidate = override?.trim() || process.env.SHELL?.trim();
  if (candidate && existsSync(candidate)) {
    return candidate;
  }
  if (existsSync("/bin/zsh")) return "/bin/zsh";
  if (existsSync("/bin/bash")) return "/bin/bash";
  return "/bin/sh";
}

function resolvePythonBin(): string {
  if (existsSync("/usr/bin/python3")) return "/usr/bin/python3";
  return "python3";
}

function killHelperProcessGroup(
  child: ChildProcess,
  detachedGroup: boolean,
  signal: NodeJS.Signals,
): void {
  const pid = child.pid;
  if (detachedGroup && pid !== undefined && pid > 0) {
    try {
      process.kill(-pid, signal);
    } catch {
      // Group may already be gone.
    }
  }
  try {
    child.kill(signal);
  } catch {
    // Process already exited.
  }
}

/**
 * Bounded, zero-orphan interactive POSIX PTY session manager shared by Electron Main
 * and the Web Gateway. Uses Python 3's standard-library `pty` module so there is no
 * native C++ addon ABI coupling with Electron or Node upgrades.
 */
export class WorkspacePtyManager {
  private readonly maxSessions: number;
  private readonly killGraceMs: number;
  private readonly maxInputBytes: number;
  private readonly shellOverride?: string;
  private readonly sessions = new Map<string, ActivePtySession>();

  constructor(options: WorkspacePtyManagerOptions = {}) {
    this.maxSessions = options.maxSessions ?? DEFAULT_MAX_SESSIONS;
    this.killGraceMs = options.killGraceMs ?? DEFAULT_KILL_GRACE_MS;
    this.maxInputBytes = options.maxInputBytes ?? DEFAULT_MAX_INPUT_BYTES;
    this.shellOverride = options.shell;
  }

  getActiveCount(): number {
    return this.sessions.size;
  }

  async openPty(
    cwd: string,
    opts: TerminalPtyOpenOptions,
    callbacks: TerminalPtyCallbacks,
  ): Promise<TerminalPtySessionInfo> {
    if (process.platform === "win32") {
      throw new Error("Interactive POSIX PTY is not supported on Windows yet");
    }
    if (typeof cwd !== "string" || cwd.trim().length === 0) {
      throw new Error("Working directory (cwd) must be a non-empty string");
    }

    const resolvedCwd = path.resolve(cwd);
    let cwdStat;
    try {
      cwdStat = await stat(resolvedCwd);
    } catch {
      throw new Error(`Working directory does not exist: ${resolvedCwd}`);
    }
    if (!cwdStat.isDirectory()) {
      throw new Error(`Working directory is not a directory: ${resolvedCwd}`);
    }

    if (this.sessions.size >= this.maxSessions) {
      throw new Error(
        `Too many open terminal sessions (limit: ${this.maxSessions})`,
      );
    }

    const sessionId = randomUUID();
    const shell = resolveInteractiveShell(this.shellOverride);
    const cols = clampCols(opts.cols);
    const rows = clampRows(opts.rows);

    const childEnv: NodeJS.ProcessEnv = {
      ...process.env,
      TERM: "xterm-256color",
      COLORTERM: "truecolor",
      TERM_PROGRAM: "mare-gui",
      CLICOLOR: "1",
      LANG: process.env.LANG?.trim() || "en_US.UTF-8",
    };
    delete childEnv.NO_COLOR;
    const pythonBin = resolvePythonBin();
    const detachedGroup = true;

    const child = spawn(
      pythonBin,
      [
        "-u",
        "-c",
        PTY_BRIDGE_PYTHON,
        shell,
        String(cols),
        String(rows),
        String(this.maxInputBytes),
      ],
      {
        cwd: resolvedCwd,
        stdio: ["pipe", "pipe", "pipe"],
        detached: detachedGroup,
        env: childEnv,
      },
    );

    child.stdin?.on("error", () => {
      // Absorb EPIPE when PTY closes mid-write.
    });

    let resolveExit!: () => void;
    const exitPromise = new Promise<void>((resolve) => {
      resolveExit = resolve;
    });

    const session: ActivePtySession = {
      sessionId,
      shell,
      cwd: resolvedCwd,
      child,
      detachedGroup,
      exited: false,
      exitPromise,
      killTimer: null,
      frameQueue: [],
      pendingInputBytes: 0,
      pendingControlFrames: 0,
      waitingForDrain: false,
    };
    this.sessions.set(sessionId, session);

    const utf8Decoder = new StringDecoder("utf8");
    const stderrDecoder = new StringDecoder("utf8");
    let stdoutLineBuf = "";
    let reportedExit: { exitCode: number | null; signal: string | null } | null =
      null;

    const emitDataSafe = (data: string) => {
      if (!data) return;
      try {
        callbacks.onData({ sessionId, data });
      } catch {
        // Never allow subscriber errors to disrupt PTY lifecycle.
      }
    };

    const finalize = (exitCode: number | null, signal: string | null) => {
      if (session.exited) return;
      session.exited = true;
      session.frameQueue.length = 0;
      session.pendingInputBytes = 0;
      session.pendingControlFrames = 0;
      session.waitingForDrain = false;
      if (session.killTimer !== null) {
        clearTimeout(session.killTimer);
        session.killTimer = null;
      }
      this.sessions.delete(sessionId);

      emitDataSafe(utf8Decoder.end());

      const finalCode = reportedExit ? reportedExit.exitCode : exitCode;
      const finalSignal = reportedExit ? reportedExit.signal : signal;
      try {
        callbacks.onExit({
          sessionId,
          exitCode: finalCode,
          signal: finalSignal,
        });
      } catch {
        // Ignore callback exceptions.
      }
      resolveExit();
    };

    const handleBridgeLine = (rawLine: string) => {
      const trimmed = rawLine.trim();
      if (!trimmed) return;
      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(trimmed) as Record<string, unknown>;
      } catch {
        return;
      }
      if (parsed.type === "data" && typeof parsed.data === "string") {
        const rawBytes = Buffer.from(parsed.data, "base64");
        const decoded = utf8Decoder.write(rawBytes);
        emitDataSafe(decoded);
      } else if (parsed.type === "error" && typeof parsed.error === "string") {
        emitDataSafe(`\r\n[PTY error: ${parsed.error}]\r\n`);
      } else if (parsed.type === "exit") {
        reportedExit = {
          exitCode:
            typeof parsed.exitCode === "number" ? parsed.exitCode : null,
          signal: typeof parsed.signal === "string" ? parsed.signal : null,
        };
      }
    };

    child.stdout?.on("data", (buf: Buffer) => {
      stdoutLineBuf += buf.toString("utf8");
      const lines = stdoutLineBuf.split("\n");
      stdoutLineBuf = lines.pop() ?? "";
      for (const line of lines) {
        handleBridgeLine(line);
      }
    });

    child.stderr?.on("data", (buf: Buffer) => {
      const msg = stderrDecoder.write(buf);
      if (msg) {
        emitDataSafe(msg.replace(/\r?\n/g, "\r\n"));
      }
    });

    child.once("error", (err) => {
      emitDataSafe(`\r\n[PTY failed to start: ${err.message}]\r\n`);
      finalize(127, null);
    });

    child.once("close", (code, signal) => {
      if (stdoutLineBuf.trim()) {
        handleBridgeLine(stdoutLineBuf);
        stdoutLineBuf = "";
      }
      const trailingErr = stderrDecoder.end();
      if (trailingErr) {
        emitDataSafe(trailingErr.replace(/\r?\n/g, "\r\n"));
      }
      finalize(code, signal);
    });

    return {
      sessionId,
      shell: path.basename(shell),
      cwd: resolvedCwd,
    };
  }

  getPendingControlFrameCount(sessionId: string): number {
    return this.sessions.get(sessionId)?.pendingControlFrames ?? 0;
  }

  private flushFrameQueue(session: ActivePtySession): void {
    const stdin = session.child.stdin;
    if (
      session.exited ||
      session.waitingForDrain ||
      !stdin ||
      !stdin.writable
    ) {
      return;
    }
    while (session.frameQueue.length > 0) {
      const item = session.frameQueue.shift()!;
      if (item.kind === "input") {
        session.pendingInputBytes = Math.max(
          0,
          session.pendingInputBytes - item.rawBytes,
        );
      } else {
        session.pendingControlFrames = Math.max(
          0,
          session.pendingControlFrames - 1,
        );
      }
      try {
        const canContinue = stdin.write(item.frame);
        if (!canContinue) {
          session.waitingForDrain = true;
          stdin.once("drain", () => {
            session.waitingForDrain = false;
            this.flushFrameQueue(session);
          });
          return;
        }
      } catch {
        session.frameQueue.length = 0;
        session.pendingInputBytes = 0;
        session.pendingControlFrames = 0;
        return;
      }
    }
  }

  writePty(sessionId: string, data: string): void {
    const session = this.sessions.get(sessionId);
    if (!session || session.exited || !session.child.stdin?.writable) return;
    if (typeof data !== "string" || data.length === 0) return;

    const raw = Buffer.from(data, "utf8");
    if (raw.byteLength > this.maxInputBytes) {
      throw new Error(
        `PTY input exceeds maximum allowed size of ${this.maxInputBytes} bytes`,
      );
    }
    const stdinBufferedBytes = session.child.stdin.writableLength ?? 0;
    if (
      session.pendingInputBytes + stdinBufferedBytes + raw.byteLength >
      this.maxInputBytes
    ) {
      throw new Error(
        `PTY input queue budget exceeded (${this.maxInputBytes} bytes pending)`,
      );
    }

    for (let offset = 0; offset < raw.byteLength; offset += INPUT_CHUNK_BYTES) {
      const slice = raw.subarray(
        offset,
        Math.min(offset + INPUT_CHUNK_BYTES, raw.byteLength),
      );
      const frame = `${JSON.stringify({
        type: "input",
        data: slice.toString("base64"),
      })}\n`;
      session.frameQueue.push({
        kind: "input",
        frame,
        rawBytes: slice.byteLength,
      });
      session.pendingInputBytes += slice.byteLength;
    }

    this.flushFrameQueue(session);
  }

  resizePty(sessionId: string, cols: number, rows: number): void {
    const session = this.sessions.get(sessionId);
    if (!session || session.exited || !session.child.stdin?.writable) return;

    const frame = `${JSON.stringify({
      type: "resize",
      cols: clampCols(cols),
      rows: clampRows(rows),
    })}\n`;

    // Coalesce consecutive queued resize frames in place, and cap total pending control frames.
    const last = session.frameQueue[session.frameQueue.length - 1];
    if (last && last.kind === "resize") {
      last.frame = frame;
    } else if (session.pendingControlFrames >= MAX_PENDING_CONTROL_FRAMES) {
      for (let i = session.frameQueue.length - 1; i >= 0; i--) {
        if (session.frameQueue[i]!.kind === "resize") {
          session.frameQueue[i]!.frame = frame;
          break;
        }
      }
    } else {
      session.frameQueue.push({ kind: "resize", frame, rawBytes: 0 });
      session.pendingControlFrames += 1;
    }
    this.flushFrameQueue(session);
  }

  async closePty(sessionId: string): Promise<void> {
    const session = this.sessions.get(sessionId);
    if (!session || session.exited) return;

    session.frameQueue.length = 0;
    session.pendingInputBytes = 0;
    session.pendingControlFrames = 0;
    session.waitingForDrain = false;

    try {
      if (session.child.stdin?.writable) {
        session.child.stdin.write(`${JSON.stringify({ type: "close" })}\n`);
        session.child.stdin.end();
      }
    } catch {
      // Ignore already-closed stdin.
    }

    // Signal the helper directly first so its SIGTERM handler runs full session/foreground teardown.
    try {
      session.child.kill("SIGTERM");
    } catch {
      // Process already exited.
    }

    if (session.killTimer === null) {
      session.killTimer = setTimeout(() => {
        session.killTimer = null;
        if (!session.exited) {
          killHelperProcessGroup(
            session.child,
            session.detachedGroup,
            "SIGKILL",
          );
        }
      }, this.killGraceMs);
      session.killTimer.unref?.();
    }

    await Promise.race([
      session.exitPromise,
      new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, this.killGraceMs + 500);
        timer.unref?.();
      }),
    ]);
  }

  async disposeAll(): Promise<void> {
    const ids = Array.from(this.sessions.keys());
    if (ids.length === 0) return;
    await Promise.all(ids.map((id) => this.closePty(id)));
  }
}

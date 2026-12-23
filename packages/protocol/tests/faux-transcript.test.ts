import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import type {
  ConnectionState,
  DesktopBridge,
  JsonRpcMessage,
  RpcTransport,
  Unsubscribe,
  WorkspaceChangesSnapshot,
} from "@mare-gui/contracts";
import { createLiveAppController } from "../../web/src/store/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE_PATH = path.resolve(
  __dirname,
  "../../../tests/fixtures/wire/faux-transcript.jsonl",
);

interface TranscriptRow {
  dir: "c2s" | "s2c";
  frame: JsonRpcMessage;
}

class TranscriptReplayTransport implements RpcTransport {
  private state: ConnectionState = "disconnected";
  private messageHandlers = new Set<(m: JsonRpcMessage) => void>();
  private stateHandlers = new Set<(s: ConnectionState) => void>();
  readonly sent: JsonRpcMessage[] = [];
  onSend?: (msg: JsonRpcMessage) => void;

  async connect(): Promise<void> {
    this.state = "connecting";
  }
  async disconnect(): Promise<void> {
    this.state = "disconnected";
  }
  async send(message: JsonRpcMessage): Promise<void> {
    this.sent.push(message);
    this.onSend?.(message);
  }
  getState(): ConnectionState {
    return this.state;
  }
  onMessage(handler: (message: JsonRpcMessage) => void): Unsubscribe {
    this.messageHandlers.add(handler);
    return () => this.messageHandlers.delete(handler);
  }
  onStateChange(handler: (state: ConnectionState) => void): Unsubscribe {
    this.stateHandlers.add(handler);
    return () => this.stateHandlers.delete(handler);
  }
  deliver(frame: JsonRpcMessage): void {
    for (const h of this.messageHandlers) h(frame);
  }
}

function createStubDesktop(changesSpy: ReturnType<typeof vi.fn>): DesktopBridge {
  return {
    platform: "web",
    isElectron: false,
    async pickDirectory() {
      return null;
    },
    async openExternal() {},
    async openInEditor() {},
    async rpcInvoke() {},
    onRpcMessage: () => () => {},
    changes: {
      listChanges: changesSpy,
      async getFilePatch(workspaceRoot, filePath, staged = false) {
        return {
          workspaceRoot,
          filePath,
          staged,
          patch: "",
          binary: false,
          truncated: false,
          additions: 0,
          deletions: 0,
        };
      },
    },
    theme: {
      getPreference: () => "system",
      getResolved: () => "light",
      setPreference() {},
      onResolvedChange: () => () => {},
    },
    windowControls: {
      async minimize() {},
      async toggleMaximize() {},
      async close() {},
      async isMaximized() {
        return false;
      },
      async isFullScreen() {
        return false;
      },
    },
  };
}

describe("Deterministic replay against captured mare 1.0.0 faux-transcript.jsonl", () => {
  it("replays the entire captured WebSocket session including baseline snapshot, Chinese+emoji streaming, approval callback, tool output, and turn completion", async () => {
    const raw = fs.readFileSync(FIXTURE_PATH, "utf8");
    const rows: TranscriptRow[] = raw
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as TranscriptRow);

    expect(rows.length).toBeGreaterThan(40);

    // Pull canonical responses from the captured fixture so every wire field is real mare 1.0.0 output
    const initRespFrame = rows[1]!.frame as { result: unknown };
    const createRespFrame = rows[3]!.frame as { result: { session_id: string; session_epoch: string; cwd: string } };
    const subRespFrame = rows[5]!.frame as { result: unknown };
    const promptRespFrame = rows[12]!.frame as { result: unknown };

    const transport = new TranscriptReplayTransport();
    const changesSpy = vi.fn(
      async (workspaceRoot: string): Promise<WorkspaceChangesSnapshot> => ({
        workspaceRoot,
        isGitRepo: true,
        notGitRepo: false,
        branch: "main",
        files: [],
        totalAdditions: 0,
        totalDeletions: 0,
        truncated: false,
        generatedAtMs: Date.now(),
      }),
    );

    transport.onSend = (msg) => {
      if (!("method" in msg) || !("id" in msg) || msg.id === undefined) return;
      const reply = (result: unknown) => {
        queueMicrotask(() => {
          transport.deliver({ jsonrpc: "2.0", id: msg.id!, result });
        });
      };

      switch (msg.method) {
        case "initialize":
          reply(initRespFrame.result);
          break;
        case "session.list":
          reply({ data: [] });
          break;
        case "workspace.get":
          reply({ root: "/workspace/demo", dirs: ["/workspace/demo"], trusted: true });
          break;
        case "session.create":
          reply(createRespFrame.result);
          break;
        case "events.subscribe":
          reply(subRespFrame.result);
          break;
        case "baseline.read":
          reply({ data: [] });
          break;
        case "agent.prompt":
          reply(promptRespFrame.result);
          break;
        case "llm.list_models":
          reply({ data: [] });
          break;
        case "llm.get_model":
          reply({ ref: "faux/echo", effort: "medium" });
          break;
        case "permissions.list":
          reply({ data: [] });
          break;
        case "permissions.get":
          reply({ preset: "auto", label: "Auto", partial: false, policy_revision: 1 });
          break;
        case "agent.list_queue":
          reply({ data: [] });
          break;
        default:
          reply({});
      }
    };

    const controller = createLiveAppController({
      desktop: createStubDesktop(changesSpy),
      transport,
      autoConnect: false,
    });

    const init = await controller.connect();
    expect(init.server.name).toBe("mare");
    expect(init.server.version).toBe("1.0.0");

    // Create the captured session (subscribe: false -> explicit events.subscribe -> mode: "baseline")
    const created = await controller.session.createSession("/workspace/demo", {
      name: "faux-capture",
    });
    expect(created.sessionId).toBe(createRespFrame.result.session_id);

    // Replay all server->client frames starting from frame index 7 (snapshot, events, approval.request, etc.)
    for (let i = 7; i < rows.length; i++) {
      const row = rows[i]!;
      if (row.dir !== "s2c") continue;

      const frame = row.frame;
      // Skip responses to c2s requests we handled via mock RPC above (ids 4 & 5)
      if ("result" in frame || "error" in frame) continue;

      transport.deliver(frame);

      // Flush microtasks after snapshot so baseline.read completes before live events drain
      if ("method" in frame && frame.method === "snapshot") {
        await vi.waitFor(() => {
          expect(
            controller.recovery.getSessionState(created.sessionId)?.phase,
          ).toBe("live");
        });
      }

      // When the real captured `approval.request` (`id: "mare-1"`) arrives, verify UI state & resolve it!
      if ("method" in frame && frame.method === "approval.request") {
        const pending = controller.getState().pendingInteractions;
        expect(pending).toHaveLength(1);
        expect(pending[0]?.kind).toBe("approval");
        if (pending[0]?.kind === "approval") {
          expect(pending[0].requestId).toBe("mare-1");
          expect(pending[0].tool).toBe("bash");
          expect(pending[0].command).toBe(
            "echo mare-faux-ok > probe.txt && cat probe.txt",
          );
        }

        await controller.interactions.resolveInteraction("mare-1", {
          kind: "approval",
          decision: "allow",
        });

        // Verify exact wire reply matching line 30 of faux-transcript.jsonl!
        const approvalReply = transport.sent.find(
          (m) => "id" in m && m.id === "mare-1" && "result" in m,
        );
        expect(approvalReply).toEqual({
          jsonrpc: "2.0",
          id: "mare-1",
          result: { decision: "allow" },
        });
        expect(controller.getState().pendingInteractions).toHaveLength(0);
      }
    }

    const finalState = controller.getState();
    const conv = finalState.conversation!;
    expect(conv).not.toBeNull();
    expect(conv.status).toBe("idle");
    expect(conv.activeTurnId).toBeUndefined();

    // User message projected cleanly (internal <system-reminder> notification filtered out!)
    const userItems = conv.items.filter((it) => it.kind === "user");
    expect(userItems).toHaveLength(1);
    expect(userItems[0]?.text).toBe(
      "Inspect the workspace and write probe.txt.",
    );

    // Reasoning blocks projected cleanly (2 assistant steps)
    const reasoningItems = conv.items.filter((it) => it.kind === "reasoning");
    expect(reasoningItems).toHaveLength(2);
    expect(reasoningItems[0]?.text).toBe(
      "Let me inspect the workspace and write a probe marker via bash.",
    );
    expect(reasoningItems[1]?.text).toBe(
      "The approved command succeeded cleanly.",
    );
    expect(reasoningItems.every((r) => !r.streaming)).toBe(true);

    // Assistant text blocks preserved exact CJK + emoji UTF-8 content
    const assistantItems = conv.items.filter((it) => it.kind === "assistant");
    expect(assistantItems).toHaveLength(2);
    expect(assistantItems[0]?.text).toBe("Checking workspace — 检查中 🔍");
    expect(assistantItems[1]?.text).toBe(
      "Verified! Output was `mare-faux-ok`. 中文与 emoji 🚀 UTF-8 byte offsets look great.",
    );
    expect(assistantItems.every((a) => !a.streaming)).toBe(true);

    // Tool call projected with arguments, streaming/final output, exitCode 0, and completed status
    const toolItems = conv.items.filter((it) => it.kind === "tool");
    expect(toolItems).toHaveLength(1);
    expect(toolItems[0]?.tool.toolCallId).toBe("call_1_1");
    expect(toolItems[0]?.tool.name).toBe("bash");
    expect(toolItems[0]?.tool.status).toBe("completed");
    expect(toolItems[0]?.tool.outputText).toBe("mare-faux-ok");
    expect(toolItems[0]?.tool.details?.exitCode).toBe(0);

    // Token usage projected accurately
    expect(conv.usage?.inputTokens).toBe(515);
    expect(conv.usage?.outputTokens).toBe(32);
    expect(conv.usage?.contextWindow).toBe(100_000);

    // Changes refresh was triggered on tool completion / turn completion
    expect(changesSpy).toHaveBeenCalled();

    controller.dispose?.();
  });
});

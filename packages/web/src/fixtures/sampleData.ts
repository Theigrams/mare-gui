import type {
  ConversationView,
  FilePatchResult,
  ModelInfo,
  PendingInteraction,
  PermissionModeInfo,
  SessionSummary,
  SlashCommandInfo,
  WorkspaceChangesSnapshot,
  WorkspaceRef,
} from "@mare-gui/contracts";

const NOW = Date.now();

export const FIXTURE_SLASH_COMMANDS: SlashCommandInfo[] = [
  {
    name: "btw",
    description: "Ask a quick ephemeral side question without polluting the thread",
    args: "<question>",
    autoExecute: false,
    source: "built-in",
  },
  {
    name: "compact",
    description: "Summarize earlier turns to free context window space",
    autoExecute: true,
    source: "built-in",
  },
  {
    name: "clear",
    description: "Start a fresh conversation thread in this workspace",
    autoExecute: true,
    source: "built-in",
  },
  {
    name: "help",
    description: "Show available commands and keyboard shortcuts",
    autoExecute: true,
    source: "built-in",
  },
  {
    name: "model",
    description: "Switch the active provider model for this session",
    args: "<provider/model>",
    autoExecute: false,
    source: "built-in",
  },
  {
    name: "review",
    description: "Review current working-tree diff and highlight regressions",
    args: "[focus]",
    autoExecute: false,
    source: "built-in",
  },
  {
    name: "skill:zot",
    description: "Query and read papers from the local Zotero research library",
    args: "[query]",
    autoExecute: false,
    source: "skill",
  },
];

export const FIXTURE_MODELS: ModelInfo[] = [
  {
    ref: "anthropic/claude-sonnet-4-6",
    modelId: "claude-sonnet-4-6",
    provider: "anthropic",
    name: "Claude Sonnet 4.6",
    reasoning: true,
    images: true,
    available: true,
    ready: true,
    efforts: ["off", "low", "medium", "high"],
    defaultEffort: "high",
    contextWindow: 200_000,
    maxOutput: 16_384,
  },
  {
    ref: "anthropic/claude-opus-4-6",
    modelId: "claude-opus-4-6",
    provider: "anthropic",
    name: "Claude Opus 4.6",
    reasoning: true,
    images: true,
    available: true,
    ready: true,
    efforts: ["low", "medium", "high", "max"],
    defaultEffort: "high",
    contextWindow: 200_000,
    maxOutput: 32_768,
  },
  {
    ref: "faux/echo",
    modelId: "echo",
    provider: "faux",
    name: "Faux Echo",
    reasoning: true,
    images: false,
    available: true,
    ready: true,
    efforts: ["low", "medium", "high"],
    defaultEffort: "medium",
    contextWindow: 100_000,
    maxOutput: 4_096,
  },
];

export const FIXTURE_PERMISSION_MODES: PermissionModeInfo[] = [
  {
    name: "read-only",
    label: "Read only",
    desc: "Inspect files without mutating the workspace or running commands.",
    like: "read-only",
    level: "read-only",
    current: false,
  },
  {
    name: "auto",
    label: "Ask permissions",
    desc: "Prompt for approval before modifying files or running shell commands.",
    like: "auto",
    level: "workspace-write",
    current: true,
  },
  {
    name: "full-access",
    label: "Bypass permissions",
    desc: "Run tools without confirmation prompts inside the workspace.",
    like: "full-access",
    level: "full-access",
    current: false,
  },
];

export const FIXTURE_WORKSPACES: WorkspaceRef[] = [
  {
    id: "/Users/demo/projects/mare-gui",
    rootPath: "/Users/demo/projects/mare-gui",
    name: "mare-gui",
    trusted: true,
    isGitRepo: true,
    branch: "feat/rpc-v3-client",
  },
  {
    id: "/Users/demo/projects/deepseek-harness",
    rootPath: "/Users/demo/projects/deepseek-harness",
    name: "deepseek-harness",
    trusted: true,
    isGitRepo: true,
    branch: "main",
  },
  {
    id: "/Users/demo/projects/kimi-code",
    rootPath: "/Users/demo/projects/kimi-code",
    name: "kimi-code",
    trusted: true,
    isGitRepo: true,
    branch: "main",
  },
  {
    id: "/Users/demo/projects/pi",
    rootPath: "/Users/demo/projects/pi",
    name: "pi",
    trusted: true,
    isGitRepo: true,
    branch: "main",
  },
  {
    id: "/Users/demo/projects/design-notes",
    rootPath: "/Users/demo/projects/design-notes",
    name: "design-notes",
    trusted: true,
    isGitRepo: false,
  },
  {
    id: "/Users/demo/projects/protocol-lab",
    rootPath: "/Users/demo/projects/protocol-lab",
    name: "protocol-lab",
    trusted: true,
    isGitRepo: true,
    branch: "rpc-3.0",
  },
  {
    id: "/Users/demo/projects/sandbox-tests",
    rootPath: "/Users/demo/projects/sandbox-tests",
    name: "sandbox-tests",
    trusted: true,
    isGitRepo: true,
    branch: "seatbelt",
  },
];

export const FIXTURE_SESSIONS: SessionSummary[] = [
  {
    sessionId: "sess-stream-check",
    sessionEpoch: "epoch-001",
    cwd: "/Users/demo/projects/mare-gui",
    name: "RPC stream baseline & UTF-8 audit",
    status: "idle",
    loaded: true,
    createdAtMs: NOW - 1000 * 60 * 60 * 2,
    updatedAtMs: NOW - 1000 * 60 * 14,
    messageCount: 8,
    lastMessagePreview:
      "Verified UTF-8 byte offsets and baseline.read paging across reconnects.",
  },
  {
    sessionId: "sess-approval-review",
    sessionEpoch: "epoch-002",
    cwd: "/Users/demo/projects/mare-gui",
    name: "Approval & interactive review",
    status: "awaiting_approval",
    loaded: true,
    createdAtMs: NOW - 1000 * 60 * 42,
    updatedAtMs: NOW - 1000 * 12,
    messageCount: 6,
    lastMessagePreview:
      "Waiting for approval to execute npm test -- packages/protocol.",
    pendingApprovalCount: 1,
  },
  {
    sessionId: "sess-git-panel",
    sessionEpoch: "epoch-003",
    cwd: "/Users/demo/projects/mare-gui",
    name: "Workspace Changes git diff panel",
    status: "idle",
    loaded: true,
    hasUnreadCompletion: true,
    createdAtMs: NOW - 1000 * 60 * 180,
    updatedAtMs: NOW - 1000 * 60 * 25,
    messageCount: 4,
    lastMessagePreview:
      "Added binary file guard and 512 KiB patch truncation.",
  },
  {
    sessionId: "sess-harness-store",
    sessionEpoch: "epoch-004",
    cwd: "/Users/demo/projects/deepseek-harness",
    name: "Observable connection store patterns",
    status: "idle",
    loaded: false,
    createdAtMs: NOW - 1000 * 60 * 60 * 9,
    updatedAtMs: NOW - 1000 * 60 * 60 * 4,
    messageCount: 5,
    lastMessagePreview: "Compared generation-tagged reconnect handling.",
  },
  {
    sessionId: "sess-architecture-review",
    sessionEpoch: "epoch-005",
    cwd: "/Users/demo/projects/design-notes",
    name: "CDS token audit (Light & Dark)",
    status: "idle",
    loaded: false,
    createdAtMs: NOW - 1000 * 60 * 60 * 14,
    updatedAtMs: NOW - 1000 * 60 * 95,
    messageCount: 3,
    lastMessagePreview:
      "Documented warm neutral canvas surfaces and diff highlights.",
  },
  {
    sessionId: "sess-protocol-replay",
    sessionEpoch: "epoch-006",
    cwd: "/Users/demo/projects/protocol-lab",
    name: "Lagged snapshot cursor recovery",
    status: "idle",
    loaded: false,
    createdAtMs: NOW - 1000 * 60 * 60 * 28,
    updatedAtMs: NOW - 1000 * 60 * 60 * 22,
    messageCount: 4,
    lastMessagePreview: "Replayed 59 frames against faux-transcript.jsonl.",
  },
];

const SAMPLE_INLINE_PATCH = `--- a/packages/protocol/src/utf8-buffer.ts
+++ b/packages/protocol/src/utf8-buffer.ts
@@ -1,9 +1,16 @@
 export class Utf8DeltaBuffer {
-  private text = "";
+  private chunks: Uint8Array[] = [];
+  private byteLength = 0;
+  private readonly encoder = new TextEncoder();
+  private readonly decoder = new TextDecoder("utf-8", { fatal: false });
 
   append(offset: number, delta: string): boolean {
-    if (offset !== this.text.length) return false;
-    this.text += delta;
+    if (offset !== this.byteLength) return false;
+    const bytes = this.encoder.encode(delta);
+    this.chunks.push(bytes);
+    this.byteLength += bytes.byteLength;
     return true;
   }
+
+  toString(): string {
+    return this.chunks.map((c) => this.decoder.decode(c, { stream: true })).join("") + this.decoder.decode();
+  }
 }`;

export const FIXTURE_CONVERSATIONS: Record<string, ConversationView> = {
  // Default Session 1: Everyday technical conversation fixture
  "sess-stream-check": {
    sessionId: "sess-stream-check",
    sessionEpoch: "epoch-001",
    cwd: "/Users/demo/projects/mare-gui",
    title: "RPC stream baseline & UTF-8 audit",
    status: "idle",
    currentModelRef: "anthropic/claude-sonnet-4-6",
    currentEffort: "high",
    currentPermissionMode: "full-access",
    models: FIXTURE_MODELS,
    permissionModes: FIXTURE_PERMISSION_MODES.map((m) => ({
      ...m,
      current: m.name === "full-access",
    })),
    slashCommands: FIXTURE_SLASH_COMMANDS,
    usage: {
      contextTokens: 36_400,
      inputTokens: 21_400,
      outputTokens: 3_180,
      cacheReadTokens: 21_500,
      requests: 6,
      contextWindow: 200_000,
    },
    queuedInputs: [],
    items: [
      {
        kind: "user",
        id: "u-s1",
        mareItemId: "entry-s1-u1",
        turnId: "turn-10",
        createdAtMs: NOW - 1000 * 60 * 18,
        text: "Check the RPC stream reducer in `mare-gui` and verify UTF-8 byte offsets and reconnect recovery.",
      },
      {
        kind: "assistant",
        id: "entry-s1-a1:text:0",
        mareItemId: "entry-s1-a1",
        turnId: "turn-10",
        createdAtMs: NOW - 1000 * 60 * 17.5,
        streaming: false,
        modelRef: "anthropic/claude-sonnet-4-6",
        text: "Sure — I will inspect the protocol stream reducer, check how `item/delta` offsets are accumulated, and verify `baseline.read` recovery.",
      },
      {
        kind: "tool",
        id: "t-s1-1",
        turnId: "turn-10",
        createdAtMs: NOW - 1000 * 60 * 17.2,
        tool: {
          id: "t-s1-1",
          toolCallId: "call_s1_1",
          name: "bash",
          status: "completed",
          argumentsText: JSON.stringify(
            { command: "git status -sb && ls packages/protocol/src" },
            null,
            2,
          ),
          outputText:
            "## feat/rpc-v3-client\nclient.ts\nerrors.ts\nindex.ts\nrecovery.ts\ntransport.ts\nutf8-stream.ts",
          details: { command: "git status -sb && ls packages/protocol/src" },
          startedAtMs: NOW - 1000 * 60 * 17.2,
          completedAtMs: NOW - 1000 * 60 * 17.0,
        },
      },
      {
        kind: "tool",
        id: "t-s1-2",
        turnId: "turn-10",
        createdAtMs: NOW - 1000 * 60 * 16.9,
        tool: {
          id: "t-s1-2",
          toolCallId: "call_s1_2",
          name: "read",
          status: "completed",
          argumentsText: JSON.stringify(
            { path: "packages/protocol/src/utf8-stream.ts" },
            null,
            2,
          ),
          outputText:
            "Utf8ByteAccumulator tracks cumulative UTF-8 byte length via TextEncoder and splices exact byte ranges.",
          details: { path: "packages/protocol/src/utf8-stream.ts" },
          startedAtMs: NOW - 1000 * 60 * 16.9,
          completedAtMs: NOW - 1000 * 60 * 16.8,
        },
      },
      {
        kind: "assistant",
        id: "a-s1-2",
        turnId: "turn-10",
        createdAtMs: NOW - 1000 * 60 * 16.4,
        streaming: false,
        modelRef: "anthropic/claude-sonnet-4-6",
        text: "The accumulator in `utf8-stream.ts` already tracks cumulative **UTF-8 byte offsets** rather than JS UTF-16 code units, so mixed CJK and emoji chunks splice without drift.\n\nBefore touching recovery, I will probe the current `events.subscribe` baseline path so we have a clean control against `faux-transcript.jsonl`.",
      },
      {
        kind: "tool",
        id: "t-s1-3",
        turnId: "turn-10",
        createdAtMs: NOW - 1000 * 60 * 16.0,
        tool: {
          id: "t-s1-3",
          toolCallId: "call_s1_3",
          name: "read",
          status: "completed",
          argumentsText: JSON.stringify(
            { path: "packages/protocol/src/recovery.ts" },
            null,
            2,
          ),
          outputText:
            "SessionStreamRecovery buffers live seq > snapshot.seq during baseline.read paging and auto-resubscribes on baseline.stale.",
          details: { path: "packages/protocol/src/recovery.ts" },
          startedAtMs: NOW - 1000 * 60 * 16.0,
          completedAtMs: NOW - 1000 * 60 * 15.8,
        },
      },
      {
        kind: "assistant",
        id: "a-s1-3",
        turnId: "turn-10",
        createdAtMs: NOW - 1000 * 60 * 15.4,
        streaming: false,
        modelRef: "anthropic/claude-sonnet-4-6",
        text: "Good news in `recovery.ts`: when `events.subscribe` returns `mode: \"baseline\"` or after a `lagged` eviction, live notifications (`seq > snapshot.seq`) are buffered while `baseline.read` pages through `entries` and `active_items`, then drained atomically.\n\nI also checked the WebSocket gateway (`packages/web/server/index.ts`) and verified token-rotation close code `4001` refreshes the host token file cleanly without burning the IP lockout budget.",
      },
      {
        kind: "tool",
        id: "t-s1-4",
        turnId: "turn-10",
        createdAtMs: NOW - 1000 * 60 * 14.8,
        tool: {
          id: "t-s1-4",
          toolCallId: "call_s1_4",
          name: "bash",
          status: "completed",
          argumentsText: JSON.stringify(
            { command: "npx vitest run packages/protocol/tests" },
            null,
            2,
          ),
          outputText:
            "✓ packages/protocol/tests/utf8-stream.test.ts (8 tests)\n✓ packages/protocol/tests/recovery.test.ts (3 tests)\n✓ packages/protocol/tests/faux-transcript.test.ts (1 test)\n✓ packages/protocol/tests/client-and-store.test.ts (7 tests)\nTest Files  4 passed (4)\nTests       19 passed (19)",
          details: { command: "npx vitest run packages/protocol/tests" },
          startedAtMs: NOW - 1000 * 60 * 14.8,
          completedAtMs: NOW - 1000 * 60 * 14.3,
        },
      },
      {
        kind: "assistant",
        id: "entry-s1-a4:text:0",
        mareItemId: "entry-s1-a4",
        turnId: "turn-10",
        createdAtMs: NOW - 1000 * 60 * 14.0,
        streaming: false,
        modelRef: "anthropic/claude-sonnet-4-6",
        stopReason: "stop",
        text: "All 19 protocol tests pass (`utf8-stream.test.ts`, `recovery.test.ts`, `faux-transcript.test.ts`, and `client-and-store.test.ts`). Both `live -> replay` short disconnects and `lagged -> snapshot -> baseline.read` cutovers reconcile with zero dropped deltas.",
      },
      {
        kind: "user",
        id: "u-s1-2",
        mareItemId: "entry-s1-u2",
        turnId: "turn-11",
        createdAtMs: NOW - 1000 * 60 * 10,
        text: "Great — tighten `utf8-stream.ts` so consecutive file operations show an inline diff and confirm the protocol suite stays green.",
      },
      {
        kind: "tool",
        id: "t-s1-5",
        mareItemId: "entry-s1-t5",
        turnId: "turn-11",
        createdAtMs: NOW - 1000 * 60 * 9.6,
        tool: {
          id: "t-s1-5",
          toolCallId: "call_s1_5",
          name: "read",
          status: "completed",
          argumentsText: JSON.stringify(
            { path: "packages/protocol/src/utf8-buffer.ts" },
            null,
            2,
          ),
          outputText: "Read 24 lines from packages/protocol/src/utf8-buffer.ts",
          details: { path: "packages/protocol/src/utf8-buffer.ts" },
          startedAtMs: NOW - 1000 * 60 * 9.6,
          completedAtMs: NOW - 1000 * 60 * 9.5,
        },
      },
      {
        kind: "tool",
        id: "t-s1-6",
        mareItemId: "entry-s1-t6",
        turnId: "turn-11",
        createdAtMs: NOW - 1000 * 60 * 9.2,
        tool: {
          id: "t-s1-6",
          toolCallId: "call_s1_6",
          name: "edit",
          status: "completed",
          argumentsText: JSON.stringify(
            { path: "packages/protocol/src/utf8-buffer.ts", mode: "patch" },
            null,
            2,
          ),
          outputText: "Updated packages/protocol/src/utf8-buffer.ts (+12 -3)",
          details: {
            path: "packages/protocol/src/utf8-buffer.ts",
            diff: {
              path: "packages/protocol/src/utf8-buffer.ts",
              patch: SAMPLE_INLINE_PATCH,
              additions: 12,
              deletions: 3,
            },
          },
          startedAtMs: NOW - 1000 * 60 * 9.2,
          completedAtMs: NOW - 1000 * 60 * 9.0,
        },
      },
      {
        kind: "assistant",
        id: "entry-s1-a5:text:0",
        mareItemId: "entry-s1-a5",
        turnId: "turn-11",
        createdAtMs: NOW - 1000 * 60 * 8.5,
        streaming: false,
        modelRef: "anthropic/claude-sonnet-4-6",
        stopReason: "stop",
        text: "Done! `utf8-buffer.ts` now splices UTF-8 byte arrays directly and keeps all 38 protocol tests green.",
      },
    ],
  },

  // Session 2: Full interactive showcase (ApprovalCard + AskUserQuestion + Queued + KaTeX + InlineDiff + Streaming)
  "sess-approval-review": {
    sessionId: "sess-approval-review",
    sessionEpoch: "epoch-002",
    cwd: "/Users/demo/projects/mare-gui",
    title: "Approval & interactive review",
    status: "awaiting_approval",
    activeTurnId: "turn-42",
    currentModelRef: "anthropic/claude-sonnet-4-6",
    currentEffort: "high",
    currentPermissionMode: "auto",
    models: FIXTURE_MODELS,
    permissionModes: FIXTURE_PERMISSION_MODES,
    slashCommands: FIXTURE_SLASH_COMMANDS,
    usage: {
      contextTokens: 29_800,
      inputTokens: 18_420,
      outputTokens: 2_915,
      cacheReadTokens: 12_100,
      requests: 4,
      contextWindow: 200_000,
    },
    queuedInputs: [
      {
        inputId: "q-101",
        lane: "follow_up",
        text: "After tests pass, also verify baseline.read pagination when cursor spans 2 pages.",
        images: [],
        createdAtMs: NOW - 1000 * 8,
      },
    ],
    items: [
      {
        kind: "user",
        id: "u-1",
        turnId: "turn-41",
        createdAtMs: NOW - 1000 * 60 * 5,
        text: "Fix our `item/delta` stream reducer so UTF-8 byte offsets work cleanly with Chinese text and emojis, then run the unit tests.",
      },
      {
        kind: "reasoning",
        id: "r-1",
        turnId: "turn-41",
        createdAtMs: NOW - 1000 * 60 * 4.8,
        durationMs: 2400,
        streaming: false,
        text: "mare 1.0.0 emits `item/delta.offset` in UTF-8 bytes rather than UTF-16 code units. Checking `string.length` fails as soon as a multi-byte character (e.g. 中文 or 🚀) arrives. Switching to `TextEncoder`/`Uint8Array` tracking ensures exact offset checks and triggers clean `events.subscribe` recovery on mismatch.",
      },
      {
        kind: "tool",
        id: "t-1",
        turnId: "turn-41",
        createdAtMs: NOW - 1000 * 60 * 4.5,
        tool: {
          id: "t-1",
          toolCallId: "call_read_1",
          name: "read",
          status: "completed",
          argumentsText: JSON.stringify(
            { path: "packages/protocol/src/utf8-buffer.ts" },
            null,
            2,
          ),
          outputText:
            '1: export class Utf8DeltaBuffer {\n2:   private text = "";\n3:   append(offset: number, delta: string): boolean {\n4:     if (offset !== this.text.length) return false;\n5:     this.text += delta;\n6:     return true;\n7:   }\n8: }',
          details: { path: "packages/protocol/src/utf8-buffer.ts" },
          startedAtMs: NOW - 1000 * 60 * 4.5,
          completedAtMs: NOW - 1000 * 60 * 4.4,
        },
      },
      {
        kind: "tool",
        id: "t-2",
        turnId: "turn-41",
        createdAtMs: NOW - 1000 * 60 * 4.2,
        tool: {
          id: "t-2",
          toolCallId: "call_edit_2",
          name: "edit",
          status: "completed",
          argumentsText: JSON.stringify(
            { path: "packages/protocol/src/utf8-buffer.ts", mode: "patch" },
            null,
            2,
          ),
          outputText: "Updated packages/protocol/src/utf8-buffer.ts (+12 -3)",
          details: {
            path: "packages/protocol/src/utf8-buffer.ts",
            diff: {
              path: "packages/protocol/src/utf8-buffer.ts",
              patch: SAMPLE_INLINE_PATCH,
              additions: 12,
              deletions: 3,
            },
          },
          startedAtMs: NOW - 1000 * 60 * 4.2,
          completedAtMs: NOW - 1000 * 60 * 4.0,
        },
      },
      {
        kind: "assistant",
        id: "a-1",
        turnId: "turn-41",
        createdAtMs: NOW - 1000 * 60 * 3.8,
        streaming: false,
        modelRef: "anthropic/claude-sonnet-4-6",
        stopReason: "tool_use",
        text: `I updated \`Utf8DeltaBuffer\` to track cumulative **UTF-8 byte length** instead of JS UTF-16 \`string.length\`.

### Why UTF-16 lengths drift

For a stream of chunks $c_1, c_2, \\dots, c_k$, mare computes each delta offset as:

$$\\text{offset}_k = \\sum_{i=1}^{k-1} \\text{byteLen}_{\\text{UTF-8}}(c_i)$$

| Sample token | UTF-16 length | UTF-8 bytes |
| --- | ---: | ---: |
| \`"hello"\` | 5 | 5 |
| \`"中文"\` | 2 | 6 |
| \`"🚀"\` | 2 | 4 |

\`\`\`ts
const encoder = new TextEncoder();
const nextOffset = prevOffset + encoder.encode(delta).byteLength;
\`\`\`

Next, I will run the Vitest suite to confirm multi-byte replay and \`lagged -> snapshot -> baseline.read\` recovery.`,
      },
      {
        kind: "tool",
        id: "t-3",
        turnId: "turn-42",
        createdAtMs: NOW - 1000 * 20,
        tool: {
          id: "t-3",
          toolCallId: "call_bash_3",
          name: "bash",
          status: "awaiting_approval",
          argumentsText: JSON.stringify(
            { command: "npm test -- packages/protocol" },
            null,
            2,
          ),
          outputText: "",
          details: { command: "npm test -- packages/protocol" },
          startedAtMs: NOW - 1000 * 20,
        },
      },
      {
        kind: "assistant",
        id: "a-2",
        turnId: "turn-42",
        createdAtMs: NOW - 1000 * 10,
        streaming: true,
        modelRef: "anthropic/claude-sonnet-4-6",
        text: "Waiting for approval to execute `npm test -- packages/protocol` (中文 & 🚀 streaming preview)...",
      },
    ],
  },

  "sess-git-panel": {
    sessionId: "sess-git-panel",
    sessionEpoch: "epoch-003",
    cwd: "/Users/demo/projects/mare-gui",
    title: "Workspace Changes git diff panel",
    status: "idle",
    currentModelRef: "anthropic/claude-opus-4-6",
    currentEffort: "medium",
    currentPermissionMode: "auto",
    models: FIXTURE_MODELS,
    permissionModes: FIXTURE_PERMISSION_MODES,
    queuedInputs: [],
    items: [
      {
        kind: "user",
        id: "u-g1",
        createdAtMs: NOW - 1000 * 60 * 30,
        text: "Make sure the right-hand Workspace Changes panel handles non-git folders and binary files gracefully.",
      },
      {
        kind: "assistant",
        id: "a-g1",
        createdAtMs: NOW - 1000 * 60 * 25,
        streaming: false,
        modelRef: "anthropic/claude-opus-4-6",
        text: "Done! `ChangesSource` returns `notGitRepo: true` for non-git directories and sets `binary: true` / `truncated: true` when diffs exceed the size limit.",
      },
    ],
  },

  "sess-harness-store": {
    sessionId: "sess-harness-store",
    sessionEpoch: "epoch-004",
    cwd: "/Users/demo/projects/deepseek-harness",
    title: "Observable connection store patterns",
    status: "idle",
    currentModelRef: "anthropic/claude-sonnet-4-6",
    currentEffort: "medium",
    currentPermissionMode: "read-only",
    models: FIXTURE_MODELS,
    permissionModes: FIXTURE_PERMISSION_MODES,
    queuedInputs: [],
    items: [
      {
        kind: "user",
        id: "u-h1",
        createdAtMs: NOW - 1000 * 60 * 60 * 5,
        text: "Summarize how generation-tagged disconnects prevent stale approval replies.",
      },
      {
        kind: "assistant",
        id: "a-h1",
        createdAtMs: NOW - 1000 * 60 * 60 * 4.9,
        streaming: false,
        modelRef: "anthropic/claude-sonnet-4-6",
        text: "Each reverse request is stamped with `connectionGeneration`. When a WebSocket reconnects, the generation increments and any pending approval from the prior socket is invalidated immediately.",
      },
    ],
  },

  "sess-architecture-review": {
    sessionId: "sess-architecture-review",
    sessionEpoch: "epoch-005",
    cwd: "/Users/demo/projects/design-notes",
    title: "CDS token audit (Light & Dark)",
    status: "idle",
    currentModelRef: "faux/echo",
    currentEffort: "low",
    currentPermissionMode: "read-only",
    models: FIXTURE_MODELS,
    permissionModes: FIXTURE_PERMISSION_MODES,
    queuedInputs: [],
    items: [
      {
        kind: "user",
        id: "u-d1",
        createdAtMs: NOW - 1000 * 60 * 100,
        text: "List the core CDS surface tokens for Light and Dark modes.",
      },
      {
        kind: "assistant",
        id: "a-d1",
        createdAtMs: NOW - 1000 * 60 * 95,
        streaming: false,
        modelRef: "faux/echo",
        text: "Verified warm neutral surfaces (`--cds-surface-0` through `--cds-surface-3`), `0.5px` hairline borders, and flat Git diff backgrounds for both themes.",
      },
    ],
  },

  "sess-protocol-replay": {
    sessionId: "sess-protocol-replay",
    sessionEpoch: "epoch-006",
    cwd: "/Users/demo/projects/protocol-lab",
    title: "Lagged snapshot cursor recovery",
    status: "idle",
    currentModelRef: "anthropic/claude-sonnet-4-6",
    currentEffort: "high",
    currentPermissionMode: "auto",
    models: FIXTURE_MODELS,
    permissionModes: FIXTURE_PERMISSION_MODES,
    queuedInputs: [],
    items: [
      {
        kind: "user",
        id: "u-p1",
        createdAtMs: NOW - 1000 * 60 * 60 * 23,
        text: "Verify replay against `tests/fixtures/wire/faux-transcript.jsonl`.",
      },
      {
        kind: "assistant",
        id: "a-p1",
        createdAtMs: NOW - 1000 * 60 * 60 * 22.9,
        streaming: false,
        modelRef: "anthropic/claude-sonnet-4-6",
        text: "Replayed all 59 frames cleanly, including multi-byte Chinese/emoji `item/delta` chunks and `approval.request` -> `allow` lifecycle.",
      },
    ],
  },
};

export const FIXTURE_PENDING_INTERACTIONS: PendingInteraction[] = [
  {
    kind: "approval",
    requestId: "req-approval-42",
    sessionId: "sess-approval-review",
    turnId: "turn-42",
    approvalId: "appr-42",
    approvalKind: "tool",
    toolCallId: "call_bash_3",
    tool: "bash",
    command: "npm test -- packages/protocol",
    cwd: "/Users/demo/projects/mare-gui",
    reason: "Run unit tests in workspace via bash tool",
    sideEffect: "write",
    unconfined: false,
    receivedAtMs: NOW - 1000 * 18,
  },
  {
    kind: "questions",
    requestId: "req-question-43",
    sessionId: "sess-approval-review",
    title: "Reconnect policy",
    questions: [
      {
        question_id: "q_retry_strategy",
        header: "Auth retry behavior",
        question:
          "How should the client behave after a WebSocket 4001 token-rotation disconnect?",
        options: [
          {
            label: "Refresh token & reconnect",
            description:
              "Re-read the rotated host token file once and resume with last_seq.",
          },
          {
            label: "Prompt before reconnecting",
            description: "Show an inline banner and wait for manual retry.",
          },
        ],
        multi_select: false,
        allow_custom: true,
        allow_skip: true,
      },
    ],
    receivedAtMs: NOW - 1000 * 12,
  },
];

export const FIXTURE_CHANGES_BY_WORKSPACE: Record<
  string,
  WorkspaceChangesSnapshot
> = {
  "/Users/demo/projects/mare-gui": {
    workspaceRoot: "/Users/demo/projects/mare-gui",
    isGitRepo: true,
    notGitRepo: false,
    branch: "feat/rpc-v3-client",
    headSha: "a41c92e",
    totalAdditions: 54,
    totalDeletions: 11,
    truncated: false,
    generatedAtMs: NOW - 1000 * 10,
    files: [
      {
        path: "packages/protocol/src/utf8-buffer.ts",
        section: "unstaged",
        status: "modified",
        additions: 12,
        deletions: 3,
        binary: false,
        truncated: false,
      },
      {
        path: "packages/protocol/src/reconnect.ts",
        section: "staged",
        status: "modified",
        additions: 24,
        deletions: 8,
        binary: false,
        truncated: false,
      },
      {
        path: "packages/protocol/src/utf8-buffer.test.ts",
        section: "untracked",
        status: "untracked",
        additions: 18,
        deletions: 0,
        binary: false,
        truncated: false,
      },
    ],
  },
  "/Users/demo/projects/design-notes": {
    workspaceRoot: "/Users/demo/projects/design-notes",
    isGitRepo: false,
    notGitRepo: true,
    files: [],
    totalAdditions: 0,
    totalDeletions: 0,
    truncated: false,
    generatedAtMs: NOW - 1000 * 10,
  },
};

export const FIXTURE_PATCHES: Record<string, FilePatchResult> = {
  "packages/protocol/src/utf8-buffer.ts": {
    workspaceRoot: "/Users/demo/projects/mare-gui",
    filePath: "packages/protocol/src/utf8-buffer.ts",
    staged: false,
    patch: SAMPLE_INLINE_PATCH,
    binary: false,
    truncated: false,
    additions: 12,
    deletions: 3,
    language: "typescript",
  },
  "packages/protocol/src/reconnect.ts": {
    workspaceRoot: "/Users/demo/projects/mare-gui",
    filePath: "packages/protocol/src/reconnect.ts",
    staged: true,
    patch: `--- a/packages/protocol/src/reconnect.ts
+++ b/packages/protocol/src/reconnect.ts
@@ -12,10 +12,26 @@ export async function handleClose(code: number, ctx: ReconnectContext) {
-  if (code === 4001) {
-    ctx.setState("disconnected");
-    return;
-  }
+  if (code === 4001) {
+    // Refresh host token file once before reconnecting to avoid IP lockout.
+    const refreshed = await ctx.refreshToken();
+    if (!refreshed) {
+      ctx.setState("auth_error");
+      return;
+    }
+    ctx.setState("reconnecting");
+    await ctx.reconnectWithBackoff();
+    return;
+  }
+  if (code === 4029) {
+    ctx.setState("rate_limited");
+    return;
+  }`,
    binary: false,
    truncated: false,
    additions: 24,
    deletions: 8,
    language: "typescript",
  },
  "packages/protocol/src/utf8-buffer.test.ts": {
    workspaceRoot: "/Users/demo/projects/mare-gui",
    filePath: "packages/protocol/src/utf8-buffer.test.ts",
    staged: false,
    patch: `--- /dev/null
+++ b/packages/protocol/src/utf8-buffer.test.ts
@@ -0,0 +1,18 @@
+import { describe, expect, it } from "vitest";
+import { Utf8DeltaBuffer } from "./utf8-buffer.js";
+
+describe("Utf8DeltaBuffer", () => {
+  it("tracks multi-byte UTF-8 offsets across Chinese and emoji chunks", () => {
+    const buf = new Utf8DeltaBuffer();
+    expect(buf.append(0, "Hello ")).toBe(true);
+    expect(buf.append(6, "中文")).toBe(true);
+    expect(buf.append(12, " 🚀")).toBe(true);
+    expect(buf.toString()).toBe("Hello 中文 🚀");
+  });
+});`,
    binary: false,
    truncated: false,
    additions: 18,
    deletions: 0,
    language: "typescript",
  },
};

export const FIXTURE_FS_FILES: Record<string, string> = {
  "/Users/demo/projects/mare-gui/README.md": `# mare-gui

React + Vite + Tailwind CSS v4 frontend & Electron shell for mare 1.0.0.

Dev server runs on http://127.0.0.1:5173 by default.
`,
  "/Users/demo/projects/mare-gui/package.json": `{
  "name": "mare-gui",
  "version": "0.1.0",
  "private": true,
  "workspaces": ["packages/*", "apps/*"]
}
`,
  "/Users/demo/projects/mare-gui/packages/protocol/src/utf8-stream.ts": `export class Utf8ByteAccumulator {
  private chunks: Uint8Array[] = [];
  private byteLength = 0;
  private readonly encoder = new TextEncoder();

  append(offset: number, delta: string): boolean {
    if (offset !== this.byteLength) return false;
    const bytes = this.encoder.encode(delta);
    this.chunks.push(bytes);
    this.byteLength += bytes.byteLength;
    return true;
  }
}
`,
  "/Users/demo/projects/mare-gui/packages/protocol/src/recovery.ts": `export type SubscribeMode = "live" | "replay" | "baseline";

export interface StreamWatermark {
  sessionEpoch: string;
  lastSeq: number;
}
`,
  "/Users/demo/projects/mare-gui/packages/web/src/app/App.tsx": `export function App() {
  return null;
}
`,
  "/Users/demo/projects/design-notes/tokens.md": `# CDS Tokens

- Surface 0: #f9f9f7 (Light) / #0b0b0b (Dark)
- Surface 1: #fcfcfb (Light) / #151515 (Dark)
- Clay accent: #d97757
`,
};

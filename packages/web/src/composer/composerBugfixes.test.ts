import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type {
  ConversationView,
  ModelInfo,
  PermissionModeInfo,
  WorkspaceRef,
} from "@mare-gui/contracts";
import {
  MARE_INSERT_COMPOSER_TEXT_EVENT,
  MARE_SET_EDITOR_EVENT,
  PERMISSION_MODE_TOAST_DURATION_MS,
  PERMISSION_MODE_TOAST_ID,
  applySetEditorText,
  buildPermissionModeToastDetail,
  buildTurnCancelOptions,
  mergeInsertedComposerText,
  resolveComposerTurnState,
  tryRunLeadingSlashCommand,
} from "./ChatComposer.js";
import { SlashCommandPopover } from "./SlashCommandPopover.js";
import { SideConversationCard } from "../interactions/SideConversationCard.js";
import {
  formatSessionOutputTokens,
  resolveContextMetrics,
} from "./ContextUsagePopover.js";
import {
  MAX_PERSISTED_DRAFT_BYTES,
  MAX_PERSISTED_DRAFT_SESSIONS,
  PERSISTED_DRAFTS_STORAGE_KEY,
  clearSessionDraft,
  collectUserPromptHistory,
  flushPersistedDrafts,
  getSessionDraft,
  resetDraftMemoryForTest,
  saveSessionDraft,
  stepPromptHistory,
} from "./draftStore.js";
import {
  ModelSelector,
  partitionModels,
  shouldShowModelSearch,
} from "./ModelSelector.js";
import { ModelSelectorEffort } from "./ModelSelectorEffort.js";
import {
  PermissionModeSelector,
  isBypassPermissionMode,
  resolveNextSafePermissionMode,
} from "./PermissionModeSelector.js";
import {
  WorkspaceDirectoryPicker,
  dedupeWorkspaceDirectories,
  formatWorkspaceFolderName,
} from "./WorkspaceDirectoryPicker.js";

function makeConversation(
  overrides: Partial<ConversationView> = {},
): ConversationView {
  return {
    sessionId: "sess-1",
    cwd: "/tmp/repo",
    title: "Test Session",
    status: "idle",
    items: [],
    queuedInputs: [],
    models: [
      {
        ref: "anthropic/claude-sonnet-4-6",
        modelId: "claude-sonnet-4-6",
        provider: "anthropic",
        name: "Claude Sonnet 4.6",
        reasoning: true,
        images: true,
        available: true,
        ready: true,
        efforts: ["low", "medium", "high"],
        contextWindow: 1_000_000,
      },
    ],
    currentModelRef: "anthropic/claude-sonnet-4-6",
    permissionModes: [],
    ...overrides,
  };
}

describe("ContextUsagePopover metrics (Bug #1)", () => {
  it("keeps current context window occupancy <= 100% and strictly separate from high-cache cumulative session totals", () => {
    const conv = makeConversation({
      usage: {
        contextTokens: 41_600,
        contextWindow: 1_000_000,
        inputTokens: 78_200,
        cacheReadTokens: 838_000,
        outputTokens: 17_100,
        requests: 12,
      },
    });

    const m = resolveContextMetrics(conv);

    // Header & current context window occupancy
    expect(m.hasCurrentContext).toBe(true);
    expect(m.used).toBe(41_600);
    expect(m.freeTokens).toBe(958_400);
    expect(m.percent).toBe(4);
    expect(m.windowUsedPct).toBeCloseTo(4.16, 2);
    expect(m.windowFreePct).toBeCloseTo(95.84, 2);
    expect((m.windowUsedPct ?? 0) + (m.windowFreePct ?? 0)).toBeCloseTo(100, 6);
    expect(m.windowUsedPct).toBeLessThanOrEqual(100);
    expect(m.barUsedPct).toBeCloseTo(4.16, 2);
    expect(m.headerSummary).toBe("41.6k / 1M (4%)");

    // Cumulative session totals are computed against sessionTotalTokens (never contextWindow)
    expect(m.sessionTotalTokens).toBe(78_200 + 838_000 + 17_100);
    expect(
      m.sessionShares.inputPct +
        m.sessionShares.cachePct +
        m.sessionShares.outputPct,
    ).toBeCloseTo(100, 6);
    expect(m.cacheHitRatePct).toBe(
      Math.round((838_000 / (78_200 + 838_000)) * 100),
    );
  });

  it("clamps window occupancy cleanly when contextTokens exceeds contextWindow", () => {
    const conv = makeConversation({
      usage: {
        contextTokens: 220_000,
        contextWindow: 200_000,
        inputTokens: 500_000,
        cacheReadTokens: 1_200_000,
        outputTokens: 80_000,
      },
    });

    const m = resolveContextMetrics(conv);
    expect(m.hasCurrentContext).toBe(true);
    expect(m.percent).toBe(100);
    expect(m.windowUsedPct).toBe(100);
    expect(m.windowFreePct).toBe(0);
    expect(m.freeTokens).toBe(0);
    expect((m.windowUsedPct ?? 0) + (m.windowFreePct ?? 0)).toBe(100);
  });

  it("handles zero/missing usage gracefully", () => {
    const conv = makeConversation({ usage: undefined });
    const m = resolveContextMetrics(conv);
    expect(m.hasCurrentContext).toBe(true);
    expect(m.used).toBe(0);
    expect(m.freeTokens).toBe(1_000_000);
    expect(m.percent).toBe(0);
    expect(m.windowUsedPct).toBe(0);
    expect(m.windowFreePct).toBe(100);
    expect(m.sessionTotalTokens).toBe(0);
    expect(m.cacheHitRatePct).toBeNull();
  });

  it("marks current window occupancy unavailable instead of falling back to cumulative totals when contextTokens is omitted", () => {
    const conv = makeConversation({
      usage: {
        contextTokens: undefined,
        contextWindow: 100_000,
        inputTokens: 110_000,
        outputTokens: 20_000,
        cacheReadTokens: 45_000,
        requests: 9,
      },
    });

    const m = resolveContextMetrics(conv);
    expect(m.hasCurrentContext).toBe(false);
    expect(m.used).toBeNull();
    expect(m.freeTokens).toBeNull();
    expect(m.percent).toBeNull();
    expect(m.windowUsedPct).toBeNull();
    expect(m.windowFreePct).toBeNull();
    expect(m.arcPercent).toBe(0);
    expect(m.barUsedPct).toBe(0);
    expect(m.contextWindow).toBe(100_000);
    expect(m.headerSummary).toBe("— / 100k");
    expect(m.tooltip).toBe("Current context usage unavailable · 100k window");

    // Cumulative session totals remain intact and normalized out of sessionTotalTokens
    expect(m.sessionTotalTokens).toBe(175_000);
    expect(
      m.sessionShares.inputPct +
        m.sessionShares.cachePct +
        m.sessionShares.outputPct,
    ).toBeCloseTo(100, 6);
    expect(m.cacheHitRatePct).toBe(
      Math.round((45_000 / (110_000 + 45_000)) * 100),
    );
  });

  it("propagates optional reasoningTokens (absent, explicit 0, and positive) without altering context or session percentages", () => {
    const baseUsage = {
      contextTokens: 41_600,
      contextWindow: 1_000_000,
      inputTokens: 78_200,
      cacheReadTokens: 838_000,
      outputTokens: 17_100,
      requests: 12,
    };

    const absent = resolveContextMetrics(makeConversation({ usage: baseUsage }));
    expect(absent.reasoningTokens).toBeUndefined();
    expect(
      formatSessionOutputTokens(absent.outputTokens, absent.reasoningTokens),
    ).toBe("17.1k");

    const explicitZero = resolveContextMetrics(
      makeConversation({
        usage: {
          ...baseUsage,
          outputTokens: 120,
          reasoningTokens: 0,
        } as ConversationView["usage"],
      }),
    );
    expect(explicitZero.reasoningTokens).toBe(0);
    expect(
      formatSessionOutputTokens(
        explicitZero.outputTokens,
        explicitZero.reasoningTokens,
      ),
    ).toBe("120 (0 reasoning)");

    const positive = resolveContextMetrics(
      makeConversation({
        usage: {
          ...baseUsage,
          reasoningTokens: 4_200,
        } as ConversationView["usage"],
      }),
    );
    expect(positive.reasoningTokens).toBe(4_200);
    expect(
      formatSessionOutputTokens(positive.outputTokens, positive.reasoningTokens),
    ).toBe("17.1k (4.2k reasoning)");

    // Reasoning tokens must NEVER alter Output, Context window, or Session total percentages
    expect(positive.sessionTotalTokens).toBe(absent.sessionTotalTokens);
    expect(positive.sessionShares).toEqual(absent.sessionShares);
    expect(positive.windowUsedPct).toBe(absent.windowUsedPct);
    expect(positive.windowFreePct).toBe(absent.windowFreePct);

    // Also propagates when current contextTokens is unavailable
    const noWindowTokens = resolveContextMetrics(
      makeConversation({
        usage: {
          contextTokens: undefined,
          contextWindow: 100_000,
          inputTokens: 10_000,
          outputTokens: 2_500,
          reasoningTokens: 900,
        } as ConversationView["usage"],
      }),
    );
    expect(noWindowTokens.hasCurrentContext).toBe(false);
    expect(noWindowTokens.reasoningTokens).toBe(900);
    expect(
      formatSessionOutputTokens(
        noWindowTokens.outputTokens,
        noWindowTokens.reasoningTokens,
      ),
    ).toBe("2.5k (900 reasoning)");
  });
});

describe("ChatComposer turn-stop & cancel scoping (Bug #4 UI)", () => {
  it("keeps Stop visible during awaiting_approval while disabling mid-turn Steer", () => {
    expect(
      resolveComposerTurnState({
        status: "running",
        activeTurnId: "turn-1",
      }),
    ).toEqual({ isStoppable: true, canSteer: true });

    expect(
      resolveComposerTurnState({
        status: "awaiting_approval",
        activeTurnId: "turn-2",
      }),
    ).toEqual({ isStoppable: true, canSteer: false });

    expect(
      resolveComposerTurnState({
        status: "idle",
        activeTurnId: "turn-3",
      }),
    ).toEqual({ isStoppable: true, canSteer: false });

    expect(
      resolveComposerTurnState({
        status: "idle",
        activeTurnId: undefined,
      }),
    ).toEqual({ isStoppable: false, canSteer: false });

    expect(
      resolveComposerTurnState({
        status: "error",
        activeTurnId: "turn-stale",
      }),
    ).toEqual({ isStoppable: false, canSteer: false });
  });

  it("preserves sessionId, activeTurnId, and verbatim string SessionEpoch while preserving queue", () => {
    // Leading-zero numeric string epochs must stay verbatim strings (never coerced to 7)
    expect(
      buildTurnCancelOptions({
        sessionId: "sess-1",
        activeTurnId: "turn-42",
        sessionEpoch: "007",
      }),
    ).toEqual({
      clearQueue: false,
      sessionId: "sess-1",
      turnId: "turn-42",
      expectedEpoch: "007",
    });

    // Opaque non-numeric string epochs must be preserved verbatim (never dropped)
    expect(
      buildTurnCancelOptions({
        sessionId: "sess-2",
        activeTurnId: "turn-99",
        sessionEpoch: "ep-42",
      }),
    ).toEqual({
      clearQueue: false,
      sessionId: "sess-2",
      turnId: "turn-99",
      expectedEpoch: "ep-42",
    });

    // Numeric epochs (if supplied directly) are preserved as-is
    expect(
      buildTurnCancelOptions({
        sessionId: "sess-3",
        activeTurnId: "turn-100",
        sessionEpoch: 12,
      }),
    ).toEqual({
      clearQueue: false,
      sessionId: "sess-3",
      turnId: "turn-100",
      expectedEpoch: 12,
    });

    expect(buildTurnCancelOptions(null)).toEqual({ clearQueue: false });
  });
});

function makeModel(overrides: Partial<ModelInfo> & { ref: string; name: string }): ModelInfo {
  return {
    modelId: overrides.ref.split("/")[1] ?? overrides.ref,
    provider: overrides.ref.split("/")[0] ?? "anthropic",
    reasoning: true,
    images: true,
    available: true,
    ready: true,
    efforts: ["low", "medium", "high"],
    contextWindow: 200_000,
    ...overrides,
  };
}

describe("ModelSelector partitioning & search visibility", () => {
  it("partitions ready models first and tucks unauthenticated/unavailable models into the collapsed disclosure list", () => {
    const models: ModelInfo[] = [
      makeModel({
        ref: "anthropic/claude-fable-5-1",
        name: "Claude Fable 5.1",
        available: false,
        ready: false,
        unavailableReason: "missing ANTHROPIC_API_KEY",
      }),
      makeModel({
        ref: "openai/gpt-5.4",
        name: "GPT-5.4",
        available: true,
        ready: true,
      }),
      makeModel({
        ref: "google/gemini-3-pro",
        name: "Gemini 3 Pro",
        available: true,
        ready: false,
        readyReason: "provider auth expired",
      }),
      makeModel({
        ref: "anthropic/claude-sonnet-4-6",
        name: "Claude Sonnet 4.6",
        available: true,
        ready: true,
      }),
    ];

    const { available, unavailable } = partitionModels(models);

    expect(available.map((m) => m.ref)).toEqual([
      "openai/gpt-5.4",
      "anthropic/claude-sonnet-4-6",
    ]);
    expect(unavailable.map((m) => m.ref)).toEqual([
      "anthropic/claude-fable-5-1",
      "google/gemini-3-pro",
    ]);
  });

  it("only shows the model search input when more than 10 ready models exist or a search query is active", () => {
    // Even if many unavailable models exist, <= 10 ready models keeps the popover clean without a search bar
    expect(shouldShowModelSearch(4, "")).toBe(false);
    expect(shouldShowModelSearch(10, "")).toBe(false);
    expect(shouldShowModelSearch(11, "")).toBe(true);
    expect(shouldShowModelSearch(3, "sonnet")).toBe(true);
  });
});

function makeWorkspace(
  rootPath: string,
  overrides: Partial<WorkspaceRef> = {},
): WorkspaceRef {
  const name = formatWorkspaceFolderName(rootPath);
  return {
    id: rootPath,
    rootPath,
    name,
    trusted: true,
    ...overrides,
  };
}

describe("WorkspaceDirectoryPicker helpers & visibility", () => {
  it("formats workspace folder basenames cleanly across POSIX, Windows, trailing slashes, and empty values", () => {
    expect(formatWorkspaceFolderName("/Users/alice/projects/mare-gui")).toBe(
      "mare-gui",
    );
    expect(formatWorkspaceFolderName("/Users/alice/LLM-Test///")).toBe(
      "LLM-Test",
    );
    expect(formatWorkspaceFolderName("C:\\Users\\alice\\repos\\demo\\")).toBe(
      "demo",
    );
    expect(formatWorkspaceFolderName("/")).toBe("/");
    expect(formatWorkspaceFolderName(null)).toBe("Choose folder");
    expect(formatWorkspaceFolderName("   ", "Fallback")).toBe("Fallback");
  });

  it("deduplicates workspaces by normalized path and prepends an unregistered active currentPath", () => {
    const workspaces: WorkspaceRef[] = [
      makeWorkspace("/Users/alice/projects/mare-gui"),
      makeWorkspace("/Users/alice/projects/mare-gui/"),
      makeWorkspace("/Users/alice/Desktop/LLM-Test"),
    ];

    const entries = dedupeWorkspaceDirectories(
      workspaces,
      "/Users/alice/Desktop/Other-Repo/",
    );

    expect(entries.map((e) => e.normalizedPath)).toEqual([
      "/Users/alice/Desktop/Other-Repo",
      "/Users/alice/projects/mare-gui",
      "/Users/alice/Desktop/LLM-Test",
    ]);
    expect(entries.map((e) => e.name)).toEqual([
      "Other-Repo",
      "mare-gui",
      "LLM-Test",
    ]);
  });

  it("renders nothing when visible is false and renders the folder basename pill when visible is true", () => {
    const workspaces = [makeWorkspace("/Users/alice/projects/mare-gui")];
    const noop = async () => {};

    const hiddenHtml = renderToStaticMarkup(
      createElement(WorkspaceDirectoryPicker, {
        visible: false,
        currentPath: "/Users/alice/projects/mare-gui",
        workspaces,
        onSelectDirectory: noop,
      }),
    );
    expect(hiddenHtml).toBe("");

    const visibleHtml = renderToStaticMarkup(
      createElement(WorkspaceDirectoryPicker, {
        visible: true,
        currentPath: "/Users/alice/projects/mare-gui",
        workspaces,
        onSelectDirectory: noop,
      }),
    );
    expect(visibleHtml).toContain('data-testid="composer-workspace-picker"');
    expect(visibleHtml).toContain("mare-gui");

    const emptyPathHtml = renderToStaticMarkup(
      createElement(WorkspaceDirectoryPicker, {
        visible: true,
        currentPath: null,
        workspaces: [],
        onSelectDirectory: noop,
      }),
    );
    expect(emptyPathHtml).toContain('data-testid="composer-workspace-picker"');
    expect(emptyPathHtml).toContain("Choose folder");
  });
});

function createMemoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear() {
      map.clear();
    },
    getItem(key: string) {
      return map.get(key) ?? null;
    },
    key(index: number) {
      return Array.from(map.keys())[index] ?? null;
    },
    removeItem(key: string) {
      map.delete(key);
    },
    setItem(key: string, value: string) {
      map.set(key, value);
    },
  };
}

describe("Draft persistence across reloads (UX 2.1)", () => {
  it("persists per-session text drafts to localStorage, enforces 50-session & 64 KiB caps, and cleans up on clear", () => {
    const prevStorage = (globalThis as { localStorage?: Storage }).localStorage;
    const storage = createMemoryStorage();
    Object.defineProperty(globalThis, "localStorage", {
      value: storage,
      configurable: true,
      writable: true,
    });

    try {
      resetDraftMemoryForTest();
      saveSessionDraft("sess-reload-1", {
        text: "unsent draft before Cmd+R",
        attachments: [],
      });
      flushPersistedDrafts();

      // Simulate cold Cmd+R reload by clearing in-memory draft caches
      resetDraftMemoryForTest();
      expect(getSessionDraft("sess-reload-1").text).toBe(
        "unsent draft before Cmd+R",
      );

      // Clearing removes from localStorage immediately
      clearSessionDraft("sess-reload-1");
      expect(storage.getItem(PERSISTED_DRAFTS_STORAGE_KEY)).toBeNull();
      resetDraftMemoryForTest();
      expect(getSessionDraft("sess-reload-1").text).toBe("");

      // Enforce 64 KiB per-draft cap and 50-session cap
      const hugeText = "x".repeat(MAX_PERSISTED_DRAFT_BYTES + 2048);
      saveSessionDraft("sess-huge", { text: hugeText, attachments: [] });
      for (let i = 0; i < MAX_PERSISTED_DRAFT_SESSIONS + 5; i += 1) {
        saveSessionDraft(`sess-cap-${i}`, { text: `draft-${i}`, attachments: [] });
      }
      flushPersistedDrafts();

      const raw = storage.getItem(PERSISTED_DRAFTS_STORAGE_KEY);
      expect(raw).not.toBeNull();
      const parsed = JSON.parse(raw!) as Record<string, { text: string }>;
      expect(Object.keys(parsed).length).toBeLessThanOrEqual(
        MAX_PERSISTED_DRAFT_SESSIONS,
      );

      // Verify oversized draft truncation directly
      resetDraftMemoryForTest();
      storage.clear();
      saveSessionDraft("sess-oversize", { text: hugeText, attachments: [] });
      flushPersistedDrafts();
      resetDraftMemoryForTest();
      expect(
        new TextEncoder().encode(getSessionDraft("sess-oversize").text).byteLength,
      ).toBeLessThanOrEqual(MAX_PERSISTED_DRAFT_BYTES);
    } finally {
      resetDraftMemoryForTest();
      if (prevStorage === undefined) {
        delete (globalThis as { localStorage?: Storage }).localStorage;
      } else {
        Object.defineProperty(globalThis, "localStorage", {
          value: prevStorage,
          configurable: true,
          writable: true,
        });
      }
    }
  });
});

describe("Prompt history navigation (ArrowUp / ArrowDown)", () => {
  it("cycles through prior user prompts and restores the live draft on ArrowDown past latest", () => {
    const conv = makeConversation({
      items: [
        { id: "u1", kind: "user", text: "first question", createdAtMs: 1 },
        {
          id: "a1",
          kind: "assistant",
          text: "answer 1",
          streaming: false,
          createdAtMs: 2,
        },
        { id: "u2", kind: "user", text: "second question", createdAtMs: 3 },
        { id: "u3", kind: "user", text: "second question", createdAtMs: 4 },
        { id: "u4", kind: "user", text: "third question", createdAtMs: 5 },
      ],
    });

    const history = collectUserPromptHistory(conv);
    expect(history).toEqual([
      "first question",
      "second question",
      "third question",
    ]);

    let state = { index: -1, liveDraft: "" };

    const s1 = stepPromptHistory(state, "up", history, "");
    expect(s1.handled).toBe(true);
    expect(s1.nextText).toBe("third question");
    state = s1.nextState;

    const s2 = stepPromptHistory(state, "up", history, s1.nextText);
    expect(s2.nextText).toBe("second question");
    state = s2.nextState;

    const s3 = stepPromptHistory(state, "up", history, s2.nextText);
    expect(s3.nextText).toBe("first question");
    state = s3.nextState;

    // Clamps at oldest
    const s4 = stepPromptHistory(state, "up", history, s3.nextText);
    expect(s4.nextText).toBe("first question");
    state = s4.nextState;

    // Forward back through history and finally restore live draft
    const d1 = stepPromptHistory(state, "down", history, s4.nextText);
    expect(d1.nextText).toBe("second question");
    state = d1.nextState;

    const d2 = stepPromptHistory(state, "down", history, d1.nextText);
    expect(d2.nextText).toBe("third question");
    state = d2.nextState;

    const d3 = stepPromptHistory(state, "down", history, d2.nextText);
    expect(d3.handled).toBe(true);
    expect(d3.nextState.index).toBe(-1);
    expect(d3.nextText).toBe("");
  });
});

describe("Bypass safety, accessible labels & calm 0-1% context ring", () => {
  const modes: PermissionModeInfo[] = [
    {
      name: "read-only",
      label: "Read only",
      level: "read-only",
      like: "read-only",
      desc: "Read files only",
      current: false,
    },
    {
      name: "workspace-write",
      label: "Auto",
      level: "workspace-write",
      like: "auto",
      desc: "Write in workspace",
      current: true,
    },
    {
      name: "full-access",
      label: "Bypass permissions",
      level: "full-access",
      like: "full-access",
      desc: "Accepts all permissions",
      current: false,
    },
  ];

  it("Shift+Tab cycles safely between Read only and Auto and NEVER silently enters Bypass", () => {
    expect(isBypassPermissionMode(modes[2])).toBe(true);
    expect(isBypassPermissionMode(modes[1])).toBe(false);

    // Auto -> Read only (skips full-access/Bypass!)
    expect(resolveNextSafePermissionMode(modes, "workspace-write")?.name).toBe(
      "read-only",
    );
    // Read only -> Auto (never enters Bypass!)
    expect(resolveNextSafePermissionMode(modes, "read-only")?.name).toBe(
      "workspace-write",
    );
    // If already in Bypass, Shift+Tab exits safely to Read only
    expect(resolveNextSafePermissionMode(modes, "full-access")?.name).toBe(
      "read-only",
    );
  });

  it("renders value-inclusive aria-labels on chin triggers and danger marker on Bypass mode", () => {
    const autoHtml = renderToStaticMarkup(
      createElement(PermissionModeSelector, {
        modes,
        currentModeName: "workspace-write",
        onSelect: () => {},
      }),
    );
    expect(autoHtml).toContain('aria-label="Permission mode: Auto"');
    expect(autoHtml).not.toContain('data-bypass-mode="true"');

    const bypassHtml = renderToStaticMarkup(
      createElement(PermissionModeSelector, {
        modes,
        currentModeName: "full-access",
        onSelect: () => {},
      }),
    );
    expect(bypassHtml).toContain(
      'aria-label="Permission mode: Bypass permissions"',
    );
    expect(bypassHtml).toContain('data-bypass-mode="true"');
    expect(bypassHtml).toContain("text-[var(--cds-text-secondary)]");
    expect(bypassHtml).not.toContain("cds-text-danger");
    expect(bypassHtml).not.toContain("#d03b3b");

    const modelHtml = renderToStaticMarkup(
      createElement(ModelSelector, {
        models: [
          makeModel({
            ref: "anthropic/claude-sonnet-4-6",
            name: "Claude Sonnet 4.6",
          }),
        ],
        currentModelRef: "anthropic/claude-sonnet-4-6",
        onSelect: () => {},
      }),
    );
    expect(modelHtml).toContain('aria-label="Model: Claude Sonnet 4.6"');
    expect(modelHtml).toContain("outline-none");
    expect(modelHtml).toContain("focus-visible:ring-1");

    const effortHtml = renderToStaticMarkup(
      createElement(ModelSelectorEffort, {
        supportedEfforts: ["low", "medium", "high"],
        currentEffort: "medium",
        onSelect: () => {},
      }),
    );
    expect(effortHtml).toContain('aria-label="Reasoning effort: Medium"');
    expect(effortHtml).toContain("outline-none");
    expect(effortHtml).toContain("focus-visible:ring-1");
  });

  it("keeps context ring arc empty at 0-1% to avoid a tiny spinner-like sliver", () => {
    const tinyConv = makeConversation({
      usage: {
        contextTokens: 8_000,
        contextWindow: 1_000_000,
        inputTokens: 8_000,
        outputTokens: 100,
      },
    });
    const m = resolveContextMetrics(tinyConv);
    expect(m.percent).toBe(1);
    expect(m.arcPercent).toBe(0);
  });

  it("merges mare:insert-composer-text snippets cleanly onto empty or active drafts", () => {
    expect(MARE_INSERT_COMPOSER_TEXT_EVENT).toBe("mare:insert-composer-text");
    expect(mergeInsertedComposerText("", "@src/calc.py:L4-L12 ")).toBe(
      "@src/calc.py:L4-L12 ",
    );
    expect(mergeInsertedComposerText("Explain", "@src/calc.py:L4-L12 ")).toBe(
      "Explain @src/calc.py:L4-L12 ",
    );
    expect(mergeInsertedComposerText("Explain ", "@src/calc.py ")).toBe(
      "Explain @src/calc.py ",
    );
    expect(mergeInsertedComposerText("Line 1\n", "@src/calc.py ")).toBe(
      "Line 1\n@src/calc.py ",
    );
    expect(mergeInsertedComposerText("Keep as-is", "")).toBe("Keep as-is");
  });

  it("builds stable id='permission-mode' Shift+Tab toast payloads and keeps Auto/Read only neutral in chin", () => {
    expect(buildPermissionModeToastDetail(modes[1]!)).toEqual({
      id: PERMISSION_MODE_TOAST_ID,
      tone: "info",
      message: "Permission mode: Auto",
      durationMs: PERMISSION_MODE_TOAST_DURATION_MS,
    });
    expect(PERMISSION_MODE_TOAST_ID).toBe("permission-mode");
    expect(PERMISSION_MODE_TOAST_DURATION_MS).toBe(1600);

    // Closed-state Read only & Auto triggers must stay neutral gray (no colored text/icons)
    const readOnlyHtml = renderToStaticMarkup(
      createElement(PermissionModeSelector, {
        modes,
        currentModeName: "read-only",
        onSelect: () => {},
      }),
    );
    expect(readOnlyHtml).toContain("text-[var(--cds-text-secondary)]");
    expect(readOnlyHtml).not.toContain("text-[var(--cds-text-danger");
  });
});

describe("Slash command dispatch, ui.set_editor, popover tags & /btw side card", () => {
  it("dispatches leading /btw via runSlashCommand, falls through for /Users/... when handled:false, and preserves draft on error", async () => {
    const calls: Array<{ line: string; opts?: unknown }> = [];

    const handledRes = await tryRunLeadingSlashCommand({
      currentText: "/btw what is prompt caching?",
      attachments: [],
      steer: false,
      canSteer: false,
      actions: {
        runSlashCommand: async (line, opts) => {
          calls.push({ line, opts });
          return { handled: true };
        },
      },
    });
    expect(handledRes).toEqual({ kind: "handled", switchedSessionId: undefined });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.line).toBe("/btw what is prompt caching?");
    expect(calls[0]?.opts).toEqual({
      draftText: "/btw what is prompt caching?",
      delivery: "prompt",
    });
    expect(
      (calls[0]?.opts as Record<string, unknown>)?.content,
    ).toBeUndefined();

    // Image attachments pass array `content` and schema-compliant `images` with `type: "image"`
    const imgCalls: Array<{ line: string; opts?: unknown }> = [];
    const imgRes = await tryRunLeadingSlashCommand({
      currentText: "/btw inspect this screenshot",
      attachments: [
        {
          id: "att-img-1",
          kind: "image",
          name: "shot.png",
          mime: "image/png",
          size: 12,
          dataBase64: "iVBORw0KGgo=",
          path: "/tmp/shot.png",
        },
      ],
      steer: false,
      canSteer: false,
      actions: {
        runSlashCommand: async (line, opts) => {
          imgCalls.push({ line, opts });
          return { handled: true };
        },
      },
    });
    expect(imgRes).toEqual({ kind: "handled", switchedSessionId: undefined });
    const imgOpts = imgCalls[0]?.opts as {
      content?: unknown;
      images?: unknown;
    };
    expect(Array.isArray(imgOpts.content)).toBe(true);
    expect(imgOpts.images).toEqual([
      {
        type: "image",
        mime: "image/png",
        data: "iVBORw0KGgo=",
        path: "/tmp/shot.png",
      },
    ]);

    // Non-command POSIX path falls through to sendPrompt when host returns { handled: false }
    const fallthroughRes = await tryRunLeadingSlashCommand({
      currentText: "/Users/foo/bar.ts explain this file",
      attachments: [],
      steer: false,
      canSteer: false,
      actions: {
        runSlashCommand: async () => ({ handled: false }),
      },
    });
    expect(fallthroughRes).toEqual({ kind: "fallthrough" });

    // Error returned from runSlashCommand returns kind: "error" so composer preserves the user's draft
    const errorRes = await tryRunLeadingSlashCommand({
      currentText: "/compact",
      attachments: [],
      steer: false,
      canSteer: false,
      actions: {
        runSlashCommand: async () => ({
          handled: true,
          error: "Nothing to compact yet",
        }),
      },
    });
    expect(errorRes).toEqual({
      kind: "error",
      error: "Nothing to compact yet",
    });

    // Thrown exception also preserves the user's draft as kind: "error"
    const thrownRes = await tryRunLeadingSlashCommand({
      currentText: "/btw test",
      attachments: [],
      steer: false,
      canSteer: false,
      actions: {
        runSlashCommand: async () => {
          throw new Error("RPC timeout");
        },
      },
    });
    expect(thrownRes).toEqual({ kind: "error", error: "RPC timeout" });

    // Regular prose without leading slash never calls runSlashCommand
    let calledForProse = false;
    const proseRes = await tryRunLeadingSlashCommand({
      currentText: "Explain /btw to me",
      attachments: [],
      steer: false,
      canSteer: false,
      actions: {
        runSlashCommand: async () => {
          calledForProse = true;
          return { handled: true };
        },
      },
    });
    expect(proseRes).toEqual({ kind: "fallthrough" });
    expect(calledForProse).toBe(false);
  });

  it("applies ui.set_editor text updates cleanly for replace, prepend, and keepDraft modes", () => {
    expect(MARE_SET_EDITOR_EVENT).toBe("mare:ui-set-editor");
    expect(applySetEditorText("old", { text: "new" })).toBe("new");
    expect(applySetEditorText("existing", { text: "prefix ", prepend: true })).toBe(
      "prefix existing",
    );
    expect(
      applySetEditorText("my draft", { text: "ignored", keepDraft: true }),
    ).toBe("my draft");
    expect(
      applySetEditorText("   ", { text: "prefill", keepDraft: true }),
    ).toBe("prefill");
  });

  it("filters localOnly commands and renders subtle source tags in SlashCommandPopover", () => {
    const html = renderToStaticMarkup(
      createElement(SlashCommandPopover, {
        query: "",
        commands: [
          {
            name: "btw",
            description: "Ask a side question",
            args: "[question]",
            source: "built-in",
          },
          {
            name: "skill:zot",
            description: "Search Zotero library",
            source: "skill",
          },
          {
            name: "tui-only-cmd",
            description: "Should be filtered out",
            localOnly: true,
            source: "built-in",
          },
        ],
        selectedIndex: 0,
        onSelect: () => {},
        onHoverIndex: () => {},
        onDismiss: () => {},
      }),
    );

    expect(html).toContain("/btw");
    expect(html).toContain("/skill:zot");
    expect(html).toContain("built-in");
    expect(html).toContain("skill");
    expect(html).not.toContain("tui-only-cmd");
  });

  it("renders floating multi-turn SideConversationCard with Side chat header, user bubble, reasoning collapsible, Markdown answer, Follow up input, and Clear/Close buttons", () => {
    const html = renderToStaticMarkup(
      createElement(SideConversationCard, {
        sideConversation: {
          id: "side-1",
          sessionId: "sess-1",
          model: "gpt-6.3-astra",
          selected: true,
          status: "settled",
          turns: [
            {
              turnId: "t-1",
              prompt: "What does store=false do?",
              reasoning: "Checking Responses API prefix caching semantics.",
              answer:
                "It avoids server-side storage while keeping `prompt_cache_key` prefix cache.",
              status: "settled",
            },
            {
              turnId: "t-2",
              prompt: "And does it support follow-ups?",
              reasoning: "",
              answer: "Yes, multi-turn follow-ups stay isolated in Side chat.",
              activeToolName: "read_file",
              status: "streaming",
            },
          ],
        },
        onSendFollowUp: async () => ({ ok: true }),
        onCancelTurn: async () => {},
        onClear: async () => {},
        onClose: () => {},
      }),
    );

    expect(html).toContain("Side chat");
    expect(html).toContain("gpt-6.3-astra");
    expect(html).toContain("What does store=false do?");
    expect(html).toContain("Checking Responses API prefix caching semantics.");
    expect(html).toContain("prompt_cache_key");
    expect(html).toContain("And does it support follow-ups?");
    expect(html).toContain("Running read_file");
    expect(html).toContain('placeholder="Follow up..."');
    expect(html).toContain('aria-label="Clear side chat"');
    expect(html).toContain('aria-label="Close side chat"');
    expect(html).toContain('aria-label="Stop side response"');
  });
});

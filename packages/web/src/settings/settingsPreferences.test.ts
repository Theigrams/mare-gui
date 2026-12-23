import { describe, expect, it } from "vitest";
import type {
  ChangesSource,
  ConnectionState,
  DesktopBridge,
  JsonRpcMessage,
  RpcTransport,
  Unsubscribe,
  WorkspaceChangesSnapshot,
} from "@mare-gui/contracts";
import { createLiveAppController } from "../store/index.js";
import {
  classifyNetworkPermission,
  extractNetworkAllowlistHosts,
  formatSettingsPermissionLabel,
  parseNetworkAllowlistInput,
  serializeNetworkAllowlist,
} from "./networkPermission.js";
import {
  AUTO_TITLE_ENABLED_OPTION_KEY,
  AUTO_TITLE_MODEL_OPTION_KEY,
  DEFAULT_PREFERENCES,
  PREFERENCES_STORAGE_KEY,
  TRANSCRIPT_WIDTH_PX,
  applyPreferencesToDocument,
  loadPreferences,
  updateUserPreferences,
  resetUserPreferences,
} from "./preferences.js";

describe("Settings helpers (F-3, V-3, B-17)", () => {
  it("F-3: classifies 3-state network permission and round-trips allowlist hosts", () => {
    expect(classifyNetworkPermission(false)).toEqual({ mode: "off" });
    expect(classifyNetworkPermission(null)).toEqual({ mode: "off" });
    expect(classifyNetworkPermission(undefined)).toEqual({ mode: "off" });
    expect(classifyNetworkPermission(true)).toEqual({ mode: "open" });

    const objAllowlist = { allow: ["api.github.com", "registry.npmjs.org"] };
    expect(classifyNetworkPermission(objAllowlist)).toEqual({
      mode: "custom",
      allowlist: objAllowlist,
    });
    expect(extractNetworkAllowlistHosts(objAllowlist)).toEqual([
      "api.github.com",
      "registry.npmjs.org",
    ]);
    expect(extractNetworkAllowlistHosts(["example.com"])).toEqual([
      "example.com",
    ]);

    const parsed = parseNetworkAllowlistInput(
      "api.github.com, registry.npmjs.org\napi.github.com; docs.rs ",
    );
    expect(parsed).toEqual([
      "api.github.com",
      "registry.npmjs.org",
      "docs.rs",
    ]);

    expect(serializeNetworkAllowlist(parsed)).toEqual({ allow: parsed });
    expect(
      serializeNetworkAllowlist(parsed, { hosts: ["old.com"], strict: true }),
    ).toEqual({ hosts: parsed, strict: true });
    expect(serializeNetworkAllowlist(parsed, ["old.com"])).toEqual(parsed);
  });

  it("V-3: formats permission mode labels cleanly without uppercase AUTO", () => {
    expect(formatSettingsPermissionLabel({ name: "auto", label: "AUTO" })).toBe(
      "Auto",
    );
    expect(
      formatSettingsPermissionLabel({ name: "read-only", label: "READ ONLY" }),
    ).toBe("Read only");
    expect(
      formatSettingsPermissionLabel({ name: "bypass", label: "BYPASS" }),
    ).toBe("Bypass");
    expect(
      formatSettingsPermissionLabel({
        name: "full-access",
        label: "FULL ACCESS",
      }),
    ).toBe("Bypass");
    expect(
      formatSettingsPermissionLabel({ name: "custom", label: "CUSTOM MODE" }),
    ).toBe("Custom mode");
  });

  it("B-17: normalizes codeFont & transcriptWidth preferences and applies CSS variables", () => {
    const props = new Map<string, string>();
    const prevDoc = (globalThis as { document?: unknown }).document;
    (globalThis as { document?: unknown }).document = {
      documentElement: {
        dataset: {} as Record<string, string>,
        style: {
          fontSize: "",
          setProperty: (k: string, v: string) => props.set(k, v),
          removeProperty: (k: string) => props.delete(k),
        },
      },
    };

    try {
      const updated = updateUserPreferences({
        codeFont: "JetBrains Mono",
        transcriptWidth: "wide",
      });
      expect(updated.codeFont).toBe("JetBrains Mono");
      expect(updated.transcriptWidth).toBe("wide");
      expect(props.get("--cds-transcript-max-width")).toBe(
        TRANSCRIPT_WIDTH_PX.wide,
      );
      expect(props.get("--cds-code-font")).toContain("JetBrains Mono");

      applyPreferencesToDocument({
        ...DEFAULT_PREFERENCES,
        codeFont: "",
        transcriptWidth: "narrow",
      });
      expect(props.get("--cds-transcript-max-width")).toBe("680px");
      expect(props.has("--cds-code-font")).toBe(false);

      const reset = resetUserPreferences();
      expect(reset.transcriptWidth).toBe("medium");
      expect(reset.codeFont).toBe("");
    } finally {
      if (prevDoc === undefined) {
        delete (globalThis as { document?: unknown }).document;
      } else {
        (globalThis as { document?: unknown }).document = prevDoc;
      }
    }
  });

  it("persists and normalizes autoTitleEnabled and autoTitleModel preferences via localStorage", () => {
    const store = new Map<string, string>();
    const prevWin = (globalThis as { window?: unknown }).window;
    (globalThis as { window?: unknown }).window = {
      localStorage: {
        getItem: (key: string) => store.get(key) ?? null,
        setItem: (key: string, value: string) => store.set(key, value),
      },
    };

    try {
      expect(DEFAULT_PREFERENCES.autoTitleEnabled).toBe(true);
      expect(DEFAULT_PREFERENCES.autoTitleModel).toBe("");

      const updated = updateUserPreferences({
        autoTitleEnabled: false,
        autoTitleModel: "  openai/gpt-5.4-mini  ",
      });
      expect(updated.autoTitleEnabled).toBe(false);
      expect(updated.autoTitleModel).toBe("openai/gpt-5.4-mini");

      const persistedRaw = store.get(PREFERENCES_STORAGE_KEY);
      expect(persistedRaw).toBeTruthy();
      expect(loadPreferences()).toMatchObject({
        autoTitleEnabled: false,
        autoTitleModel: "openai/gpt-5.4-mini",
      });

      // Invalid stored types fall back cleanly to defaults
      store.set(
        PREFERENCES_STORAGE_KEY,
        JSON.stringify({ autoTitleEnabled: "yes", autoTitleModel: 42 }),
      );
      expect(loadPreferences()).toMatchObject({
        autoTitleEnabled: true,
        autoTitleModel: "",
      });

      const reset = resetUserPreferences();
      expect(reset.autoTitleEnabled).toBe(true);
      expect(reset.autoTitleModel).toBe("");
    } finally {
      if (prevWin === undefined) {
        delete (globalThis as { window?: unknown }).window;
      } else {
        (globalThis as { window?: unknown }).window = prevWin;
      }
    }
  });

  it("syncs auto-title options via options.set only when plugin exists and updates both active + sidebar title on session/named", async () => {
    const emptyChanges: WorkspaceChangesSnapshot = {
      workspaceRoot: "/ws/app",
      isGitRepo: true,
      notGitRepo: false,
      files: [],
      totalAdditions: 0,
      totalDeletions: 0,
      truncated: false,
      generatedAtMs: Date.now(),
    };
    const changes: ChangesSource = {
      listChanges: async (root) => ({ ...emptyChanges, workspaceRoot: root }),
      getFilePatch: async (root, filePath, staged = false) => ({
        workspaceRoot: root,
        filePath,
        staged,
        patch: "",
        binary: false,
        truncated: false,
        additions: 0,
        deletions: 0,
      }),
    };
    const desktop: DesktopBridge = {
      platform: "darwin",
      isElectron: false,
      homeDir: "/Users/alice",
      pickDirectory: async () => null,
      openExternal: async () => {},
      openInEditor: async () => {},
      rpcInvoke: async () => {},
      onRpcMessage: () => () => {},
      changes,
      theme: {
        getPreference: () => "system",
        getResolved: () => "light",
        setPreference: () => {},
        onResolvedChange: () => () => {},
      },
      windowControls: {
        minimize: async () => {},
        toggleMaximize: async () => {},
        close: async () => {},
        isMaximized: async () => false,
        isFullScreen: async () => false,
      },
    };

    const runScenario = async (hasAutoTitlePlugin: boolean) => {
      let state: ConnectionState = "disconnected";
      const msgHandlers = new Set<(m: JsonRpcMessage) => void>();
      const stateHandlers = new Set<(s: ConnectionState) => void>();
      const optionSetCalls: Array<Record<string, unknown>> = [];

      const transport: RpcTransport = {
        getState: () => state,
        async connect() {
          state = "ready";
          for (const h of stateHandlers) h(state);
        },
        async disconnect() {
          state = "disconnected";
          for (const h of stateHandlers) h(state);
        },
        async send(message) {
          if (!("method" in message) || !("id" in message)) return;
          const { id, method, params } = message as {
            id: number | string;
            method: string;
            params?: Record<string, unknown>;
          };
          const reply = (result: unknown) => {
            queueMicrotask(() => {
              for (const h of msgHandlers) {
                h({ jsonrpc: "2.0", id, result });
              }
            });
          };
          switch (method) {
            case "initialize":
              reply({
                protocol_version: "3.2",
                server: { name: "mare", version: "1.2.2" },
                session: {
                  session_id: "s-1",
                  session_epoch: "ep-1",
                  cwd: "/ws/app",
                  name: null,
                },
              });
              return;
            case "session.list":
              reply({
                data: [
                  {
                    session_id: "s-1",
                    session_epoch: "ep-1",
                    cwd: "/ws/app",
                    name: null,
                    loaded: true,
                    status: "idle",
                  },
                ],
              });
              return;
            case "events.subscribe":
              reply({
                session_id: "s-1",
                session_epoch: "ep-1",
                mode: "live",
                seq: 1,
              });
              return;
            case "config.describe":
              reply({
                options: hasAutoTitlePlugin
                  ? {
                      [AUTO_TITLE_ENABLED_OPTION_KEY]: {
                        type: "boolean",
                        default: true,
                        effective: true,
                      },
                      [AUTO_TITLE_MODEL_OPTION_KEY]: {
                        type: "string",
                        default: "",
                        effective: "",
                      },
                    }
                  : {},
              });
              return;
            case "options.set":
              optionSetCalls.push(params ?? {});
              reply({ ok: true });
              return;
            case "llm.list_models":
            case "permissions.list_modes":
            case "commands.list":
              reply({ data: [] });
              return;
            default:
              reply({});
              return;
          }
        },
        onMessage(handler): Unsubscribe {
          msgHandlers.add(handler);
          return () => msgHandlers.delete(handler);
        },
        onStateChange(handler): Unsubscribe {
          stateHandlers.add(handler);
          return () => stateHandlers.delete(handler);
        },
      };

      const controller = createLiveAppController({
        desktop,
        transport,
        autoConnect: false,
        changesPanelOpen: false,
      });
      await controller.connect();
      // Let microtask options.set settle
      await new Promise((r) => setTimeout(r, 15));

      updateUserPreferences({
        autoTitleEnabled: false,
        autoTitleModel: "openai/gpt-5.4-mini",
      });
      await new Promise((r) => setTimeout(r, 15));

      // Emit mare-gui-auto-title/session-named notification (live RPC push from bundled plugin)
      // and verify active conversation + sidebar summary both update immediately
      for (const h of msgHandlers) {
        h({
          jsonrpc: "2.0",
          method: "event",
          params: {
            session_id: "s-1",
            session_epoch: "ep-1",
            seq: 1,
            type: "mare-gui-auto-title/session-named",
            data: { session_id: "s-1", name: "Fix cache invalidation" },
          },
        });
      }
      await new Promise((r) => setTimeout(r, 5));
      const snap = controller.getState();
      await controller.disconnect();
      return { optionSetCalls, snap };
    };

    try {
      resetUserPreferences();
      const withPlugin = await runScenario(true);
      expect(withPlugin.optionSetCalls).toEqual([
        {
          session_id: "s-1",
          values: {
            [AUTO_TITLE_ENABLED_OPTION_KEY]: true,
            [AUTO_TITLE_MODEL_OPTION_KEY]: "",
          },
        },
        {
          session_id: "s-1",
          values: {
            [AUTO_TITLE_ENABLED_OPTION_KEY]: false,
            [AUTO_TITLE_MODEL_OPTION_KEY]: "openai/gpt-5.4-mini",
          },
        },
      ]);
      expect(withPlugin.snap.conversation?.title).toBe(
        "Fix cache invalidation",
      );
      expect(
        withPlugin.snap.sessions.find((s) => s.sessionId === "s-1")?.name,
      ).toBe("Fix cache invalidation");

      resetUserPreferences();
      const withoutPlugin = await runScenario(false);
      expect(withoutPlugin.optionSetCalls).toEqual([]);
    } finally {
      resetUserPreferences();
    }
  });
});

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  ColorPalettePreset,
  ConnectionState,
  DesktopPlatform,
  EffortLevel,
  MareConfigActions,
  MareOptionDescriptor,
  MareRuntimeSnapshot,
  ModelInfo,
  PermissionModeInfo,
  ThemePreference,
  UserStyleStatus,
} from "@mare-gui/contracts";
import {
  AlertTriangle,
  Bell,
  Check,
  Cpu,
  FileCode2,
  FolderOpen,
  KeyRound,
  Loader2,
  Monitor,
  Moon,
  Palette,
  Plug,
  Puzzle,
  RefreshCw,
  RotateCcw,
  Server,
  Sliders,
  Sun,
  Volume2,
} from "lucide-react";
import {
  cn,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  Input,
  Kbd,
  Tabs,
  TabsIndicator,
  TabsList,
  TabsTab,
} from "../primitives/index.js";
import {
  getNotificationPermission,
  playAttentionTone,
  requestNotificationPermission,
} from "./notifications.js";
import {
  AUTO_TITLE_ENABLED_OPTION_KEY,
  AUTO_TITLE_MODEL_OPTION_KEY,
  useUserPreferences,
  type FontScalePreset,
  type TranscriptWidthPreset,
  type UserPreferences,
} from "./preferences.js";
import {
  USER_CUSTOM_CSS_LOADED_EVENT,
  fetchUserStyleStatus,
  formatShortConfigPath,
  openUserStyleFolder,
  readActiveFonts,
  reloadUserCustomCss,
  type ActiveFonts,
} from "./userCustomCss.js";
import {
  classifyNetworkPermission,
  extractNetworkAllowlistHosts,
  formatSettingsPermissionLabel,
  parseNetworkAllowlistInput,
  serializeNetworkAllowlist,
} from "./networkPermission.js";

export {
  classifyNetworkPermission,
  extractNetworkAllowlistHosts,
  formatSettingsPermissionLabel,
  parseNetworkAllowlistInput,
  serializeNetworkAllowlist,
  type ClassifiedNetworkPermission,
  type NetworkPermissionMode,
} from "./networkPermission.js";

export interface SettingsDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  themePreference: ThemePreference;
  onChangeTheme: (pref: ThemePreference) => void;
  preferences?: UserPreferences;
  onUpdatePreferences?: (patch: Partial<UserPreferences>) => void;
  platform?: DesktopPlatform;
  /** Optional live Mare connection & session state for the Mare and Runtime tabs. */
  connectionState?: ConnectionState;
  activeSessionId?: string | null;
  models?: ModelInfo[];
  currentModelRef?: string;
  currentEffort?: EffortLevel;
  permissionModes?: PermissionModeInfo[];
  currentPermissionMode?: string;
  onSetModel?: (modelRef: string) => Promise<void> | void;
  onSetEffort?: (effort: EffortLevel) => Promise<void> | void;
  onSetPermissionMode?: (modeName: string) => Promise<void> | void;
  mareConfig?: MareConfigActions;
  /** Opens `~/.config/mare/init.lua` directly in the desktop host editor/OS opener. */
  onOpenMareConfig?: () => Promise<void> | void;
}

type SettingsTab =
  | "appearance"
  | "workspace"
  | "notifications"
  | "mare"
  | "runtime";

const PALETTE_SWATCHES: Array<{
  id: ColorPalettePreset;
  label: string;
  description: string;
  canvas: string;
  rail: string;
  accent: string;
}> = [
  {
    id: "claude",
    label: "Claude",
    description: "Warm paper & terracotta",
    canvas: "#fcfcfb",
    rail: "#f9f9f7",
    accent: "#d97757",
  },
  {
    id: "parchment",
    label: "Parchment",
    description: "Aged cream & ochre",
    canvas: "#faf6ee",
    rail: "#f3ede0",
    accent: "#c57a36",
  },
  {
    id: "forest",
    label: "Forest",
    description: "Soft sage & botanical",
    canvas: "#f7faf8",
    rail: "#eef4f0",
    accent: "#3f8d68",
  },
  {
    id: "dusk",
    label: "Dusk",
    description: "Cool slate & indigo",
    canvas: "#f7f8fc",
    rail: "#eff1f7",
    accent: "#5e6ad2",
  },
  {
    id: "rose",
    label: "Rose",
    description: "Blush linen & berry",
    canvas: "#fcf7f7",
    rail: "#f6eeee",
    accent: "#c85b6d",
  },
];

const EFFORT_LABELS: Record<EffortLevel, string> = {
  off: "Off",
  minimal: "Min",
  low: "Low",
  medium: "Med",
  high: "High",
  xhigh: "XHigh",
  max: "Max",
  ultra: "Ultra",
  persistent: "Persist",
};

const CACHE_RETENTION_CHOICES = [
  { value: "none", label: "None" },
  { value: "short", label: "Short" },
  { value: "long", label: "Long" },
] as const;

const COMPACT_THRESHOLD_PRESETS = [70, 80, 85, 90] as const;

/**
 * Resolves a dotted Mare option key (e.g. `plugins.compact.auto`) from the loaded
 * `MareOptionDescriptor[]` list — checking exact flat dotted keys first, then
 * falling back to nested objects under the root key (e.g. `plugins.compact.auto`).
 */
function resolveCuratedOptionValue(
  options: readonly MareOptionDescriptor[],
  dottedKey: string,
): unknown {
  const exact = options.find((o) => o.key === dottedKey);
  if (exact) {
    return exact.effective !== undefined && exact.effective !== null
      ? exact.effective
      : exact.defaultValue;
  }
  const parts = dottedKey.split(".");
  if (parts.length < 2) return undefined;
  const root = options.find((o) => o.key === parts[0]);
  if (!root) return undefined;

  const walk = (source: unknown): unknown => {
    let cur = source;
    for (let i = 1; i < parts.length; i++) {
      if (!cur || typeof cur !== "object" || Array.isArray(cur)) {
        return undefined;
      }
      cur = (cur as Record<string, unknown>)[parts[i]!];
    }
    return cur;
  };

  const fromEffective = walk(root.effective);
  if (fromEffective !== undefined && fromEffective !== null) {
    return fromEffective;
  }
  return walk(root.defaultValue);
}

/**
 * Clean borderless CDS settings toggle row (no redundant card border; separated by 0.5px `--cds-divider`).
 */
function SettingToggle({
  label,
  description,
  checked,
  disabled,
  saving,
  saved,
  onChange,
}: {
  label: string;
  description: string;
  checked: boolean;
  disabled?: boolean;
  saving?: boolean;
  saved?: boolean;
  onChange: (next: boolean) => void;
}) {
  return (
    <div className="flex items-center justify-between gap-4 py-3 first:pt-0">
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-1.5 text-[13px] font-medium text-primary cds-weight-medium">
          <span>{label}</span>
          {saving && <Loader2 className="h-3 w-3 animate-spin text-muted" />}
          {saved && !saving && (
            <Check className="h-3 w-3 text-emerald-600 dark:text-emerald-400" />
          )}
        </div>
        <div className="mt-0.5 text-[11.5px] leading-[16px] text-muted">
          {description}
        </div>
      </div>
      <button
        type="button"
        role="switch"
        aria-checked={checked}
        aria-label={label}
        disabled={disabled}
        onClick={() => onChange(!checked)}
        className={cn(
          "cds-focus-ring relative inline-flex h-5 w-9 shrink-0 cursor-pointer items-center rounded-full outline-none transition-colors duration-150 disabled:cursor-not-allowed disabled:opacity-50",
          checked ? "bg-fill-brand" : "bg-alpha-2",
        )}
      >
        <span
          className={cn(
            "inline-block h-3.5 w-3.5 rounded-full bg-white shadow-xs transition-transform duration-150",
            checked ? "translate-x-[18px]" : "translate-x-[3px]",
          )}
        />
      </button>
    </div>
  );
}

function StatusBadge({
  label,
  tone = "neutral",
}: {
  label: string;
  tone?: "success" | "warning" | "danger" | "info" | "neutral";
}) {
  return (
    <span
      className={cn(
        "inline-flex items-center rounded-full px-1.5 py-0.5 text-[10.5px] font-medium leading-none",
        tone === "success" &&
          "bg-emerald-500/12 text-emerald-700 dark:text-emerald-300",
        tone === "warning" &&
          "bg-amber-500/14 text-amber-700 dark:text-amber-300",
        tone === "danger" && "bg-red-500/12 text-red-700 dark:text-red-300",
        tone === "info" &&
          "bg-[var(--cds-check-blue)]/12 text-[var(--cds-check-blue)]",
        tone === "neutral" && "bg-alpha-1 text-secondary",
      )}
    >
      {label}
    </span>
  );
}

function SegmentedChoiceRow({
  label,
  description,
  value,
  choices,
  disabled,
  saving,
  saved,
  onSelect,
}: {
  label: string;
  description: string;
  value: string | undefined;
  choices: ReadonlyArray<{ value: string; label: string }>;
  disabled?: boolean;
  saving?: boolean;
  saved?: boolean;
  onSelect: (next: string) => void;
}) {
  return (
    <div className="flex items-center justify-between gap-4 py-3 first:pt-0">
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-1.5 text-[13px] font-medium text-primary cds-weight-medium">
          <span>{label}</span>
          {saving && <Loader2 className="h-3 w-3 animate-spin text-muted" />}
          {saved && !saving && (
            <Check className="h-3 w-3 text-emerald-600 dark:text-emerald-400" />
          )}
        </div>
        <div className="mt-0.5 text-[11.5px] leading-[16px] text-muted">
          {description}
        </div>
      </div>
      <div className="inline-flex shrink-0 items-center rounded-[8px] bg-alpha-1 p-0.5">
        {choices.map((choice) => {
          const active = value === choice.value;
          return (
            <button
              key={choice.value}
              type="button"
              disabled={disabled}
              onClick={() => onSelect(choice.value)}
              className={cn(
                "cds-focus-ring h-[24px] cursor-pointer rounded-[6px] px-2.5 text-[12px] font-normal outline-none transition-colors disabled:cursor-not-allowed disabled:opacity-50",
                active
                  ? "bg-surface-3 text-primary shadow-xs"
                  : "text-secondary hover:text-primary",
              )}
            >
              {choice.label}
            </button>
          );
        })}
      </div>
    </div>
  );
}

export function SettingsDialog({
  open,
  onOpenChange,
  themePreference,
  onChangeTheme,
  preferences: prefsProp,
  onUpdatePreferences: updateProp,
  platform = "darwin",
  connectionState,
  activeSessionId,
  models = [],
  currentModelRef,
  currentEffort,
  permissionModes = [],
  currentPermissionMode,
  onSetModel,
  onSetEffort,
  onSetPermissionMode,
  mareConfig,
  onOpenMareConfig,
}: SettingsDialogProps) {
  const store = useUserPreferences();
  const prefs = prefsProp ?? store.preferences;
  const update = updateProp ?? store.updatePreferences;

  const [activeTab, setActiveTab] = useState<SettingsTab>("appearance");
  const [shortcutFilter, setShortcutFilter] = useState("");
  const [notifPermission, setNotifPermission] = useState(() =>
    getNotificationPermission(),
  );
  const [testNotice, setTestNotice] = useState<string | null>(null);
  const [userStyleStatus, setUserStyleStatus] =
    useState<UserStyleStatus | null>(null);
  const [userStyleBusy, setUserStyleBusy] = useState<"open" | "reload" | null>(
    null,
  );
  const [userStyleReloaded, setUserStyleReloaded] = useState(false);
  const [activeFonts, setActiveFonts] = useState<ActiveFonts>(() =>
    readActiveFonts(),
  );
  const styleReloadTimerRef = useRef<ReturnType<typeof setTimeout> | null>(
    null,
  );

  // Live Mare engine settings snapshot (lazy-loaded ONLY when open === true)
  const [mareSnapshot, setMareSnapshot] = useState<MareRuntimeSnapshot | null>(
    null,
  );
  const [mareLoading, setMareLoading] = useState(false);
  const [savingKey, setSavingKey] = useState<string | null>(null);
  const [savedKey, setSavedKey] = useState<string | null>(null);
  const [mareError, setMareError] = useState<string | null>(null);
  const [reconnectingServer, setReconnectingServer] = useState<string | null>(
    null,
  );
  const [mcpActionError, setMcpActionError] = useState<string | null>(null);
  const [editingProvider, setEditingProvider] = useState<string | null>(null);
  const [providerKeyDraft, setProviderKeyDraft] = useState("");
  const [providerBusy, setProviderBusy] = useState<string | null>(null);
  const [providerActionError, setProviderActionError] = useState<string | null>(
    null,
  );
  const [configOpenError, setConfigOpenError] = useState<string | null>(null);
  const [pendingNetworkTarget, setPendingNetworkTarget] = useState<
    boolean | null
  >(null);
  // Keyed by sessionId so allowlist backups never leak across sessions!
  const [savedNetworkAllowlistsBySession, setSavedNetworkAllowlistsBySession] =
    useState<Record<string, unknown>>({});
  const [editingNetworkAllowlist, setEditingNetworkAllowlist] = useState(false);
  const [allowlistDraft, setAllowlistDraft] = useState("");
  const [allowlistDraftError, setAllowlistDraftError] = useState<string | null>(
    null,
  );
  const savedNetworkAllowlist =
    activeSessionId && activeSessionId in savedNetworkAllowlistsBySession
      ? savedNetworkAllowlistsBySession[activeSessionId]
      : null;

  useEffect(() => {
    setPendingNetworkTarget(null);
    setEditingNetworkAllowlist(false);
    setAllowlistDraft("");
    setAllowlistDraftError(null);
  }, [activeSessionId]);

  const savedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const loadSeqRef = useRef(0);

  useEffect(() => {
    return () => {
      if (savedTimerRef.current) clearTimeout(savedTimerRef.current);
      if (styleReloadTimerRef.current) clearTimeout(styleReloadTimerRef.current);
    };
  }, []);

  const scheduleActiveFontsRefresh = useCallback(() => {
    if (
      typeof window !== "undefined" &&
      typeof window.requestAnimationFrame === "function"
    ) {
      window.requestAnimationFrame(() => {
        setActiveFonts(readActiveFonts());
      });
    } else {
      setActiveFonts(readActiveFonts());
    }
  }, []);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    void fetchUserStyleStatus().then((status) => {
      if (!cancelled) setUserStyleStatus(status);
    });
    const onCustomCssLoaded = () => {
      if (!cancelled) scheduleActiveFontsRefresh();
    };
    if (typeof window !== "undefined") {
      window.addEventListener(USER_CUSTOM_CSS_LOADED_EVENT, onCustomCssLoaded);
    }
    return () => {
      cancelled = true;
      if (typeof window !== "undefined") {
        window.removeEventListener(
          USER_CUSTOM_CSS_LOADED_EVENT,
          onCustomCssLoaded,
        );
      }
    };
  }, [open, scheduleActiveFontsRefresh]);

  useEffect(() => {
    if (!open) return;
    scheduleActiveFontsRefresh();
  }, [
    open,
    prefs.uiFont,
    prefs.proseFont,
    prefs.codeFont,
    scheduleActiveFontsRefresh,
  ]);

  const handleOpenUserStyleFolder = useCallback(async () => {
    if (userStyleBusy) return;
    setUserStyleBusy("open");
    try {
      const nextStatus = await openUserStyleFolder();
      if (nextStatus) setUserStyleStatus(nextStatus);
      await reloadUserCustomCss();
      scheduleActiveFontsRefresh();
    } finally {
      setUserStyleBusy(null);
    }
  }, [userStyleBusy, scheduleActiveFontsRefresh]);

  const handleReloadUserStyleCss = useCallback(async () => {
    if (userStyleBusy) return;
    setUserStyleBusy("reload");
    try {
      await reloadUserCustomCss();
      scheduleActiveFontsRefresh();
      const nextStatus = await fetchUserStyleStatus();
      if (nextStatus) setUserStyleStatus(nextStatus);
      setUserStyleReloaded(true);
      if (styleReloadTimerRef.current) {
        clearTimeout(styleReloadTimerRef.current);
      }
      styleReloadTimerRef.current = setTimeout(() => {
        setUserStyleReloaded(false);
      }, 1800);
    } finally {
      setUserStyleBusy(null);
    }
  }, [userStyleBusy, scheduleActiveFontsRefresh]);

  const flashSavedKey = useCallback((key: string) => {
    setSavedKey(key);
    if (savedTimerRef.current) clearTimeout(savedTimerRef.current);
    savedTimerRef.current = setTimeout(() => {
      setSavedKey((cur) => (cur === key ? null : cur));
    }, 1800);
  }, []);

  const isConnected =
    connectionState === undefined || connectionState === "ready";
  const hasLiveEngine = Boolean(mareConfig) && isConnected;
  const canEditSession = hasLiveEngine && Boolean(activeSessionId);

  const refreshMareSettings = useCallback(async () => {
    if (!mareConfig || !isConnected) return;
    const seq = ++loadSeqRef.current;
    setMareLoading(true);
    setMcpActionError(null);
    setMareError(null);
    try {
      const next = await mareConfig.loadMareSettings(activeSessionId);
      if (loadSeqRef.current === seq) {
        setMareSnapshot(next);
      }
    } catch (err) {
      if (loadSeqRef.current === seq) {
        setMareError(
          err instanceof Error ? err.message : "Failed to load Mare settings",
        );
      }
    } finally {
      if (loadSeqRef.current === seq) {
        setMareLoading(false);
      }
    }
  }, [mareConfig, isConnected, activeSessionId]);

  useEffect(() => {
    if (!open) return;
    if (!mareConfig || !isConnected) return;
    void refreshMareSettings();
  }, [open, mareConfig, isConnected, activeSessionId, refreshMareSettings]);

  const isMac = platform === "darwin";
  const mod = isMac ? "⌘" : "Ctrl+";
  const shiftMod = `${mod}${isMac ? "⇧" : "Shift+"}`;

  const allShortcuts: Array<[string, string]> = [
    ["Command palette", `${mod}K`],
    ["Settings", `${mod},`],
    ["Toggle sidebar", `${mod}B`],
    ["New session", `${mod}N`],
    ["Toggle thinking", "Ctrl+T"],
    ["Toggle verbose", "Ctrl+O"],
    ["Cycle transcript view", `${shiftMod}O`],
    ["Changes panel", `${shiftMod}D`],
    ["Files panel", `${shiftMod}E`],
    ["Preview panel", `${shiftMod}P`],
    ["Terminal panel", `${shiftMod}T`],
  ];

  const shortcutQuery = shortcutFilter.trim().toLowerCase();
  const filteredShortcuts = shortcutQuery
    ? allShortcuts.filter(
        ([label, shortcut]) =>
          label.toLowerCase().includes(shortcutQuery) ||
          shortcut.toLowerCase().includes(shortcutQuery),
      )
    : allShortcuts;

  const activeModel = useMemo(
    () => models.find((m) => m.ref === currentModelRef),
    [models, currentModelRef],
  );
  const supportedEfforts: EffortLevel[] = useMemo(() => {
    if (activeModel && activeModel.efforts.length > 0) {
      return activeModel.efforts;
    }
    return currentEffort ? [currentEffort] : [];
  }, [activeModel, currentEffort]);

  // Curated Mare option effective values
  const curatedOptions = mareSnapshot?.options ?? [];
  const hasAutoTitlePlugin = useMemo(
    () =>
      curatedOptions.some(
        (o) =>
          o.key === AUTO_TITLE_ENABLED_OPTION_KEY ||
          o.key === AUTO_TITLE_MODEL_OPTION_KEY ||
          (o.key === "plugins" &&
            Boolean(
              (o.effective as Record<string, unknown> | undefined)?.[
                "mare-gui-auto-title"
              ] ??
                (o.defaultValue as Record<string, unknown> | undefined)?.[
                  "mare-gui-auto-title"
                ],
            )),
      ),
    [curatedOptions],
  );
  const readyModels = useMemo(
    () => models.filter((m) => m.available && m.ready),
    [models],
  );
  const hasSavedUnlistedAutoTitleModel =
    Boolean(prefs.autoTitleModel) &&
    !readyModels.some((m) => m.ref === prefs.autoTitleModel);
  const cacheRetentionRaw = resolveCuratedOptionValue(
    curatedOptions,
    "cache_retention",
  );
  const cacheRetention =
    typeof cacheRetentionRaw === "string"
      ? cacheRetentionRaw.toLowerCase()
      : "short";

  const autoCompactRaw = resolveCuratedOptionValue(
    curatedOptions,
    "plugins.compact.auto",
  );
  const autoCompact =
    typeof autoCompactRaw === "boolean" ? autoCompactRaw : true;

  const compactRatioRaw = resolveCuratedOptionValue(
    curatedOptions,
    "plugins.compact.threshold_ratio",
  );
  const compactThresholdPct =
    typeof compactRatioRaw === "number" &&
    Number.isFinite(compactRatioRaw) &&
    compactRatioRaw > 0 &&
    compactRatioRaw <= 1
      ? Math.round(compactRatioRaw * 100)
      : 85;

  const networkAutoRaw = resolveCuratedOptionValue(
    curatedOptions,
    "plugins.permissions.network",
  );
  const networkPerm = classifyNetworkPermission(networkAutoRaw);

  const dangerousGuardRaw = resolveCuratedOptionValue(
    curatedOptions,
    "plugins.permissions.dangerous.enabled",
  );
  const dangerousGuard =
    typeof dangerousGuardRaw === "boolean" ? dangerousGuardRaw : true;

  const mcpEnabledRaw = resolveCuratedOptionValue(
    curatedOptions,
    "plugins.mcp.enabled",
  );
  const mcpEnabled =
    typeof mcpEnabledRaw === "boolean" ? mcpEnabledRaw : true;

  const handleToggleNotifications = async (next: boolean) => {
    update({ notificationsEnabled: next });
    if (next) {
      const perm = await requestNotificationPermission();
      setNotifPermission(perm);
    }
  };

  const handleSendTestNotification = async () => {
    const perm = await requestNotificationPermission();
    setNotifPermission(perm);
    if (perm === "granted" && typeof Notification !== "undefined") {
      try {
        new Notification("mare", {
          body: "Desktop notifications are active.",
        });
        setTestNotice("Test notification sent.");
      } catch {
        setTestNotice("Unable to dispatch notification in this environment.");
      }
    } else if (perm === "denied") {
      setTestNotice("Permission blocked in browser/OS settings.");
    } else {
      setTestNotice("Desktop notifications are unsupported here.");
    }
  };

  const handleSetMareOption = useCallback(
    async (key: string, value: unknown): Promise<boolean> => {
      if (!mareConfig || !activeSessionId) {
        setMareError("Select an active live session to update Mare options.");
        return false;
      }
      setSavingKey(key);
      setMareError(null);
      const res = await mareConfig.setMareOption(key, value, activeSessionId);
      setSavingKey(null);
      if (res.ok) {
        if (res.snapshot) {
          setMareSnapshot(res.snapshot);
        }
        flashSavedKey(key);
        return true;
      }
      setMareError(res.error ?? `Failed to update ${key}`);
      return false;
    },
    [mareConfig, activeSessionId, flashSavedKey],
  );

  const runSessionControl = async (
    key: string,
    fn: () => Promise<void> | void,
  ) => {
    setSavingKey(key);
    setMareError(null);
    try {
      await fn();
      flashSavedKey(key);
    } catch (err) {
      setMareError(
        err instanceof Error ? err.message : "Failed to update session setting",
      );
    } finally {
      setSavingKey(null);
    }
  };

  const handleReconnectMcp = async (serverName: string) => {
    if (!mareConfig) return;
    setReconnectingServer(serverName);
    setMcpActionError(null);
    try {
      const updated = await mareConfig.reconnectMcpServer(serverName);
      setMareSnapshot((prev) =>
        prev
          ? {
              ...prev,
              mcpServers: prev.mcpServers.map((s) =>
                s.name === updated.name ? updated : s,
              ),
            }
          : prev,
      );
      await refreshMareSettings();
    } catch (err) {
      setMcpActionError(
        err instanceof Error
          ? err.message
          : `Failed to reconnect ${serverName}`,
      );
    } finally {
      setReconnectingServer(null);
    }
  };

  const handleOpenConfigFile = async () => {
    if (!onOpenMareConfig) return;
    setConfigOpenError(null);
    try {
      await onOpenMareConfig();
    } catch (err) {
      setConfigOpenError(
        err instanceof Error
          ? err.message
          : "Failed to open ~/.config/mare/init.lua",
      );
    }
  };

  const handleSaveProviderKey = async (providerName: string) => {
    if (!mareConfig?.loginProviderApiKey || providerBusy) return;
    const trimmed = providerKeyDraft.trim();
    if (!trimmed) {
      setProviderActionError("Please enter a non-empty API key.");
      return;
    }
    setProviderBusy(providerName);
    setProviderActionError(null);
    try {
      const res = await mareConfig.loginProviderApiKey(
        providerName,
        trimmed,
        activeSessionId,
      );
      if (!res.ok) {
        setProviderActionError(res.error ?? `Failed to save key for ${providerName}`);
        return;
      }
      if (res.snapshot) {
        setMareSnapshot(res.snapshot);
      }
      setEditingProvider(null);
      setProviderKeyDraft("");
      flashSavedKey(`provider:${providerName}`);
    } catch (err) {
      setProviderActionError(
        err instanceof Error
          ? err.message
          : `Failed to save key for ${providerName}`,
      );
    } finally {
      setProviderBusy(null);
    }
  };

  const handleLogoutProvider = async (providerName: string) => {
    if (!mareConfig?.logoutProvider || providerBusy) return;
    setProviderBusy(providerName);
    setProviderActionError(null);
    try {
      const res = await mareConfig.logoutProvider(
        providerName,
        activeSessionId,
      );
      if (!res.ok) {
        setProviderActionError(res.error ?? `Failed to sign out of ${providerName}`);
        return;
      }
      if (res.snapshot) {
        setMareSnapshot(res.snapshot);
      }
      if (editingProvider === providerName) {
        setEditingProvider(null);
        setProviderKeyDraft("");
      }
    } catch (err) {
      setProviderActionError(
        err instanceof Error
          ? err.message
          : `Failed to sign out of ${providerName}`,
      );
    } finally {
      setProviderBusy(null);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="w-[min(94vw,600px)] overflow-hidden rounded-[12px] p-0">
        <div className="flex flex-col">
          {/* Header & Segmented Tabs */}
          <div className="border-b-[0.5px] border-[var(--cds-divider,var(--cds-border))] px-5 pt-4 pb-3">
            <DialogHeader className="mb-3">
              <DialogTitle>Settings</DialogTitle>
              <DialogDescription>
                Customize appearance, workspace behavior, notifications, and live Mare engine settings.
              </DialogDescription>
            </DialogHeader>

            <Tabs
              value={activeTab}
              onValueChange={(next) => {
                if (typeof next === "string") {
                  setActiveTab(next as SettingsTab);
                }
              }}
            >
              <TabsList
                aria-label="Settings sections"
                className="rounded-[8px]"
              >
                <TabsTab
                  value="appearance"
                  className="h-[26px] rounded-[6px] px-2.5 text-[12px]"
                >
                  <Palette className="h-3.5 w-3.5 shrink-0" strokeWidth={1.7} />
                  <span>Appearance</span>
                </TabsTab>
                <TabsTab
                  value="workspace"
                  className="h-[26px] rounded-[6px] px-2.5 text-[12px]"
                >
                  <Sliders className="h-3.5 w-3.5 shrink-0" strokeWidth={1.7} />
                  <span>Workspace</span>
                </TabsTab>
                <TabsTab
                  value="notifications"
                  className="h-[26px] rounded-[6px] px-2.5 text-[12px]"
                >
                  <Bell className="h-3.5 w-3.5 shrink-0" strokeWidth={1.7} />
                  <span>Notifications</span>
                </TabsTab>
                <TabsTab
                  value="mare"
                  className="h-[26px] rounded-[6px] px-2.5 text-[12px]"
                >
                  <Cpu className="h-3.5 w-3.5 shrink-0" strokeWidth={1.7} />
                  <span>Mare</span>
                </TabsTab>
                <TabsTab
                  value="runtime"
                  className="h-[26px] rounded-[6px] px-2.5 text-[12px]"
                >
                  <Server className="h-3.5 w-3.5 shrink-0" strokeWidth={1.7} />
                  <span>Runtime</span>
                </TabsTab>
                <TabsIndicator className="rounded-[6px]" />
              </TabsList>
            </Tabs>
          </div>

          {/* Body */}
          <div className="max-h-[64vh] overflow-y-auto px-5 py-4">
            {activeTab === "appearance" && (
              <div className="flex flex-col divide-y-[0.5px] divide-[var(--cds-divider,var(--cds-alpha-1))]">
                {/* Color Palette Swatch Cards */}
                <div className="flex flex-col gap-2 pb-3.5">
                  <div className="flex items-center justify-between">
                    <span className="text-[12px] font-medium text-secondary cds-weight-medium">
                      Color palette
                    </span>
                    <button
                      type="button"
                      onClick={() => store.resetPreferences()}
                      className="cds-focus-ring inline-flex cursor-pointer items-center gap-1 rounded px-1.5 py-0.5 text-[11px] text-muted hover:bg-fill-ghost-hover hover:text-primary"
                    >
                      <RotateCcw className="h-3 w-3" />
                      <span>Reset defaults</span>
                    </button>
                  </div>

                  <div className="grid grid-cols-5 gap-2">
                    {PALETTE_SWATCHES.map((swatch) => {
                      const active = prefs.palette === swatch.id;
                      return (
                        <button
                          key={swatch.id}
                          type="button"
                          onClick={() => update({ palette: swatch.id })}
                          title={`${swatch.label} — ${swatch.description}`}
                          className={cn(
                            "cds-focus-ring relative flex cursor-pointer flex-col items-center gap-1.5 rounded-[10px] border p-2 text-center transition-all",
                            active
                              ? "border-[var(--cds-check-blue)] bg-surface-2 shadow-xs"
                              : "border-border bg-surface-1 hover:border-border-strong hover:bg-surface-2",
                          )}
                        >
                          <div className="flex items-center gap-1">
                            <span
                              className="h-4 w-4 rounded-full border border-black/10"
                              style={{ background: swatch.canvas }}
                            />
                            <span
                              className="-ml-1.5 h-4 w-4 rounded-full border border-black/10"
                              style={{ background: swatch.rail }}
                            />
                            <span
                              className="-ml-1.5 h-4 w-4 rounded-full border border-black/10"
                              style={{ background: swatch.accent }}
                            />
                          </div>
                          <span className="text-[11.5px] font-medium text-primary cds-weight-medium">
                            {swatch.label}
                          </span>
                          {active && (
                            <Check className="absolute top-1.5 right-1.5 h-3 w-3 text-[var(--cds-check-blue)]" />
                          )}
                        </button>
                      );
                    })}
                  </div>
                </div>

                {/* Theme Mode */}
                <div className="flex items-center justify-between gap-4 py-3">
                  <div>
                    <div className="text-[13px] font-medium text-primary cds-weight-medium">
                      Theme
                    </div>
                    <div className="text-[11.5px] text-muted">
                      Match your OS appearance or lock to Light / Dark.
                    </div>
                  </div>
                  <Tabs
                    value={themePreference}
                    onValueChange={(next) => {
                      if (typeof next === "string") {
                        onChangeTheme(next as ThemePreference);
                      }
                    }}
                  >
                    <TabsList aria-label="Theme mode" className="rounded-[8px]">
                      {(
                        [
                          { value: "system", label: "System", Icon: Monitor },
                          { value: "light", label: "Light", Icon: Sun },
                          { value: "dark", label: "Dark", Icon: Moon },
                        ] as const
                      ).map(({ value, label, Icon }) => (
                        <TabsTab
                          key={value}
                          value={value}
                          className="h-[24px] gap-1 rounded-[6px] px-2 text-[12px]"
                        >
                          <Icon className="h-3 w-3" />
                          <span>{label}</span>
                        </TabsTab>
                      ))}
                      <TabsIndicator className="rounded-[6px]" />
                    </TabsList>
                  </Tabs>
                </div>

                {/* Default transcript view */}
                <div className="flex items-center justify-between gap-4 py-3">
                  <div>
                    <div className="text-[13px] font-medium text-primary cds-weight-medium">
                      Default transcript view
                    </div>
                    <div className="text-[11.5px] text-muted">
                      The view sessions open in. Picking a view from a session’s Transcript view menu changes only that session.
                    </div>
                  </div>
                  <Tabs
                    value={prefs.defaultTranscriptView}
                    onValueChange={(next) => {
                      if (
                        next === "normal" ||
                        next === "thinking" ||
                        next === "verbose"
                      ) {
                        update({ defaultTranscriptView: next });
                      }
                    }}
                  >
                    <TabsList
                      aria-label="Default transcript view"
                      className="rounded-[8px]"
                    >
                      {(
                        [
                          ["normal", "Normal"],
                          ["thinking", "Thinking"],
                          ["verbose", "Verbose"],
                        ] as const
                      ).map(([mode, label]) => (
                        <TabsTab
                          key={mode}
                          value={mode}
                          className="h-[24px] rounded-[6px] px-2.5 text-[12px]"
                        >
                          {label}
                        </TabsTab>
                      ))}
                      <TabsIndicator className="rounded-[6px]" />
                    </TabsList>
                  </Tabs>
                </div>

                {/* Font Scale */}
                <div className="flex items-center justify-between gap-4 py-3">
                  <div>
                    <div className="text-[13px] font-medium text-primary cds-weight-medium">
                      Font scale
                    </div>
                    <div className="text-[11.5px] text-muted">
                      Adjust overall interface and transcript typography size.
                    </div>
                  </div>
                  <Tabs
                    value={String(prefs.fontScale)}
                    onValueChange={(next) => {
                      const num = Number(next);
                      if (num === 90 || num === 100 || num === 110) {
                        update({ fontScale: num as FontScalePreset });
                      }
                    }}
                  >
                    <TabsList aria-label="Font scale" className="rounded-[8px]">
                      {([90, 100, 110] as FontScalePreset[]).map((scale) => (
                        <TabsTab
                          key={scale}
                          value={String(scale)}
                          className="h-[24px] rounded-[6px] px-2.5 font-mono text-[11.5px] tabular-nums"
                        >
                          {scale}%
                        </TabsTab>
                      ))}
                      <TabsIndicator className="rounded-[6px]" />
                    </TabsList>
                  </Tabs>
                </div>

                {/* Code appearance (side-by-side Light/Dark diff preview + code font + transcript width) */}
                <div className="flex flex-col gap-3 pt-3">
                  <div className="flex items-center justify-between">
                    <div>
                      <div className="text-[13px] font-medium text-primary cds-weight-medium">
                        Code appearance
                      </div>
                      <div className="text-[11.5px] text-muted">
                        Preview inline diff themes, customize monospace code font, and choose transcript reading width.
                      </div>
                    </div>
                  </div>

                  {/* Side-by-side Light / Dark live diff preview cards */}
                  <div className="grid grid-cols-2 gap-2.5">
                    {(
                      [
                        {
                          id: "light",
                          label: "Light",
                          bg: "#fcfcfb",
                          border: "rgba(31, 30, 29, 0.12)",
                          headerText: "#6e6c67",
                          delBg: "rgba(217, 74, 74, 0.12)",
                          delText: "#9f2d2d",
                          addBg: "rgba(42, 143, 86, 0.13)",
                          addText: "#1f6f43",
                          codeText: "#2c2b29",
                        },
                        {
                          id: "dark",
                          label: "Dark",
                          bg: "#161616",
                          border: "rgba(255, 255, 255, 0.11)",
                          headerText: "#9a978f",
                          delBg: "rgba(235, 105, 105, 0.16)",
                          delText: "#f2a3a3",
                          addBg: "rgba(74, 189, 123, 0.16)",
                          addText: "#8be0ad",
                          codeText: "#e5e3de",
                        },
                      ] as const
                    ).map((card) => {
                      const previewFont = prefs.codeFont.trim()
                        ? `${prefs.codeFont.trim()}, ui-monospace, SFMono-Regular, Menlo, monospace`
                        : "var(--cds-code-font, var(--cds-font-mono, ui-monospace, SFMono-Regular, Menlo, monospace))";
                      const isActive = themePreference === card.id;
                      return (
                        <button
                          key={card.id}
                          type="button"
                          onClick={() => onChangeTheme(card.id)}
                          className={cn(
                            "cds-focus-ring flex cursor-pointer flex-col overflow-hidden rounded-[10px] border text-left transition-all",
                            isActive
                              ? "ring-2 ring-[var(--cds-check-blue)]/70"
                              : "hover:opacity-95",
                          )}
                          style={{
                            background: card.bg,
                            borderColor: card.border,
                          }}
                        >
                          <div
                            className="flex items-center justify-between px-2.5 py-1.5 text-[10.5px] font-medium"
                            style={{
                              color: card.headerText,
                              borderBottom: `0.5px solid ${card.border}`,
                            }}
                          >
                            <span>{card.label} diff preview</span>
                            {isActive && (
                              <Check className="h-3 w-3 text-[var(--cds-check-blue)]" />
                            )}
                          </div>
                          <div
                            className="flex flex-col py-1.5 text-[10.5px] leading-[16px]"
                            style={{ fontFamily: previewFont }}
                          >
                            <div
                              className="truncate px-2.5"
                              style={{ color: card.codeText }}
                            >
                              {"  export function layout(w) {"}
                            </div>
                            <div
                              className="truncate px-2.5"
                              style={{
                                background: card.delBg,
                                color: card.delText,
                              }}
                            >
                              {"-   return Math.min(w, 640);"}
                            </div>
                            <div
                              className="truncate px-2.5"
                              style={{
                                background: card.addBg,
                                color: card.addText,
                              }}
                            >
                              {"+   return Math.min(w, 780);"}
                            </div>
                            <div
                              className="truncate px-2.5"
                              style={{ color: card.codeText }}
                            >
                              {"  }"}
                            </div>
                          </div>
                        </button>
                      );
                    })}
                  </div>

                  {/* UI font input */}
                  <div className="flex items-center justify-between gap-4 pt-1">
                    <div className="min-w-0">
                      <div className="text-[12.5px] font-medium text-primary cds-weight-medium">
                        UI font
                      </div>
                      <div className="text-[11px] text-muted">
                        Sans-serif family for chrome, controls, and labels.
                      </div>
                    </div>
                    <div className="flex shrink-0 items-center gap-1.5">
                      <Input
                        size="sm"
                        aria-label="UI font"
                        title={`Current UI font: ${activeFonts.ui}`}
                        value={prefs.uiFont}
                        onChange={(e) => update({ uiFont: e.target.value })}
                        placeholder={activeFonts.ui}
                        className="w-48 text-[11.5px] placeholder:text-secondary"
                      />
                      {prefs.uiFont && (
                        <button
                          type="button"
                          onClick={() => update({ uiFont: "" })}
                          className="cds-btn-compact"
                          title="Reset UI font to bundled default"
                        >
                          Reset
                        </button>
                      )}
                    </div>
                  </div>

                  {/* Prose font input */}
                  <div className="flex items-center justify-between gap-4">
                    <div className="min-w-0">
                      <div className="text-[12.5px] font-medium text-primary cds-weight-medium">
                        Prose font
                      </div>
                      <div className="text-[11px] text-muted">
                        Serif / reading font family for editorial prose accents.
                      </div>
                    </div>
                    <div className="flex shrink-0 items-center gap-1.5">
                      <Input
                        size="sm"
                        aria-label="Prose font"
                        title={`Current prose font: ${activeFonts.prose}`}
                        value={prefs.proseFont}
                        onChange={(e) => update({ proseFont: e.target.value })}
                        placeholder={activeFonts.prose}
                        className="w-48 text-[11.5px] placeholder:text-secondary"
                      />
                      {prefs.proseFont && (
                        <button
                          type="button"
                          onClick={() => update({ proseFont: "" })}
                          className="cds-btn-compact"
                          title="Reset prose font to bundled default"
                        >
                          Reset
                        </button>
                      )}
                    </div>
                  </div>

                  {/* Code font input */}
                  <div className="flex items-center justify-between gap-4">
                    <div className="min-w-0">
                      <div className="text-[12.5px] font-medium text-primary cds-weight-medium">
                        Code font
                      </div>
                      <div className="text-[11px] text-muted">
                        Monospace font family for code blocks, diffs, and inline code.
                      </div>
                    </div>
                    <div className="flex shrink-0 items-center gap-1.5">
                      <Input
                        size="sm"
                        aria-label="Code font"
                        title={`Current code font: ${activeFonts.code}`}
                        value={prefs.codeFont}
                        onChange={(e) => update({ codeFont: e.target.value })}
                        placeholder={activeFonts.code}
                        className="w-48 font-mono text-[11.5px] placeholder:text-secondary"
                      />
                      {prefs.codeFont && (
                        <button
                          type="button"
                          onClick={() => update({ codeFont: "" })}
                          className="cds-btn-compact"
                          title="Reset code font to system default"
                        >
                          Reset
                        </button>
                      )}
                    </div>
                  </div>

                  {/* Custom CSS & local fonts subsection */}
                  <div
                    data-testid="custom-fonts-section"
                    className="flex flex-col gap-2 rounded-[8px] border border-border bg-surface-1 px-3 py-2.5"
                  >
                    <div className="flex items-start justify-between gap-3">
                      <div className="min-w-0 flex-1">
                        <div className="text-[12.5px] font-medium text-primary cds-weight-medium">
                          Custom CSS &amp; local fonts
                        </div>
                        <div className="mt-0.5 text-[11px] leading-[15px] text-muted">
                          Drop <code className="font-mono text-[10.5px]">.woff2</code> /{" "}
                          <code className="font-mono text-[10.5px]">.ttf</code> /{" "}
                          <code className="font-mono text-[10.5px]">.otf</code> fonts and{" "}
                          <code className="font-mono text-[10.5px]">custom.css</code> into
                          your local config folder to override fonts without rebuilding.
                        </div>
                      </div>
                      <div className="flex shrink-0 items-center gap-1.5">
                        <button
                          type="button"
                          disabled={userStyleBusy !== null}
                          onClick={() => void handleOpenUserStyleFolder()}
                          className="cds-btn-compact"
                          title="Create (if needed) and open your local custom fonts folder"
                        >
                          {userStyleBusy === "open" ? (
                            <Loader2 className="h-3 w-3 animate-spin text-muted" />
                          ) : (
                            <FolderOpen className="h-3 w-3 text-muted" />
                          )}
                          <span>Open folder</span>
                        </button>
                        <button
                          type="button"
                          disabled={userStyleBusy !== null}
                          onClick={() => void handleReloadUserStyleCss()}
                          className="cds-btn-compact"
                          title="Reload custom.css immediately without restarting"
                        >
                          {userStyleBusy === "reload" ? (
                            <Loader2 className="h-3 w-3 animate-spin text-muted" />
                          ) : userStyleReloaded ? (
                            <Check className="h-3 w-3 text-emerald-600 dark:text-emerald-400" />
                          ) : (
                            <RefreshCw className="h-3 w-3 text-muted" />
                          )}
                          <span>{userStyleReloaded ? "Reloaded" : "Reload CSS"}</span>
                        </button>
                      </div>
                    </div>

                    {userStyleStatus && (
                      <div
                        data-testid="custom-fonts-status"
                        className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-muted"
                      >
                        <code className="rounded bg-alpha-1 px-1.5 py-0.5 font-mono text-[10.5px] text-secondary">
                          {formatShortConfigPath(
                            userStyleStatus.configDir,
                            typeof window !== "undefined"
                              ? window.mareDesktop?.homeDir
                              : undefined,
                          )}
                        </code>
                        <span>
                          {userStyleStatus.hasCustomCss ||
                          userStyleStatus.fontFiles.length > 0
                            ? `${
                                userStyleStatus.hasCustomCss
                                  ? "custom.css active"
                                  : "no custom.css"
                              } · ${userStyleStatus.fontFiles.length} ${
                                userStyleStatus.fontFiles.length === 1
                                  ? "font file"
                                  : "font files"
                              }`
                            : "Not created yet"}
                        </span>
                      </div>
                    )}
                  </div>

                  {/* Transcript width segmented control */}
                  <div className="flex items-center justify-between gap-4">
                    <div className="min-w-0">
                      <div className="text-[12.5px] font-medium text-primary cds-weight-medium">
                        Transcript width
                      </div>
                      <div className="text-[11px] text-muted">
                        Maximum reading column width for messages and composer.
                      </div>
                    </div>
                    <Tabs
                      value={prefs.transcriptWidth}
                      onValueChange={(next) => {
                        if (
                          next === "narrow" ||
                          next === "medium" ||
                          next === "wide"
                        ) {
                          update({
                            transcriptWidth: next as TranscriptWidthPreset,
                          });
                        }
                      }}
                    >
                      <TabsList
                        aria-label="Transcript width"
                        className="rounded-[8px]"
                      >
                        {(
                          [
                            ["narrow", "Narrow"],
                            ["medium", "Medium"],
                            ["wide", "Wide"],
                          ] as const
                        ).map(([width, label]) => (
                          <TabsTab
                            key={width}
                            value={width}
                            className="h-[24px] rounded-[6px] px-2.5 text-[12px]"
                          >
                            {label}
                          </TabsTab>
                        ))}
                        <TabsIndicator className="rounded-[6px]" />
                      </TabsList>
                    </Tabs>
                  </div>
                </div>
              </div>
            )}

            {activeTab === "workspace" && (
              <div className="flex flex-col divide-y-[0.5px] divide-[var(--cds-divider,var(--cds-alpha-1))]">
                <SettingToggle
                  label="Collapsed sidebar hover-peek"
                  description="Hover the left viewport edge when the sidebar is collapsed to temporarily slide it open."
                  checked={prefs.sidebarHoverPeek}
                  onChange={(sidebarHoverPeek) => update({ sidebarHoverPeek })}
                />

                <SettingToggle
                  label="Reduce motion"
                  description="Suppress spring physics, status pulse animations, and panel transitions."
                  checked={prefs.reducedMotion}
                  onChange={(reducedMotion) => update({ reducedMotion })}
                />

                {/* Session titles */}
                <div className="py-3">
                  <div className="mb-1 text-[12px] font-medium text-secondary cds-weight-medium">
                    Session titles
                  </div>
                  <SettingToggle
                    label="Auto-generate session titles"
                    description="Automatically generate a short title after the first completed reply using the bundled Mare plugin."
                    checked={prefs.autoTitleEnabled}
                    saved={savedKey === "auto-title-enabled"}
                    onChange={(autoTitleEnabled) => {
                      update({ autoTitleEnabled });
                      flashSavedKey("auto-title-enabled");
                    }}
                  />

                  {prefs.autoTitleEnabled && (
                    <div className="flex items-center justify-between gap-4 pt-2">
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-1.5 text-[13px] font-medium text-primary cds-weight-medium">
                          <span>Title model</span>
                          {savedKey === "auto-title-model" && (
                            <Check className="h-3 w-3 text-emerald-600 dark:text-emerald-400" />
                          )}
                        </div>
                        <div className="mt-0.5 text-[11.5px] leading-[16px] text-muted">
                          Model used for generating session titles.
                        </div>
                      </div>
                      <select
                        aria-label="Title model"
                        value={prefs.autoTitleModel}
                        onChange={(e) => {
                          update({ autoTitleModel: e.target.value });
                          flashSavedKey("auto-title-model");
                        }}
                        className="cds-focus-ring h-7 max-w-[230px] rounded-[7px] border border-border bg-surface-1 px-2 text-[12px] text-primary outline-none disabled:cursor-not-allowed disabled:opacity-50"
                      >
                        <option value="">Same as session model</option>
                        {hasSavedUnlistedAutoTitleModel && (
                          <option value={prefs.autoTitleModel}>
                            {prefs.autoTitleModel} (saved)
                          </option>
                        )}
                        {readyModels.map((m) => (
                          <option key={m.ref} value={m.ref}>
                            {m.name || m.ref}
                          </option>
                        ))}
                      </select>
                    </div>
                  )}

                  {hasLiveEngine &&
                    mareSnapshot &&
                    !mareLoading &&
                    !hasAutoTitlePlugin && (
                      <div
                        data-testid="auto-title-plugin-unavailable"
                        className="mt-2 rounded-[var(--cds-radius)] bg-alpha-1 px-2.5 py-1.5 text-[11.5px] leading-[16px] text-muted"
                      >
                        The connected Mare host does not expose the bundled{" "}
                        <code className="font-mono text-[11px] text-secondary">
                          mare-gui-auto-title
                        </code>{" "}
                        plugin; preferences are saved locally.
                      </div>
                    )}
                </div>

                {/* Keyboard Shortcuts Reference (borderless hairline section) */}
                <div className="pt-3">
                  <div className="mb-2.5 flex items-center justify-between gap-2">
                    <span className="text-[12px] font-medium text-secondary cds-weight-medium">
                      Keyboard shortcuts
                    </span>
                    <Input
                      size="sm"
                      value={shortcutFilter}
                      onChange={(e) => setShortcutFilter(e.target.value)}
                      placeholder="Filter shortcuts…"
                      aria-label="Filter keyboard shortcuts"
                      className="w-36"
                    />
                  </div>
                  {filteredShortcuts.length === 0 ? (
                    <div className="py-2 text-[11.5px] text-muted">
                      No matching shortcuts
                    </div>
                  ) : (
                    <div className="grid grid-cols-2 gap-x-4 gap-y-1.5 text-[12px]">
                      {filteredShortcuts.map(([label, shortcut]) => (
                        <div
                          key={label}
                          className="flex items-center justify-between gap-2 text-secondary"
                        >
                          <span className="truncate">{label}</span>
                          <Kbd>{shortcut}</Kbd>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </div>
            )}

            {activeTab === "notifications" && (
              <div className="flex flex-col divide-y-[0.5px] divide-[var(--cds-divider,var(--cds-alpha-1))]">
                <div className="pb-3">
                  <SettingToggle
                    label="Desktop OS notifications"
                    description="Show a system notification when a background turn completes or requests approval while the window is hidden."
                    checked={prefs.notificationsEnabled}
                    onChange={(next) => void handleToggleNotifications(next)}
                  />

                  <div className="mt-1 flex items-center justify-between gap-2 text-[11.5px] text-muted">
                    <span>
                      Permission:{" "}
                      <strong className="font-medium text-secondary">
                        {notifPermission}
                      </strong>
                    </span>
                    <button
                      type="button"
                      className="cds-btn-compact"
                      onClick={() => void handleSendTestNotification()}
                    >
                      <Bell className="h-3 w-3 text-muted" />
                      <span>Test notification</span>
                    </button>
                  </div>

                  {testNotice && (
                    <div className="mt-2 rounded-[var(--cds-radius)] bg-alpha-1 px-2.5 py-1.5 text-[11.5px] text-secondary">
                      {testNotice}
                    </div>
                  )}
                </div>

                <div className="pt-1">
                  <SettingToggle
                    label="Synthesized sound cues"
                    description="Play a gentle Web Audio chime on approval requests and background completions."
                    checked={prefs.soundCuesEnabled}
                    onChange={(soundCuesEnabled) => update({ soundCuesEnabled })}
                  />

                  <div className="mt-1 flex items-center justify-end gap-2">
                    <button
                      type="button"
                      className="cds-btn-compact"
                      onClick={() =>
                        playAttentionTone("approval", { force: true })
                      }
                    >
                      <Volume2 className="h-3 w-3 text-muted" />
                      <span>Approval chime</span>
                    </button>
                    <button
                      type="button"
                      className="cds-btn-compact"
                      onClick={() =>
                        playAttentionTone("completed", { force: true })
                      }
                    >
                      <Volume2 className="h-3 w-3 text-muted" />
                      <span>Completion chime</span>
                    </button>
                  </div>
                </div>
              </div>
            )}

            {activeTab === "mare" && (
              <div className="flex flex-col gap-4">
                {/* Status & Refresh header */}
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    {!isConnected ? (
                      <StatusBadge label="Disconnected" tone="warning" />
                    ) : !activeSessionId ? (
                      <span className="text-[11.5px] text-muted">
                        Select or start a session to edit Mare settings
                      </span>
                    ) : (
                      <StatusBadge label="Live" tone="success" />
                    )}
                  </div>
                  <button
                    type="button"
                    disabled={!hasLiveEngine || mareLoading}
                    onClick={() => void refreshMareSettings()}
                    className="cds-btn-compact disabled:opacity-50"
                    title="Refresh Mare engine settings"
                  >
                    <RefreshCw
                      className={cn(
                        "h-3 w-3 text-muted",
                        mareLoading && "animate-spin",
                      )}
                    />
                    <span>Refresh</span>
                  </button>
                </div>

                {mareError && (
                  <div className="rounded-[8px] bg-red-500/10 px-3 py-2 text-[11.5px] text-red-700 dark:text-red-300">
                    {mareError}
                  </div>
                )}

                {mareSnapshot && mareSnapshot.warnings.length > 0 && (
                  <div className="flex flex-col gap-1 rounded-[8px] border border-amber-500/25 bg-amber-500/8 px-3 py-2 text-[11.5px] text-amber-800 dark:text-amber-200">
                    <div className="flex items-center gap-1.5 font-medium">
                      <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                      <span>Configuration warnings</span>
                    </div>
                    {mareSnapshot.warnings.map((w, idx) => (
                      <div key={idx} className="pl-5 leading-[15px]">
                        {w}
                      </div>
                    ))}
                  </div>
                )}

                {/* Section 1: High-frequency */}
                <div className="flex flex-col">
                  <div className="mb-1.5 text-[11.5px] font-medium tracking-[0.01em] text-muted">
                    High-frequency
                  </div>
                  <div className="flex flex-col divide-y-[0.5px] divide-[var(--cds-divider,var(--cds-alpha-1))]">
                    {/* 1. Model */}
                    <div className="flex items-center justify-between gap-4 py-3 first:pt-1">
                      <div className="min-w-0">
                        <div className="flex items-center gap-1.5 text-[13px] font-medium text-primary cds-weight-medium">
                          <span>Model</span>
                          {savingKey === "model" && (
                            <Loader2 className="h-3 w-3 animate-spin text-muted" />
                          )}
                          {savedKey === "model" && savingKey !== "model" && (
                            <Check className="h-3 w-3 text-emerald-600 dark:text-emerald-400" />
                          )}
                        </div>
                        <div className="mt-0.5 text-[11.5px] leading-[16px] text-muted">
                          Active LLM model for the current session.
                        </div>
                      </div>
                      <select
                        aria-label="Model"
                        disabled={
                          !activeSessionId ||
                          !isConnected ||
                          !onSetModel ||
                          models.length === 0 ||
                          savingKey === "model"
                        }
                        value={currentModelRef ?? ""}
                        onChange={(e) => {
                          const nextRef = e.target.value;
                          if (nextRef && onSetModel) {
                            void runSessionControl("model", () =>
                              onSetModel(nextRef),
                            );
                          }
                        }}
                        className="cds-focus-ring h-7 max-w-[230px] rounded-[7px] border border-border bg-surface-1 px-2 text-[12px] text-primary outline-none disabled:cursor-not-allowed disabled:opacity-50"
                      >
                        {models.length === 0 && (
                          <option value="">No models available</option>
                        )}
                        {models.map((m) => (
                          <option key={m.ref} value={m.ref}>
                            {m.name || m.ref}
                          </option>
                        ))}
                      </select>
                    </div>

                    {/* 2. Reasoning effort */}
                    <div className="flex items-center justify-between gap-4 py-3">
                      <div className="min-w-0">
                        <div className="flex items-center gap-1.5 text-[13px] font-medium text-primary cds-weight-medium">
                          <span>Reasoning effort</span>
                          {savingKey === "effort" && (
                            <Loader2 className="h-3 w-3 animate-spin text-muted" />
                          )}
                          {savedKey === "effort" && savingKey !== "effort" && (
                            <Check className="h-3 w-3 text-emerald-600 dark:text-emerald-400" />
                          )}
                        </div>
                        <div className="mt-0.5 text-[11.5px] leading-[16px] text-muted">
                          Thinking depth for supported reasoning models.
                        </div>
                      </div>
                      {supportedEfforts.length > 0 ? (
                        <div className="inline-flex shrink-0 flex-wrap items-center justify-end rounded-[8px] bg-alpha-1 p-0.5">
                          {supportedEfforts.map((level) => {
                            const active = currentEffort === level;
                            return (
                              <button
                                key={level}
                                type="button"
                                disabled={
                                  !activeSessionId ||
                                  !isConnected ||
                                  !onSetEffort ||
                                  savingKey === "effort"
                                }
                                onClick={() => {
                                  if (onSetEffort) {
                                    void runSessionControl("effort", () =>
                                      onSetEffort(level),
                                    );
                                  }
                                }}
                                className={cn(
                                  "cds-focus-ring h-[24px] cursor-pointer rounded-[6px] px-2 text-[12px] font-normal transition-colors disabled:cursor-not-allowed disabled:opacity-50",
                                  active
                                    ? "bg-surface-3 text-primary shadow-xs"
                                    : "text-secondary hover:text-primary",
                                )}
                              >
                                {EFFORT_LABELS[level] ?? level}
                              </button>
                            );
                          })}
                        </div>
                      ) : (
                        <span className="text-[11.5px] text-muted">
                          Not supported
                        </span>
                      )}
                    </div>

                    {/* 3. Permission mode */}
                    <div className="flex items-center justify-between gap-4 py-3">
                      <div className="min-w-0">
                        <div className="flex items-center gap-1.5 text-[13px] font-medium text-primary cds-weight-medium">
                          <span>Permission mode</span>
                          {savingKey === "permission" && (
                            <Loader2 className="h-3 w-3 animate-spin text-muted" />
                          )}
                          {savedKey === "permission" &&
                            savingKey !== "permission" && (
                              <Check className="h-3 w-3 text-emerald-600 dark:text-emerald-400" />
                            )}
                        </div>
                        <div className="mt-0.5 text-[11.5px] leading-[16px] text-muted">
                          Tool approval policy for the current session.
                        </div>
                      </div>
                      <select
                        aria-label="Permission mode"
                        disabled={
                          !activeSessionId ||
                          !isConnected ||
                          !onSetPermissionMode ||
                          permissionModes.length === 0 ||
                          savingKey === "permission"
                        }
                        value={currentPermissionMode ?? ""}
                        onChange={(e) => {
                          const nextMode = e.target.value;
                          if (nextMode && onSetPermissionMode) {
                            void runSessionControl("permission", () =>
                              onSetPermissionMode(nextMode),
                            );
                          }
                        }}
                        className="cds-focus-ring h-7 max-w-[230px] rounded-[7px] border border-border bg-surface-1 px-2 text-[12px] text-primary outline-none disabled:cursor-not-allowed disabled:opacity-50"
                      >
                        {permissionModes.length === 0 && (
                          <option value="">Default policy</option>
                        )}
                        {permissionModes.map((mode) => (
                          <option key={mode.name} value={mode.name}>
                            {formatSettingsPermissionLabel(mode)}
                          </option>
                        ))}
                      </select>
                    </div>

                    {/* 4. Prompt cache retention */}
                    <SegmentedChoiceRow
                      label="Prompt cache retention"
                      description="How long prompt prefix caches are kept between turns."
                      value={cacheRetention}
                      choices={CACHE_RETENTION_CHOICES}
                      disabled={
                        !canEditSession || savingKey === "cache_retention"
                      }
                      saving={savingKey === "cache_retention"}
                      saved={savedKey === "cache_retention"}
                      onSelect={(next) =>
                        void handleSetMareOption("cache_retention", next)
                      }
                    />
                  </div>
                </div>

                {/* Section 2: Important */}
                <div className="flex flex-col border-t-[0.5px] border-[var(--cds-divider,var(--cds-alpha-1))] pt-3.5">
                  <div className="mb-1.5 text-[11.5px] font-medium tracking-[0.01em] text-muted">
                    Important
                  </div>
                  <div className="flex flex-col divide-y-[0.5px] divide-[var(--cds-divider,var(--cds-alpha-1))]">
                    {/* 5. Auto-compact context */}
                    <SettingToggle
                      label="Auto-compact context"
                      description="Automatically summarize older turns before hitting the context window limit."
                      checked={autoCompact}
                      disabled={
                        !canEditSession || savingKey === "plugins.compact.auto"
                      }
                      saving={savingKey === "plugins.compact.auto"}
                      saved={savedKey === "plugins.compact.auto"}
                      onChange={(next) =>
                        void handleSetMareOption("plugins.compact.auto", next)
                      }
                    />

                    {/* 6. Auto-compact threshold */}
                    <div className="flex items-center justify-between gap-4 py-3">
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-1.5 text-[13px] font-medium text-primary cds-weight-medium">
                          <span>Auto-compact threshold</span>
                          {savingKey === "plugins.compact.threshold_ratio" && (
                            <Loader2 className="h-3 w-3 animate-spin text-muted" />
                          )}
                          {savedKey === "plugins.compact.threshold_ratio" &&
                            savingKey !== "plugins.compact.threshold_ratio" && (
                              <Check className="h-3 w-3 text-emerald-600 dark:text-emerald-400" />
                            )}
                        </div>
                        <div className="mt-0.5 text-[11.5px] leading-[16px] text-muted">
                          Context window share that triggers automatic compaction.
                        </div>
                      </div>
                      <div className="inline-flex shrink-0 items-center rounded-[8px] bg-alpha-1 p-0.5">
                        {COMPACT_THRESHOLD_PRESETS.map((pct) => {
                          const active = compactThresholdPct === pct;
                          return (
                            <button
                              key={pct}
                              type="button"
                              disabled={
                                !canEditSession ||
                                savingKey === "plugins.compact.threshold_ratio"
                              }
                              onClick={() =>
                                void handleSetMareOption(
                                  "plugins.compact.threshold_ratio",
                                  pct / 100,
                                )
                              }
                              className={cn(
                                "cds-focus-ring h-[24px] cursor-pointer rounded-[6px] px-2 font-mono text-[11.5px] tabular-nums transition-colors disabled:cursor-not-allowed disabled:opacity-50",
                                active
                                  ? "bg-surface-3 text-primary shadow-xs"
                                  : "text-secondary hover:text-primary",
                              )}
                            >
                              {pct}%
                            </button>
                          );
                        })}
                      </div>
                    </div>

                    {/* 7. Network access (Auto mode) — 3-state Off | Allowlist | Open */}
                    <div className="flex flex-col gap-2 py-3">
                      <div className="flex items-center justify-between gap-4">
                        <div className="min-w-0 flex-1">
                          <div className="flex flex-wrap items-center gap-1.5 text-[13px] font-medium text-primary cds-weight-medium">
                            <span>Network access (Auto mode)</span>
                            {networkPerm.mode === "custom" && (
                              <StatusBadge
                                label="Custom allowlist"
                                tone="warning"
                              />
                            )}
                            {savingKey === "plugins.permissions.network" && (
                              <Loader2 className="h-3 w-3 animate-spin text-muted" />
                            )}
                            {savedKey === "plugins.permissions.network" &&
                              savingKey !== "plugins.permissions.network" && (
                                <Check className="h-3 w-3 text-emerald-600 dark:text-emerald-400" />
                              )}
                          </div>
                          <div className="mt-0.5 text-[11.5px] leading-[16px] text-muted">
                            {networkPerm.mode === "custom"
                              ? "Only listed hosts are permitted automatically in Auto mode."
                              : "Allow outbound network tool calls without prompting when in Auto permission mode."}
                          </div>
                        </div>
                        <div className="inline-flex shrink-0 items-center rounded-[8px] bg-alpha-1 p-0.5">
                          {(
                            [
                              { value: "off", label: "Off" },
                              { value: "custom", label: "Allowlist" },
                              { value: "open", label: "Open" },
                            ] as const
                          ).map((choice) => {
                            const active = editingNetworkAllowlist
                              ? choice.value === "custom"
                              : networkPerm.mode === choice.value;
                            return (
                              <button
                                key={choice.value}
                                type="button"
                                disabled={
                                  !canEditSession ||
                                  savingKey === "plugins.permissions.network"
                                }
                                onClick={() => {
                                  if (choice.value === "custom") {
                                    setPendingNetworkTarget(null);
                                    setAllowlistDraftError(null);
                                    const existingHosts =
                                      extractNetworkAllowlistHosts(
                                        networkPerm.allowlist ??
                                          savedNetworkAllowlist,
                                      );
                                    setAllowlistDraft(existingHosts.join(", "));
                                    setEditingNetworkAllowlist(true);
                                    return;
                                  }
                                  setEditingNetworkAllowlist(false);
                                  setAllowlistDraftError(null);
                                  const nextBool = choice.value === "open";
                                  if (networkPerm.mode === "custom") {
                                    setPendingNetworkTarget(nextBool);
                                    return;
                                  }
                                  if (
                                    (nextBool && networkPerm.mode === "open") ||
                                    (!nextBool && networkPerm.mode === "off")
                                  ) {
                                    return;
                                  }
                                  setPendingNetworkTarget(null);
                                  void handleSetMareOption(
                                    "plugins.permissions.network",
                                    nextBool,
                                  );
                                }}
                                className={cn(
                                  "cds-focus-ring h-[24px] cursor-pointer rounded-[6px] px-2.5 text-[12px] font-normal transition-colors disabled:cursor-not-allowed disabled:opacity-50",
                                  active
                                    ? "bg-surface-3 text-primary shadow-xs"
                                    : "text-secondary hover:text-primary",
                                )}
                              >
                                {choice.label}
                              </button>
                            );
                          })}
                        </div>
                      </div>

                      {networkPerm.mode === "custom" &&
                        !editingNetworkAllowlist &&
                        pendingNetworkTarget === null && (
                          <div className="flex flex-wrap items-center justify-between gap-2 rounded-[8px] bg-alpha-1 px-3 py-1.5 text-[11.5px] text-secondary">
                            <span className="min-w-0 flex-1 truncate font-mono text-[11px]">
                              {(() => {
                                const hosts = extractNetworkAllowlistHosts(
                                  networkPerm.allowlist,
                                );
                                return hosts.length > 0
                                  ? hosts.join(", ")
                                  : JSON.stringify(networkPerm.allowlist);
                              })()}
                            </span>
                            <button
                              type="button"
                              disabled={!canEditSession}
                              onClick={() => {
                                const hosts = extractNetworkAllowlistHosts(
                                  networkPerm.allowlist,
                                );
                                setAllowlistDraft(hosts.join(", "));
                                setAllowlistDraftError(null);
                                setEditingNetworkAllowlist(true);
                              }}
                              className="cds-btn-compact shrink-0"
                            >
                              Edit hosts
                            </button>
                          </div>
                        )}

                      {editingNetworkAllowlist && (
                        <div className="flex flex-col gap-2 rounded-[8px] border border-border bg-surface-1 p-2.5">
                          <label className="text-[11px] font-medium text-secondary">
                            Allowed hostnames or domains (comma or newline separated)
                          </label>
                          <textarea
                            rows={2}
                            aria-label="Allowed network hostnames"
                            value={allowlistDraft}
                            onChange={(e) => {
                              setAllowlistDraft(e.target.value);
                              setAllowlistDraftError(null);
                            }}
                            placeholder="api.github.com, registry.npmjs.org"
                            className="cds-focus-ring w-full resize-y rounded-[6px] border border-border bg-surface-0 px-2.5 py-1.5 font-mono text-[11.5px] text-primary placeholder:text-muted"
                          />
                          {allowlistDraftError && (
                            <div className="text-[11px] text-red-700 dark:text-red-300">
                              {allowlistDraftError}
                            </div>
                          )}
                          <div className="flex items-center justify-end gap-1.5">
                            <button
                              type="button"
                              className="cds-btn-compact"
                              onClick={() => {
                                setEditingNetworkAllowlist(false);
                                setAllowlistDraftError(null);
                              }}
                            >
                              Cancel
                            </button>
                            <button
                              type="button"
                              disabled={
                                !canEditSession ||
                                savingKey === "plugins.permissions.network"
                              }
                              onClick={() => {
                                const hosts =
                                  parseNetworkAllowlistInput(allowlistDraft);
                                if (hosts.length === 0) {
                                  setAllowlistDraftError(
                                    "Enter at least one hostname or domain, or choose Off.",
                                  );
                                  return;
                                }
                                const serialized = serializeNetworkAllowlist(
                                  hosts,
                                  networkPerm.allowlist ?? savedNetworkAllowlist,
                                );
                                const targetSid = activeSessionId;
                                void handleSetMareOption(
                                  "plugins.permissions.network",
                                  serialized,
                                ).then((ok) => {
                                  if (!ok) return;
                                  setEditingNetworkAllowlist(false);
                                  if (targetSid) {
                                    setSavedNetworkAllowlistsBySession((prev) => {
                                      if (!(targetSid in prev)) return prev;
                                      const next = { ...prev };
                                      delete next[targetSid];
                                      return next;
                                    });
                                  }
                                });
                              }}
                              className="cds-focus-ring inline-flex h-[24px] cursor-pointer items-center rounded-[6px] bg-fill-brand px-2.5 text-[11.5px] font-medium text-white hover:opacity-95 disabled:opacity-50"
                            >
                              Save allowlist
                            </button>
                          </div>
                        </div>
                      )}

                      {pendingNetworkTarget !== null &&
                        networkPerm.mode === "custom" && (
                          <div className="flex flex-wrap items-center justify-between gap-2 rounded-[8px] border border-amber-500/30 bg-amber-500/8 px-3 py-2 text-[11.5px] text-amber-800 dark:text-amber-200">
                            <span>
                              {pendingNetworkTarget
                                ? "Replace your custom network allowlist with open network access?"
                                : "Replace your custom network allowlist and turn network access off?"}
                            </span>
                            <div className="flex items-center gap-1.5">
                              <button
                                type="button"
                                className="cds-btn-compact"
                                onClick={() => setPendingNetworkTarget(null)}
                              >
                                Cancel
                              </button>
                              <button
                                type="button"
                                disabled={
                                  !canEditSession ||
                                  savingKey === "plugins.permissions.network"
                                }
                                onClick={() => {
                                  const target = pendingNetworkTarget;
                                  const priorAllowlist = networkPerm.allowlist;
                                  const targetSid = activeSessionId;
                                  setPendingNetworkTarget(null);
                                  void handleSetMareOption(
                                    "plugins.permissions.network",
                                    target,
                                  ).then((ok) => {
                                    if (
                                      ok &&
                                      targetSid &&
                                      priorAllowlist !== undefined
                                    ) {
                                      setSavedNetworkAllowlistsBySession(
                                        (prev) => ({
                                          ...prev,
                                          [targetSid]: priorAllowlist,
                                        }),
                                      );
                                    }
                                  });
                                }}
                                className="cds-focus-ring inline-flex h-[24px] cursor-pointer items-center rounded-[6px] bg-amber-600 px-2.5 text-[11.5px] font-medium text-white hover:bg-amber-700 disabled:opacity-50"
                              >
                                Replace
                              </button>
                            </div>
                          </div>
                        )}

                      {savedNetworkAllowlist !== null &&
                        networkPerm.mode !== "custom" && (
                          <div className="flex items-center justify-between gap-2 rounded-[8px] bg-alpha-1 px-3 py-1.5 text-[11.5px] text-secondary">
                            <span>Previous custom allowlist replaced.</span>
                            <button
                              type="button"
                              disabled={
                                !canEditSession ||
                                savingKey === "plugins.permissions.network"
                              }
                              onClick={() => {
                                const prior = savedNetworkAllowlist;
                                const targetSid = activeSessionId;
                                void handleSetMareOption(
                                  "plugins.permissions.network",
                                  prior,
                                ).then((ok) => {
                                  // Clear backup ONLY after restore RPC succeeds!
                                  if (!ok || !targetSid) return;
                                  setSavedNetworkAllowlistsBySession((prev) => {
                                    if (!(targetSid in prev)) return prev;
                                    const next = { ...prev };
                                    delete next[targetSid];
                                    return next;
                                  });
                                });
                              }}
                              className="cds-btn-compact"
                            >
                              Restore allowlist
                            </button>
                          </div>
                        )}
                    </div>

                    {/* 8. Dangerous command guard */}
                    <SettingToggle
                      label="Dangerous command guard"
                      description="Require explicit approval for destructive shell commands even in Bypass mode."
                      checked={dangerousGuard}
                      disabled={
                        !canEditSession ||
                        savingKey === "plugins.permissions.dangerous.enabled"
                      }
                      saving={
                        savingKey === "plugins.permissions.dangerous.enabled"
                      }
                      saved={
                        savedKey === "plugins.permissions.dangerous.enabled"
                      }
                      onChange={(next) =>
                        void handleSetMareOption(
                          "plugins.permissions.dangerous.enabled",
                          next,
                        )
                      }
                    />

                    {/* 9. Enable MCP servers */}
                    <SettingToggle
                      label="Enable MCP servers"
                      description="Load configured Model Context Protocol tool servers for this session."
                      checked={mcpEnabled}
                      disabled={
                        !canEditSession || savingKey === "plugins.mcp.enabled"
                      }
                      saving={savingKey === "plugins.mcp.enabled"}
                      saved={savedKey === "plugins.mcp.enabled"}
                      onChange={(next) =>
                        void handleSetMareOption("plugins.mcp.enabled", next)
                      }
                    />
                  </div>
                </div>
              </div>
            )}

            {activeTab === "runtime" && (
              <div className="flex flex-col divide-y-[0.5px] divide-[var(--cds-divider,var(--cds-alpha-1))]">
                {/* Engine status header */}
                <div className="flex flex-col gap-2 pb-3">
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <span className="text-[12px] font-medium text-secondary cds-weight-medium">
                        Engine status
                      </span>
                      {mareSnapshot?.status && (
                        <StatusBadge
                          label={mareSnapshot.status.state}
                          tone={
                            mareSnapshot.status.state === "idle"
                              ? "success"
                              : mareSnapshot.status.state === "blocked"
                                ? "warning"
                                : "info"
                          }
                        />
                      )}
                    </div>
                    <div className="flex items-center gap-1.5">
                      {onOpenMareConfig && (
                        <button
                          type="button"
                          onClick={() => void handleOpenConfigFile()}
                          title="Open ~/.config/mare/init.lua"
                          className="cds-btn-compact"
                        >
                          <FileCode2 className="h-3 w-3 text-muted" />
                          <span>Open init.lua</span>
                        </button>
                      )}
                      <button
                        type="button"
                        disabled={!hasLiveEngine || mareLoading}
                        onClick={() => void refreshMareSettings()}
                        className="cds-btn-compact disabled:opacity-50"
                      >
                        <RefreshCw
                          className={cn(
                            "h-3 w-3 text-muted",
                            mareLoading && "animate-spin",
                          )}
                        />
                        <span>Refresh</span>
                      </button>
                    </div>
                  </div>
                  {configOpenError && (
                    <div className="rounded-[6px] bg-red-500/10 px-2.5 py-1.5 text-[11px] text-red-700 dark:text-red-300">
                      {configOpenError}
                    </div>
                  )}

                  {!hasLiveEngine ? (
                    <div className="rounded-[8px] bg-alpha-1 px-3 py-2.5 text-[12px] text-muted">
                      Connect to a live Mare engine to inspect providers, MCP servers, and plugins.
                    </div>
                  ) : mareLoading && !mareSnapshot ? (
                    <div className="flex items-center gap-2 py-2 text-[12px] text-muted">
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      <span>Loading runtime state…</span>
                    </div>
                  ) : mareSnapshot?.status ? (
                    <div className="grid grid-cols-2 gap-x-4 gap-y-1 rounded-[8px] bg-alpha-1 px-3 py-2 text-[11.5px]">
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-muted">Engine</span>
                        <span className="truncate font-mono text-primary">
                          {[
                            mareSnapshot.status.serverName ?? "mare",
                            mareSnapshot.status.serverVersion,
                          ]
                            .filter(Boolean)
                            .join(" ")}
                        </span>
                      </div>
                      {mareSnapshot.status.pid !== undefined && (
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-muted">PID</span>
                          <span className="font-mono tabular-nums text-primary">
                            {mareSnapshot.status.pid}
                          </span>
                        </div>
                      )}
                      {mareSnapshot.status.model && (
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-muted">Model</span>
                          <span className="truncate font-mono text-primary">
                            {mareSnapshot.status.model}
                          </span>
                        </div>
                      )}
                      {mareSnapshot.status.cwd && (
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-muted">CWD</span>
                          <span
                            className="truncate font-mono text-primary"
                            title={mareSnapshot.status.cwd}
                          >
                            {mareSnapshot.status.cwd}
                          </span>
                        </div>
                      )}
                    </div>
                  ) : mareSnapshot?.errors.status ? (
                    <div className="text-[11.5px] text-muted">
                      {mareSnapshot.errors.status}
                    </div>
                  ) : null}
                </div>

                {/* LLM Providers */}
                {hasLiveEngine && (
                  <div className="flex flex-col gap-2 py-3">
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex items-center gap-1.5 text-[12px] font-medium text-secondary cds-weight-medium">
                        <KeyRound className="h-3.5 w-3.5 text-muted" />
                        <span>
                          LLM providers ({mareSnapshot?.providers.length ?? 0})
                        </span>
                      </div>
                      {onOpenMareConfig && (
                        <button
                          type="button"
                          onClick={() => void handleOpenConfigFile()}
                          className="cursor-pointer text-[11px] text-muted underline decoration-dotted underline-offset-2 hover:text-primary"
                        >
                          Edit models in init.lua
                        </button>
                      )}
                    </div>
                    {(providerActionError || mareSnapshot?.errors.providers) && (
                      <div className="rounded-[6px] bg-red-500/10 px-2.5 py-1.5 text-[11px] text-red-700 dark:text-red-300">
                        {providerActionError ?? mareSnapshot?.errors.providers}
                      </div>
                    )}
                    {mareSnapshot && mareSnapshot.providers.length === 0 ? (
                      <div className="text-[11.5px] text-muted">
                        No providers reported.
                      </div>
                    ) : (
                      <div className="flex flex-col divide-y-[0.5px] divide-[var(--cds-divider,var(--cds-alpha-1))]">
                        {(mareSnapshot?.providers ?? []).map((p) => {
                          const tone =
                            p.state === "failed"
                              ? "danger"
                              : p.loggedIn || p.noKey
                                ? "success"
                                : p.state === "disabled"
                                  ? "neutral"
                                  : "warning";
                          const badgeText =
                            p.state === "failed"
                              ? "Failed"
                              : p.loggedIn
                                ? p.method || "Authenticated"
                                : p.noKey
                                  ? "No key needed"
                                  : p.state === "disabled"
                                    ? "Disabled"
                                    : "Not signed in";
                          const canSetKey =
                            !p.noKey &&
                            p.state !== "disabled" &&
                            Boolean(mareConfig?.loginProviderApiKey);
                          const isEditing = editingProvider === p.provider;
                          const isBusy = providerBusy === p.provider;
                          const isSaved = savedKey === `provider:${p.provider}`;
                          return (
                            <div
                              key={p.provider}
                              className="flex flex-col gap-1.5 py-1.5"
                            >
                              <div className="flex items-center justify-between gap-3">
                                <div className="min-w-0">
                                  <div className="flex items-center gap-1.5">
                                    <span className="text-[12.5px] font-normal text-primary">
                                      {p.label || p.provider}
                                    </span>
                                    <span className="font-mono text-[11px] text-muted">
                                      {p.provider}
                                    </span>
                                    {isSaved && (
                                      <Check className="h-3 w-3 text-[var(--cds-text-success,#006300)]" />
                                    )}
                                  </div>
                                  {(p.account || p.reason || p.hint) && (
                                    <div className="truncate text-[11px] text-muted">
                                      {p.account ?? p.reason ?? p.hint}
                                    </div>
                                  )}
                                </div>
                                <div className="flex shrink-0 items-center gap-1.5">
                                  <StatusBadge label={badgeText} tone={tone} />
                                  {canSetKey && (
                                    <button
                                      type="button"
                                      disabled={isBusy}
                                      onClick={() => {
                                        setProviderActionError(null);
                                        if (isEditing) {
                                          setEditingProvider(null);
                                          setProviderKeyDraft("");
                                        } else {
                                          setEditingProvider(p.provider);
                                          setProviderKeyDraft("");
                                        }
                                      }}
                                      className="cds-btn-compact text-[11px] disabled:opacity-50"
                                    >
                                      {isEditing
                                        ? "Cancel"
                                        : p.loggedIn
                                          ? "Update key"
                                          : "Set key"}
                                    </button>
                                  )}
                                  {p.loggedIn &&
                                    !p.noKey &&
                                    mareConfig?.logoutProvider && (
                                      <button
                                        type="button"
                                        disabled={isBusy}
                                        onClick={() =>
                                          void handleLogoutProvider(p.provider)
                                        }
                                        className="cds-btn-compact text-[11px] text-muted hover:text-primary disabled:opacity-50"
                                      >
                                        Sign out
                                      </button>
                                    )}
                                </div>
                              </div>
                              {isEditing && (
                                <form
                                  onSubmit={(e) => {
                                    e.preventDefault();
                                    void handleSaveProviderKey(p.provider);
                                  }}
                                  className="flex items-center gap-1.5 pt-0.5"
                                >
                                  <Input
                                    type="password"
                                    autoFocus
                                    value={providerKeyDraft}
                                    disabled={isBusy}
                                    onChange={(e) =>
                                      setProviderKeyDraft(e.target.value)
                                    }
                                    placeholder={`Paste ${p.label || p.provider} API key…`}
                                    className="h-[26px] flex-1 font-mono text-[11.5px]"
                                  />
                                  <button
                                    type="submit"
                                    disabled={
                                      isBusy ||
                                      providerKeyDraft.trim().length === 0
                                    }
                                    className="cds-btn-compact text-[11px] disabled:opacity-50"
                                  >
                                    {isBusy ? (
                                      <Loader2 className="h-3 w-3 animate-spin" />
                                    ) : (
                                      "Save"
                                    )}
                                  </button>
                                </form>
                              )}
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </div>
                )}

                {/* MCP Servers */}
                {hasLiveEngine && (
                  <div className="flex flex-col gap-2 py-3">
                    <div className="flex items-center gap-1.5 text-[12px] font-medium text-secondary cds-weight-medium">
                      <Plug className="h-3.5 w-3.5 text-muted" />
                      <span>
                        MCP servers ({mareSnapshot?.mcpServers.length ?? 0})
                      </span>
                    </div>
                    {(mcpActionError || mareSnapshot?.errors.mcp) && (
                      <div className="rounded-[6px] bg-red-500/10 px-2.5 py-1.5 text-[11px] text-red-700 dark:text-red-300">
                        {mcpActionError ?? mareSnapshot?.errors.mcp}
                      </div>
                    )}
                    {mareSnapshot && mareSnapshot.mcpErrors.length > 0 && (
                      <div className="rounded-[6px] bg-amber-500/10 px-2.5 py-1.5 text-[11px] text-amber-800 dark:text-amber-200">
                        {mareSnapshot.mcpErrors.join(" · ")}
                      </div>
                    )}
                    {mareSnapshot && mareSnapshot.mcpServers.length === 0 ? (
                      <div className="text-[11.5px] text-muted">
                        No MCP servers configured.
                      </div>
                    ) : (
                      <div className="flex flex-col divide-y-[0.5px] divide-[var(--cds-divider,var(--cds-alpha-1))]">
                        {(mareSnapshot?.mcpServers ?? []).map((srv) => {
                          const normalizedState = srv.state.toLowerCase();
                          const tone =
                            normalizedState === "ready" ||
                            normalizedState === "connected" ||
                            normalizedState === "running"
                              ? "success"
                              : normalizedState === "error" ||
                                  normalizedState === "failed"
                                ? "danger"
                                : "neutral";
                          const busy = reconnectingServer === srv.name;
                          return (
                            <div
                              key={srv.name}
                              className="flex items-center justify-between gap-3 py-2"
                            >
                              <div className="min-w-0 flex-1">
                                <div className="flex flex-wrap items-center gap-1.5">
                                  <span className="font-mono text-[12px] font-normal text-primary">
                                    {srv.name}
                                  </span>
                                  <StatusBadge label={srv.state} tone={tone} />
                                  <span className="text-[11px] text-muted tabular-nums">
                                    {srv.tools}{" "}
                                    {srv.tools === 1 ? "tool" : "tools"}
                                  </span>
                                  {srv.transport && (
                                    <span className="font-mono text-[10.5px] text-muted">
                                      {srv.transport}
                                    </span>
                                  )}
                                </div>
                                {srv.error && (
                                  <div className="mt-0.5 text-[11px] text-red-700 dark:text-red-300">
                                    {srv.error}
                                  </div>
                                )}
                              </div>
                              <button
                                type="button"
                                disabled={busy || !mareConfig}
                                onClick={() => void handleReconnectMcp(srv.name)}
                                className="cds-btn-compact shrink-0 text-[11px] disabled:opacity-50"
                              >
                                <RefreshCw
                                  className={cn(
                                    "h-3 w-3 text-muted",
                                    busy && "animate-spin",
                                  )}
                                />
                                <span>Reconnect</span>
                              </button>
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </div>
                )}

                {/* Plugins */}
                {hasLiveEngine && (
                  <div className="flex flex-col gap-2 pt-3">
                    <div className="flex items-center gap-1.5 text-[12px] font-medium text-secondary cds-weight-medium">
                      <Puzzle className="h-3.5 w-3.5 text-muted" />
                      <span>Plugins ({mareSnapshot?.plugins.length ?? 0})</span>
                    </div>
                    {mareSnapshot?.errors.plugins && (
                      <div className="text-[11px] text-amber-700 dark:text-amber-300">
                        {mareSnapshot.errors.plugins}
                      </div>
                    )}
                    {mareSnapshot && mareSnapshot.plugins.length === 0 ? (
                      <div className="text-[11.5px] text-muted">
                        No plugins installed.
                      </div>
                    ) : (
                      <div className="flex flex-col divide-y-[0.5px] divide-[var(--cds-divider,var(--cds-alpha-1))]">
                        {(mareSnapshot?.plugins ?? []).map((pl) => (
                          <div
                            key={`${pl.scope}:${pl.name}`}
                            className="flex items-center justify-between gap-3 py-1.5"
                          >
                            <div className="min-w-0">
                              <div className="flex items-center gap-1.5">
                                <span className="text-[12.5px] font-normal text-primary">
                                  {pl.display || pl.name}
                                </span>
                                <StatusBadge label={pl.scope} />
                              </div>
                              {pl.problem && (
                                <div className="text-[11px] text-red-700 dark:text-red-300">
                                  {pl.problem}
                                </div>
                              )}
                            </div>
                            <StatusBadge
                              label={
                                pl.disabled
                                  ? "Disabled"
                                  : pl.installed
                                    ? "Loaded"
                                    : "Not installed"
                              }
                              tone={
                                pl.problem
                                  ? "danger"
                                  : pl.disabled
                                    ? "neutral"
                                    : pl.installed
                                      ? "success"
                                      : "warning"
                              }
                            />
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                )}
              </div>
            )}
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}

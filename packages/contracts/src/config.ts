/**
 * Live Mare 1.0.0 engine configuration & runtime inspection contracts
 * (`config.describe`, `options.get`, `options.set`, `llm.list_providers`,
 * `mcp.list_servers`, `mcp.reconnect`, `plugins.list`, `flags.list`, `status.get`).
 */

export interface MareOptionSource {
  layer: string;
  where?: string | null;
}

export interface MareOptionDescriptor {
  key: string;
  effective: unknown;
  defaultValue?: unknown;
  source?: MareOptionSource | null;
  description?: string | null;
  valueType?: string | null;
  sensitive: boolean;
  redacted: boolean;
  /** True when the descriptor reflects a session-scoped `options.get({ describe: true })` entry. */
  sessionScoped?: boolean;
}

export interface MareProviderInfo {
  provider: string;
  label?: string;
  loggedIn: boolean;
  state: string;
  method?: string;
  account?: string;
  hint?: string;
  origin?: string;
  plugin?: string;
  reason?: string;
  source?: string;
  wire?: string;
  noKey?: boolean;
}

export interface MareMcpServerInfo {
  name: string;
  state: string;
  tools: number;
  transport?: string;
  target?: string;
  source?: string;
  tier?: string;
  error?: string;
  missing?: string[];
}

export interface MarePluginInfo {
  name: string;
  display: string;
  scope: string;
  url: string;
  dir: string;
  local: boolean;
  installed: boolean;
  disabled: boolean;
  dirty: boolean;
  problem?: string;
}

export interface MarePluginDiagnostic {
  plugin: string;
  path: string;
  message: string;
  constraint?: string;
}

export interface MareFlagInfo {
  name: string;
  type: string;
  description?: string | null;
  defaultValue?: unknown;
  value?: unknown;
  source?: string | null;
}

export interface MareEngineStatus {
  serverName?: string;
  serverVersion?: string;
  protocolVersion?: string;
  state: string;
  message?: string;
  cwd?: string;
  model?: string;
  pid?: number;
  seq?: number;
  sessionId?: string;
}

export type MareRuntimeErrorSlot =
  | "config"
  | "options"
  | "providers"
  | "mcp"
  | "plugins"
  | "flags"
  | "status";

export interface MareRuntimeSnapshot {
  loadedAtMs: number;
  sessionId: string | null;
  options: MareOptionDescriptor[];
  warnings: string[];
  providers: MareProviderInfo[];
  mcpServers: MareMcpServerInfo[];
  mcpErrors: string[];
  plugins: MarePluginInfo[];
  pluginDiagnostics: MarePluginDiagnostic[];
  flags: MareFlagInfo[];
  status: MareEngineStatus | null;
  /** Non-fatal per-RPC error messages when an individual Mare RPC failed or is unavailable. */
  errors: Partial<Record<MareRuntimeErrorSlot, string>>;
}

export interface MareSetOptionResult {
  ok: boolean;
  error?: string;
  snapshot?: MareRuntimeSnapshot;
}

export interface MareConfigActions {
  loadMareSettings(sessionId?: string | null): Promise<MareRuntimeSnapshot>;
  setMareOption(
    key: string,
    value: unknown,
    sessionId?: string | null,
  ): Promise<MareSetOptionResult>;
  reconnectMcpServer(name: string): Promise<MareMcpServerInfo>;
  loginProviderApiKey?(
    provider: string,
    apiKey: string,
    sessionId?: string | null,
  ): Promise<MareSetOptionResult>;
  logoutProvider?(
    provider: string,
    sessionId?: string | null,
  ): Promise<MareSetOptionResult>;
}

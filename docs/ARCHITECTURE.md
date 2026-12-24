# Architecture & Security Model

This document describes the modular workspace layout, RPC `3.2` streaming and recovery architecture, security boundaries, and shared host design of `mare-gui`.

## 1. Workspace Boundaries

`mare-gui` is organized as an npm workspaces monorepo with 6 packages connected by TypeScript project references (`tsconfig.json`):

```text
                  ┌──────────────────────┐
                  │ @mare-gui/contracts  │  (zero runtime deps; frozen TS interfaces)
                  └──────────┬───────────┘
        ┌────────────────────┼────────────────────┐
        ▼                    ▼                    ▼
┌──────────────────┐ ┌──────────────────┐ ┌──────────────────┐
│@mare-gui/protocol│ │@mare-gui/changes │ │  @mare-gui/host  │
│  (RPC 3.2 client │ │ (read-only Git   │ │ (mare process,   │
│  & recovery)     │ │  diff & guards)  │ │  PTY, FS, auth)  │
└────────┬─────────┘ └────────┬─────────┘ └────────┬─────────┘
         │                    │                    │
         └──────────────┬─────┴───────────┬────────┘
                        ▼                 ▼
              ┌──────────────────┐ ┌──────────────────┐
              │  @mare-gui/web   │ │@mare-gui/desktop │
              │ (React UI +      │ │ (Electron Main,  │
              │  Web Gateway)    │ │  sandbox preload)│
              └──────────────────┘ └──────────────────┘
```

### Package Responsibilities

| Workspace | Package Name | Owns | Must Not Depend On |
| --- | --- | --- | --- |
| `packages/contracts` | `@mare-gui/contracts` | All shared TypeScript interfaces (`RpcClient`, `MareAppState`, `MareAppController`, `ChangesSource`, `WorkspaceFsSource`, `MareConfigActions`, `SubagentActions`, `DesktopBridge`). | React, Electron, Node built-ins |
| `packages/protocol` | `@mare-gui/protocol` | `MareRpcClient` (JSON-RPC 2.0 / RPC `3.2`), `WebSocketRpcTransport`, `DesktopBridgeRpcTransport`, `SessionStreamRecovery`, `Utf8ByteAccumulator` / `ItemDeltaAccumulator`, typed error helpers. | DOM/React UI, Node `fs`/`child_process` |
| `packages/changes` | `@mare-gui/changes` | Read-only `createGitChangesSource` (`git status --porcelain=v2 -z`, `git diff`, `git numstat`), canonical `path-guard.ts` symlink/traversal prevention, `parse-diff.ts` Unified/Split & word-diff builder. | Electron, React |
| `packages/host` | `@mare-gui/host` | Shared Node runtime layer used identically by Electron Main and the Web Gateway: `mare-host.ts`, `bundled-plugins.ts`, `user-styles.ts`, `terminal-pty.ts`, `workspace-fs.ts`, `terminal-runner.ts`, `rpc-workspace-auth.ts`. | React, Electron |
| `packages/web` | `@mare-gui/web` | React 19 + Tailwind v4 SPA (`src/`) with external observable store (`useSyncExternalStore`) + loopback HTTP/WS Web Gateway (`server/`). | Electron |
| `apps/desktop` | `@mare-gui/desktop` | Electron Main process (`src/main.ts`, `src/main-rpc-bridge.ts`, `src/ipc.ts`, `src/menu.ts`), sandboxed preload (`src/preload.ts`), and macOS bundle scripts (`scripts/`). | React |

## 2. Shared Host Layer (`@mare-gui/host`)

Both deployment targets — **Electron Desktop** (`apps/desktop`) and **Loopback Web Gateway** (`packages/web/server`) — need identical local host capabilities. Extracting these modules into `@mare-gui/host` eliminates duplicate implementations and ensures security fixes apply everywhere at once:

- **`mare-host.ts`**: Manages the child `mare --web-listen 127.0.0.1:0` lifecycle, binary resolution (`MARE_BIN` -> `PATH` -> `~/.local/bin/mare`), bundled plugin synchronization, token extraction, readiness polling, and clean teardown so zero orphan `mare` processes remain on exit.
- **`bundled-plugins.ts` & `packages/host/plugins/mare-gui-auto-title.lua`**: Delivers the bundled **Auto-generate session titles** Mare Lua plugin with zero upstream `mare` changes:
  - Before spawning `mare`, resolves Mare's `user_plugins_dir` using the exact same precedence as `mare` (`$MARE_HOME/config/plugins` -> `$XDG_CONFIG_HOME/mare/plugins` -> `~/.config/mare/plugins`).
  - Installs or updates `mare-gui-auto-title.lua` **non-destructively**: writes only when the file is absent or begins with the `-- mare-gui-managed-plugin:` sentinel header, never touching user-edited plugins or `init.lua`. Set `MARE_GUI_BUNDLED_PLUGINS=0` to opt out completely.
  - At runtime, the plugin listens for `turn/completed` on unnamed sessions, spawns a non-blocking task via `ctx:spawn`, clamps effort safely, calls `ctx.llm:complete` (`purpose = "title"`), and commits atomically via `ctx.session:update(title, { expected_revision = 0 })` so manual renames are never clobbered. Because upstream `session/named` is `expose = "lua"` in `mare 1.2.2`, the plugin declares and emits a `mare-gui-auto-title/session-named` contract event (`expose = "both"`, `{ session_id, name }`) over `/rpc` immediately after the update succeeds so the UI updates live with zero polling.
  - Live configuration is exposed in **Settings -> Workspace** (`autoTitleEnabled` and `autoTitleModel`, persisted in `localStorage` and synced via `options.set` for `plugins.mare-gui-auto-title.enabled` / `plugins.mare-gui-auto-title.model`, silently skipped when connected to a `mare` host without the plugin).
  - For standalone macOS packaging, `apps/desktop/scripts/package-mac-app.mjs` copies `packages/host/plugins/` into `Mare.app/Contents/Resources/app/plugins/` and verifies `mare-gui-auto-title.lua` exists prior to signing; `apps/desktop/src/main.ts` passes the resolved packaged/dev `bundledPluginsDir` to `MareHostManager`.
- **`user-styles.ts`**: Runtime user custom CSS & local font asset helper shared by Electron Main (`mare-gui://app/user-assets/*` + `userStylesStatus` / `userStylesOpenFolder` IPC) and the loopback Web Gateway (`GET /user-assets/*`, `GET /api/user-styles/status`, `POST /api/user-styles/open-folder`).
  - Resolves the user style directory in strict precedence order (`$MARE_GUI_CONFIG_DIR` -> `$MARE_HOME/config/gui` -> `$XDG_CONFIG_HOME/mare/gui` -> `~/.config/mare/gui`) and creates a commented starter `custom.css` non-destructively when opened from Settings.
  - Enforces a strict extension allowlist (`.css`, `.woff2`, `.woff`, `.ttf`, `.otf`), canonical `realpath` containment inside the resolved config directory (blocking symlink escapes and path traversal), `Cache-Control: no-store` for instant hot reload, and a `200 OK` empty CSS fallback when `custom.css` is absent.
- **`terminal-pty.ts`**: Zero-native-addon POSIX PTY manager powering the integrated `xterm.js` terminal (`@xterm/xterm`). Spawns an interactive login shell through POSIX PTY allocation without compiling `node-pty` or any native C++ binary, with automatic shell fallback (`/bin/zsh` -> `/bin/bash` -> `/bin/sh`).
- **`terminal-runner.ts`**: Bounded one-shot command execution helper with identical cross-platform shell fallback (`/bin/zsh` -> `/bin/bash` -> `/bin/sh`).
- **`workspace-fs.ts`**: Authorized read-only workspace file listing, stat, file reading, and search used by the preview pane and `@mention` file lookup.
- **`rpc-workspace-auth.ts`**: `CorrelatedWorkspaceAuthorizer` and `safelyDisposeSocket`. Tracks outgoing RPC discovery calls (`initialize`, `session.list`, `session.create`, `session.load`, `session.get`, `workspace.get`) by JSON-RPC request `id`, correlates their responses, and dynamically authorizes only workspace roots genuinely returned by `mare` (preventing arbitrary filesystem reads).

## 3. RPC `3.2` Streaming & 3-Mode Recovery

`@mare-gui/protocol` implements the `mare 1.2.2` JSON-RPC `3.2` protocol (`PROTOCOL_VERSION = "3.2"`):

- **Handshake & Capabilities**: Sends `initialize` with `{ protocol_version: "3.2", capabilities: { approvals: true, ui: true } }` and applies per-method timeout overrides for long-running operations (`compact.run`, `session.load`).
- **Reverse Requests**: Handles server-initiated interactive prompts (`approval.request`, `ui.questions`, `ui.confirm`, `ui.select`, `ui.input`, `ui.editor`) scoped to a monotonic `connectionGeneration` so stale prompts from a prior socket are invalidated cleanly on reconnect.
- **3-Mode Stream Recovery (`SessionStreamRecovery`)**: Tracks every active `(session_id, session_epoch)` cursor and handles all three `events.subscribe` modes:
  1. **`live`**: Streams events directly from the current cursor.
  2. **`replay`**: Applies missed sequenced events in order after a brief disconnect.
  3. **`baseline`**: Pages authoritative session state via `baseline.read` while buffering concurrent live events, then replays buffered events strictly newer than the hydrated snapshot watermark.
- **Exact UTF-8 Byte-Offset Splicing (`Utf8ByteAccumulator` / `ItemDeltaAccumulator`)**: `mare` streams `item/delta` chunks indexed by UTF-8 byte offsets (critical for multibyte CJK characters and emoji). The accumulator buffers and splices chunks in UTF-8 byte space before decoding to UTF-16 JS strings.
- **Queue, Steer & Non-Destructive Cancel**: Supports `agent.prompt` (follow-up queuing while active), `agent.steer`, `agent.list_queue`, and `agent.cancel({ clear_queue: false })` so cancelling an active turn preserves queued follow-ups.
- **Token Rotation Handling**: On WebSocket close code `4001`, performs bounded quick reconnect retries before transitioning to `auth_error`.

### Slash Command Lifecycle, UI Bridge & Isolated `/btw` Side Conversations

- **Command Discovery & Dispatch (`commands.list`, `commands.get_match`, `commands.run`)**:
  - `liveController.ts` fetches `commands.list`, filters out `local_only` and `tui`-only entries, derives a display `source` (`built-in`, `skill`, `plugin`), and invalidates/refreshes its cache on `commands/changed` events.
  - Leading `/` composer submissions route through `runSlashCommand()`: checks `commands.get_match` (supporting `/name` -> `/skill:name` shorthand when no exact command matches) and falls back seamlessly to `agent.prompt` / `agent.steer` for non-commands such as POSIX file paths (`/Users/...`).
  - Matched commands call `commands.run` with `{ session_id, line, input }` (`draft_text`, `content`, `images`, `delivery`), automatically switching active sessions and refreshing `session.list` when `{ result: { session_id } }` is returned (e.g. `/new`, `/clear`, `/clone`, `/resume`).
- **UI Bridge (`ui.attach`, `ui.notify`, `ui.overlay`, `ui.close_overlay`, `ui.set_editor`)**:
  - On connect and session switch, `liveController.ts` calls `ui.attach({ session_id })` so Mare plugins recognize an active UI host.
  - Handles `ui.notify` -> in-app toasts, `ui.overlay` -> `UiOverlayDialog` modal (closed via `ui.close_overlay`), and `ui.set_editor` -> `mare:ui-set-editor` window event to prefill/restore the composer draft.
- **Isolated `/btw` & `/side` Multi-Turn Side Conversations (`conversation/*`)**:
  - `events.subscribe` subscribes with `include: ["*"]` so `conversation/{opened,stream,settled,changed,closed}` events stream live (covering `text_delta`, `reasoning_delta`, and tool lifecycle badges) into `conversation.sideConversation`.
  - Side conversations render in a floating, draggable, resizable `Side chat` window (`SideConversationCard`) with multi-turn `Follow up…`, Clear, and Expand/Restore controls.
  - Main-thread submissions remain isolated from the side chat (using `/btw toggle` focus management when needed so main-thread spinners stay separate and upstream prompt cache prefixes are preserved).

## 4. Separation of Diff Sources

`mare-gui` keeps conversation diffs and working-tree Git diffs explicitly separate:

- **In-thread `InlineDiffCard`**: Renders completed tool execution diff metadata attached directly to conversation items.
- **Right-hand Workspace Changes Panel**: Queries `@mare-gui/changes` (`createGitChangesSource`) on demand (paused when the panel is closed) using fixed-argv `git` commands (`execFile`, never a shell) scoped strictly to authorized workspace roots, with symlink-aware path validation (`assertSafeRelativePath`) and binary/size limits.

## 5. Security Model

### Token Isolation
- **Electron mode**: The Main process spawns `mare` and holds the upstream WebSocket and Bearer token exclusively in memory. Renderer code communicates only over `window.mareDesktop` (`contextBridge`) and never sees the Bearer token.
- **Web Gateway mode**: The Node HTTP/WS server binds exclusively to `127.0.0.1` and injects `Authorization: Bearer <token>` on the upstream connection to `mare`. The token is never exposed to browser JavaScript.

### Web Gateway Request Validation
- Rejects non-loopback `Host` headers (`403`) to prevent DNS rebinding.
- Validates `Origin` against the server's own loopback origin (plus explicit `MARE_ALLOWED_ORIGINS` in dev HMR mode) and rejects `Sec-Fetch-Site: cross-site` (`403`) on both HTTP `/api/*` routes and `/rpc` WebSocket upgrades.

### Electron Sandbox & IPC Hardening
- BrowserWindow runs with `contextIsolation: true`, `sandbox: true`, and `nodeIntegration: false`.
- **Preload Sandbox Invariant**: `apps/desktop/src/preload.ts` bundles to `apps/desktop/dist/preload.cjs` and MUST NOT import any Node built-in modules (`require("electron")` only). This invariant is verified automatically in CI and by `package-mac-app.mjs` prior to packaging.
- Every Main-process IPC handler verifies `event.senderFrame` belongs to the authorized app window (`mare-gui://app` or configured dev server URL) before forwarding RPC frames, Git queries, filesystem reads, or PTY operations.
- Config opening (`Open init.lua`) honors `process.env.XDG_CONFIG_HOME` before defaulting to `~/.config/mare`.

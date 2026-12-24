# `mare-gui`

> **Unofficial community desktop & web GUI for [`signalridge/mare`](https://github.com/signalridge/mare)**

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Node.js >= 22](https://img.shields.io/badge/node-%3E%3D22.0.0-brightgreen.svg)](https://nodejs.org/)
[![mare 1.2.2 / RPC 3.2](https://img.shields.io/badge/mare-1.2.2%20%7C%20RPC%203.2-d97757.svg)](https://github.com/signalridge/mare)

A standalone **React 19 + Vite 8 + Tailwind CSS v4** web interface and lightweight **Electron** desktop app for [`mare`](https://github.com/signalridge/mare) (`1.2.2`, JSON-RPC `3.2`).

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/preview-dark.png" />
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/preview-light.png" />
    <img alt="mare-gui workspace preview" src="docs/assets/preview-light.png" width="100%" />
  </picture>
</p>

## Key Features

- **Electron Desktop App & Standalone `Mare.app` Packaging** — Native macOS `hiddenInset` titlebar, application menu, sandboxed preload (`contextIsolation: true`, `sandbox: true`), privileged `mare-gui://app` asset loading, and one-command self-contained `Mare.app` packaging (`npm run package:mac`).
- **Loopback Same-Origin Web Gateway** — Run entirely in the browser via a local `127.0.0.1` HTTP + WebSocket gateway that auto-spawns `mare --web-listen 127.0.0.1:0` and injects Bearer tokens strictly server-side.
- **Read-Only Git Unified & Split Changes** — Dedicated right-hand Workspace Changes panel backed by fixed-argv `git` (`@mare-gui/changes`) with staged/unstaged/untracked grouping, Unified and Split views, inline word-level diffs, and binary/large-file truncation — kept cleanly separate from in-thread tool diff cards.
- **Zero-Native-Addon POSIX PTY Terminal** — Integrated `xterm.js` workspace terminal powered by a pure Node + POSIX PTY bridge (`@mare-gui/host`, zero `node-pty` / C++ native addons) with automatic shell fallback (`/bin/zsh` -> `/bin/bash` -> `/bin/sh`).
- **Subagents Monitor & Control** — Inspect live subagent runs, transcripts, and lifecycle actions via `subagent.*` RPC methods.
- **Docked Approvals & Interactive Questions** — Structured inline cards for `approval.request` and `ui.questions` / `ui.select` / `ui.confirm` / `ui.input` / `ui.editor` reverse RPC requests.
- **Full Slash Command Lifecycle & Floating `Side chat` (`/btw`)** — Dispatches Mare slash commands directly from the composer (`/btw`, `/side`, `/help`, `/clear`, `/new`, `/compact`, `/name`, `/zot` -> `/skill:zot` shorthand) with `ui.notify` toasts, `ui.overlay` dialogs, and automatic session switching. Ephemeral `/btw` & `/side` questions open in a **draggable & resizable floating multi-turn `Side chat` window** (with `Follow up…`, Clear, Expand/Restore, and isolated main-thread routing that keeps prompt caching intact). Sent user messages render **inline slash command pills with hover description cards** (cleanly unwrapping expanded `<skill>` XML).
- **Rich Markdown, Math & Code Rendering** — Virtualized conversation thread (`@tanstack/react-virtual`), GFM Markdown, KaTeX math (`remark-math` + `rehype-katex`), `highlight.js` syntax highlighting, and a CJK IME-safe TipTap composer with attachments, `@mentions`, queue/steer controls, and `agent.cancel({ clear_queue: false })`.
- **Settings, API Keys & Config Access** — Configure provider API keys, runtime UI/Prose/Code font overrides, theme (Light / Dark / System), transcript detail level (`Normal` / `Thinking` / `Verbose`), and open `init.lua` directly from Settings (`XDG_CONFIG_HOME` aware).
- **Auto-Generated Session Titles** — Ships a bundled, non-destructive Mare Lua plugin (`mare-gui-auto-title.lua`) that automatically names new sessions after the first completed reply with zero upstream `mare` changes. Installed safely into Mare's `user_plugins_dir` using a managed sentinel header (never overwrites user-customized files or `init.lua`), bundled inside `Mare.app`, configurable live in **Settings -> Workspace** (toggle + optional dedicated title model), and opt-out via `MARE_GUI_BUNDLED_PLUGINS=0`.
- **Bundled SIL OFL Variable Typography + Zero-Rebuild Custom Fonts** — Ships with SIL OFL 1.1 **Inter Variable** and **Newsreader Variable** (supporting dark-mode optical weight adjustment), plus live active resolved font display in **Settings -> Appearance**, runtime **UI / Prose / Code font** overrides, hot-reloadable `~/.config/mare/gui/custom.css` + `fonts/` drop-in folder for prebuilt `Mare.app` & web builds, and a gitignored build-time `local-fonts.css` hook (see [docs/CUSTOM_FONTS.md](docs/CUSTOM_FONTS.md)).

## Screenshots

### Light Theme — 3-Pane Workspace & Unified Git Diff

Multi-workspace sidebar, rich Markdown and tool-call conversation thread with inline code and composer, and syntax-highlighted Unified Git Diff in the right-hand Workspace Changes panel.

![Light theme 3-pane workspace with Unified Git Diff](docs/assets/preview-light.png)

### Dark Theme — Session Overview & Tool Timeline

Warm neutral dark canvas with optical variable-font weight adjustment, expanded tool-call accordion (`Read` / `Edit`), and the right-pane **Overview** card showing Context breakdown, single-line `Window` usage, session stats, and touched files.

![Dark theme with expanded tool accordion and Session Overview](docs/assets/preview-dark.png)

### Interactive Approvals, Structured Questions & Split Diff

Docked tool approval card (`Deny` / `Allow for session` / `Allow once`), inline multi-choice question prompt, queued steer input, and expanded side-by-side Split Git Diff.

![Interactive approval card, question prompt, and side-by-side Split Diff](docs/assets/preview-split-diff.png)

## Prerequisites

- **Node.js** `>= 22.0.0` (npm workspaces)
- **[`mare`](https://github.com/signalridge/mare) `1.2.2+`** (RPC `3.2`) installed in `PATH` or `~/.local/bin/mare` (override with `MARE_BIN`). *Not required for `npm run dev:fixtures` or unit tests.*

## Quick Start

### Download (macOS)

Prebuilt macOS (Apple Silicon `arm64`) `.dmg` and `.zip` bundles are published on [GitHub Releases](https://github.com/Theigrams/mare-gui/releases) alongside `SHA256SUMS.txt`.

> **Ad-hoc signing note**: Release builds are ad-hoc signed (not notarized with an Apple Developer ID). If macOS Gatekeeper warns on first launch after dragging `Mare.app` into `/Applications`, clear the quarantine attribute once:
>
> ```bash
> xattr -cr /Applications/Mare.app
> ```
>
> **Custom fonts (zero rebuild)**: `Mare.app` ships with SIL OFL **Inter Variable** + **Newsreader Variable** by default. Want to switch to system fonts or drop in your own `.woff2`/`.ttf`/`.otf` variable fonts without recompiling? See the step-by-step **[Bundled & Custom Fonts Guide](docs/CUSTOM_FONTS.md)** (supports instant **Settings -> Appearance** font overrides and `~/.config/mare/gui/custom.css` + `fonts/` hot reload).

### Run from Source

```bash
npm install
```

### Run Modes & Scripts

| Command | Description |
| --- | --- |
| `npm run dev:fixtures` | Launch the Vite dev server (`http://127.0.0.1:5173`) backed by rich in-memory fixtures (no `mare` binary required). |
| `npm run dev:web` | Run the loopback Web Gateway (`127.0.0.1:3090`, auto-spawning `mare`) alongside Vite HMR (`http://127.0.0.1:5173`) with `/rpc`, `/api`, and `/user-assets` proxied. |
| `npm run start:web` | Serve the built web client (`packages/web/dist`), `/rpc` WS proxy, and `/api/*` endpoints from the loopback gateway (`http://127.0.0.1:3090`). Run `npm run build` first. |
| `npm run dev:desktop` | Launch Electron against the live Vite dev server with Main-process `mare` hosting and narrow sandboxed IPC. |
| `npm run start:desktop` | Launch Electron serving built assets over the privileged `mare-gui://app` protocol. Run `npm run build` first. |
| `npm run package:mac` | Build all workspaces and package a self-contained macOS `apps/desktop/dist/Mare.app` (supports `--out <path>`, `--install [path]`, `--no-sign`, and `-- --zip --dmg` to generate release `.zip`, `.dmg`, and `SHA256SUMS.txt` in `apps/desktop/dist/release/`). |

### Build, Typecheck & Test

```bash
npm run typecheck   # TypeScript project-references check across all 6 workspaces
npm run build       # Build contracts, protocol, changes, host, web (client + gateway), and desktop (main + preload)
npm test            # Run Vitest suite (auto-skips real-mare E2E when mare/provider-faux prerequisites are absent)
npm run test:unit   # Run all unit, protocol, changes, host, and web tests (excluding tests/e2e)
npm run test:e2e    # Run real-mare + provider-faux Web Gateway E2E test (set MARE_REQUIRE_E2E=1 to fail if prerequisites are missing)
```

## Architecture Overview (6 Workspaces)

```text
mare-gui/
├── packages/
│   ├── contracts/      # @mare-gui/contracts — Frozen TypeScript interfaces (RPC 3.2, sessions, conversation, composer, interactions, changes, config, desktop bridge)
│   ├── protocol/       # @mare-gui/protocol  — JSON-RPC 2.0 / RPC 3.2 client, WS & Electron IPC transports, 3-mode stream recovery, UTF-8 byte-offset delta accumulator
│   ├── changes/        # @mare-gui/changes   — Read-only Git ChangesSource (fixed-argv git, symlink/path guard, binary & size caps, unified/split diff parser)
│   ├── host/           # @mare-gui/host      — Shared Node host layer (mare process manager, bundled Lua plugins, runtime user-styles server, zero-native-addon POSIX PTY, workspace FS, terminal runner, RPC workspace authorizer)
│   └── web/            # @mare-gui/web
│       ├── src/
│       │   ├── app/          # Root wiring, context, theme & DesktopBridge resolution
│       │   ├── store/        # External observable live store (useSyncExternalStore)
│       │   ├── styles/       # Light & Dark design tokens, SIL OFL variable fonts, Tailwind v4 @theme, optional local-fonts hook
│       │   ├── primitives/   # Base UI + Lucide accessible UI primitives
│       │   ├── layout/       # 3-pane resizable Code View shell & macOS hiddenInset titlebar
│       │   ├── sidebar/      # Multi-workspace SessionRail (search, trust, fork/archive/delete)
│       │   ├── conversation/ # Virtualized thread view, Markdown/KaTeX/highlight.js, inline slash command pills, Thinking/Tool/Subagent timeline, InlineDiffCard
│       │   ├── composer/     # TipTap editor (CJK IME-safe), slash command dispatch, attachments, @mentions, Queued/Steer bar, model/effort/permission selectors
│       │   ├── interactions/ # Docked ApprovalCard & QuestionCard, floating draggable/resizable Side chat (/btw) window & UiOverlayDialog
│       │   ├── diff-panel/   # Right-hand Workspace Changes file list + Unified/Split diff viewer
│       │   ├── preview/      # Integrated POSIX PTY TerminalView & Markdown/file preview pane
│       │   ├── settings/     # Preferences, API key management & Open init.lua
│       │   └── fixtures/     # In-memory mock implementation of all contracts for dev:fixtures
│       └── server/           # Loopback-only same-origin HTTP + /rpc WS gateway & /api/* routes (consuming @mare-gui/host)
├── apps/
│   └── desktop/        # @mare-gui/desktop   — Electron Main process (consuming @mare-gui/host), sandboxed preload, macOS menu & Mare.app packager scripts
├── tests/
│   ├── fixtures/wire/  # Captured mare RPC schema & sanitized provider-faux WS transcript
│   └── e2e/            # Isolated real-mare + provider-faux Web Gateway E2E test
└── docs/               # Architecture, Design System, Custom Fonts & Contributing guides
```

## Platform Support Matrix

| Platform | Electron Desktop | Standalone App Packager | Web Gateway | POSIX PTY Terminal |
| --- | --- | --- | --- | --- |
| **macOS** (Apple Silicon & Intel) | Full support | Full support (`Mare.app`) | Full support | Full support |
| **Linux** (x64 / arm64) | Supported (`dev:desktop` / `start:desktop`) | Unsupported (macOS-only script) | Full support | Full support (`/bin/zsh`, `/bin/bash`, `/bin/sh`) |
| **Windows** | Experimental | Unsupported | Experimental (`dev:fixtures` works) | Unsupported (POSIX PTY only) |

## Documentation

- [Architecture & Security Model](docs/ARCHITECTURE.md)
- [Design System & Tokens](docs/DESIGN_SYSTEM.md)
- [Bundled & Custom Local Fonts](docs/CUSTOM_FONTS.md)
- [Contributing Guide](docs/CONTRIBUTING.md)
- [Repository Invariants (`AGENTS.md`)](AGENTS.md)
- [Third-Party Notices](THIRD_PARTY_NOTICES.md)

## License

Licensed under the [MIT License](LICENSE). Bundled Inter and Newsreader variable fonts are licensed under the SIL Open Font License 1.1 (see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)).

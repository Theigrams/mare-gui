# `mare-gui`

A standalone **React + Vite + Tailwind CSS v4** web frontend and lightweight **Electron** desktop shell for [`mare 1.0.0`](https://github.com/mare-ai/mare) (RPC protocol 3.0), designed with a clean-room Light & Dark CDS Code View interface.

## Prerequisites

- **Node.js** `>= 22.0.0` (npm workspaces)
- **`mare 1.0.0`** installed in `PATH` or `~/.local/bin/mare` (override with `MARE_BIN`)

## Quick Start

```bash
npm install
```

### Run Modes

| Command | Description |
| --- | --- |
| `npm run dev:fixtures` | Launch the Vite dev server (`http://127.0.0.1:5173`) backed by rich in-memory fixtures (no `mare` process required). |
| `npm run dev:web` | Run the loopback same-origin Web gateway (`127.0.0.1:3090`, auto-spawning `mare --web-listen 127.0.0.1:0`) alongside Vite HMR (`http://127.0.0.1:5173`) with `/rpc` and `/api` proxied. |
| `npm run start:web` | Serve the production web bundle (`packages/web/dist`) + `/rpc` proxy + `/api/changes` from the loopback gateway (`http://127.0.0.1:3090`). Run `npm run build` first. |
| `npm run dev:desktop` | Launch Electron against the live Vite dev server with Main-process `mare` hosting and narrow IPC. |
| `npm run start:desktop` | Launch Electron serving built assets over the privileged `mare-gui://app` protocol. Run `npm run build` first. |

### Build, Typecheck & Test

```bash
npm run typecheck   # TypeScript project-references check across all workspaces
npm run build       # Build contracts, protocol, changes, web (client + gateway), and desktop (main + preload)
npm test            # Run all unit, protocol replay, Git changes, gateway, and real mare E2E tests (Vitest)
```

## Architecture Overview

```text
mare-gui/
├── packages/
│   ├── contracts/      # Frozen TypeScript interfaces (RPC, sessions, conversation, composer, interactions, changes, desktop bridge)
│   ├── protocol/       # mare 1.0.0 JSON-RPC 2.0 / RPC 3.0 client, WS & Electron IPC transports, 3-mode stream recovery, UTF-8 byte-offset delta accumulator
│   ├── changes/        # Read-only Git ChangesSource (fixed-argv git, workspace/symlink path guard, binary & size truncation, unified/split diff parser)
│   └── web/
│       ├── src/
│       │   ├── app/          # Root wiring, context, theme & DesktopBridge resolution
│       │   ├── store/        # External observable live store (useSyncExternalStore)
│       │   ├── styles/       # Light & Dark CDS tokens, local variable fonts, Tailwind v4 @theme
│       │   ├── primitives/   # Base UI + Lucide accessible UI primitives
│       │   ├── layout/       # 3-pane resizable Code View shell & macOS hiddenInset titlebar
│       │   ├── sidebar/      # Multi-workspace SessionRail (search, trust, fork/archive/delete)
│       │   ├── conversation/ # Virtualized thread view, Markdown/KaTeX/highlight.js, Thinking/Tool timeline, InlineDiffCard
│       │   ├── composer/     # TipTap editor (CJK IME-safe), attachments, @mentions, Queued/Steer bar, model/effort/permission selectors
│       │   ├── interactions/ # Docked ApprovalCard & QuestionCard (approval.request, ui.questions/select/confirm/input/editor)
│       │   ├── diff-panel/   # Right-hand Workspace Changes file list + Unified/Split diff viewer
│       │   └── fixtures/     # In-memory mock implementation of all contracts for dev:fixtures
│       └── server/           # Loopback-only same-origin HTTP + /rpc WS gateway & /api/changes API
├── apps/
│   └── desktop/        # Electron main process (mare --web-listen 127.0.0.1:0 manager, Main-owned WS + Bearer token, senderFrame-validated IPC, macOS menu) & preload
└── tests/
    ├── fixtures/wire/  # Captured mare 1.0.0 RPC schema & sanitized provider-faux WS transcript
    └── e2e/            # Isolated real mare 1.0.0 + provider-faux Web Gateway E2E tests
```

## Security & Protocol Highlights

- **Token isolation**: In Electron mode, the Main process owns the `mare` WebSocket and Bearer token; tokens never enter the renderer. In Web mode, the local loopback gateway validates `Host`, `Origin`, and `Sec-Fetch-Site` before injecting `Authorization: Bearer` server-side.
- **Resilient streaming**: Per-`(session_id, session_epoch)` recovery supports `live`, `replay`, and `baseline` (`baseline.read` paging with live event buffering), exact UTF-8 byte-offset delta splicing, and `agent.cancel({ clear_queue: false })` so stopping a turn preserves queued follow-ups.
- **Explicit separation of diff sources**: In-thread `InlineDiffCard` renders completed tool diff details, while the right-hand **Workspace Changes** panel queries the read-only Git `ChangesSource` scoped strictly to authorized workspace roots.

# AGENTS.md — `mare-gui` Repository Guidelines

`mare-gui` is an unofficial open-source **React 19 + Vite 8 + Tailwind CSS v4 + Electron** desktop and loopback Web Gateway frontend for [`signalridge/mare`](https://github.com/signalridge/mare) (`1.2.2`, JSON-RPC `3.2`).

## 1. Workspace Layout (6 Workspaces)

- `packages/contracts` (`@mare-gui/contracts`): Frozen TypeScript contracts shared across UI, protocol, host, web gateway, and desktop preload.
- `packages/protocol` (`@mare-gui/protocol`): JSON-RPC 2.0 / RPC 3.2 client, WS & Electron IPC transports, 3-mode stream recovery (`live`, `replay`, `baseline`), and UTF-8 byte-offset delta splicing.
- `packages/changes` (`@mare-gui/changes`): Read-only Git `ChangesSource` (fixed-argv `git`, canonical path/symlink guard, binary & size truncation, Unified/Split diff parser).
- `packages/host` (`@mare-gui/host`): Shared Node host layer consumed by both `apps/desktop` and `packages/web/server` (`mare-host.ts`, `terminal-pty.ts`, `workspace-fs.ts`, `terminal-runner.ts`, `rpc-workspace-auth.ts`).
- `packages/web` (`@mare-gui/web`): React UI (`src/`) and loopback HTTP/WS gateway (`server/`).
- `apps/desktop` (`@mare-gui/desktop`): Electron Main process, sandboxed preload, macOS app menu, and `.app` launch/packaging scripts (`scripts/`).

## 2. Hard Technical & Security Invariants

1. **Electron Sandboxed Preload**:
   - `apps/desktop/src/preload.ts` MUST NEVER import any Node built-in modules (`node:os`, `node:fs`, `node:path`, etc.).
   - After every desktop build, verify `grep -n "require(" apps/desktop/dist/preload.cjs` ONLY prints `require("electron")`.
2. **Zero Native C++ Addons**:
   - Do not add native C++ dependencies (such as `node-pty` or `better-sqlite3`).
   - Keep the pure-Node + POSIX PTY terminal implementation in `@mare-gui/host` (`packages/host/src/terminal-pty.ts`) and keep shell fallbacks cross-platform (`/bin/zsh` -> `/bin/bash` -> `/bin/sh`).
3. **Single Shared Host Layer (`@mare-gui/host`)**:
   - Do not re-duplicate host utilities (`mare-host`, `terminal-pty`, `workspace-fs`, `terminal-runner`, `rpc-workspace-auth`) between `apps/desktop/src/` and `packages/web/server/`. Put shared Node host logic in `packages/host/src/` and import it from both runtimes.
4. **Token Isolation & Loopback Security**:
   - Never pass `mare` Bearer tokens into the browser or Electron renderer. Electron Main owns the upstream WebSocket and token; the Web Gateway injects `Authorization: Bearer` server-side after validating `Host`, `Origin`, and `Sec-Fetch-Site`.
   - Every Electron IPC handler must validate `event.senderFrame` and authorize workspace roots via correlated RPC discovery (`CorrelatedWorkspaceAuthorizer`).
   - Honor `process.env.XDG_CONFIG_HOME` before falling back to `~/.config/mare`.
5. **Design System & Typography Discipline**:
   - Follow [docs/DESIGN_SYSTEM.md](docs/DESIGN_SYSTEM.md): warm paper/terracotta palette, `compact` density tokens (`--cds-*` and `--mare-*`), regular `400` weight on menus/filenames, and `Transcript view` (`Normal` / `Thinking` / `Verbose`).
   - Ship only open-source SIL OFL variable fonts (`@fontsource-variable/inter` + `@fontsource-variable/newsreader`). Never commit proprietary or user-local font files — optional overrides live strictly in gitignored `packages/web/src/styles/local-fonts.css` and `packages/web/src/assets/custom-fonts/` (see [docs/CUSTOM_FONTS.md](docs/CUSTOM_FONTS.md)).

## 3. Verification Commands

Run before every commit or pull request:

```bash
npm run typecheck
npm run build
node --check apps/desktop/scripts/*.mjs
grep -n 'require(' apps/desktop/dist/preload.cjs   # MUST ONLY show require("electron")
npm test
git diff --check
```

When testing against a local `mare` installation with `provider-faux.lua`:

```bash
MARE_REQUIRE_E2E=1 npm run test:e2e
```

## 4. Living Documentation

- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) — Workspace boundaries, RPC 3.2 streaming/recovery, security model, and shared `@mare-gui/host` layer.
- [docs/DESIGN_SYSTEM.md](docs/DESIGN_SYSTEM.md) — Color palette, compact density tokens, component classes, and variable typography.
- [docs/CUSTOM_FONTS.md](docs/CUSTOM_FONTS.md) — Bundled SIL OFL fonts and gitignored local custom font overrides.
- [docs/CONTRIBUTING.md](docs/CONTRIBUTING.md) — Setup, workspace scripts, atomic commits, and pre-PR checklist.

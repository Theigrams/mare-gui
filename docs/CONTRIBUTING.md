# Contributing to `mare-gui`

Thank you for your interest in contributing to `mare-gui`! This guide covers local development setup, workspace commands, testing expectations, and our pull request checklist.

## 1. Prerequisites

- **Node.js `>= 22.0.0`** (with npm `>= 10`)
- **Git** (used both for version control and by `@mare-gui/changes` unit tests)
- **Optional — [`mare`](https://github.com/signalridge/mare) `1.2.2+`** (RPC `3.2`) in `PATH` or `~/.local/bin/mare` (or set `MARE_BIN=/path/to/mare`) if you want to run live sessions or the real-`mare` E2E test.
- **Optional — macOS** if you are modifying or testing `Mare.app` packaging (`apps/desktop/scripts/`).

## 2. Local Setup & Workspace Scripts

Install dependencies from the repository root:

```bash
npm install
```

### Common Scripts

| Script | Purpose |
| --- | --- |
| `npm run dev:fixtures` | Fastest UI iteration loop (`http://127.0.0.1:5173`) using rich in-memory fixtures — requires no `mare` binary. |
| `npm run dev:web` | Runs the loopback Web Gateway (`127.0.0.1:3090`) + Vite HMR (`http://127.0.0.1:5173`) against a live `mare` child process. |
| `npm run start:web` | Serves production `packages/web/dist` and `/rpc` + `/api/*` from the compiled Web Gateway (run `npm run build` first). |
| `npm run dev:desktop` | Launches Electron against the Vite dev server with Main-process `mare` hosting and sandboxed IPC. |
| `npm run start:desktop` | Launches Electron against built assets over `mare-gui://app` (run `npm run build` first). |
| `npm run package:mac` | Builds all workspaces and produces a standalone macOS `apps/desktop/dist/Mare.app` (pass `-- --out <path>`, `-- --install [path]`, or `-- --no-sign`). |
| `npm run typecheck` | Runs `tsc -b` across all 6 workspaces (`contracts`, `protocol`, `changes`, `host`, `web`, `desktop`). |
| `npm run build` | Builds all 6 workspaces in dependency order. |
| `npm test` | Runs the full Vitest suite. Automatically skips real-`mare` E2E when `mare` or `provider-faux.lua` prerequisites are absent. |
| `npm run test:unit` | Runs all unit and integration tests under `packages/` and `apps/` (excludes `tests/e2e/`). |
| `npm run test:e2e` | Runs `tests/e2e/web-gateway.e2e.test.ts` against a real isolated `mare` process with `provider-faux.lua`. |

### Running Real-`mare` E2E Tests

The E2E suite in `tests/e2e/web-gateway.e2e.test.ts` uses completely isolated temporary `HOME` / `XDG_*` directories and temporary Git repos (never touching your `~/.config/mare`). To enforce running it locally:

```bash
npm run build
MARE_FAUX_PLUGIN_PATH=/path/to/mare/crates/mare-plugin/preset/plugins/provider-faux.lua \
MARE_REQUIRE_E2E=1 \
npm run test:e2e
```

If `mare` is checked out as a sibling directory (`../mare`), `MARE_FAUX_PLUGIN_PATH` is discovered automatically.

## 3. Codebase Conventions & Key Invariants

- **Keep workspace boundaries clean**: Follow the dependency hierarchy in [docs/ARCHITECTURE.md](ARCHITECTURE.md). Shared Node host code belongs in `packages/host` (`@mare-gui/host`), never copy-pasted between `apps/desktop/src` and `packages/web/server`.
- **Sandboxed Electron preload**: `apps/desktop/src/preload.ts` must never import Node built-in modules. After building, `grep -n "require(" apps/desktop/dist/preload.cjs` must contain only `require("electron")`.
- **Zero native C++ addons**: Do not introduce native modules (`node-pty`, etc.). Keep the POSIX PTY bridge pure Node + OS utilities.
- **Design system consistency**: Reuse semantic tokens and shared classes from [docs/DESIGN_SYSTEM.md](DESIGN_SYSTEM.md) rather than hardcoding hex colors or ad-hoc popover styles.
- **No proprietary assets or local paths**: Never commit personal filesystem paths, API keys, or commercial font binaries (see [docs/CUSTOM_FONTS.md](CUSTOM_FONTS.md)).

## 4. Atomic Commit Expectations

Please structure pull requests as clean, logical, **atomic commits** using [Conventional Commits](https://www.conventionalcommits.org/) prefixes (e.g., `feat(web): ...`, `fix(protocol): ...`, `refactor(host): ...`, `ci(e2e): ...`, `docs: ...`):

- Each commit should focus on one coherent change and leave the tree building and passing tests.
- Keep refactors separate from behavioral changes or formatting-only edits so diffs remain easy to review.

## 5. Pre-PR Verification Checklist

Run all checks locally before opening or updating a pull request (these mirror `.github/workflows/ci.yml`):

```bash
npm run typecheck
npm run build
node --check apps/desktop/scripts/*.mjs
grep -n 'require(' apps/desktop/dist/preload.cjs   # MUST ONLY output require("electron")
npm test
git diff --check
```

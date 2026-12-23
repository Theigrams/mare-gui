# AGENTS.md — `mare-gui` Repository Guidelines

This repository is the standalone React 19 + Vite 8 + Tailwind CSS v4 + Electron desktop & Web Gateway frontend for local `mare 1.0.0` (`/Users/theigrams/.local/bin/mare`, source at `../mare`).

## 1. Multi-Agent Workflow (Read `docs/AGENT_WORKFLOW.md` for full playbook)

- **Keep the main coordinator lean**: Do not edit large code slices directly in the main conversation. Delegate implementation to persistent, domain-specialized **Gemini 4 Neon (High)** Swarm workers with **strictly disjoint file ownership**, and keep them parked in `waiting` (never `kill` as a pause) so subsequent follow-ups reuse their warm context:
  - `composer`: `packages/web/src/composer/*`
  - `cds-shell`: `packages/web/src/layout/*`, `packages/web/src/sidebar/*`, `packages/web/src/command-palette/*`
  - `conversation`: `packages/web/src/conversation/*`, `packages/web/src/preview/FilesPreviewView.tsx`, `packages/web/src/preview/markdownFilePreview.*`
  - `protocol`: `packages/contracts/*`, `packages/protocol/*`, `packages/web/src/store/*`, `packages/web/src/settings/*`, `packages/web/src/app/App*.tsx`
  - `desktop`: `apps/desktop/*`, `packages/web/server/*`, `packages/web/public/*`, `packages/web/index.html`, `packages/web/src/preview/TerminalView.tsx`, `packages/web/src/app/desktopBridge.ts`
  - `changes`: `packages/changes/*`, `packages/web/src/diff-panel/*`
  - `verifier`: read-only build, test, preload audit, and Chrome visual verification
- **External Dual Codex QA** (reuse existing Codex threads via `send_message` / `--resume`):
  - **GPT-6.1 Terra** (`gpt-6.1-terra`): live macOS GUI & **visual screenshot comparison** against `Claude 3P.app` (`local.theigrams.claude-3p`).
  - **GPT-6.2 Sol** (`gpt-6.2-sol`, `--read-only`): deep codebase & diff re-audit.
- **Live UX & Visual Review Delivery (`docs/TESTING_PLAYBOOK.md`)**: Every live `Mare.app` inspection (P01–P10 probes) MUST produce a user-facing Markdown Artifact report (`<ArtifactDir>/mare_gui_ux_review_r<N>.md`) with real UI screenshots copied into the conversation artifact directory, visually verified via `read_file`, and embedded inline / in carousels (priority table → `B-*` bugs → `V-*` visual → `U-*` UI → `F-*` workflow → verified highlights → teardown). Do NOT dump text-only UI reviews in chat.
- **Triage Gate (`Frequency × Severity > 60`)**:
  - Score issues and exposed engine settings on Frequency (`1–10`) × Severity/Importance (`1–10`) for single-user macOS Electron desktop usage.
  - Fix/include ONLY items strictly **> 60** (`>= 61`); archive **≤ 60** items into `docs/KNOWN_ISSUES_BACKLOG.md` without fixing.

## 2. Hard Technical & Design Invariants

- **Electron Sandboxed Preload**: `apps/desktop/src/preload.ts` MUST NEVER import any Node built-in modules (`node:os`, `node:fs`, `node:path`, etc.). After every desktop build, verify `grep -n "require(" apps/desktop/dist/preload.cjs` ONLY prints `require("electron")`.
- **PTY Lockstep & Zero Native Addons**: Keep `apps/desktop/src/terminal-pty.ts` and `packages/web/server/terminal-pty.ts` byte-identical (`diff -u` empty). Do not add native C++ addons like `node-pty`.
- **Claude 3P (`2.42304.2`) Parity**: Follow `docs/STYLE_AUDIT_AND_DESIGN_SPEC.md` and `docs/DESIGN_SYSTEM.md`. Keep regular `400` weight on menus/filenames, warm paper/terracotta CDS palette, and `Transcript view` (`Normal` / `Thinking` / `Verbose`). Do NOT reintroduce `Comfortable` density toggling.
- **Verification Before Every Commit**:
  1. `npm run typecheck && npm run build && npm test && git diff --check` (0 errors across all 5 workspaces).
  2. Verify `apps/desktop/dist/preload.cjs` when desktop code changes.
  3. Visually inspect UI changes in headless Chrome (`deviceScaleFactor: 2`, 0 console/page/HTTP errors) and keep all scratch scripts/screenshots outside this git repo.

## 3. Key Reference Docs

- Workflow Playbook: `docs/AGENT_WORKFLOW.md`
- Testing & Bug-Hunting Playbook: `docs/TESTING_PLAYBOOK.md`
- Backlog (Score ≤ 60, record only): `docs/KNOWN_ISSUES_BACKLOG.md`
- Style Spec & Design System: `docs/STYLE_AUDIT_AND_DESIGN_SPEC.md`, `docs/DESIGN_SYSTEM.md`
- Daily Worklogs: `docs/WORKLOG_*.md`

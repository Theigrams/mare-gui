# Design System

Single source of truth for visual styling, design tokens, shared component classes, and variable typography across `packages/web`.

## 1. Visual Philosophy

`mare-gui` uses a restrained, warm monochrome-first interface built around a **warm paper & terracotta** palette in Light mode and a low-glare charcoal surface scale in Dark mode. Surfaces, borders, and controls prioritize legibility for dense code, diffs, terminal output, and bilingual CJK/Latin technical prose.

## 2. Core Palette & Tokens (`packages/web/src/styles/cds-tokens.css`)

| Role | Light | Dark | CSS Token |
| :--- | :--- | :--- | :--- |
| Main canvas | `#fcfcfb` | `#151515` | `--cds-surface-1` |
| Left rail | `#fafaf9` (`color-mix`) | `#101010` (`color-mix`) | `--cds-rail-bg` |
| Elevated card / Popover | `#ffffff` | `#20201f` | `--cds-surface-3` / `--cds-surface-popover` |
| Primary ink | `#0b0b0b` | `#f0efec` | `--cds-text-primary` |
| Secondary ink | `#52514e` | `#c3c2b7` | `--cds-text-secondary` |
| Muted ink | `#898781` | `#898781` | `--cds-text-muted` |
| Hairline border | `rgba(11,11,11,0.10)` | `rgba(255,255,255,0.10)` | `--cds-border` |
| Unified selection check | `#2a78d6` | `#7cb7ff` | `--cds-check-blue` |
| Brand clay / terracotta | `#d97757` / `#c6613f` | `#d97757` / `#c6613f` | `--cds-clay` / `--cds-clay-emphasized` |

### Compact Density & Layout Tokens

`mare-gui` standardizes on **`compact`** density:

- Control height: `--cds-h-control: 24px`
- Sidebar row height: `--df-row-h: 28px`
- Radii: `--cds-radius: 6px`, `--cds-radius-composer: 12px`
- Type scale: `13px` UI body, `14px` markdown prose, `12px` code/mono
- macOS Electron titlebar safe inset: `--df-traffic-light-spacer: 80px`
- Top scroll fade height: `--mare-top-fade-height`

## 3. Shared Component Classes (`cds-design-system.css`, `cds-tokens.css`, `diff.css`, `interactions.css`)

### `--cds-*` / `.cds-*` Chrome Primitives
- **`.cds-popover`**: Unified `10px`-radius floating menu/popover shell (`padding: 4px`, Light outer / Dark inner hairline ring + ambient shadow, swift enter/exit transition).
- **`.cds-popover-header`**: Quiet `11.5px` muted section header (`padding: 4px 10px`, regular `400` weight).
- **`.cds-popover-item`**: `7px`-radius selectable menu row (`padding: 6px 10px`) with subtle ghost hover and `[data-selected="true"]` fill. Active checkmarks always use `var(--cds-check-blue)`.
- **`.cds-chin-trigger`**: `24px`-high quiet inline trigger beneath the composer (`6px` radius, `12.5px` secondary ink, soft `--cds-alpha-2` open/hover pill).
- **`.cds-btn-compact`**: `24px`-high crisp outlined action pill (`6px` radius, `1px` border, `11.5px` medium ink — e.g. *Compact context*).
- **`.cds-floating-pane`**: `12px`-radius floating workspace pane surface with hairline border and subtle depth shadow.

### `--mare-*` / `.mare-*` Domain Classes
- **`.mare-inline-code`**: Single source of truth for inline code pills across assistant prose and user messages (`font-variation-settings: normal`).
- **`.mare-slash-pill` / `.mare-slash-popover`**: Soft-blue inline slash command badge inside sent user message bubbles (Light & Dark accent tint, aligned to body baseline) paired with a portaled hover/focus description card (muted mono `/<cmd>` header + full description + `(source)` tag). Cleanly unwraps Mare's expanded `<skill>` XML payloads so raw skill instructions never clutter the bubble.
- **`.mare-card-outline`**: Consistent hairline card framing for embedded diff, preview, and status cards.
- **`.mare-approval-card`**: Docked approval and question interaction container above the composer.
- **`Side chat` floating window (`SideConversationCard`)**: Elevated draggable & resizable overlay window (`cds-popover` / surface-3 depth) for ephemeral multi-turn `/btw` & `/side` conversations, featuring a compact drag header, streaming answer/reasoning body, `Follow up…` input, Clear, and Expand/Restore controls without displacing the main conversation thread.
- **`.mare-diff-*` / `.mare-word-add` / `.mare-word-del`**: Unified and Split diff table rows, gutter markers, and inline word-level change highlights.
- **`.mare-xterm-host`**: Full-bleed container styling for the integrated `xterm.js` PTY terminal.

## 4. Typography & Dark-Mode Optical Weight Adjustment

Typography is configured in `packages/web/src/styles/fonts.css` and `packages/web/src/styles/index.css`:

- **Bundled Variable Fonts (SIL OFL 1.1)**:
  - **UI Sans (`--cds-font-sans`)**: **Inter Variable** (`@fontsource-variable/inter`) with Latin system fallbacks ordered strictly *before* CJK fallbacks (`PingFang SC`, `Hiragino Sans GB`, `Noto Sans SC`) so Latin text never falls back to a CJK typeface.
  - **Serif / Editorial Voice (`--cds-font-voice`)**: **Newsreader Variable** (`@fontsource-variable/newsreader`) with Georgia/system serif fallbacks.
  - **Monospace (`--cds-font-mono`)**: `var(--cds-code-font, var(--font-ui-mono))` (`SF Mono`, `JetBrains Mono`, `ui-monospace`, `Menlo`, `Consolas`, `monospace`), allowing the Settings dialog's code font preference to override `--cds-code-font` dynamically.
- **Zero Synthetic Faux-Bold**: `font-synthesis-weight: none` is applied on headings and bold tags, and CJK headings reset negative Latin letter-spacing to `normal`.
- **Dark-Mode Optical Weight Compensation**: Light text on dark backgrounds blooms optically. In Dark mode (`:root[data-theme="dark"]` / `:root[data-mode="dark"]`), utility classes adjust the variable `wght` axis subtly (`--cds-font-wght-regular` `360`, `--cds-font-wght-medium` `460`, `--cds-font-wght-semibold` `540`, `--cds-font-wght-bold` `560`). These rules are scoped per utility class rather than globally on `html`/`body` so `font-medium` / `font-semibold` / `font-bold` are never flattened, and `code`, `pre`, `.katex`, and `.mare-xterm-host` explicitly reset `font-variation-settings: normal`.
- **Optional Local Overrides**: Users can override any font token locally without modifying tracked files — see [docs/CUSTOM_FONTS.md](CUSTOM_FONTS.md).

## 5. Restraint & Craft Guidelines

1. **Regular `400` weight on navigation chrome**: Menus, popover headers, and file/session labels stay at `400` weight so hierarchy comes from spacing and ink contrast rather than heavy bolding.
2. **Quiet resting chrome**: Workspace trust controls live inside workspace context menus rather than noisy warning badges on every sidebar row.
3. **Delicate session status indicators**: Expanded workspace session rows use a `9px` `1px`-stroke hollow circle when idle, amber (`#fab219`) when awaiting approval, blue (`#2a78d6`) on unread background completion, and a subtle pulsing dot when running.
4. **Uncluttered session titles**: Workspace-grouped rows use a horizontal right-edge mask fade (`.df-title-fade`) and omit right-side timestamps so CJK and English titles stay legible; timestamps appear in tooltips and Date-grouped mode.
5. **Neutral Bypass permissions chrome**: When `Bypass permissions` mode is selected, both the composer surface and the `PermissionModeSelector` trigger/menu item keep the exact same calm neutral borders and ink tokens as standard modes (preserving `data-bypass-mode` semantics and safe `Shift+Tab` mode cycling without red warning rings).
6. **Reduced motion**: `@media (prefers-reduced-motion: reduce)` disables popover and button transitions cleanly.

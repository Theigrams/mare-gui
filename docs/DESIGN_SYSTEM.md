# mare-gui Design System (Claude 3P Code View Standard)

Single source of truth for visual styling across `packages/web`. All popovers, menus, dialogs, sidebar rows, composer controls, and panels share one restrained monochrome-first visual language derived from Claude 3P Code View.

## 1. Core Tokens (`packages/web/src/styles/cds-tokens.css`)

| Role | Light | Dark | Token |
| :--- | :--- | :--- | :--- |
| Main canvas | `#fcfcfb` | `#151515` | `--cds-surface-1` |
| Left rail | `#fafaf9` (`color-mix`) | `#101010` (`color-mix`) | `--cds-rail-bg` |
| Elevated card / Popover | `#ffffff` | `#20201f` | `--cds-surface-3` / `--cds-surface-popover` |
| Primary ink | `#0b0b0b` | `#f0efec` | `--cds-text-primary` |
| Secondary ink | `#52514e` | `#c3c2b7` | `--cds-text-secondary` |
| Muted ink | `#898781` | `#898781` | `--cds-text-muted` |
| Hairline border | `rgba(11,11,11,0.10)` | `rgba(255,255,255,0.10)` | `--cds-border` |
| Unified selection check | `#2c84db` | `#4c9df0` | `--cds-check-blue` |
| Brand spark / clay | `#d97757` / `#c6613f` | `#d97757` / `#c6613f` | `--cds-clay` / `--cds-clay-emphasized` |

- Default density is **`compact`** (`--cds-h-control: 24px`, `--cds-radius: 6px`, `--cds-radius-composer: 12px`, `--df-row-h: 28px`, `13px` UI body, `14px` prose, `12px` mono).
- macOS Electron titlebar safe inset is **`--df-traffic-light-spacer: 80px`**.

## 2. Shared Component Classes (`packages/web/src/styles/cds-design-system.css`)

- **`.cds-popover`**: Unified `10px` floating menu/popover shell (`padding: 4px`, hairline ring + ambient shadow, `140ms` enter/exit spring ease).
- **`.cds-popover-header`**: Quiet `11.5px` muted section header (`padding: 4px 10px`).
- **`.cds-popover-item`**: `7px`-radius selectable menu row (`padding: 6px 10px`) with subtle ghost hover & `[data-selected="true"]` fill. Always pair active checks with `var(--cds-check-blue)`.
- **`.cds-chin-trigger`**: `24px`-high quiet inline trigger below the composer (`6px` radius, `12.5px` secondary ink, soft `alpha-2` open/hover pill).
- **`.cds-btn-compact`**: `24px`-high crisp outlined action pill (`6px` radius, `1px` border, `11.5px` medium ink, e.g. *Compact context*).

## 3. Restraint Rules

1. **No noisy pills or warning icons on resting chrome**: Workspace trust controls live in workspace context menus, never as orange shields across every sidebar row.
2. **Delicate session status indicators**: Expanded workspace session rows use a `9px` `1px`-stroke hollow circle when idle, amber (`#fab219`) when awaiting approval, blue (`#2a78d6`) on unread background completion, and a muted pulsing dot when running.
3. **Uncluttered titles**: Workspace-grouped session rows omit right-side timestamps so CJK/English titles remain readable; timestamps appear on hover tooltips and in Date-grouped mode.
4. **Consistent active checks**: Every menu, selector, and settings dialog uses `var(--cds-check-blue)` (`#2c84db` Light / `#4c9df0` Dark) for active selection indicators.

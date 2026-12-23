import { useCallback, useEffect, useState } from "react";
import { Popover } from "@base-ui/react/popover";
import { Check } from "lucide-react";
import type { PermissionModeInfo } from "@mare-gui/contracts";

export interface PermissionModeSelectorProps {
  modes: PermissionModeInfo[];
  currentModeName?: string;
  disabled?: boolean;
  onSelect: (modeName: string) => void | Promise<void>;
  onOpenChange?: (open: boolean) => void;
}

/**
 * Returns true when a permission mode grants unrestricted/bypass execution.
 */
export function isBypassPermissionMode(
  mode?: PermissionModeInfo | string | null,
): boolean {
  if (!mode) return false;
  if (typeof mode === "string") {
    const norm = mode.trim().toLowerCase();
    return (
      norm === "full-access" ||
      norm === "full" ||
      norm === "bypass" ||
      norm === "danger-full-access"
    );
  }
  const normName = mode.name.trim().toLowerCase();
  return (
    normName === "full-access" ||
    normName === "full" ||
    normName === "bypass" ||
    normName === "danger-full-access" ||
    mode.like === "full-access"
  );
}

/**
 * Resolve the next safe permission mode for `Shift+Tab` cycling.
 * NEVER silently cycles into Bypass permissions — only cycles across safe modes
 * (and exits Bypass to the first safe mode if currently in Bypass).
 */
export function resolveNextSafePermissionMode(
  modes: PermissionModeInfo[],
  currentModeName?: string,
): PermissionModeInfo | null {
  const safeModes = modes.filter((m) => !isBypassPermissionMode(m));
  if (safeModes.length === 0) return null;

  const active =
    modes.find((m) => m.name === currentModeName) ??
    modes.find((m) => m.current) ??
    modes[0];

  if (active && isBypassPermissionMode(active)) {
    return safeModes[0] ?? null;
  }

  if (safeModes.length < 2) return null;

  const currentSafeIdx = safeModes.findIndex(
    (m) => m.name === active?.name || m.current,
  );
  return safeModes[(currentSafeIdx + 1 + safeModes.length) % safeModes.length] ?? null;
}

function titleCaseWord(raw: string): string {
  const cleaned = raw.replace(/[-_]+/g, " ").trim();
  if (!cleaned) return "";
  return cleaned.charAt(0).toUpperCase() + cleaned.slice(1).toLowerCase();
}

/**
 * Convert raw Mare permission mode metadata into concise user-facing copy
 * without shouting ALL-CAPS tokens (`FULL` / `READ` / `AUTO`).
 */
export function formatPermissionLabel(mode?: PermissionModeInfo): string {
  if (!mode) return "Permissions";
  const normName = mode.name.trim().toLowerCase();
  const normLevel = mode.level.trim().toLowerCase();

  if (
    normName === "read-only" ||
    normName === "readonly" ||
    normName === "read" ||
    mode.like === "read-only"
  ) {
    return "Read only";
  }
  if (
    normName === "full-access" ||
    normName === "full" ||
    normName === "bypass" ||
    normName === "danger-full-access" ||
    mode.like === "full-access"
  ) {
    return "Bypass permissions";
  }
  if (normName === "workspace-write" || normLevel === "workspace-write") {
    if (
      mode.label &&
      mode.label.trim().length > 0 &&
      mode.label !== mode.label.toUpperCase()
    ) {
      return mode.label;
    }
    return "Auto";
  }

  const label = mode.label?.trim();
  if (label) {
    if (label === label.toUpperCase()) {
      return titleCaseWord(label);
    }
    return label;
  }
  return titleCaseWord(mode.name);
}

function formatPermissionDescription(mode: PermissionModeInfo): string {
  const normName = mode.name.trim().toLowerCase();
  const normLevel = mode.level.trim().toLowerCase();

  if (
    normName === "read-only" ||
    normName === "readonly" ||
    normName === "read" ||
    mode.like === "read-only"
  ) {
    return "Read files only, asks before edits";
  }
  if (
    normName === "full-access" ||
    normName === "full" ||
    normName === "bypass" ||
    normName === "danger-full-access" ||
    mode.like === "full-access"
  ) {
    return "Accepts all permissions";
  }
  if (
    normName === "workspace-write" ||
    normLevel === "workspace-write" ||
    normName === "auto" ||
    mode.like === "auto"
  ) {
    return "Write in workspace, asks outside";
  }
  const clean = mode.desc?.trim();
  if (!clean) return "";
  const firstSentence = clean.split(/[.\n]/)[0]?.trim();
  return firstSentence || clean;
}

function isRecommendedMode(mode: PermissionModeInfo): boolean {
  const normName = mode.name.trim().toLowerCase();
  return (
    mode.like === "auto" ||
    normName === "auto" ||
    normName === "workspace-write"
  );
}

function isTypingElement(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  return (
    target.tagName === "INPUT" ||
    target.tagName === "TEXTAREA" ||
    target.tagName === "SELECT" ||
    target.isContentEditable
  );
}

/**
 * `Mode` trigger & popover (`w-[236px]`, `rounded-[10px]`, `sideOffset={6}`,
 * no row icons, blue checkmarks, 1..9 quick shortcuts).
 */
export function PermissionModeSelector({
  modes,
  currentModeName,
  disabled = false,
  onSelect,
  onOpenChange,
}: PermissionModeSelectorProps) {
  const [open, setOpen] = useState(false);

  const handleOpenChange = useCallback(
    (next: boolean) => {
      setOpen(next);
      onOpenChange?.(next);
    },
    [onOpenChange],
  );

  const active =
    modes.find((m) => m.name === currentModeName) ??
    modes.find((m) => m.current) ??
    modes[0];
  const activeLabel = formatPermissionLabel(active);
  const activeIsBypass = isBypassPermissionMode(active);

  const handleChoose = useCallback(
    async (mode: PermissionModeInfo) => {
      handleOpenChange(false);
      if (mode.name !== active?.name) {
        await onSelect(mode.name);
      }
    },
    [active?.name, onSelect, handleOpenChange],
  );

  // Number-key 1..9 instant selection while popover is open
  useEffect(() => {
    if (!open || disabled) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      if (isTypingElement(event.target)) return;
      if (event.key >= "1" && event.key <= "9") {
        const idx = Number(event.key) - 1;
        const targetMode = modes[idx];
        if (!targetMode) return;
        event.preventDefault();
        void handleChoose(targetMode);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, disabled, modes, handleChoose]);

  if (modes.length === 0) return null;

  return (
    <Popover.Root open={open} onOpenChange={handleOpenChange}>
      <Popover.Trigger
        type="button"
        disabled={disabled}
        aria-label={`Permission mode: ${activeLabel}`}
        title={activeLabel}
        data-bypass-mode={activeIsBypass ? "true" : undefined}
        className={`cds-chin-trigger inline-flex min-w-0 max-w-full items-center overflow-hidden rounded-[6px] bg-transparent px-1.5 py-0.5 text-[12.5px] leading-[18px] font-normal outline-none transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--cds-fill-accent)] disabled:pointer-events-none disabled:opacity-45 ${
          activeIsBypass
            ? "text-[var(--cds-text-danger,#d03b3b)] hover:bg-[color-mix(in_srgb,var(--cds-text-danger,#d03b3b)_10%,transparent)] hover:text-[var(--cds-text-danger,#d03b3b)] data-[popup-open]:bg-[color-mix(in_srgb,var(--cds-text-danger,#d03b3b)_10%,transparent)] data-[popup-open]:text-[var(--cds-text-danger,#d03b3b)]"
            : "text-[var(--cds-text-secondary)] hover:bg-[var(--cds-alpha-1)] hover:text-[var(--cds-text-primary)] data-[popup-open]:bg-[var(--cds-alpha-1)] data-[popup-open]:text-[var(--cds-text-primary)]"
        }`}
      >
        <span className="min-w-0 max-w-[168px] truncate">{activeLabel}</span>
      </Popover.Trigger>

      <Popover.Portal>
        <Popover.Positioner
          side="top"
          align="start"
          sideOffset={6}
          className="z-50"
        >
          <Popover.Popup
            finalFocus={(closeType) => closeType === "keyboard"}
            className="cds-popover w-[264px] rounded-[12px] p-1.5 text-xs outline-none"
          >
            <div className="select-none px-2.5 pt-1 pb-1 text-[12px] leading-[16px] font-normal text-[var(--cds-text-muted)]">
              Mode
            </div>

            <div className="flex flex-col gap-0.5">
              {modes.map((mode, idx) => {
                const selected = mode.name === active?.name;
                const desc = formatPermissionDescription(mode);
                const recommended = isRecommendedMode(mode);
                const isBypass = isBypassPermissionMode(mode);

                return (
                  <button
                    key={mode.name}
                    type="button"
                    aria-pressed={selected}
                    data-selected={selected ? "true" : undefined}
                    onClick={() => void handleChoose(mode)}
                    className="flex w-full cursor-pointer items-start justify-between gap-2 rounded-[8px] bg-transparent px-2.5 py-1.5 text-left outline-none transition-colors hover:bg-[var(--cds-alpha-1)] focus-visible:bg-[var(--cds-alpha-1)] data-[highlighted]:bg-[var(--cds-alpha-1)]"
                  >
                    <span className="min-w-0 flex-1">
                      <span className="flex items-center gap-1.5">
                        <span
                          className={`truncate text-[13px] leading-[18px] font-normal ${
                            isBypass
                              ? "text-[var(--cds-text-danger,#d03b3b)]"
                              : "text-[var(--cds-text-primary)]"
                          }`}
                        >
                          {formatPermissionLabel(mode)}
                        </span>
                        {recommended && (
                          <span className="shrink-0 rounded-[5px] bg-[var(--cds-alpha-1)] px-1.5 py-0.5 text-[11px] leading-[14px] font-normal text-[var(--cds-text-muted)]">
                            Recommended
                          </span>
                        )}
                      </span>
                      {desc && (
                        <span className="mt-0.5 block truncate text-[12px] leading-[16px] font-normal text-[var(--cds-text-muted)]">
                          {desc}
                        </span>
                      )}
                    </span>

                    <span className="flex shrink-0 items-center gap-1.5 pt-[2px]">
                      {selected && (
                        <Check
                          className="h-3.5 w-3.5 text-[var(--cds-check-blue,#2c84db)]"
                          strokeWidth={2}
                        />
                      )}
                      {idx < 9 && (
                        <span className="min-w-[10px] text-right text-[11.5px] tabular-nums text-[var(--cds-text-muted)]">
                          {idx + 1}
                        </span>
                      )}
                    </span>
                  </button>
                );
              })}
            </div>
          </Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
  );
}

import { useEffect, useMemo, useRef } from "react";
import { CornerDownLeft, SquareSlash } from "lucide-react";
import type { SlashCommandInfo } from "@mare-gui/contracts";

export interface SlashCommandPopoverProps {
  query: string;
  commands: SlashCommandInfo[];
  selectedIndex: number;
  onSelect: (cmd: SlashCommandInfo) => void;
  onHoverIndex: (index: number) => void;
  onDismiss: () => void;
}

export function SlashCommandPopover({
  query,
  commands,
  selectedIndex,
  onSelect,
  onHoverIndex,
  onDismiss,
}: SlashCommandPopoverProps) {
  const itemRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const visibleCommands = useMemo(
    () => commands.filter((cmd) => !cmd.localOnly),
    [commands],
  );

  useEffect(() => {
    itemRefs.current[selectedIndex]?.scrollIntoView?.({ block: "nearest" });
  }, [selectedIndex, visibleCommands.length]);

  return (
    <div
      role="listbox"
      aria-label="Slash commands"
      className="cds-popover absolute right-2 bottom-full left-2 z-40 mb-1.5 max-h-60 overflow-y-auto rounded-[10px] p-1 text-xs"
    >
      <div className="cds-popover-header flex items-center justify-between px-2.5 py-1 text-[11.5px] font-normal text-[var(--cds-text-muted)]">
        <span className="inline-flex items-center gap-1.5">
          <SquareSlash className="h-3 w-3" />
          {query ? `Commands matching "/${query}"` : "Slash commands"}
        </span>
        <button
          type="button"
          onClick={onDismiss}
          className="rounded px-1 text-[10px] hover:bg-[var(--cds-fill-ghost-hover)] hover:text-[var(--cds-text-primary)]"
        >
          Esc
        </button>
      </div>

      {visibleCommands.length === 0 ? (
        <div className="px-2.5 py-2 text-[12px] text-[var(--cds-text-muted)]">
          No matching commands for <code className="font-mono">/{query}</code>
        </div>
      ) : (
        <div className="flex flex-col gap-0.5">
          {visibleCommands.map((cmd, idx) => {
            const active = idx === selectedIndex;
            const cleanName = cmd.name.replace(/^\/+/, "");
            return (
              <button
                key={cmd.name}
                ref={(el) => {
                  itemRefs.current[idx] = el;
                }}
                type="button"
                role="option"
                aria-selected={active}
                onMouseEnter={() => onHoverIndex(idx)}
                onMouseDown={(e) => {
                  e.preventDefault();
                  onSelect(cmd);
                }}
                className={`flex w-full items-center justify-between gap-2 rounded-[7px] px-2.5 py-1.5 text-left transition-colors ${
                  active
                    ? "bg-[var(--cds-fill-ghost-selected)] text-[var(--cds-text-primary)]"
                    : "text-[var(--cds-text-secondary)] hover:bg-[var(--cds-fill-ghost-hover)]"
                }`}
              >
                <span className="min-w-0 flex-1">
                  <span className="flex items-baseline gap-1.5">
                    <span className="shrink-0 font-mono text-[12.5px] font-medium text-[var(--cds-text-primary)]">
                      /{cleanName}
                    </span>
                    {cmd.args && (
                      <span className="min-w-0 truncate font-mono text-[11px] text-[var(--cds-text-muted)]">
                        {cmd.args}
                      </span>
                    )}
                  </span>
                  {cmd.description && (
                    <span className="mt-0.5 line-clamp-1 block text-[11.5px] text-[var(--cds-text-muted)]">
                      {cmd.description}
                    </span>
                  )}
                </span>
                <span className="flex shrink-0 items-center gap-1.5">
                  {cmd.source && (
                    <span className="rounded-[4px] bg-[var(--cds-alpha-1)] px-1.5 py-px font-mono text-[10px] leading-[14px] text-[var(--cds-text-muted)]">
                      {cmd.source}
                    </span>
                  )}
                  {active && (
                    <CornerDownLeft className="h-3 w-3 shrink-0 text-[var(--cds-text-muted)]" />
                  )}
                </span>
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}

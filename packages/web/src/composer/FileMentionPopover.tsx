import { useEffect, useRef } from "react";
import { AtSign, CornerDownLeft, FileCode2, Plus } from "lucide-react";

export interface MentionOption {
  path: string;
  isCustom?: boolean;
}

export interface FileMentionPopoverProps {
  query: string;
  options: MentionOption[];
  selectedIndex: number;
  onSelect: (path: string) => void;
  onHoverIndex: (index: number) => void;
  onDismiss: () => void;
}

export function FileMentionPopover({
  query,
  options,
  selectedIndex,
  onSelect,
  onHoverIndex,
  onDismiss,
}: FileMentionPopoverProps) {
  const itemRefs = useRef<Array<HTMLButtonElement | null>>([]);

  useEffect(() => {
    itemRefs.current[selectedIndex]?.scrollIntoView?.({ block: "nearest" });
  }, [selectedIndex, options.length]);

  return (
    <div
      role="listbox"
      aria-label="Mention file path"
      className="cds-popover absolute right-2 bottom-full left-2 z-40 mb-1.5 max-h-56 overflow-y-auto rounded-[10px] p-1 text-xs"
    >
      <div className="cds-popover-header flex items-center justify-between px-2.5 py-1 text-[11.5px] font-normal text-[var(--cds-text-muted)]">
        <span className="inline-flex items-center gap-1">
          <AtSign className="h-3 w-3" />
          {query ? `Reference file matching "${query}"` : "Reference a file path"}
        </span>
        <button
          type="button"
          onClick={onDismiss}
          className="rounded px-1 text-[10px] hover:bg-[var(--cds-fill-ghost-hover,rgba(11,11,11,0.05))] hover:text-[var(--cds-text-primary,var(--text-100))]"
        >
          Esc
        </button>
      </div>

      {options.length === 0 ? (
        <div className="px-2.5 py-2 text-[12px] text-[var(--cds-text-muted,var(--text-400))]">
          Type a relative file path after <code className="font-mono">@</code> and press Enter to attach.
        </div>
      ) : (
        <div className="flex flex-col gap-0.5">
          {options.map((opt, idx) => {
            const active = idx === selectedIndex;
            return (
              <button
                key={`${opt.isCustom ? "custom:" : ""}${opt.path}`}
                ref={(el) => {
                  itemRefs.current[idx] = el;
                }}
                type="button"
                role="option"
                aria-selected={active}
                onMouseEnter={() => onHoverIndex(idx)}
                onMouseDown={(e) => {
                  // Prevent editor blur before inserting mention.
                  e.preventDefault();
                  onSelect(opt.path);
                }}
                className={`flex w-full items-center justify-between gap-2 rounded-[7px] px-2.5 py-1.5 text-left transition-colors ${
                  active
                    ? "bg-[var(--cds-fill-ghost-selected,rgba(11,11,11,0.09))] text-[var(--cds-text-primary,var(--text-100))]"
                    : "text-[var(--cds-text-secondary,var(--text-200))] hover:bg-[var(--cds-fill-ghost-hover,rgba(11,11,11,0.05))]"
                }`}
              >
                <span className="flex min-w-0 items-center gap-2">
                  {opt.isCustom ? (
                    <Plus className="h-3.5 w-3.5 shrink-0 text-[var(--cds-clay,var(--accent-brand))]" />
                  ) : (
                    <FileCode2 className="h-3.5 w-3.5 shrink-0 text-[var(--cds-text-muted,var(--text-400))]" />
                  )}
                  <span className="truncate font-mono text-[12px]">
                    {opt.isCustom ? `Attach "${opt.path}"` : opt.path}
                  </span>
                </span>
                {active && (
                  <CornerDownLeft className="h-3 w-3 shrink-0 text-[var(--cds-text-muted,var(--text-400))]" />
                )}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}

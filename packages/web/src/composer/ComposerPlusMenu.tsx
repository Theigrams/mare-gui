import { useState } from "react";
import { Popover } from "@base-ui/react/popover";
import {
  ChevronLeft,
  FolderPlus,
  Loader2,
  Minimize2,
  Paperclip,
  Plus,
  SquareSlash,
} from "lucide-react";
import type { ComposerActions, SlashCommandInfo } from "@mare-gui/contracts";

export interface ComposerPlusMenuProps {
  slashCommands?: SlashCommandInfo[];
  actions: ComposerActions;
  onAttachClick: () => void;
  onAddWorkspace?: () => void;
  onInsertSlashText: (text: string) => void;
  onNotify?: (message: string) => void;
  onOpenChange?: (open: boolean) => void;
}

/**
 * `+` menu popover anchored above the composer input box (`sideOffset={52}`).
 */
export function ComposerPlusMenu({
  slashCommands = [],
  actions,
  onAttachClick,
  onAddWorkspace,
  onInsertSlashText,
  onNotify,
  onOpenChange,
}: ComposerPlusMenuProps) {
  const [open, setOpen] = useState(false);
  const [showCommands, setShowCommands] = useState(false);
  const [compacting, setCompacting] = useState(false);
  const visibleSlashCommands = slashCommands.filter((cmd) => !cmd.localOnly);

  const handleOpenChange = (next: boolean) => {
    setOpen(next);
    onOpenChange?.(next);
    if (!next) {
      setShowCommands(false);
    }
  };

  const handleAttach = () => {
    handleOpenChange(false);
    onAttachClick();
  };

  const handleAddFolder = () => {
    handleOpenChange(false);
    onAddWorkspace?.();
  };

  const handleSlashMenuClick = () => {
    if (visibleSlashCommands.length > 0) {
      setShowCommands(true);
      return;
    }
    handleOpenChange(false);
    onInsertSlashText("/");
  };

  const handleSelectSlashCommand = async (cmd: SlashCommandInfo) => {
    const cleanName = cmd.name.replace(/^\/+/, "");
    const line = `/${cleanName}`;
    handleOpenChange(false);

    if (cmd.autoExecute && !cmd.args && actions.runSlashCommand) {
      try {
        const res = await actions.runSlashCommand(line);
        if (res && typeof res === "object" && "error" in res && res.error) {
          onNotify?.(res.error);
        }
      } catch (err) {
        onNotify?.(
          err instanceof Error ? err.message : `Failed to run ${line}`,
        );
      }
      return;
    }

    onInsertSlashText(`${line} `);
  };

  const handleCompact = async () => {
    if (!actions.compactSession || compacting) return;
    setCompacting(true);
    try {
      await actions.compactSession();
      handleOpenChange(false);
    } catch (err) {
      onNotify?.(
        err instanceof Error ? err.message : "Failed to compact context",
      );
    } finally {
      setCompacting(false);
    }
  };

  return (
    <Popover.Root open={open} onOpenChange={handleOpenChange}>
      <Popover.Trigger
        type="button"
        aria-label="Add files, folders, or commands"
        className="cds-chin-trigger inline-flex h-[24px] w-[24px] shrink-0 items-center justify-center rounded-[6px] bg-transparent px-0 text-[var(--cds-text-secondary)] outline-none transition-colors hover:bg-[var(--cds-alpha-1)] hover:text-[var(--cds-text-primary)] data-[popup-open]:bg-[var(--cds-alpha-1)] data-[popup-open]:text-[var(--cds-text-primary)] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--cds-fill-accent)]"
      >
        <Plus className="h-[14px] w-[14px]" strokeWidth={1.75} />
      </Popover.Trigger>

      <Popover.Portal>
        <Popover.Positioner
          side="top"
          align="start"
          sideOffset={8}
          className="z-50"
        >
          <Popover.Popup
            finalFocus={(closeType) => closeType === "keyboard"}
            className="cds-popover mare-plus-popover w-[228px] overflow-hidden rounded-[12px] p-1.5 outline-none"
          >
            {showCommands ? (
              <div className="flex flex-col">
                <button
                  type="button"
                  onClick={() => setShowCommands(false)}
                  className="mb-0.5 flex items-center gap-1.5 rounded-[8px] px-2 py-1 text-[12px] font-normal text-[var(--cds-text-secondary)] transition-colors hover:bg-[var(--cds-alpha-1)] hover:text-[var(--cds-text-primary)]"
                >
                  <ChevronLeft className="h-3.5 w-3.5" strokeWidth={1.75} />
                  <span>Slash commands</span>
                </button>
                <div className="max-h-60 overflow-y-auto">
                  {visibleSlashCommands.map((cmd) => {
                    const cleanName = cmd.name.replace(/^\/+/, "");
                    return (
                      <button
                        key={cmd.name}
                        type="button"
                        onClick={() => void handleSelectSlashCommand(cmd)}
                        className="flex w-full cursor-pointer flex-col rounded-[8px] bg-transparent px-2.5 py-1.5 text-left outline-none transition-colors hover:bg-[var(--cds-alpha-1)]"
                      >
                        <span className="flex items-center justify-between gap-1.5">
                          <span className="flex min-w-0 items-baseline gap-1.5">
                            <span className="shrink-0 font-mono text-[12.5px] font-normal text-[var(--cds-text-primary)]">
                              /{cleanName}
                            </span>
                            {cmd.args && (
                              <span className="min-w-0 truncate font-mono text-[11px] text-[var(--cds-text-muted)]">
                                {cmd.args}
                              </span>
                            )}
                          </span>
                          {cmd.source && (
                            <span className="shrink-0 rounded-[4px] bg-[var(--cds-alpha-1)] px-1 py-px font-mono text-[9.5px] leading-[13px] text-[var(--cds-text-muted)]">
                              {cmd.source}
                            </span>
                          )}
                        </span>
                        {cmd.description && (
                          <span className="mt-0.5 line-clamp-1 text-[11.5px] text-[var(--cds-text-muted)]">
                            {cmd.description}
                          </span>
                        )}
                      </button>
                    );
                  })}
                </div>
              </div>
            ) : (
              <div className="flex flex-col gap-0.5">
                <button
                  type="button"
                  onClick={handleAttach}
                  className="flex w-full cursor-pointer items-center justify-start gap-2.5 rounded-[8px] bg-transparent px-2.5 py-[6.5px] text-left text-[13px] leading-[18px] font-normal text-[var(--cds-text-primary)] outline-none transition-colors hover:bg-[var(--cds-alpha-1)]"
                >
                  <Paperclip
                    className="h-[15px] w-[15px] shrink-0 text-[var(--cds-text-primary)] opacity-80"
                    strokeWidth={1.6}
                  />
                  <span className="min-w-0 flex-1 truncate">
                    Add files or photos
                  </span>
                  <span className="ml-auto shrink-0 text-[11.5px] tracking-tight text-[var(--cds-text-muted)]">
                    ⌘U
                  </span>
                </button>

                {onAddWorkspace && (
                  <button
                    type="button"
                    onClick={handleAddFolder}
                    className="flex w-full cursor-pointer items-center justify-start gap-2.5 rounded-[8px] bg-transparent px-2.5 py-[6.5px] text-left text-[13px] leading-[18px] font-normal text-[var(--cds-text-primary)] outline-none transition-colors hover:bg-[var(--cds-alpha-1)]"
                  >
                    <FolderPlus
                      className="h-[15px] w-[15px] shrink-0 text-[var(--cds-text-primary)] opacity-80"
                      strokeWidth={1.6}
                    />
                    <span className="min-w-0 flex-1 truncate">Add folder</span>
                  </button>
                )}

                <button
                  type="button"
                  onClick={handleSlashMenuClick}
                  className="flex w-full cursor-pointer items-center justify-start gap-2.5 rounded-[8px] bg-transparent px-2.5 py-[6.5px] text-left text-[13px] leading-[18px] font-normal text-[var(--cds-text-primary)] outline-none transition-colors hover:bg-[var(--cds-alpha-1)]"
                >
                  <SquareSlash
                    className="h-[15px] w-[15px] shrink-0 text-[var(--cds-text-primary)] opacity-80"
                    strokeWidth={1.6}
                  />
                  <span className="min-w-0 flex-1 truncate">
                    Slash commands
                  </span>
                  <span className="ml-auto shrink-0 font-mono text-[11.5px] text-[var(--cds-text-muted)]">
                    /
                  </span>
                </button>

                {actions.compactSession && (
                  <button
                    type="button"
                    disabled={compacting}
                    onClick={() => void handleCompact()}
                    className="flex w-full cursor-pointer items-center justify-start gap-2.5 rounded-[8px] bg-transparent px-2.5 py-[6.5px] text-left text-[13px] leading-[18px] font-normal text-[var(--cds-text-primary)] outline-none transition-colors hover:bg-[var(--cds-alpha-1)] disabled:opacity-50"
                  >
                    {compacting ? (
                      <Loader2
                        className="h-[15px] w-[15px] shrink-0 animate-spin text-[var(--cds-text-primary)] opacity-80"
                        strokeWidth={1.6}
                      />
                    ) : (
                      <Minimize2
                        className="h-[15px] w-[15px] shrink-0 text-[var(--cds-text-primary)] opacity-80"
                        strokeWidth={1.6}
                      />
                    )}
                    <span className="min-w-0 flex-1 truncate">
                      {compacting ? "Compacting context…" : "Compact context"}
                    </span>
                  </button>
                )}
              </div>
            )}
          </Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
  );
}

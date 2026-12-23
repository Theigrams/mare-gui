import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { Popover } from "@base-ui/react/popover";
import { Tooltip } from "@base-ui/react/tooltip";
import {
  Check,
  ChevronDown,
  CornerDownLeft,
  Folder,
  FolderOpen,
  FolderPlus,
  Loader2,
} from "lucide-react";
import type { WorkspaceRef } from "@mare-gui/contracts";
import { cn, TOOLTIP_POPUP_CLASSES, TooltipProvider } from "../primitives/index.js";

export interface ComposerWorkspacePickerProps {
  visible: boolean;
  currentPath: string | null;
  workspaces: WorkspaceRef[];
  onSelectDirectory: (path: string) => Promise<void>;
  onPickNativeDirectory?: () => Promise<string | null>;
  onDirectorySelected?: () => void;
  onOpenChange?: (open: boolean) => void;
}

export interface WorkspaceDirectoryEntry {
  id: string;
  rootPath: string;
  name: string;
  normalizedPath: string;
}

/**
 * Normalize a filesystem directory path for deduplication and active-path comparison
 * without mutating root paths (`/` or `C:\`).
 */
export function normalizeDirectoryPath(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  if (trimmed === "/" || trimmed === "\\") return trimmed;
  if (/^[a-zA-Z]:[\\/]?$/.test(trimmed)) {
    return `${trimmed[0]}:\\`;
  }
  return trimmed.replace(/[\\/]+$/, "");
}

/**
 * Extract a concise folder basename for display in the composer pill and popover.
 */
export function formatWorkspaceFolderName(
  path: string | null | undefined,
  fallbackName?: string,
): string {
  const normalized = path ? normalizeDirectoryPath(path) : "";
  if (normalized) {
    if (normalized === "/" || normalized === "\\") return normalized;
    const parts = normalized.split(/[\\/]+/).filter(Boolean);
    const tail = parts[parts.length - 1];
    if (tail) return tail;
  }
  const cleanFallback = fallbackName?.trim();
  if (cleanFallback) return cleanFallback;
  return "Choose folder";
}

/**
 * Shorten common home-directory prefixes for secondary path labels inside the popover.
 */
function abbreviateDirectoryPath(raw: string): string {
  const normalized = normalizeDirectoryPath(raw);
  if (!normalized) return "";
  return normalized.replace(/^\/(?:Users|home)\/[^/]+(?=\/|$)/, "~");
}

/**
 * Deduplicate known workspaces by normalized root path and ensure `currentPath`
 * (if set and not yet registered) still appears in the selectable list.
 */
export function dedupeWorkspaceDirectories(
  workspaces: WorkspaceRef[],
  currentPath?: string | null,
): WorkspaceDirectoryEntry[] {
  const seen = new Set<string>();
  const entries: WorkspaceDirectoryEntry[] = [];

  for (const ws of workspaces) {
    const normalized = normalizeDirectoryPath(ws.rootPath);
    if (!normalized || seen.has(normalized)) continue;
    seen.add(normalized);
    entries.push({
      id: ws.id || normalized,
      rootPath: ws.rootPath.trim(),
      name: formatWorkspaceFolderName(ws.rootPath, ws.name),
      normalizedPath: normalized,
    });
  }

  const normalizedCurrent = currentPath
    ? normalizeDirectoryPath(currentPath)
    : "";
  if (normalizedCurrent && !seen.has(normalizedCurrent)) {
    entries.unshift({
      id: normalizedCurrent,
      rootPath: currentPath!.trim(),
      name: formatWorkspaceFolderName(currentPath),
      normalizedPath: normalizedCurrent,
    });
  }

  return entries;
}

/**
 * Claude 3P-style working directory pill docked directly above the top-left edge
 * of the composer input box on new/empty sessions.
 */
export function WorkspaceDirectoryPicker({
  visible,
  currentPath,
  workspaces,
  onSelectDirectory,
  onPickNativeDirectory,
  onDirectorySelected,
  onOpenChange,
}: ComposerWorkspacePickerProps) {
  const [open, setOpen] = useState(false);
  const [switching, setSwitching] = useState(false);
  const [showCustomInput, setShowCustomInput] = useState(false);
  const [customPath, setCustomPath] = useState("");
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const customInputRef = useRef<HTMLInputElement>(null);

  const normalizedCurrent = useMemo(
    () => (currentPath ? normalizeDirectoryPath(currentPath) : ""),
    [currentPath],
  );

  const entries = useMemo(
    () => dedupeWorkspaceDirectories(workspaces, currentPath),
    [workspaces, currentPath],
  );

  const activeEntry = useMemo(
    () =>
      entries.find((entry) => entry.normalizedPath === normalizedCurrent) ?? null,
    [entries, normalizedCurrent],
  );

  const folderLabel = formatWorkspaceFolderName(currentPath, activeEntry?.name);

  useEffect(() => {
    if (showCustomInput) {
      customInputRef.current?.focus();
    }
  }, [showCustomInput]);

  const handleOpenChange = useCallback(
    (next: boolean) => {
      setOpen(next);
      onOpenChange?.(next);
      if (!next) {
        setShowCustomInput(false);
        setCustomPath("");
        setErrorMessage(null);
      }
    },
    [onOpenChange],
  );

  const applyDirectorySelection = useCallback(
    async (targetPath: string) => {
      const trimmed = targetPath.trim();
      if (!trimmed || switching) return;

      // Close the popover immediately on selection/Enter so it never hangs open during load.
      handleOpenChange(false);

      if (normalizeDirectoryPath(trimmed) === normalizedCurrent) {
        onDirectorySelected?.();
        return;
      }

      setSwitching(true);
      setErrorMessage(null);
      try {
        await onSelectDirectory(trimmed);
        onDirectorySelected?.();
      } catch (err) {
        const message =
          err instanceof Error
            ? err.message
            : "Failed to switch working directory";
        setErrorMessage(message);
        if (typeof window !== "undefined") {
          window.dispatchEvent(
            new CustomEvent("mare:toast", {
              detail: { tone: "error", message },
            }),
          );
        }
      } finally {
        setSwitching(false);
      }
    },
    [
      switching,
      normalizedCurrent,
      onSelectDirectory,
      handleOpenChange,
      onDirectorySelected,
    ],
  );

  const handleChooseNativeFolder = useCallback(async () => {
    if (!onPickNativeDirectory || switching) return;
    setErrorMessage(null);
    try {
      const picked = await onPickNativeDirectory();
      if (picked && picked.trim().length > 0) {
        await applyDirectorySelection(picked);
      }
    } catch (err) {
      setErrorMessage(
        err instanceof Error ? err.message : "Failed to open folder picker",
      );
    }
  }, [onPickNativeDirectory, switching, applyDirectorySelection]);

  const handleCustomSubmit = useCallback(
    (event: FormEvent) => {
      event.preventDefault();
      void applyDirectorySelection(customPath);
    },
    [applyDirectorySelection, customPath],
  );

  if (!visible) return null;

  return (
    <div className="mb-1.5 flex items-center gap-1.5">
      <TooltipProvider delay={260}>
        <Popover.Root open={open} onOpenChange={handleOpenChange}>
          <Tooltip.Root disabled={open}>
            <Tooltip.Trigger
              render={(tooltipProps) => (
                <Popover.Trigger
                  {...tooltipProps}
                  type="button"
                  disabled={switching}
                  data-testid="composer-workspace-picker"
                  aria-label={
                    currentPath
                      ? `Working directory: ${currentPath}`
                      : "Choose working directory"
                  }
                  className="inline-flex max-w-[260px] cursor-pointer items-center gap-1.5 rounded-[8px] border border-[var(--cds-border)] bg-[var(--cds-bg-surface,var(--cds-surface-3))] px-2.5 py-1 text-[12px] leading-[16px] font-normal text-[var(--cds-text-secondary)] transition-colors hover:bg-[var(--cds-alpha-1)] hover:text-[var(--cds-text-primary)] data-[popup-open]:bg-[var(--cds-alpha-1)] data-[popup-open]:text-[var(--cds-text-primary)] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--cds-fill-accent)] disabled:pointer-events-none disabled:opacity-55"
                >
                  {switching ? (
                    <Loader2 className="h-[13px] w-[13px] shrink-0 animate-spin" />
                  ) : (
                    <Folder
                      className="h-[13px] w-[13px] shrink-0"
                      strokeWidth={1.75}
                    />
                  )}
                  <span className="min-w-0 truncate">{folderLabel}</span>
                  <ChevronDown
                    className="h-[11px] w-[11px] shrink-0 opacity-70"
                    strokeWidth={1.9}
                  />
                </Popover.Trigger>
              )}
            />

            <Tooltip.Portal>
              <Tooltip.Positioner
                side="top"
                align="start"
                sideOffset={8}
                className="z-50"
              >
                <Tooltip.Popup
                  className={cn(
                    TOOLTIP_POPUP_CLASSES,
                    "max-w-[320px] py-1.5 text-left",
                  )}
                >
                  <div className="flex flex-col gap-0.5">
                    <span className="font-normal">Working directory</span>
                    {currentPath && (
                      <span className="break-all text-[11px] font-normal opacity-75">
                        {currentPath}
                      </span>
                    )}
                  </div>
                </Tooltip.Popup>
              </Tooltip.Positioner>
            </Tooltip.Portal>
          </Tooltip.Root>

          <Popover.Portal>
            <Popover.Positioner
              side="top"
              align="start"
              sideOffset={6}
              className="z-50"
            >
              <Popover.Popup className="cds-popover w-[280px] overflow-hidden rounded-[12px] p-1.5 text-xs outline-none">
                <div className="select-none px-2.5 pt-1 pb-1 text-[12px] leading-[16px] font-normal text-[var(--cds-text-muted)]">
                  Working directory
                </div>

                {entries.length > 0 && (
                  <div className="flex max-h-[220px] flex-col gap-0.5 overflow-y-auto">
                    {entries.map((entry) => {
                      const selected =
                        entry.normalizedPath === normalizedCurrent;
                      return (
                        <button
                          key={entry.id}
                          type="button"
                          disabled={switching}
                          aria-pressed={selected}
                          data-selected={selected ? "true" : undefined}
                          onClick={() =>
                            void applyDirectorySelection(entry.rootPath)
                          }
                          className="flex w-full cursor-pointer items-start justify-between gap-2 rounded-[8px] bg-transparent px-2.5 py-1.5 text-left outline-none transition-colors hover:bg-[var(--cds-alpha-1)] focus-visible:bg-[var(--cds-alpha-1)] data-[highlighted]:bg-[var(--cds-alpha-1)] disabled:pointer-events-none disabled:opacity-50"
                        >
                          <span className="flex min-w-0 flex-1 items-start gap-2">
                            <Folder
                              className="mt-[2px] h-3.5 w-3.5 shrink-0 text-[var(--cds-text-muted)]"
                              strokeWidth={1.75}
                            />
                            <span className="min-w-0 flex-1">
                              <span className="block truncate text-[13px] leading-[18px] font-normal text-[var(--cds-text-primary)]">
                                {entry.name}
                              </span>
                              <span className="mt-0.5 block truncate text-[11.5px] leading-[15px] font-normal text-[var(--cds-text-muted)]">
                                {abbreviateDirectoryPath(entry.rootPath)}
                              </span>
                            </span>
                          </span>

                          {selected && (
                            <Check
                              className="mt-[2px] h-3.5 w-3.5 shrink-0 text-[var(--cds-check-blue,#2c84db)]"
                              strokeWidth={2}
                            />
                          )}
                        </button>
                      );
                    })}
                  </div>
                )}

                <div
                  className={
                    entries.length > 0
                      ? "mt-1 border-t border-[var(--cds-border)] pt-1"
                      : undefined
                  }
                >
                  {onPickNativeDirectory ? (
                    <div className="flex flex-col gap-0.5">
                      <button
                        type="button"
                        disabled={switching}
                        onClick={() => void handleChooseNativeFolder()}
                        className="flex w-full cursor-pointer items-center gap-2 rounded-[8px] bg-transparent px-2.5 py-1.5 text-left text-[12.5px] leading-[18px] font-normal text-[var(--cds-text-primary)] outline-none transition-colors hover:bg-[var(--cds-alpha-1)] focus-visible:bg-[var(--cds-alpha-1)] disabled:pointer-events-none disabled:opacity-50"
                      >
                        <FolderOpen
                          className="h-3.5 w-3.5 shrink-0 text-[var(--cds-text-muted)]"
                          strokeWidth={1.75}
                        />
                        <span>Choose folder…</span>
                      </button>

                      {!showCustomInput && (
                        <button
                          type="button"
                          disabled={switching}
                          onClick={() => {
                            setShowCustomInput(true);
                            setErrorMessage(null);
                          }}
                          className="flex w-full cursor-pointer items-center gap-2 rounded-[8px] bg-transparent px-2.5 py-1 text-left text-[11.5px] leading-[16px] font-normal text-[var(--cds-text-muted)] outline-none transition-colors hover:bg-[var(--cds-alpha-1)] hover:text-[var(--cds-text-secondary)] disabled:pointer-events-none disabled:opacity-50"
                        >
                          <FolderPlus
                            className="h-3 w-3 shrink-0"
                            strokeWidth={1.75}
                          />
                          <span>Enter path…</span>
                        </button>
                      )}
                    </div>
                  ) : (
                    !showCustomInput && (
                      <button
                        type="button"
                        disabled={switching}
                        onClick={() => {
                          setShowCustomInput(true);
                          setErrorMessage(null);
                        }}
                        className="flex w-full cursor-pointer items-center gap-2 rounded-[8px] bg-transparent px-2.5 py-1.5 text-left text-[12.5px] leading-[18px] font-normal text-[var(--cds-text-primary)] outline-none transition-colors hover:bg-[var(--cds-alpha-1)] focus-visible:bg-[var(--cds-alpha-1)] disabled:pointer-events-none disabled:opacity-50"
                      >
                        <FolderPlus
                          className="h-3.5 w-3.5 shrink-0 text-[var(--cds-text-muted)]"
                          strokeWidth={1.75}
                        />
                        <span>Choose folder…</span>
                      </button>
                    )
                  )}

                  {showCustomInput && (
                    <form
                      onSubmit={handleCustomSubmit}
                      className="mt-1 flex items-center gap-1 px-1 pb-0.5"
                    >
                      <input
                        ref={customInputRef}
                        type="text"
                        value={customPath}
                        disabled={switching}
                        onChange={(e) => setCustomPath(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === "Escape") {
                            e.stopPropagation();
                            setShowCustomInput(false);
                            setCustomPath("");
                            setErrorMessage(null);
                          }
                        }}
                        placeholder="~/Desktop/my-repo"
                        aria-label="Directory path"
                        className="h-[28px] min-w-0 flex-1 rounded-[7px] border border-[var(--cds-border)] bg-[var(--cds-bg-surface,var(--cds-surface-3))] px-2 text-[12px] font-normal text-[var(--cds-text-primary)] outline-none placeholder:text-[var(--cds-text-muted)] focus:border-[var(--cds-fill-accent)]"
                      />
                      <button
                        type="submit"
                        disabled={switching || customPath.trim().length === 0}
                        aria-label="Use directory path"
                        className="inline-flex h-[28px] w-[28px] shrink-0 cursor-pointer items-center justify-center rounded-[7px] border border-[var(--cds-border)] bg-transparent text-[var(--cds-text-secondary)] transition-colors hover:bg-[var(--cds-alpha-1)] hover:text-[var(--cds-text-primary)] disabled:pointer-events-none disabled:opacity-40"
                      >
                        {switching ? (
                          <Loader2 className="h-3 w-3 animate-spin" />
                        ) : (
                          <CornerDownLeft className="h-3 w-3" />
                        )}
                      </button>
                    </form>
                  )}

                  {errorMessage && (
                    <div
                      role="alert"
                      className="mt-1 rounded-[7px] bg-[var(--cds-bg-danger)] px-2.5 py-1.5 text-[11.5px] leading-[16px] font-normal text-[var(--cds-text-danger)]"
                    >
                      {errorMessage}
                    </div>
                  )}
                </div>
              </Popover.Popup>
            </Popover.Positioner>
          </Popover.Portal>
        </Popover.Root>
      </TooltipProvider>
    </div>
  );
}

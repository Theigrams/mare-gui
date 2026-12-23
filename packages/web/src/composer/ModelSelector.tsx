import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Popover } from "@base-ui/react/popover";
import { Check, ChevronDown, ChevronRight, Search } from "lucide-react";
import type { ModelInfo } from "@mare-gui/contracts";

export interface ModelSelectorProps {
  models: ModelInfo[];
  currentModelRef?: string;
  disabled?: boolean;
  onSelect: (modelRef: string) => void | Promise<void>;
  onOpenChange?: (open: boolean) => void;
}

export interface PartitionedModels {
  available: ModelInfo[];
  unavailable: ModelInfo[];
}

export function isModelUsable(model: ModelInfo): boolean {
  return Boolean(model.available && model.ready);
}

/**
 * Partition models into ready/selectable models (rendered first with `1..9` shortcuts)
 * and unavailable/unconfigured models (tucked behind a collapsed footer disclosure).
 */
export function partitionModels(models: ModelInfo[]): PartitionedModels {
  const available: ModelInfo[] = [];
  const unavailable: ModelInfo[] = [];
  for (const model of models) {
    if (isModelUsable(model)) {
      available.push(model);
    } else {
      unavailable.push(model);
    }
  }
  return { available, unavailable };
}

export function shouldShowModelSearch(
  availableCount: number,
  searchQuery: string,
): boolean {
  return availableCount > 10 || searchQuery.trim().length > 0;
}

function formatFallbackModelRef(ref: string): string {
  const slashIdx = ref.indexOf("/");
  return slashIdx >= 0 ? ref.slice(slashIdx + 1) : ref;
}

/**
 * Concise 1-line Claude 3P-style model subtitle inferred from family & capabilities.
 */
function inferModelSubtitle(model: ModelInfo): string {
  const haystack = `${model.name} ${model.modelId}`.toLowerCase();

  if (haystack.includes("opus")) {
    return "Most capable for ambitious work";
  }
  if (
    haystack.includes("astra") ||
    haystack.includes("carbon") ||
    haystack.includes("k3") ||
    /\bo[134](?:\b|-)/.test(haystack) ||
    (haystack.includes("deepseek") &&
      (haystack.includes("r1") || haystack.includes("reason")))
  ) {
    return "For your toughest challenges";
  }
  if (haystack.includes("haiku") || haystack.includes("mini")) {
    return "Fastest for quick answers";
  }
  if (haystack.includes("flash") && haystack.includes("deepseek")) {
    return "Fastest for quick answers";
  }
  if (haystack.includes("sonnet") || haystack.includes("flash")) {
    return "Most efficient for everyday tasks";
  }
  if (haystack.includes("codex")) {
    return "Built for agentic coding tasks";
  }
  if (
    haystack.includes("gpt-5") ||
    haystack.includes("gpt-6") ||
    haystack.includes("glm-5") ||
    haystack.includes("gemini")
  ) {
    return "Most capable for ambitious work";
  }
  if (haystack.includes("gpt-4")) {
    return "Most efficient for everyday tasks";
  }
  if (haystack.includes("faux") || haystack.includes("mock")) {
    return "Local deterministic test model";
  }
  if (model.reasoning) {
    return "For your toughest challenges";
  }
  return "Most efficient for everyday tasks";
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
 * 1:1 Claude 3P `Model` trigger & flat popover (`w-[264px]`, `rounded-[12px]`, `sideOffset={6}`,
 * regular 400 weight, blue active checkmark without heavy gray active pill, `1..9` shortcuts,
 * ready models first with unavailable models tucked behind a collapsed footer disclosure).
 */
export function ModelSelector({
  models,
  currentModelRef,
  disabled = false,
  onSelect,
  onOpenChange,
}: ModelSelectorProps) {
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState("");
  const [showUnavailable, setShowUnavailable] = useState(false);

  const handleOpenChange = useCallback(
    (next: boolean) => {
      setOpen(next);
      onOpenChange?.(next);
      if (!next) {
        setSearch("");
        setShowUnavailable(false);
      }
    },
    [onOpenChange],
  );

  const { available: availableModels, unavailable: unavailableModels } = useMemo(
    () => partitionModels(models),
    [models],
  );

  const active = useMemo(
    () =>
      models.find((m) => m.ref === currentModelRef) ??
      availableModels[0] ??
      models[0] ??
      null,
    [models, availableModels, currentModelRef],
  );

  const triggerLabel =
    active?.name ??
    (currentModelRef ? formatFallbackModelRef(currentModelRef) : "Select model");

  // Trigger micro-transition only after actual model switch (not initial mount)
  const prevTriggerLabelRef = useRef<string>(triggerLabel);
  const [labelSwapTick, setLabelSwapTick] = useState(0);
  useEffect(() => {
    if (prevTriggerLabelRef.current !== triggerLabel) {
      prevTriggerLabelRef.current = triggerLabel;
      setLabelSwapTick((tick) => tick + 1);
    }
  }, [triggerLabel]);

  const matchesSearch = useCallback(
    (m: ModelInfo, q: string) =>
      m.name.toLowerCase().includes(q) ||
      m.provider.toLowerCase().includes(q) ||
      m.modelId.toLowerCase().includes(q) ||
      inferModelSubtitle(m).toLowerCase().includes(q),
    [],
  );

  const visibleAvailable = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return availableModels;
    return availableModels.filter((m) => matchesSearch(m, q));
  }, [availableModels, search, matchesSearch]);

  const visibleUnavailable = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return unavailableModels;
    return unavailableModels.filter((m) => matchesSearch(m, q));
  }, [unavailableModels, search, matchesSearch]);

  const handleChoose = useCallback(
    async (model: ModelInfo) => {
      if (!isModelUsable(model)) return;
      handleOpenChange(false);
      if (model.ref !== active?.ref) {
        await onSelect(model.ref);
      }
    },
    [active?.ref, onSelect, handleOpenChange],
  );

  // Number-key 1..9 instant selection across visible ready models while popover is open
  useEffect(() => {
    if (!open || disabled) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      if (isTypingElement(event.target)) return;
      if (event.key >= "1" && event.key <= "9") {
        const idx = Number(event.key) - 1;
        const targetModel = visibleAvailable[idx];
        if (!targetModel || !isModelUsable(targetModel)) return;
        event.preventDefault();
        void handleChoose(targetModel);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, disabled, visibleAvailable, handleChoose]);

  if (models.length === 0 && !currentModelRef) return null;

  const showSearch = shouldShowModelSearch(availableModels.length, search);

  const renderModelRow = (
    model: ModelInfo,
    shortcutIndex: number | null,
  ) => {
    const selected = model.ref === active?.ref;
    const usable = isModelUsable(model);
    const reason = model.unavailableReason ?? model.readyReason;
    const subtitle = !usable && reason ? reason : inferModelSubtitle(model);
    const hasDefaultMarker = /\(default\)\s*$/i.test(model.name);
    const displayName = hasDefaultMarker
      ? model.name.replace(/\s*\(default\)\s*$/i, "")
      : model.name;

    return (
      <button
        key={model.ref}
        type="button"
        disabled={!usable}
        aria-pressed={usable ? selected : undefined}
        data-selected={selected ? "true" : undefined}
        onClick={() => void handleChoose(model)}
        className={`flex w-full items-start justify-between gap-2 rounded-[8px] bg-transparent px-2.5 py-1.5 text-left outline-none transition-colors ${
          usable
            ? "cursor-pointer hover:bg-[var(--cds-alpha-1)] focus-visible:bg-[var(--cds-alpha-1)] data-[highlighted]:bg-[var(--cds-alpha-1)]"
            : "cursor-not-allowed opacity-55"
        }`}
      >
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5">
            <span className="truncate text-[13px] leading-[18px] font-normal text-[var(--cds-text-primary)]">
              {displayName}
            </span>
            {hasDefaultMarker && (
              <span className="shrink-0 rounded-[5px] bg-[var(--cds-alpha-1)] px-1.5 py-0.5 text-[11px] leading-[14px] font-normal text-[var(--cds-text-muted)]">
                Default
              </span>
            )}
          </div>
          <div
            className={`mt-0.5 truncate text-[12px] leading-[16px] font-normal ${
              !usable && reason
                ? "text-[var(--cds-text-warning)]"
                : "text-[var(--cds-text-muted)]"
            }`}
          >
            {subtitle}
          </div>
        </div>

        {usable && (
          <span className="flex shrink-0 items-center justify-end gap-1.5 pt-[2px]">
            {selected && (
              <Check
                className="h-3.5 w-3.5 text-[var(--cds-check-blue,#2c84db)]"
                strokeWidth={2}
              />
            )}
            {shortcutIndex !== null && shortcutIndex < 9 && (
              <span className="min-w-[10px] text-right text-[11.5px] tabular-nums text-[var(--cds-text-muted)]">
                {shortcutIndex + 1}
              </span>
            )}
          </span>
        )}
      </button>
    );
  };

  return (
    <Popover.Root open={open} onOpenChange={handleOpenChange}>
      <Popover.Trigger
        type="button"
        disabled={disabled}
        aria-label={`Model: ${triggerLabel}`}
        title={triggerLabel}
        className="cds-chin-trigger inline-flex min-w-0 max-w-[180px] items-center overflow-hidden rounded-[6px] bg-transparent px-1.5 py-0.5 text-[12.5px] leading-[18px] font-normal text-[var(--cds-text-primary)] transition-colors hover:bg-[var(--cds-alpha-1)] data-[popup-open]:bg-[var(--cds-alpha-1)] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--cds-fill-accent)] disabled:pointer-events-none disabled:opacity-45"
      >
        <span
          key={
            labelSwapTick > 0 ? `${triggerLabel}-${labelSwapTick}` : "initial"
          }
          className={`min-w-0 truncate ${labelSwapTick > 0 ? "mare-label-swap" : ""}`}
        >
          {triggerLabel}
        </span>
      </Popover.Trigger>

      <Popover.Portal>
        <Popover.Positioner
          side="top"
          align="end"
          sideOffset={6}
          className="z-50"
        >
          <Popover.Popup className="cds-popover w-[264px] overflow-hidden rounded-[12px] p-1.5 text-xs outline-none">
            {showSearch && (
              <div className="mb-1 flex h-[28px] items-center gap-1.5 border-b border-[var(--cds-border)] px-2">
                <Search className="h-3 w-3 shrink-0 text-[var(--cds-text-muted)]" />
                <input
                  type="text"
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  placeholder="Filter models…"
                  className="w-full bg-transparent text-[12px] font-normal text-[var(--cds-text-primary)] outline-none placeholder:text-[var(--cds-text-muted)]"
                />
              </div>
            )}

            <div className="max-h-[340px] overflow-y-auto">
              {models.length === 0 ? (
                <div className="px-2.5 py-3 text-center text-[12px] font-normal text-[var(--cds-text-muted)]">
                  Loading available models…
                </div>
              ) : visibleAvailable.length === 0 &&
                visibleUnavailable.length === 0 ? (
                <div className="px-2.5 py-4 text-center text-[12px] font-normal text-[var(--cds-text-muted)]">
                  No matching models
                </div>
              ) : (
                <div className="flex flex-col gap-0.5">
                  {visibleAvailable.length > 0 ? (
                    visibleAvailable.map((model, idx) =>
                      renderModelRow(model, idx),
                    )
                  ) : (
                    <div className="px-2.5 py-2 text-[12px] font-normal text-[var(--cds-text-muted)]">
                      No ready models
                    </div>
                  )}

                  {visibleUnavailable.length > 0 && (
                    <div
                      className={
                        visibleAvailable.length > 0
                          ? "mt-1 border-t border-[var(--cds-border)] pt-1"
                          : undefined
                      }
                    >
                      <button
                        type="button"
                        aria-expanded={showUnavailable}
                        onClick={() => setShowUnavailable((prev) => !prev)}
                        className="flex w-full cursor-pointer items-center justify-between gap-2 rounded-[7px] bg-transparent px-2.5 py-1 text-left text-[11.5px] leading-[16px] font-normal text-[var(--cds-text-muted)] transition-colors hover:bg-[var(--cds-alpha-1)] hover:text-[var(--cds-text-secondary)]"
                      >
                        <span>
                          {showUnavailable
                            ? "Hide unavailable"
                            : `Show ${visibleUnavailable.length} unavailable`}
                        </span>
                        {showUnavailable ? (
                          <ChevronDown className="h-3 w-3 shrink-0" />
                        ) : (
                          <ChevronRight className="h-3 w-3 shrink-0" />
                        )}
                      </button>

                      {showUnavailable && (
                        <div className="mt-0.5 flex flex-col gap-0.5">
                          {visibleUnavailable.map((model) =>
                            renderModelRow(model, null),
                          )}
                        </div>
                      )}
                    </div>
                  )}
                </div>
              )}
            </div>
          </Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
  );
}

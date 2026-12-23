import { useCallback, useRef } from "react";
import type {
  ComposerActions,
  ConversationView,
  EffortLevel,
} from "@mare-gui/contracts";
import { TooltipProvider } from "../primitives/index.js";
import { ComposerPlusMenu } from "./ComposerPlusMenu.js";
import { ContextUsagePopover } from "./ContextUsagePopover.js";
import { ModelSelector } from "./ModelSelector.js";
import { ModelSelectorEffort } from "./ModelSelectorEffort.js";
import { PermissionModeSelector } from "./PermissionModeSelector.js";

export interface ComposerBarProps {
  conversation: ConversationView | null;
  branch?: string;
  actions: ComposerActions;
  onAttachClick: () => void;
  onAddWorkspace?: () => void;
  onInsertSlashText: (text: string) => void;
  onNotify?: (message: string) => void;
  onPopoverOpenChange?: (open: boolean) => void;
}

/**
 * Sleek borderless single-row `ChatComposerChin` below the input box matching
 * Composer footer bar layout:
 * - Left: `+` menu popover + friendly plain permission mode text trigger
 * - Right: plain semibold Model name + plain Effort label + interactive blue circular Context Ring
 */
export function ComposerBar({
  conversation,
  actions,
  onAttachClick,
  onAddWorkspace,
  onInsertSlashText,
  onNotify,
  onPopoverOpenChange,
}: ComposerBarProps) {
  const openPopoversRef = useRef<Set<string>>(new Set());

  const reportPopover = useCallback(
    (id: string, isOpen: boolean) => {
      if (isOpen) {
        openPopoversRef.current.add(id);
      } else {
        openPopoversRef.current.delete(id);
      }
      onPopoverOpenChange?.(openPopoversRef.current.size > 0);
    },
    [onPopoverOpenChange],
  );

  const models = conversation?.models ?? [];
  const activeModel =
    models.find((m) => m.ref === conversation?.currentModelRef) ?? models[0];
  const supportedEfforts: EffortLevel[] = activeModel?.efforts ?? [];

  return (
    <TooltipProvider delay={260}>
      <div
        data-cds="ChatComposerChin"
        className="mt-1.5 flex min-w-0 items-center justify-between gap-2 px-0.5 text-[12.5px] leading-[18px]"
      >
        {/* Left side: + menu popover & friendly permission mode trigger */}
        <div className="flex min-w-[24px] flex-initial items-center gap-1 overflow-hidden">
          <ComposerPlusMenu
            slashCommands={conversation?.slashCommands}
            actions={actions}
            onAttachClick={onAttachClick}
            onAddWorkspace={onAddWorkspace}
            onInsertSlashText={onInsertSlashText}
            onNotify={onNotify}
            onOpenChange={(next) => reportPopover("plus", next)}
          />

          <PermissionModeSelector
            modes={conversation?.permissionModes ?? []}
            currentModeName={conversation?.currentPermissionMode}
            onSelect={(modeName) => actions.setPermissionMode(modeName)}
            onOpenChange={(next) => reportPopover("permission", next)}
          />
        </div>

        {/* Right side: plain Model name, plain Effort, interactive Context Usage Ring */}
        <div className="flex min-w-0 flex-initial items-center justify-end gap-1.5 overflow-hidden">
          <ModelSelector
            models={models}
            currentModelRef={conversation?.currentModelRef}
            onSelect={(modelRef) => actions.setModel(modelRef)}
            onOpenChange={(next) => reportPopover("model", next)}
          />

          <ModelSelectorEffort
            supportedEfforts={supportedEfforts}
            currentEffort={conversation?.currentEffort}
            defaultEffort={activeModel?.defaultEffort}
            onSelect={(effort) => actions.setEffort(effort)}
            onOpenChange={(next) => reportPopover("effort", next)}
          />

          <ContextUsagePopover
            conversation={conversation}
            actions={actions}
            onOpenChange={(next) => reportPopover("context", next)}
          />
        </div>
      </div>
    </TooltipProvider>
  );
}

import type { ComponentPropsWithoutRef } from "react";
import { Collapsible as BaseCollapsible } from "@base-ui/react/collapsible";
import { cn, mergeBaseClassName } from "./cn.js";

export const Collapsible = BaseCollapsible.Root;

export function CollapsibleTrigger({
  className,
  ...rest
}: ComponentPropsWithoutRef<typeof BaseCollapsible.Trigger>) {
  return (
    <BaseCollapsible.Trigger
      data-cds="CollapsibleTrigger"
      className={mergeBaseClassName(
        "cds-focus-ring flex w-full cursor-pointer items-center gap-1.5 rounded-[var(--cds-radius)] text-left select-none transition-colors",
        className,
      )}
      {...rest}
    />
  );
}

export function CollapsiblePanel({
  className,
  ...rest
}: ComponentPropsWithoutRef<typeof BaseCollapsible.Panel>) {
  return (
    <BaseCollapsible.Panel
      data-cds="CollapsiblePanel"
      className={mergeBaseClassName(
        cn(
          "overflow-hidden transition-[height,opacity] duration-[180ms] ease-[var(--cds-ease-out)]",
          "h-[var(--collapsible-panel-height)] data-[starting-style]:h-0 data-[starting-style]:opacity-0 data-[ending-style]:h-0 data-[ending-style]:opacity-0",
        ),
        className,
      )}
      {...rest}
    />
  );
}

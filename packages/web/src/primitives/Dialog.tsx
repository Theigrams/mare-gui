import type {
  ComponentPropsWithoutRef,
  HTMLAttributes,
  ReactNode,
} from "react";
import { Dialog as BaseDialog } from "@base-ui/react/dialog";
import { X } from "lucide-react";
import { cn, mergeBaseClassName } from "./cn.js";

export const Dialog = BaseDialog.Root;
export const DialogTrigger = BaseDialog.Trigger;
export const DialogClose = BaseDialog.Close;

export interface DialogContentProps {
  children: ReactNode;
  className?: string;
  showCloseButton?: boolean;
}

export function DialogContent({
  children,
  className,
  showCloseButton = true,
}: DialogContentProps) {
  return (
    <BaseDialog.Portal>
      <BaseDialog.Backdrop
        className={cn(
          "fixed inset-0 z-50 bg-[var(--cds-backdrop)] backdrop-blur-[1px]",
          "transition-opacity duration-[200ms] ease-[var(--cds-ease-out)]",
          "data-[starting-style]:opacity-0 data-[ending-style]:opacity-0",
        )}
      />
      <BaseDialog.Popup
        data-cds="Dialog"
        className={cn(
          "fixed top-1/2 left-1/2 z-50 w-[min(92vw,440px)] -translate-x-1/2 -translate-y-1/2",
          "rounded-[var(--cds-radius-composer)] bg-surface-3 p-5 text-primary shadow-dialog-ring outline-none",
          "transition-[transform,opacity] duration-[200ms] ease-[var(--cds-ease-out)]",
          "data-[starting-style]:scale-95 data-[starting-style]:opacity-0 data-[ending-style]:scale-95 data-[ending-style]:opacity-0",
          className,
        )}
      >
        {showCloseButton && (
          <BaseDialog.Close
            aria-label="Close dialog"
            className="cds-focus-ring absolute top-3.5 right-3.5 inline-flex h-7 w-7 cursor-pointer items-center justify-center rounded-[var(--cds-radius)] text-muted transition-colors hover:bg-fill-ghost-hover hover:text-primary"
          >
            <X className="h-4 w-4" />
          </BaseDialog.Close>
        )}
        {children}
      </BaseDialog.Popup>
    </BaseDialog.Portal>
  );
}

export function DialogHeader({
  className,
  ...rest
}: HTMLAttributes<HTMLDivElement>) {
  return (
    <div
      className={cn("mb-3 flex flex-col gap-1 pr-6", className)}
      {...rest}
    />
  );
}

export function DialogTitle({
  className,
  ...rest
}: ComponentPropsWithoutRef<typeof BaseDialog.Title>) {
  return (
    <BaseDialog.Title
      className={mergeBaseClassName(
        "text-[15px] leading-[20px] font-semibold text-primary cds-weight-semibold",
        className,
      )}
      {...rest}
    />
  );
}

export function DialogDescription({
  className,
  ...rest
}: ComponentPropsWithoutRef<typeof BaseDialog.Description>) {
  return (
    <BaseDialog.Description
      className={mergeBaseClassName(
        "text-[13px] leading-[19px] text-secondary",
        className,
      )}
      {...rest}
    />
  );
}

export function DialogFooter({
  className,
  ...rest
}: HTMLAttributes<HTMLDivElement>) {
  return (
    <div
      className={cn("mt-4 flex items-center justify-end gap-2", className)}
      {...rest}
    />
  );
}

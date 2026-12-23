import { forwardRef, type InputHTMLAttributes } from "react";
import { cn } from "./cn.js";

export type InputSize = "sm" | "md";
export type InputVariant = "field" | "ghost";

export interface InputProps
  extends Omit<InputHTMLAttributes<HTMLInputElement>, "size"> {
  size?: InputSize;
  variant?: InputVariant;
}

const SIZE_CLASSES: Record<InputSize, string> = {
  sm: "h-[var(--cds-h-control-sm,24px)] px-2 text-[12px] leading-[16px]",
  md: "h-[var(--cds-h-control,28px)] px-2.5 text-[13px] leading-[18px]",
};

const VARIANT_CLASSES: Record<InputVariant, string> = {
  field: cn(
    "rounded-[var(--cds-radius,6px)] bg-[var(--cds-fill-field)]",
    "[box-shadow:inset_0_0_0_var(--cds-ring-inner,0px)_var(--cds-ring-color,var(--cds-border)),0_0_0_var(--cds-ring-outer,1px)_var(--cds-fill-field-ring,var(--cds-border))]",
    "focus-visible:[box-shadow:var(--cds-focus-shadow)] focus:[box-shadow:var(--cds-focus-shadow)]",
  ),
  ghost: "bg-transparent shadow-none focus-visible:outline-none",
};

/**
 * Unified CDS text input primitive with single-stroke outer/dark-inner ring
 * and standard `--cds-focus-shadow` focus glow.
 */
export const Input = forwardRef<HTMLInputElement, InputProps>(function Input(
  {
    size = "md",
    variant = "field",
    className,
    type = "text",
    ...rest
  },
  ref,
) {
  return (
    <input
      ref={ref}
      type={type}
      data-cds="Input"
      data-size={size}
      data-variant={variant}
      className={cn(
        "w-full min-w-0 font-sans text-[var(--cds-text-primary)] placeholder:text-[var(--cds-text-muted)] outline-none transition-[box-shadow,background-color] duration-[var(--cds-dur-fast,60ms)]",
        "disabled:cursor-not-allowed disabled:opacity-45",
        VARIANT_CLASSES[variant],
        variant === "field" && SIZE_CLASSES[size],
        className,
      )}
      {...rest}
    />
  );
});

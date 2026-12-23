import {
  forwardRef,
  type ButtonHTMLAttributes,
  type ReactNode,
} from "react";
import { Loader2 } from "lucide-react";
import { cn } from "./cn.js";
import { Tooltip } from "./Tooltip.js";

export type ButtonVariant =
  | "primary"
  | "secondary"
  | "ghost"
  | "danger"
  | "clay"
  | "brand";

export type ButtonSize = "xs" | "sm" | "md" | "lg";

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant;
  size?: ButtonSize;
  active?: boolean;
  loading?: boolean;
}

const BRAND_VARIANT_CLASS =
  "bg-fill-brand text-on-brand hover:bg-fill-brand-hover shadow-xs";

const VARIANT_CLASSES: Record<ButtonVariant, string> = {
  primary:
    "bg-fill-primary text-on-primary hover:bg-fill-primary-hover shadow-xs",
  secondary:
    "bg-fill-secondary text-primary hover:bg-fill-secondary-hover shadow-field",
  ghost:
    "bg-transparent text-secondary hover:bg-fill-ghost-hover hover:text-primary data-[active=true]:bg-fill-ghost-selected data-[active=true]:text-primary",
  danger: "bg-fill-danger text-on-danger hover:bg-fill-danger-hover shadow-xs",
  clay: BRAND_VARIANT_CLASS,
  brand: BRAND_VARIANT_CLASS,
};

const SIZE_CLASSES: Record<ButtonSize, string> = {
  xs: "h-[var(--cds-h-control-xs)] px-[var(--cds-pad-sm)] text-[length:var(--cds-font-size-footnote)] gap-1 rounded-[var(--cds-radius)]",
  sm: "h-[var(--cds-h-control-sm)] px-[var(--cds-pad-md)] text-[length:var(--cds-font-size-body)] gap-1.5 rounded-[var(--cds-radius)]",
  md: "h-[var(--cds-h-control)] px-[var(--cds-pad-md)] text-[length:var(--cds-font-size-body)] gap-1.5 rounded-[var(--cds-radius)]",
  lg: "h-[var(--cds-h-control-lg)] px-[var(--cds-pad-lg)] text-[length:var(--cds-font-size-heading)] gap-2 rounded-[var(--cds-radius)]",
};

export const Button = forwardRef<HTMLButtonElement, ButtonProps>(function Button(
  {
    variant = "secondary",
    size = "md",
    active = false,
    loading = false,
    disabled,
    className,
    children,
    type = "button",
    ...rest
  },
  ref,
) {
  return (
    <button
      ref={ref}
      type={type}
      disabled={disabled || loading}
      data-cds="Button"
      data-variant={variant}
      data-size={size}
      data-active={active ? "true" : undefined}
      className={cn(
        "cds-btn-squish inline-flex shrink-0 items-center justify-center font-medium whitespace-nowrap select-none cursor-pointer cds-weight-medium",
        "disabled:pointer-events-none disabled:opacity-45",
        variant === "danger" ? "cds-focus-ring-danger" : "cds-focus-ring",
        VARIANT_CLASSES[variant],
        SIZE_CLASSES[size],
        className,
      )}
      {...rest}
    >
      {loading && <Loader2 className="h-3.5 w-3.5 animate-spin shrink-0" />}
      {children}
    </button>
  );
});

export interface IconButtonProps
  extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, "children"> {
  icon: ReactNode;
  label: string;
  tooltip?: ReactNode;
  shortcut?: string;
  tooltipSide?: "top" | "bottom" | "left" | "right";
  variant?: ButtonVariant;
  size?: ButtonSize;
  active?: boolean;
}

const ICON_SIZE_CLASSES: Record<ButtonSize, string> = {
  xs: "h-[var(--cds-h-control-xs)] w-[var(--cds-h-control-xs)] rounded-[var(--cds-radius)]",
  sm: "h-[var(--cds-h-control-sm)] w-[var(--cds-h-control-sm)] rounded-[var(--cds-radius)]",
  md: "h-[var(--cds-h-control)] w-[var(--cds-h-control)] rounded-[var(--cds-radius)]",
  lg: "h-[var(--cds-h-control-lg)] w-[var(--cds-h-control-lg)] rounded-[var(--cds-radius)]",
};

export const IconButton = forwardRef<HTMLButtonElement, IconButtonProps>(
  function IconButton(
    {
      icon,
      label,
      tooltip,
      shortcut,
      tooltipSide = "bottom",
      variant = "ghost",
      size = "sm",
      active = false,
      className,
      type = "button",
      ...rest
    },
    ref,
  ) {
    const button = (
      <button
        ref={ref}
        type={type}
        aria-label={label}
        aria-pressed={active || undefined}
        data-cds="IconButton"
        data-variant={variant}
        data-size={size}
        data-active={active ? "true" : undefined}
        className={cn(
          "cds-btn-squish inline-flex shrink-0 items-center justify-center select-none cursor-pointer",
          "disabled:pointer-events-none disabled:opacity-40",
          variant === "danger" ? "cds-focus-ring-danger" : "cds-focus-ring",
          VARIANT_CLASSES[variant],
          ICON_SIZE_CLASSES[size],
          className,
        )}
        {...rest}
      >
        {icon}
      </button>
    );

    const tooltipContent = tooltip === undefined ? label : tooltip;
    if (!tooltipContent) return button;

    return (
      <Tooltip content={tooltipContent} shortcut={shortcut} side={tooltipSide}>
        {button}
      </Tooltip>
    );
  },
);

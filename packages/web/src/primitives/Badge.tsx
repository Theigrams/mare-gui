import type { HTMLAttributes, ReactNode } from "react";
import { cn } from "./cn.js";

export type BadgeTone =
  | "neutral"
  | "success"
  | "warning"
  | "danger"
  | "brand"
  | "accent"
  | "pro";

export type BadgeShape = "pill" | "tag";

export interface BadgeProps extends HTMLAttributes<HTMLSpanElement> {
  children: ReactNode;
  tone?: BadgeTone;
  size?: "xs" | "sm";
  shape?: BadgeShape;
}

const TONE_CLASSES: Record<BadgeTone, string> = {
  neutral: "bg-alpha-1 text-secondary border-border",
  success:
    "bg-[var(--cds-bg-success)] text-success border-[var(--cds-border-success)]",
  warning:
    "bg-[var(--cds-bg-warning)] text-warning border-[var(--cds-border-warning)]",
  danger:
    "bg-[var(--cds-bg-danger)] text-danger border-[var(--cds-border-danger)]",
  brand:
    "bg-[color-mix(in_srgb,var(--cds-clay)_14%,transparent)] text-clay-emphasized border-[color-mix(in_srgb,var(--cds-clay)_32%,transparent)]",
  accent:
    "bg-[var(--cds-bg-accent)] text-accent border-[var(--cds-border-accent)]",
  pro: "bg-[var(--cds-bg-pro)] text-pro border-[color-mix(in_srgb,var(--cds-text-pro)_30%,transparent)]",
};

const TAG_TONE_CLASSES: Record<BadgeTone, string> = {
  neutral: "bg-alpha-1 text-muted",
  success: "bg-[var(--cds-bg-success)] text-success",
  warning: "bg-[var(--cds-bg-warning)] text-warning",
  danger: "bg-[var(--cds-bg-danger)] text-danger",
  brand:
    "bg-[color-mix(in_srgb,var(--cds-clay)_14%,transparent)] text-clay-emphasized",
  accent: "bg-[var(--cds-bg-accent)] text-accent",
  pro: "bg-[var(--cds-bg-pro)] text-pro",
};

export function Badge({
  children,
  tone = "neutral",
  size = "xs",
  shape = "pill",
  className,
  ...rest
}: BadgeProps) {
  const isTag = shape === "tag";
  return (
    <span
      data-cds="Badge"
      data-tone={tone}
      data-shape={shape}
      className={cn(
        "inline-flex shrink-0 items-center gap-1 whitespace-nowrap",
        isTag
          ? "rounded-[4px] font-normal"
          : "rounded-full border font-medium cds-weight-medium",
        size === "xs"
          ? isTag
            ? "px-1.5 py-[1px] text-[10.5px] leading-[14px]"
            : "px-1.5 py-[1px] text-[11px] leading-[15px]"
          : "px-2 py-0.5 text-[12px] leading-[16px]",
        isTag ? TAG_TONE_CLASSES[tone] : TONE_CLASSES[tone],
        className,
      )}
      {...rest}
    >
      {children}
    </span>
  );
}

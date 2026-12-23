import type { HTMLAttributes, ReactNode } from "react";
import { cn } from "./cn.js";

export interface ShimmerTextProps extends HTMLAttributes<HTMLSpanElement> {
  active?: boolean;
  children: ReactNode;
}

export function ShimmerText({
  active = true,
  children,
  className,
  ...rest
}: ShimmerTextProps) {
  return (
    <span
      data-cds="ShimmerText"
      data-active={active ? "true" : "false"}
      className={cn(
        "cds-shimmer-text",
        active && "cds-shimmer-text-active",
        className,
      )}
      {...rest}
    >
      {children}
    </span>
  );
}

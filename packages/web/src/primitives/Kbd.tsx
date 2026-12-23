import type { HTMLAttributes, ReactNode } from "react";
import { cn } from "./cn.js";

export interface KbdProps extends HTMLAttributes<HTMLElement> {
  children: ReactNode;
}

export function Kbd({ children, className, ...rest }: KbdProps) {
  return (
    <kbd
      className={cn(
        "inline-flex h-[18px] min-w-[18px] shrink-0 items-center justify-center rounded-[5px] border border-border bg-alpha-1 px-1 font-sans text-[10.5px] leading-none font-medium tracking-tight text-muted tabular-nums select-none",
        className,
      )}
      {...rest}
    >
      {children}
    </kbd>
  );
}

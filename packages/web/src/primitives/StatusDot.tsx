import type { HTMLAttributes } from "react";
import type { SessionStatus } from "@mare-gui/contracts";
import { cn } from "./cn.js";

export type StatusDotKind = SessionStatus | "ready" | "clay" | "unread";

export interface StatusDotProps extends HTMLAttributes<HTMLSpanElement> {
  status: StatusDotKind;
  /** Choose between muted pulsing blink (default for running) or clay breathe. */
  animation?: "breathe" | "blink";
  size?: "sm" | "md";
  /** Render the subtle CDS 2.0 working halo ring around an active running dot. */
  showHalo?: boolean;
  label?: string;
}

const DEFAULT_LABELS: Record<StatusDotKind, string> = {
  idle: "Idle",
  running: "Running",
  awaiting_approval: "Awaiting approval",
  error: "Error",
  ready: "Ready",
  clay: "Active",
  unread: "Completed in background",
};

export function StatusDot({
  status,
  animation = "blink",
  size = "sm",
  showHalo = false,
  label,
  className,
  ...rest
}: StatusDotProps) {
  const accessibleLabel = label ?? DEFAULT_LABELS[status];
  const isBreathe = status === "running" && animation === "breathe";

  return (
    <span
      role="status"
      aria-label={accessibleLabel}
      title={accessibleLabel}
      data-cds="StatusDot"
      data-kind={isBreathe ? "clay" : status}
      className={cn(
        "status-dot",
        size === "md" && "!h-2 !w-2",
        className,
      )}
      {...rest}
    >
      {showHalo && (status === "running" || status === "clay") && (
        <span
          aria-hidden="true"
          className="pointer-events-none absolute -inset-[2px] rounded-full bg-muted/30 motion-safe:animate-[cds-working-dot-halo_2.2s_ease-in-out_infinite]"
        />
      )}
    </span>
  );
}

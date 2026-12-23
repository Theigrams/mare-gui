import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";
import { Check, ChevronDown, ChevronRight, Copy, MessageSquare, X } from "lucide-react";
import type {
  ApprovalDecision,
  InlineDiffData,
  InteractionReply,
  JsonRpcId,
  PendingApprovalInteraction,
} from "@mare-gui/contracts";
import { InlineDiffCard } from "../conversation/InlineDiffCard.js";
import { Button } from "../primitives/index.js";

export interface ApprovalCardProps {
  interaction: PendingApprovalInteraction;
  /** True when this card is the topmost active card eligible for card keyboard shortcuts. */
  isPrimary?: boolean;
  onResolve: (requestId: JsonRpcId, reply: InteractionReply) => Promise<void>;
}

const EDITABLE_SELECTOR =
  'input, textarea, select, [contenteditable="true"], [role="textbox"]';

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  if (target.matches(EDITABLE_SELECTOR)) return true;
  return Boolean(target.closest(EDITABLE_SELECTOR));
}

function isMacPlatform(): boolean {
  if (typeof navigator === "undefined") return false;
  return /mac|iphone|ipad|ipod/i.test(
    navigator.platform || navigator.userAgent || "",
  );
}

function attachConnectionGeneration(
  reply: InteractionReply,
  interaction: PendingApprovalInteraction,
): InteractionReply {
  const gen = (interaction as { connectionGeneration?: number })
    .connectionGeneration;
  if (typeof gen === "number") {
    return { ...reply, connectionGeneration: gen } as InteractionReply;
  }
  return reply;
}

function formatJson(value: unknown): string {
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

function abbreviatePath(path: string): string {
  const parts = path.split("/").filter(Boolean);
  if (parts.length <= 2) return path;
  return `…/${parts.slice(-2).join("/")}`;
}

function formatShellArgv(argv?: readonly string[] | null): string | null {
  if (!argv || argv.length === 0) return null;
  return argv
    .map((arg) =>
      /^[a-zA-Z0-9._/:=-]+$/.test(arg) ? arg : JSON.stringify(arg),
    )
    .join(" ");
}

function parseArgumentsObject(
  rawArgs: unknown,
): Record<string, unknown> | null {
  if (!rawArgs) return null;
  if (typeof rawArgs === "object" && !Array.isArray(rawArgs)) {
    return rawArgs as Record<string, unknown>;
  }
  if (typeof rawArgs === "string") {
    try {
      const parsed: unknown = JSON.parse(rawArgs);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      return null;
    }
  }
  return null;
}

function pickArgString(
  obj: Record<string, unknown> | null,
  keys: readonly string[],
): string | undefined {
  if (!obj) return undefined;
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === "string" && val.length > 0) return val;
  }
  return undefined;
}

function extractPathFromUnifiedDiff(patch: string): string | undefined {
  const match = patch.match(/^\+\+\+\s+(?:b\/)?([^\t\r\n]+)/m);
  if (match && match[1] && match[1] !== "/dev/null") {
    return match[1].trim();
  }
  const minusMatch = patch.match(/^---\s+(?:a\/)?([^\t\r\n]+)/m);
  if (minusMatch && minusMatch[1] && minusMatch[1] !== "/dev/null") {
    return minusMatch[1].trim();
  }
  return undefined;
}

/**
 * Extracts structured `InlineDiffData` from an approval interaction (either
 * from `interaction.diff` or from edit/write/apply_patch tool arguments) so
 * `ApprovalCard` can render a rich line-numbered `InlineDiffCard` preview.
 */
export function extractApprovalDiff(
  interaction: Pick<PendingApprovalInteraction, "tool" | "arguments" | "diff">,
): InlineDiffData | null {
  const args = parseArgumentsObject(interaction.arguments);
  const toolLower = (interaction.tool ?? "").trim().toLowerCase();
  const argPath = pickArgString(args, [
    "path",
    "file_path",
    "filePath",
    "target_file",
    "TargetFile",
    "filename",
  ]);

  // 1. Explicit unified diff string on the approval payload
  if (typeof interaction.diff === "string" && interaction.diff.trim().length > 0) {
    return {
      path: argPath ?? extractPathFromUnifiedDiff(interaction.diff) ?? "Changes",
      patch: interaction.diff,
    };
  }

  if (!args) return null;

  // 2. Patch argument (`apply_patch` / `patch`)
  const argPatch = pickArgString(args, ["patch", "diff", "unified_diff"]);
  if (argPatch && argPatch.trim().length > 0) {
    return {
      path: argPath ?? extractPathFromUnifiedDiff(argPatch) ?? "Patch",
      patch: argPatch,
    };
  }

  // 3. Edit old/new replacement arguments (`edit`, `edit_file`, etc.)
  const hasOld =
    typeof args.old_string === "string" ||
    typeof args.old_text === "string" ||
    typeof args.oldText === "string";
  const hasNew =
    typeof args.new_string === "string" ||
    typeof args.new_text === "string" ||
    typeof args.newText === "string";
  if (hasOld || hasNew) {
    const oldText =
      typeof args.old_string === "string"
        ? args.old_string
        : typeof args.old_text === "string"
          ? args.old_text
          : typeof args.oldText === "string"
            ? args.oldText
            : "";
    const newText =
      typeof args.new_string === "string"
        ? args.new_string
        : typeof args.new_text === "string"
          ? args.new_text
          : typeof args.newText === "string"
            ? args.newText
            : "";
    return {
      path: argPath ?? (interaction.tool || "Edit"),
      oldText,
      newText,
    };
  }

  // 4. Write/create file content (`write`, `write_file`, or `content` + path)
  const content =
    typeof args.content === "string"
      ? args.content
      : typeof args.text === "string" &&
          (toolLower.includes("write") || toolLower.includes("create"))
        ? args.text
        : undefined;
  if (content !== undefined && argPath) {
    return {
      path: argPath,
      oldText: "",
      newText: content,
    };
  }

  return null;
}

/**
 * Clean-room Claude 3P `epitaxy-approval-card`:
 * Quiet `bg-surface-panel`, `rounded-[10px]`, `p-[12px] gap-[10px]`, `shadow-panel-sm`.
 * Keyboard safety: auto-focuses card container, requires Cmd/Ctrl+Enter inside the
 * card to approve (NEVER bare Enter from outside the card), and supports optional
 * custom deny reasons plus rich `InlineDiffCard` previews for file edits/writes.
 */
export function ApprovalCard({
  interaction,
  isPrimary = true,
  onResolve,
}: ApprovalCardProps) {
  const cardRef = useRef<HTMLDivElement | null>(null);
  const denyInputRef = useRef<HTMLInputElement | null>(null);
  const [submitting, setSubmitting] = useState<ApprovalDecision | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [showDenyReason, setShowDenyReason] = useState(false);
  const [denyReason, setDenyReason] = useState("");

  const approvalDiff = useMemo(
    () => extractApprovalDiff(interaction),
    [interaction],
  );

  // Tuck raw JSON arguments into a collapsed section whenever a command or rich diff preview is shown
  const [showArgs, setShowArgs] = useState(
    !interaction.command && !approvalDiff,
  );

  useEffect(() => {
    setShowArgs(!interaction.command && !approvalDiff);
  }, [interaction.requestId, interaction.command, approvalDiff]);

  // Auto-focus the approval card container on mount so card-scoped shortcuts work safely
  useEffect(() => {
    if (!isPrimary) return;
    cardRef.current?.focus({ preventScroll: true });
  }, [isPrimary, interaction.requestId]);

  useEffect(() => {
    if (showDenyReason) {
      denyInputRef.current?.focus();
    }
  }, [showDenyReason]);

  const formattedArgs = useMemo(() => {
    if (interaction.arguments === undefined || interaction.arguments === null) {
      return null;
    }
    if (
      typeof interaction.arguments === "object" &&
      Object.keys(interaction.arguments as Record<string, unknown>).length === 0
    ) {
      return null;
    }
    return formatJson(interaction.arguments);
  }, [interaction.arguments]);

  const decide = useCallback(
    async (decision: ApprovalDecision, customReason?: string) => {
      if (submitting) return;
      setSubmitting(decision);
      setError(null);
      try {
        const trimmedReason = (customReason ?? denyReason).trim();
        const reply: InteractionReply =
          decision === "allow_session"
            ? {
                kind: "approval",
                decision,
                scope: "session",
                ...(interaction.requestedPermissions
                  ? { permissions: interaction.requestedPermissions }
                  : {}),
              }
            : decision === "allow_amend"
              ? {
                  kind: "approval",
                  decision,
                  amendment: interaction.proposedAmendment,
                }
              : decision === "deny"
                ? {
                    kind: "approval",
                    decision,
                    reason: trimmedReason || "Denied by user",
                  }
                : {
                    kind: "approval",
                    decision,
                    scope: interaction.scope ?? "turn",
                    ...(interaction.requestedPermissions
                      ? { permissions: interaction.requestedPermissions }
                      : {}),
                  };

        await onResolve(
          interaction.requestId,
          attachConnectionGeneration(reply, interaction),
        );
      } catch (err) {
        setError(
          err instanceof Error ? err.message : "Failed to send approval reply",
        );
        setSubmitting(null);
      }
    },
    [submitting, onResolve, interaction, denyReason],
  );

  // Strictly card-scoped keyboard handler:
  // - ONLY fires when focus is inside this card (never hijacks keys from outside!)
  // - Requires Cmd+Enter / Ctrl+Enter to approve (NEVER bare Enter!)
  // - Escape inside the card denies (or closes the optional deny-reason input first)
  const handleCardKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLDivElement>) => {
      if (!isPrimary || submitting) return;
      if (event.defaultPrevented) return;
      if (event.nativeEvent.isComposing || event.keyCode === 229) return;

      const inEditable = isEditableTarget(event.target);

      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        if (inEditable && showDenyReason) {
          setShowDenyReason(false);
          cardRef.current?.focus({ preventScroll: true });
          return;
        }
        void decide("deny");
        return;
      }

      if (inEditable) {
        // Inside the optional deny reason input, Enter submits the denial with reason
        if (event.key === "Enter" && !event.shiftKey && !event.altKey) {
          event.preventDefault();
          event.stopPropagation();
          void decide("deny", denyReason);
        }
        return;
      }

      if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
        event.preventDefault();
        event.stopPropagation();
        if (event.shiftKey) {
          void decide("allow_session");
        } else {
          void decide("allow");
        }
      }
    },
    [isPrimary, submitting, showDenyReason, denyReason, decide],
  );

  const effectiveCommand =
    interaction.command?.trim()
      ? interaction.command
      : formatShellArgv(interaction.commandArgv);

  const handleCopyCommand = () => {
    const text = effectiveCommand ?? formattedArgs ?? "";
    if (!text) return;
    void navigator.clipboard?.writeText(text);
    setCopied(true);
    window.setTimeout(() => setCopied(false), 2500);
  };

  const toolName = interaction.tool ?? interaction.host ?? interaction.approvalKind;
  const isNetwork = interaction.approvalKind === "network";
  const isCommand = Boolean(effectiveCommand);
  const perms = interaction.requestedPermissions;
  const originLabel = interaction.origin
    ? (interaction.origin.label ??
      interaction.origin.name ??
      interaction.origin.subagentId ??
      interaction.origin.agentId)
    : undefined;
  const originTask = interaction.origin?.task;
  const allowShortcutHint = isMacPlatform() ? "⌘↵" : "Ctrl+↵";

  return (
    <div
      ref={cardRef}
      tabIndex={-1}
      onKeyDown={handleCardKeyDown}
      data-cds="ApprovalCard"
      role="region"
      aria-label={`Approval required for ${toolName}`}
      className="epitaxy-approval-card relative isolate flex flex-col gap-[10px] p-[12px] outline-none focus-visible:ring-1 focus-visible:ring-[var(--cds-fill-accent,#2a78d6)]"
    >
      {/* Clean single-line natural prose header */}
      <div className="flex items-baseline justify-between gap-2">
        <div className="min-w-0 flex-1 text-[13px] leading-[18px] text-[var(--cds-text-secondary)]">
          {isNetwork ? (
            <>
              Allow network access to{" "}
              <span className="font-mono font-medium text-[var(--cds-text-primary)]">
                {interaction.host ?? toolName}
              </span>
              ?
            </>
          ) : isCommand ? (
            <>
              Allow Mare to{" "}
              <span className="font-medium text-[var(--cds-text-primary)]">
                run
              </span>{" "}
              this command?
            </>
          ) : (
            <>
              Allow Mare to use{" "}
              <span className="font-mono font-medium text-[var(--cds-text-primary)]">
                {toolName}
              </span>
              ?
            </>
          )}
          {originLabel && (
            <span
              data-testid="approval-origin-badge"
              title={
                originTask
                  ? `Subagent task: ${originTask}`
                  : `Subagent: ${originLabel}`
              }
              className="ml-2 inline-flex items-center rounded-[4px] bg-[var(--cds-fill-ghost-hover,rgba(11,11,11,0.06))] px-1.5 py-[1px] font-mono text-[11px] font-normal text-[var(--cds-text-secondary)]"
            >
              subagent:{originLabel}
            </span>
          )}
          {interaction.unconfined && (
            <span className="ml-2 text-[11px] font-medium text-[var(--cds-text-danger)]">
              Unconfined
            </span>
          )}
        </div>

        {interaction.cwd && (
          <span
            title={interaction.cwd}
            className="hidden shrink-0 font-mono text-[11px] text-[var(--cds-text-muted)] sm:inline"
          >
            {abbreviatePath(interaction.cwd)}
          </span>
        )}
      </div>

      {/* Optional subagent task subtitle */}
      {originTask && (
        <p className="-mt-1 truncate text-[11.5px] leading-[16px] text-[var(--cds-text-muted)]">
          Task: {originTask}
        </p>
      )}

      {/* Optional concise reason */}
      {interaction.reason && (
        <p className="-mt-1 text-[12.5px] leading-[17px] text-[var(--cds-text-secondary)]">
          {interaction.reason}
        </p>
      )}

      {/* Clean inset command surface with floating hover copy button */}
      {effectiveCommand && (
        <div className="epitaxy-card-outline group relative rounded-[6px] bg-[var(--cds-surface-0)] px-3 py-2">
          <pre className="max-h-36 overflow-auto pr-7 font-mono text-[12px] leading-[17px] text-[var(--cds-text-primary)]">
            {effectiveCommand}
          </pre>
          <button
            type="button"
            onClick={handleCopyCommand}
            aria-label="Copy command"
            title={copied ? "Copied" : "Copy command"}
            className="absolute top-1.5 right-1.5 inline-flex h-[22px] w-[22px] items-center justify-center rounded-[5px] text-[var(--cds-text-muted)] opacity-0 transition hover:bg-[var(--cds-fill-ghost-hover)] hover:text-[var(--cds-text-primary)] group-hover:opacity-100 focus-visible:opacity-100"
          >
            {copied ? (
              <Check className="mare-saved-check h-3 w-3 text-[var(--cds-text-success)]" />
            ) : (
              <Copy className="h-3 w-3" />
            )}
          </button>
        </div>
      )}

      {/* Rich line-numbered diff preview for edit / write / apply_patch approvals */}
      {approvalDiff && (
        <div data-testid="approval-diff-preview" className="max-h-60 overflow-auto">
          <InlineDiffCard
            diff={approvalDiff}
            workspaceRoot={interaction.cwd}
            defaultExpanded
          />
        </div>
      )}

      {/* Collapsible raw JSON arguments (collapsed by default when diff or command is shown) */}
      {formattedArgs && (
        <div className="epitaxy-card-outline overflow-hidden rounded-[6px] bg-[var(--cds-surface-0)]">
          <button
            type="button"
            onClick={() => setShowArgs((v) => !v)}
            aria-expanded={showArgs}
            className="flex w-full cursor-pointer items-center justify-between px-2.5 py-1 text-left text-[11.5px] text-[var(--cds-text-muted)] transition hover:text-[var(--cds-text-primary)]"
          >
            <span className="inline-flex items-center gap-1">
              {showArgs ? (
                <ChevronDown className="h-3 w-3" />
              ) : (
                <ChevronRight className="h-3 w-3" />
              )}
              Arguments
            </span>
          </button>
          {showArgs && (
            <pre className="max-h-40 overflow-auto border-t border-[var(--cds-border)] px-3 py-2 font-mono text-[11.5px] leading-[17px] text-[var(--cds-text-secondary)]">
              {formattedArgs}
            </pre>
          )}
        </div>
      )}

      {/* Requested permissions summary */}
      {perms && (
        <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-[var(--cds-text-muted)]">
          <span>Scope:</span>
          {perms.read && perms.read.length > 0 && (
            <span className="font-mono text-[var(--cds-text-secondary)]">
              read({perms.read.join(", ")})
            </span>
          )}
          {perms.write && perms.write.length > 0 && (
            <span className="font-mono text-[var(--cds-text-warning)]">
              write({perms.write.join(", ")})
            </span>
          )}
          {perms.network && (
            <span className="font-mono text-[var(--cds-text-accent)]">
              network(
              {Array.isArray(perms.network)
                ? perms.network.join(", ")
                : "enabled"}
              )
            </span>
          )}
        </div>
      )}

      {/* Optional compact inline deny reason input */}
      {showDenyReason && (
        <div className="flex items-center gap-1.5">
          <input
            ref={denyInputRef}
            type="text"
            value={denyReason}
            disabled={submitting !== null}
            onChange={(e) => setDenyReason(e.target.value)}
            placeholder="Deny with reason… (Enter to deny)"
            aria-label="Reason for denying approval"
            className="h-[28px] min-w-0 flex-1 rounded-[var(--cds-radius,6px)] border border-[var(--cds-border)] bg-[var(--cds-surface-0)] px-2.5 text-[12px] text-[var(--cds-text-primary)] placeholder:text-[var(--cds-text-muted)] outline-none focus:border-[var(--cds-fill-accent,#2a78d6)]"
          />
          <button
            type="button"
            disabled={submitting !== null}
            onClick={() => {
              setShowDenyReason(false);
              setDenyReason("");
            }}
            aria-label="Cancel deny reason"
            className="inline-flex h-[26px] w-[26px] shrink-0 cursor-pointer items-center justify-center rounded-[5px] text-[var(--cds-text-muted)] transition hover:bg-[var(--cds-fill-ghost-hover)] hover:text-[var(--cds-text-primary)]"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}

      {error && (
        <div className="flex items-center justify-between gap-2 rounded-[6px] bg-[var(--cds-bg-danger)] px-2.5 py-1.5 text-xs text-[var(--cds-text-danger)]">
          <span>{error}</span>
          <button
            type="button"
            onClick={() => setError(null)}
            className="rounded p-0.5 hover:opacity-80"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}

      {/* Inline action button row (no border-t, no shaded footer bar) */}
      <div className="flex flex-wrap items-center justify-between gap-1.5 pt-0.5">
        {!showDenyReason ? (
          <button
            type="button"
            disabled={submitting !== null}
            onClick={() => setShowDenyReason(true)}
            className="inline-flex cursor-pointer items-center gap-1 rounded-[var(--cds-radius,6px)] px-1.5 py-1 text-[11.5px] font-normal text-[var(--cds-text-muted)] transition hover:bg-[var(--cds-fill-ghost-hover)] hover:text-[var(--cds-text-secondary)] disabled:opacity-40"
          >
            <MessageSquare className="h-3 w-3" />
            <span>Deny with reason…</span>
          </button>
        ) : (
          <span />
        )}

        <div className="flex flex-wrap items-center justify-end gap-1.5">
          <Button
            variant="secondary"
            size="sm"
            disabled={submitting !== null}
            onClick={() => void decide("deny", denyReason)}
            className="font-normal"
          >
            <span>{submitting === "deny" ? "Denying…" : "Deny"}</span>
            {isPrimary && (
              <span className="font-mono text-[10.5px] text-[var(--cds-text-muted)]">
                Esc
              </span>
            )}
          </Button>

          {interaction.proposedAmendment !== undefined && (
            <Button
              variant="secondary"
              size="sm"
              disabled={submitting !== null}
              onClick={() => void decide("allow_amend")}
              className="font-normal"
            >
              <span>
                {submitting === "allow_amend" ? "Saving…" : "Allow & remember"}
              </span>
            </Button>
          )}

          <Button
            variant="secondary"
            size="sm"
            disabled={submitting !== null}
            onClick={() => void decide("allow_session")}
            className="font-normal"
          >
            <span>
              {submitting === "allow_session"
                ? "Allowing…"
                : "Allow for session"}
            </span>
          </Button>

          <Button
            variant="primary"
            size="sm"
            disabled={submitting !== null}
            onClick={() => void decide("allow")}
          >
            <span>{submitting === "allow" ? "Allowing…" : "Allow once"}</span>
            {isPrimary && (
              <span className="font-mono text-[10.5px] opacity-70">
                {allowShortcutHint}
              </span>
            )}
          </Button>
        </div>
      </div>
    </div>
  );
}

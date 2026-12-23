import { useCallback, useEffect, useState } from "react";
import type {
  SubagentActions,
  SubagentSummary,
  SubagentTranscriptSnapshot,
} from "@mare-gui/contracts";
import {
  AlertCircle,
  Bot,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Loader2,
  RefreshCw,
  Send,
  Square,
  XCircle,
} from "lucide-react";
import {
  cn,
  Collapsible,
  CollapsiblePanel,
  CollapsibleTrigger,
  IconButton,
} from "../primitives/index.js";
import { emitToast, formatUserError } from "../store/errors.js";

export interface SubagentsCardProps {
  sessionId: string;
  subagents: readonly SubagentSummary[];
  actions?: SubagentActions;
}

function formatCompactTokens(n?: number): string {
  if (!n || n <= 0) return "0";
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(Math.round(n));
}

function StatusIcon({ status }: { status: SubagentSummary["status"] }) {
  switch (status) {
    case "running":
      return (
        <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-[var(--cds-clay,#d97757)]" />
      );
    case "completed":
      return (
        <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-[var(--cds-text-success,#006300)]" />
      );
    case "failed":
      return (
        <AlertCircle className="h-3.5 w-3.5 shrink-0 text-[var(--cds-text-danger,#c9372c)]" />
      );
    case "cancelled":
    case "interrupted":
      return <XCircle className="h-3.5 w-3.5 shrink-0 text-muted" />;
  }
}

export function SubagentsCard({
  sessionId,
  subagents,
  actions,
}: SubagentsCardProps) {
  const runningCount = subagents.filter((s) => s.status === "running").length;
  const [open, setOpen] = useState(subagents.length > 0);
  const [refreshing, setRefreshing] = useState(false);
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [transcriptById, setTranscriptById] = useState<
    Record<string, SubagentTranscriptSnapshot>
  >({});
  const [loadingTranscriptId, setLoadingTranscriptId] = useState<string | null>(
    null,
  );
  const [promptDraftById, setPromptDraftById] = useState<
    Record<string, string>
  >({});
  const [busyActionId, setBusyActionId] = useState<string | null>(null);

  // Auto-open when the first subagent appears in the session
  useEffect(() => {
    if (subagents.length > 0) {
      setOpen(true);
    }
  }, [subagents.length]);

  // Clear local transcript cache when switching sessions
  useEffect(() => {
    setExpandedId(null);
    setTranscriptById({});
    setPromptDraftById({});
  }, [sessionId]);

  const loadTranscript = useCallback(
    async (subagentId: string) => {
      if (!actions) return;
      setLoadingTranscriptId(subagentId);
      try {
        const snap = await actions.getTranscript(sessionId, subagentId);
        setTranscriptById((prev) => ({ ...prev, [subagentId]: snap }));
      } catch (err) {
        emitToast({
          tone: "error",
          message: formatUserError(err, "Failed to load subagent transcript."),
        });
      } finally {
        setLoadingTranscriptId((cur) => (cur === subagentId ? null : cur));
      }
    },
    [actions, sessionId],
  );

  const handleToggleExpand = useCallback(
    (subagentId: string) => {
      if (expandedId === subagentId) {
        setExpandedId(null);
        return;
      }
      setExpandedId(subagentId);
      void loadTranscript(subagentId);
    },
    [expandedId, loadTranscript],
  );

  const handleRefreshList = useCallback(async () => {
    if (!actions || refreshing) return;
    setRefreshing(true);
    try {
      await actions.listSubagents(sessionId);
      if (expandedId) {
        await loadTranscript(expandedId);
      }
    } catch (err) {
      emitToast({
        tone: "error",
        message: formatUserError(err, "Failed to refresh subagents."),
      });
    } finally {
      setRefreshing(false);
    }
  }, [actions, expandedId, loadTranscript, refreshing, sessionId]);

  const handleCancel = useCallback(
    async (subagentId: string) => {
      if (!actions?.cancelSubagent || busyActionId) return;
      setBusyActionId(subagentId);
      try {
        await actions.cancelSubagent(sessionId, subagentId);
      } catch (err) {
        emitToast({
          tone: "error",
          message: formatUserError(err, "Failed to cancel subagent."),
        });
      } finally {
        setBusyActionId(null);
      }
    },
    [actions, busyActionId, sessionId],
  );

  const handleSubmitPrompt = useCallback(
    async (sub: SubagentSummary) => {
      const text = (promptDraftById[sub.subagentId] ?? "").trim();
      if (!text || busyActionId) return;
      const isRunning = sub.status === "running";
      if (isRunning && !actions?.steerSubagent) return;
      if (!isRunning && !actions?.resumeSubagent) return;

      setBusyActionId(sub.subagentId);
      try {
        if (isRunning) {
          await actions!.steerSubagent!(sessionId, sub.subagentId, text);
        } else {
          await actions!.resumeSubagent!(sessionId, sub.subagentId, text);
        }
        setPromptDraftById((prev) => ({ ...prev, [sub.subagentId]: "" }));
        if (expandedId === sub.subagentId) {
          void loadTranscript(sub.subagentId);
        }
      } catch (err) {
        emitToast({
          tone: "error",
          message: formatUserError(
            err,
            isRunning
              ? "Failed to steer subagent."
              : "Failed to resume subagent.",
          ),
        });
      } finally {
        setBusyActionId(null);
      }
    },
    [actions, busyActionId, expandedId, loadTranscript, promptDraftById, sessionId],
  );

  // Order running subagents first, then most recently started
  const sorted = [...subagents].sort((a, b) => {
    if (a.status === "running" && b.status !== "running") return -1;
    if (b.status === "running" && a.status !== "running") return 1;
    return (b.startedAtMs ?? 0) - (a.startedAtMs ?? 0);
  });

  return (
    <Collapsible
      open={open}
      onOpenChange={setOpen}
      data-cds="SubagentsCard"
      className="overflow-hidden rounded-[var(--cds-radius-card)] bg-surface-2 shadow-card-ring"
    >
      <div className="flex h-[34px] items-center justify-between pr-1.5">
        <CollapsibleTrigger className="flex h-full min-w-0 flex-1 items-center justify-between gap-2 px-3 text-[12.5px] font-medium text-primary hover:bg-fill-ghost-hover cds-weight-medium">
          <span className="flex items-center gap-1.5">
            <ChevronRight
              className={cn(
                "h-3.5 w-3.5 text-muted transition-transform duration-150",
                open && "rotate-90",
              )}
            />
            <Bot className="h-3.5 w-3.5 text-muted" />
            <span>Subagents</span>
          </span>
          <span className="font-mono text-[11px] font-normal text-muted tabular-nums">
            {runningCount > 0 ? (
              <span className="text-[var(--cds-clay,#d97757)]">
                {runningCount} running
              </span>
            ) : (
              `${subagents.length}`
            )}
          </span>
        </CollapsibleTrigger>

        {actions && (
          <IconButton
            icon={
              <RefreshCw
                className={cn("h-3 w-3", refreshing && "animate-spin")}
              />
            }
            label="Refresh subagents"
            tooltip="Refresh subagents"
            size="xs"
            onClick={() => void handleRefreshList()}
          />
        )}
      </div>

      <CollapsiblePanel>
        <div
          className="flex flex-col gap-1.5 p-2"
          style={{ borderTop: "0.5px solid var(--cds-divider)" }}
        >
          {sorted.length === 0 ? (
            <div className="px-2 py-2.5 text-center text-[11.5px] text-muted">
              No subagents in this session yet.
            </div>
          ) : (
            sorted.map((sub) => {
              const title = sub.label || sub.name || sub.subagentId;
              const isExpanded = expandedId === sub.subagentId;
              const transcript = transcriptById[sub.subagentId];
              const isLoadingTranscript = loadingTranscriptId === sub.subagentId;
              const isBusy = busyActionId === sub.subagentId;
              const isRunning = sub.status === "running";
              const canSteer = isRunning && Boolean(actions?.steerSubagent);
              const canResume = !isRunning && Boolean(actions?.resumeSubagent);
              const draft = promptDraftById[sub.subagentId] ?? "";

              return (
                <div
                  key={sub.subagentId}
                  data-testid={`subagent-row-${sub.subagentId}`}
                  className="rounded-[6px] bg-surface-1 px-2.5 py-2 shadow-card-ring"
                >
                  <div className="flex items-start justify-between gap-2">
                    <button
                      type="button"
                      onClick={() => handleToggleExpand(sub.subagentId)}
                      className="cds-focus-ring flex min-w-0 flex-1 cursor-pointer items-start gap-1.5 text-left outline-none"
                    >
                      <span className="mt-[2px]">
                        <StatusIcon status={sub.status} />
                      </span>
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-1.5">
                          <span className="truncate text-[12px] text-primary">
                            {title}
                          </span>
                          {sub.type && (
                            <span className="shrink-0 rounded-[4px] bg-alpha-1 px-1 py-[1px] font-mono text-[10px] text-muted">
                              {sub.type}
                            </span>
                          )}
                        </div>
                        {(sub.lastAction || sub.task) && (
                          <div className="mt-0.5 truncate text-[11px] text-muted">
                            {sub.lastAction ?? sub.task}
                          </div>
                        )}
                      </div>
                    </button>

                    <div className="flex shrink-0 items-center gap-1">
                      {isRunning && actions?.cancelSubagent && (
                        <IconButton
                          icon={<Square className="h-3 w-3" />}
                          label={`Cancel ${title}`}
                          tooltip="Cancel subagent"
                          size="xs"
                          disabled={isBusy}
                          onClick={() => void handleCancel(sub.subagentId)}
                        />
                      )}
                      <button
                        type="button"
                        onClick={() => handleToggleExpand(sub.subagentId)}
                        aria-label={
                          isExpanded ? "Collapse transcript" : "Inspect transcript"
                        }
                        className="inline-flex h-5 w-5 cursor-pointer items-center justify-center rounded-[4px] text-muted hover:bg-fill-ghost-hover hover:text-primary"
                      >
                        {isExpanded ? (
                          <ChevronDown className="h-3.5 w-3.5" />
                        ) : (
                          <ChevronRight className="h-3.5 w-3.5" />
                        )}
                      </button>
                    </div>
                  </div>

                  {/* Compact live stats row */}
                  {(sub.toolCount !== undefined ||
                    sub.tokens !== undefined ||
                    sub.outputTruncated ||
                    sub.errorMessage) && (
                    <div className="mt-1.5 flex flex-wrap items-center gap-x-2.5 gap-y-1 font-mono text-[10.5px] text-muted tabular-nums">
                      {sub.toolCount !== undefined && (
                        <span>
                          {sub.toolCount}{" "}
                          {sub.toolCount === 1 ? "tool" : "tools"}
                        </span>
                      )}
                      {sub.tokens !== undefined && (
                        <span>{formatCompactTokens(sub.tokens)} tok</span>
                      )}
                      {sub.outputTruncated && (
                        <span className="text-[var(--cds-text-warning,#9a5b13)]">
                          truncated
                        </span>
                      )}
                      {sub.errorMessage && (
                        <span
                          title={sub.errorMessage}
                          className="truncate text-[var(--cds-text-danger,#c9372c)]"
                        >
                          {sub.errorMessage}
                        </span>
                      )}
                    </div>
                  )}

                  {/* Expanded transcript + steer/resume controls */}
                  {isExpanded && (
                    <div
                      className="mt-2 flex flex-col gap-2 pt-2"
                      style={{ borderTop: "0.5px solid var(--cds-divider)" }}
                    >
                      <div className="flex items-center justify-between text-[11px] text-muted">
                        <span>
                          Transcript
                          {transcript
                            ? ` (${transcript.entries.length} ${transcript.entries.length === 1 ? "entry" : "entries"})`
                            : ""}
                        </span>
                        {actions && (
                          <button
                            type="button"
                            disabled={isLoadingTranscript}
                            onClick={() => void loadTranscript(sub.subagentId)}
                            className="inline-flex cursor-pointer items-center gap-1 text-[11px] text-secondary hover:text-primary disabled:opacity-50"
                          >
                            <RefreshCw
                              className={cn(
                                "h-3 w-3",
                                isLoadingTranscript && "animate-spin",
                              )}
                            />
                            Refresh
                          </button>
                        )}
                      </div>

                      {isLoadingTranscript && !transcript ? (
                        <div className="flex items-center gap-1.5 py-2 text-[11.5px] text-muted">
                          <Loader2 className="h-3 w-3 animate-spin" />
                          Loading transcript…
                        </div>
                      ) : transcript && transcript.entries.length > 0 ? (
                        <div className="flex max-h-52 flex-col gap-1.5 overflow-y-auto rounded-[5px] bg-surface-2 p-2 text-[11.5px]">
                          {transcript.entries.map((entry) => (
                            <div
                              key={entry.id}
                              className="flex flex-col gap-0.5"
                            >
                              <span className="font-mono text-[10px] uppercase text-muted">
                                {entry.toolName
                                  ? `${entry.role}:${entry.toolName}`
                                  : entry.role}
                              </span>
                              <pre
                                className={cn(
                                  "whitespace-pre-wrap break-words font-sans text-[11.5px] leading-[16px]",
                                  entry.isError
                                    ? "text-[var(--cds-text-danger,#c9372c)]"
                                    : "text-primary",
                                )}
                              >
                                {entry.text}
                              </pre>
                            </div>
                          ))}
                        </div>
                      ) : (
                        <div className="rounded-[5px] bg-surface-2 px-2.5 py-2 text-[11.5px] text-muted">
                          {sub.textPreview || "No transcript entries available."}
                        </div>
                      )}

                      {(canSteer || canResume) && (
                        <form
                          onSubmit={(e) => {
                            e.preventDefault();
                            void handleSubmitPrompt(sub);
                          }}
                          className="flex items-center gap-1.5"
                        >
                          <input
                            type="text"
                            value={draft}
                            disabled={isBusy}
                            onChange={(e) =>
                              setPromptDraftById((prev) => ({
                                ...prev,
                                [sub.subagentId]: e.target.value,
                              }))
                            }
                            placeholder={
                              isRunning
                                ? "Steer running subagent…"
                                : "Follow up to resume subagent…"
                            }
                            className="cds-focus-ring h-[26px] min-w-0 flex-1 rounded-[5px] bg-surface-2 px-2 text-[11.5px] text-primary placeholder:text-muted outline-none"
                            style={{
                              border: "0.5px solid var(--cds-border)",
                            }}
                          />
                          <button
                            type="submit"
                            disabled={isBusy || draft.trim().length === 0}
                            title={isRunning ? "Steer subagent" : "Resume subagent"}
                            className="cds-focus-ring inline-flex h-[26px] shrink-0 cursor-pointer items-center gap-1 rounded-[5px] bg-[var(--cds-fill-accent,#2a78d6)] px-2 text-[11px] font-medium text-white disabled:cursor-not-allowed disabled:opacity-45"
                          >
                            {isBusy ? (
                              <Loader2 className="h-3 w-3 animate-spin" />
                            ) : (
                              <Send className="h-3 w-3" />
                            )}
                            <span>{isRunning ? "Steer" : "Resume"}</span>
                          </button>
                        </form>
                      )}
                    </div>
                  )}
                </div>
              );
            })
          )}
        </div>
      </CollapsiblePanel>
    </Collapsible>
  );
}

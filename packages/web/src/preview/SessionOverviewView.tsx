import { useMemo, useState } from "react";
import type { ConversationView, SubagentActions } from "@mare-gui/contracts";
import {
  ChevronRight,
  ExternalLink,
  FileCode2,
  Loader2,
  Minimize2,
} from "lucide-react";
import {
  cn,
  Collapsible,
  CollapsiblePanel,
  CollapsibleTrigger,
  IconButton,
} from "../primitives/index.js";
import { SubagentsCard } from "./SubagentsCard.js";
import {
  formatParentDirForDisplay,
  splitPath,
} from "./sessionOverviewUtils.js";

export interface SessionOverviewViewProps {
  conversation?: ConversationView | null;
  workspaceRoot: string | null;
  subagentActions?: SubagentActions;
  onCompactSession?: () => Promise<unknown> | void;
  onOpenFileInPane?: (filePath: string) => void;
  onOpenInEditor?: (filePath: string, line?: number) => void;
}

interface TouchedFileSummary {
  path: string;
  absPath: string;
  ops: number;
  lastTool: string;
  additions: number;
  deletions: number;
}

function formatTokens(n?: number): string {
  if (!n || n <= 0) return "0";
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(Math.round(n));
}

function extractUsageCost(usage: ConversationView["usage"]): number | undefined {
  if (!usage) return undefined;
  const record = usage as unknown as Record<string, unknown>;
  if (typeof record.costUsd === "number") return record.costUsd;
  if (typeof record.cost === "number") return record.cost;
  return undefined;
}

function formatCost(usd?: number): string {
  if (usd === undefined || usd === null || !Number.isFinite(usd)) return "—";
  if (usd === 0) return "$0.00";
  if (usd < 0.01) return `$${usd.toFixed(4)}`;
  return `$${usd.toFixed(2)}`;
}

function resolveAbsPath(workspaceRoot: string | null, filePath: string): string {
  if (filePath.startsWith("/") || !workspaceRoot) return filePath;
  return `${workspaceRoot.replace(/\/+$/, "")}/${filePath.replace(/^\.\//, "")}`;
}

function makeRelative(workspaceRoot: string | null, filePath: string): string {
  if (!workspaceRoot) return filePath;
  const prefix = `${workspaceRoot.replace(/\/+$/, "")}/`;
  return filePath.startsWith(prefix) ? filePath.slice(prefix.length) : filePath;
}

function extractFilePathFromToolArgs(argsText?: string): string | null {
  if (!argsText) return null;
  try {
    const parsed = JSON.parse(argsText) as Record<string, unknown>;
    for (const key of ["path", "file_path", "filePath", "target_file"]) {
      const val = parsed[key];
      if (typeof val === "string" && val.trim().length > 0) {
        return val.trim();
      }
    }
  } catch {
    // ignore partial/invalid JSON
  }
  return null;
}

export function SessionOverviewView({
  conversation,
  workspaceRoot,
  subagentActions,
  onCompactSession,
  onOpenFileInPane,
  onOpenInEditor,
}: SessionOverviewViewProps) {
  const [contextOpen, setContextOpen] = useState(true);
  const [statsOpen, setStatsOpen] = useState(false);
  const [filesOpen, setFilesOpen] = useState(true);
  const [compacting, setCompacting] = useState(false);

  const stats = useMemo(() => {
    const items = conversation?.items ?? [];
    let userTurns = 0;
    let assistantMsgs = 0;
    let toolCalls = 0;
    const filesMap = new Map<string, TouchedFileSummary>();

    for (const item of items) {
      if (item.kind === "user") {
        userTurns++;
      } else if (item.kind === "assistant") {
        assistantMsgs++;
      } else if (item.kind === "tool") {
        toolCalls++;
        const rawPath =
          item.tool.details?.diff?.path ??
          item.tool.details?.path ??
          extractFilePathFromToolArgs(item.tool.argumentsText);
        if (rawPath) {
          const rel = makeRelative(workspaceRoot, rawPath);
          const abs = resolveAbsPath(workspaceRoot, rawPath);
          const existing = filesMap.get(rel);
          const add = item.tool.details?.diff?.additions ?? 0;
          const del = item.tool.details?.diff?.deletions ?? 0;
          if (existing) {
            existing.ops += 1;
            existing.lastTool = item.tool.name;
            existing.additions += add;
            existing.deletions += del;
          } else {
            filesMap.set(rel, {
              path: rel,
              absPath: abs,
              ops: 1,
              lastTool: item.tool.name,
              additions: add,
              deletions: del,
            });
          }
        }
      }
    }

    return {
      userTurns,
      messageCount: userTurns + assistantMsgs,
      toolCalls,
      touchedFiles: [...filesMap.values()],
    };
  }, [conversation?.items, workspaceRoot]);

  const usage = conversation?.usage;
  const activeModel = useMemo(
    () =>
      conversation?.models.find((m) => m.ref === conversation.currentModelRef),
    [conversation?.models, conversation?.currentModelRef],
  );
  const contextWindow =
    usage?.contextWindow ?? activeModel?.contextWindow ?? 200_000;
  const contextUsed =
    usage?.contextTokens ??
    ((usage?.inputTokens ?? 0) + (usage?.outputTokens ?? 0));
  const usedPct =
    contextWindow > 0
      ? Math.min(100, Math.round((contextUsed / contextWindow) * 100))
      : 0;

  // Multi-segment breakdown shares
  const inputSeg = usage?.inputTokens ?? 0;
  const cacheSeg = usage?.cacheReadTokens ?? 0;
  const outputSeg = usage?.outputTokens ?? 0;
  const segSum = Math.max(1, inputSeg + cacheSeg + outputSeg);
  const barScale = Math.min(100, Math.max(contextUsed > 0 ? 4 : 0, usedPct));
  const inputPct = (inputSeg / segSum) * barScale;
  const cachePct = (cacheSeg / segSum) * barScale;
  const outputPct = (outputSeg / segSum) * barScale;

  const handleCompact = async () => {
    if (!onCompactSession || compacting) return;
    setCompacting(true);
    try {
      await onCompactSession();
    } finally {
      setCompacting(false);
    }
  };

  if (!conversation) {
    return (
      <div className="flex h-full items-center justify-center p-6 text-center text-[12.5px] text-muted">
        Select a session to inspect context usage, stats, and touched files.
      </div>
    );
  }

  return (
    <div
      data-cds="SessionOverviewView"
      className="flex h-full flex-col gap-2.5 overflow-y-auto bg-surface-1 p-3"
    >
      {/* 1. Context Usage Card */}
      <Collapsible
        open={contextOpen}
        onOpenChange={setContextOpen}
        className="overflow-hidden rounded-[var(--cds-radius-card)] bg-surface-2 shadow-card-ring"
      >
        <CollapsibleTrigger className="flex h-[34px] w-full items-center justify-between gap-2 px-3 text-[12.5px] font-medium text-primary hover:bg-fill-ghost-hover cds-weight-medium">
          <span className="flex items-center gap-1.5">
            <ChevronRight
              className={cn(
                "h-3.5 w-3.5 text-muted transition-transform duration-150",
                contextOpen && "rotate-90",
              )}
            />
            <span>Context</span>
          </span>
          <span className="flex items-center gap-2">
            <span className="h-[4px] w-[44px] overflow-hidden rounded-full bg-alpha-1">
              <span
                className="block h-full rounded-full transition-all"
                style={{
                  width: `${barScale}%`,
                  background:
                    usedPct >= 95
                      ? "var(--cds-fill-danger)"
                      : usedPct >= 80
                        ? "var(--cds-fill-warning)"
                        : "var(--cds-check-blue)",
                }}
              />
            </span>
            <span className="font-mono text-[11px] font-normal text-muted tabular-nums">
              {usedPct}%
            </span>
          </span>
        </CollapsibleTrigger>

        <CollapsiblePanel>
          <div
            className="flex flex-col gap-2.5 px-3 py-2.5 text-[12px]"
            style={{ borderTop: "0.5px solid var(--cds-divider)" }}
          >
            {/* Multi-segment bar */}
            <div className="flex h-[5px] w-full gap-[1.5px] overflow-hidden rounded-full bg-alpha-1">
              {inputPct > 0 && (
                <div
                  style={{
                    width: `${inputPct}%`,
                    background: "var(--cds-check-blue)",
                  }}
                  title={`Input: ${formatTokens(inputSeg)}`}
                />
              )}
              {cachePct > 0 && (
                <div
                  style={{ width: `${cachePct}%`, background: "#2ea8a0" }}
                  title={`Cache read: ${formatTokens(cacheSeg)}`}
                />
              )}
              {outputPct > 0 && (
                <div
                  style={{
                    width: `${outputPct}%`,
                    background: "var(--cds-clay)",
                  }}
                  title={`Output: ${formatTokens(outputSeg)}`}
                />
              )}
            </div>

            <div className="grid grid-cols-2 gap-x-4 gap-y-1.5 text-[11.5px]">
              <div className="flex min-w-0 items-center justify-between gap-2 whitespace-nowrap text-secondary">
                <span className="flex items-center gap-1.5">
                  <span
                    className="h-2 w-2 shrink-0 rounded-[2px]"
                    style={{ background: "var(--cds-check-blue)" }}
                  />
                  Input
                </span>
                <span className="font-mono text-primary tabular-nums">
                  {formatTokens(usage?.inputTokens)}
                </span>
              </div>
              <div className="flex min-w-0 items-center justify-between gap-2 whitespace-nowrap text-secondary">
                <span className="flex items-center gap-1.5">
                  <span
                    className="h-2 w-2 shrink-0 rounded-[2px]"
                    style={{ background: "#2ea8a0" }}
                  />
                  Cache read
                </span>
                <span className="font-mono text-primary tabular-nums">
                  {formatTokens(usage?.cacheReadTokens)}
                </span>
              </div>
              <div className="flex min-w-0 items-center justify-between gap-2 whitespace-nowrap text-secondary">
                <span className="flex items-center gap-1.5">
                  <span
                    className="h-2 w-2 shrink-0 rounded-[2px]"
                    style={{ background: "var(--cds-clay)" }}
                  />
                  Output
                </span>
                <span className="font-mono text-primary tabular-nums">
                  {formatTokens(usage?.outputTokens)}
                </span>
              </div>
              <div
                className="col-span-2 flex items-center justify-between gap-3 pt-1.5 whitespace-nowrap text-secondary"
                style={{ borderTop: "0.5px solid var(--cds-divider)" }}
              >
                <span>Window</span>
                <span className="font-mono text-muted tabular-nums">
                  {formatTokens(contextUsed)} / {formatTokens(contextWindow)}
                </span>
              </div>
            </div>

            {onCompactSession && (
              <div className="flex justify-end pt-0.5">
                <button
                  type="button"
                  disabled={compacting}
                  onClick={() => void handleCompact()}
                  className="cds-btn-compact cds-focus-ring"
                >
                  {compacting ? (
                    <Loader2 className="h-3 w-3 animate-spin" />
                  ) : (
                    <Minimize2 className="h-3 w-3" />
                  )}
                  <span>{compacting ? "Compacting…" : "Compact context"}</span>
                </button>
              </div>
            )}
          </div>
        </CollapsiblePanel>
      </Collapsible>

      {/* 1.5. Subagents Card (shown when subagents exist or actions are wired) */}
      {(conversation.subagents && conversation.subagents.length > 0) ||
      subagentActions ? (
        <SubagentsCard
          sessionId={conversation.sessionId}
          subagents={conversation.subagents ?? []}
          actions={subagentActions}
        />
      ) : null}

      {/* 2. Session Stats Card */}
      <Collapsible
        open={statsOpen}
        onOpenChange={setStatsOpen}
        className="overflow-hidden rounded-[var(--cds-radius-card)] bg-surface-2 shadow-card-ring"
      >
        <CollapsibleTrigger className="flex h-[34px] w-full items-center justify-between gap-2 px-3 text-[12.5px] font-medium text-primary hover:bg-fill-ghost-hover cds-weight-medium">
          <span className="flex items-center gap-1.5">
            <ChevronRight
              className={cn(
                "h-3.5 w-3.5 text-muted transition-transform duration-150",
                statsOpen && "rotate-90",
              )}
            />
            <span>Session stats</span>
          </span>
          <span className="font-mono text-[11px] font-normal text-muted tabular-nums">
            {stats.userTurns} {stats.userTurns === 1 ? "turn" : "turns"} ·{" "}
            {stats.toolCalls} {stats.toolCalls === 1 ? "tool" : "tools"}
          </span>
        </CollapsibleTrigger>

        <CollapsiblePanel>
          <div
            className="grid grid-cols-2 gap-x-4 gap-y-2 px-3 py-2.5 text-[11.5px]"
            style={{ borderTop: "0.5px solid var(--cds-divider)" }}
          >
            <div className="flex items-center justify-between">
              <span className="text-muted">Turns</span>
              <span className="font-mono text-primary tabular-nums">
                {stats.userTurns}
              </span>
            </div>
            <div className="flex items-center justify-between">
              <span className="text-muted">Messages</span>
              <span className="font-mono text-primary tabular-nums">
                {stats.messageCount}
              </span>
            </div>
            <div className="flex items-center justify-between">
              <span className="text-muted">Tool calls</span>
              <span className="font-mono text-primary tabular-nums">
                {stats.toolCalls}
              </span>
            </div>
            <div className="flex items-center justify-between">
              <span className="text-muted">Requests</span>
              <span className="font-mono text-primary tabular-nums">
                {usage?.requests ?? "—"}
              </span>
            </div>
            <div className="flex items-center justify-between">
              <span className="text-muted">Est. cost</span>
              <span className="font-mono text-primary tabular-nums">
                {formatCost(extractUsageCost(usage))}
              </span>
            </div>
            <div className="flex items-center justify-between gap-2">
              <span className="text-muted">Model</span>
              <span className="min-w-0 truncate font-mono text-[11px] text-secondary">
                {activeModel?.name ?? conversation.currentModelRef ?? "—"}
              </span>
            </div>
          </div>
        </CollapsiblePanel>
      </Collapsible>

      {/* 3. Touched Files Card */}
      <Collapsible
        open={filesOpen}
        onOpenChange={setFilesOpen}
        className="overflow-hidden rounded-[var(--cds-radius-card)] bg-surface-2 shadow-card-ring"
      >
        <CollapsibleTrigger className="flex h-[34px] w-full items-center justify-between gap-2 px-3 text-[12.5px] font-medium text-primary hover:bg-fill-ghost-hover cds-weight-medium">
          <span className="flex items-center gap-1.5">
            <ChevronRight
              className={cn(
                "h-3.5 w-3.5 text-muted transition-transform duration-150",
                filesOpen && "rotate-90",
              )}
            />
            <span>Touched files</span>
          </span>
          <span className="font-mono text-[11px] font-normal text-muted tabular-nums">
            {stats.touchedFiles.length}{" "}
            {stats.touchedFiles.length === 1 ? "file" : "files"}
          </span>
        </CollapsibleTrigger>

        <CollapsiblePanel>
          <div
            className="p-1.5"
            style={{ borderTop: "0.5px solid var(--cds-divider)" }}
          >
            {stats.touchedFiles.length === 0 ? (
              <div className="px-2 py-3 text-center text-[11.5px] text-muted">
                No files touched in this session yet.
              </div>
            ) : (
              <div className="flex flex-col gap-0.5">
                {stats.touchedFiles.map((file) => {
                  const { dir, base } = splitPath(file.path);
                  const displayDir = formatParentDirForDisplay(dir);
                  return (
                    <div
                      key={file.path}
                      className="group/file flex h-[28px] items-center gap-1.5 rounded-[var(--cds-radius)] px-2 transition-colors hover:bg-fill-ghost-hover"
                    >
                      <button
                        type="button"
                        onClick={() => {
                          if (onOpenFileInPane) {
                            onOpenFileInPane(file.absPath);
                          } else {
                            onOpenInEditor?.(file.absPath);
                          }
                        }}
                        title={file.absPath}
                        className="cds-focus-ring flex min-w-0 flex-1 cursor-pointer items-center gap-1.5 text-left outline-none"
                      >
                        <FileCode2 className="h-3.5 w-3.5 shrink-0 text-muted" />
                        <span
                          className={cn(
                            "truncate text-[12px] text-primary",
                            displayDir
                              ? "max-w-[55%] shrink-0"
                              : "min-w-0 flex-1",
                          )}
                        >
                          {base}
                        </span>
                        {displayDir && (
                          <span className="min-w-0 flex-1 truncate text-[11px] text-muted">
                            {displayDir}
                          </span>
                        )}
                      </button>

                      {(file.additions > 0 || file.deletions > 0) && (
                        <span className="shrink-0 font-mono text-[10.5px] tabular-nums">
                          {file.additions > 0 && (
                            <span className="text-git-added">
                              +{file.additions}
                            </span>
                          )}
                          {file.deletions > 0 && (
                            <span className="ml-1 text-git-removed">
                              -{file.deletions}
                            </span>
                          )}
                        </span>
                      )}

                      {file.ops > 1 && (
                        <span className="shrink-0 font-mono text-[10px] text-muted tabular-nums">
                          ×{file.ops}
                        </span>
                      )}

                      {onOpenInEditor && (
                        <IconButton
                          icon={<ExternalLink className="h-3 w-3" />}
                          label={`Open ${base} in editor`}
                          tooltip="Open in editor"
                          size="xs"
                          className="opacity-0 group-hover/file:opacity-100 focus-visible:opacity-100"
                          onClick={() => onOpenInEditor(file.absPath)}
                        />
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </CollapsiblePanel>
      </Collapsible>
    </div>
  );
}

import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from "react";
import type {
  ConversationView,
  DesktopTerminalBridge,
  RightPanelView,
  SubagentActions,
  WorkspaceFsSource,
} from "@mare-gui/contracts";
import {
  Activity,
  FileDiff,
  Folder,
  Globe,
  Maximize2,
  Minimize2,
  Terminal,
  X,
} from "lucide-react";
import { cn, IconButton } from "../primitives/index.js";
import { FilesPreviewView } from "./FilesPreviewView.js";
import { SessionOverviewView } from "./SessionOverviewView.js";
import { WebPreviewView } from "./WebPreviewView.js";

// B-11: Lazy-load TerminalView so xterm.js is never fetched when viewing Files/Changes/Preview
const LazyTerminalView = lazy(() =>
  import("./TerminalView.js").then((mod) => ({ default: mod.TerminalView })),
);

export interface RequestedFileTarget {
  path: string;
  line?: number;
  nonce: number;
}

export interface WorkspaceRightPaneProps {
  activeView: RightPanelView;
  onSelectView: (view: RightPanelView) => void;
  onClose: () => void;
  isExpanded?: boolean;
  onToggleExpand?: () => void;
  changesCount?: number;
  runningSubagentCount?: number;
  changesContent: ReactNode;
  workspaceRoot: string | null;
  fs?: WorkspaceFsSource;
  terminal?: DesktopTerminalBridge;
  conversation?: ConversationView | null;
  subagentActions?: SubagentActions;
  requestedFile?: RequestedFileTarget | null;
  onCompactSession?: () => Promise<unknown> | void;
  onOpenFile?: (filePath: string, line?: number) => void;
  onOpenInEditor?: (filePath: string, line?: number) => void;
  onOpenExternal?: (url: string) => void;
}

const VIEW_TABS: Array<{
  view: RightPanelView;
  label: string;
  Icon: typeof FileDiff;
}> = [
  { view: "changes", label: "Changes", Icon: FileDiff },
  { view: "files", label: "Files", Icon: Folder },
  { view: "preview", label: "Preview", Icon: Globe },
  { view: "terminal", label: "Terminal", Icon: Terminal },
  { view: "overview", label: "Overview", Icon: Activity },
];

/**
 * Unified multi-view right workspace pane (`Changes` · `Files` · `Preview` · `Terminal` · `Overview`)
 * with a flush 44px CDS header and state preservation across tab switches.
 */
export function WorkspaceRightPane({
  activeView,
  onSelectView,
  onClose,
  isExpanded,
  onToggleExpand,
  changesCount = 0,
  runningSubagentCount = 0,
  changesContent,
  workspaceRoot,
  fs,
  terminal,
  conversation,
  subagentActions,
  requestedFile,
  onCompactSession,
  onOpenFile,
  onOpenInEditor,
  onOpenExternal,
}: WorkspaceRightPaneProps) {
  const [uncontrolledExpanded, setUncontrolledExpanded] = useState<boolean>(
    () =>
      typeof document !== "undefined" &&
      document.documentElement.dataset.rightPaneExpanded === "true",
  );
  const effectiveExpanded = isExpanded ?? uncontrolledExpanded;

  // Keep uncontrolled expand state in lockstep with AppShell across close/reopen remounts
  useEffect(() => {
    if (typeof window === "undefined") return;
    const onExpandState = (event: Event) => {
      const detail = (event as CustomEvent<{ expanded?: boolean }>).detail;
      if (typeof detail?.expanded === "boolean") {
        setUncontrolledExpanded(detail.expanded);
      }
    };
    window.addEventListener("mare:right-pane-expand-state", onExpandState);
    return () =>
      window.removeEventListener("mare:right-pane-expand-state", onExpandState);
  }, []);
  const [mountedViews, setMountedViews] = useState<
    Record<RightPanelView, boolean>
  >(() => ({
    changes: activeView === "changes",
    files: activeView === "files",
    preview: activeView === "preview",
    terminal: activeView === "terminal",
    overview: activeView === "overview",
  }));

  const [internalRequestedFile, setInternalRequestedFile] =
    useState<RequestedFileTarget | null>(null);

  useEffect(() => {
    setMountedViews((prev) =>
      prev[activeView] ? prev : { ...prev, [activeView]: true },
    );
  }, [activeView]);

  const handleOpenFileInPane = useCallback(
    (filePath: string, line?: number) => {
      setInternalRequestedFile({ path: filePath, line, nonce: Date.now() });
      onSelectView("files");
    },
    [onSelectView],
  );

  const effectiveRequestedFile = useMemo(() => {
    if (requestedFile && internalRequestedFile) {
      return requestedFile.nonce >= internalRequestedFile.nonce
        ? requestedFile
        : internalRequestedFile;
    }
    return requestedFile ?? internalRequestedFile;
  }, [requestedFile, internalRequestedFile]);

  return (
    <section
      data-cds="WorkspaceRightPane"
      data-active-view={activeView}
      className="@container flex h-full w-full flex-col overflow-hidden bg-surface-1"
    >
      {/* C-2: Compact single-row floating card header with Segmented View Switcher + Expand + Close */}
      <header
        className="cds-drag-region flex h-[38px] shrink-0 items-center justify-between gap-2 bg-surface-1 px-2.5 select-none"
        style={{
          borderBottom:
            "max(var(--cds-panel-line, 0.5px), 0.5px) solid var(--cds-border)",
        }}
      >
        <div
          role="tablist"
          aria-label="Workspace panel views"
          className="cds-no-drag inline-flex min-w-0 items-center gap-[2px] overflow-x-auto rounded-[8px] bg-[var(--cds-segmented-track)] p-[2px]"
        >
          {VIEW_TABS.map(({ view, label, Icon }) => {
            const active = activeView === view;
            return (
              <button
                key={view}
                type="button"
                role="tab"
                title={label}
                aria-selected={active}
                onClick={() => onSelectView(view)}
                className={cn(
                  "cds-focus-ring inline-flex h-[22px] shrink-0 cursor-pointer items-center rounded-[6px] text-[11.5px] leading-none font-medium transition-all duration-150 cds-weight-medium",
                  active
                    ? "gap-1.5 bg-[var(--cds-segmented-thumb)] px-2.5 text-primary shadow-segmented-thumb"
                    : "gap-1 px-1.5 text-secondary hover:text-primary @[460px]:px-2",
                )}
              >
                <Icon className="h-3 w-3 shrink-0" strokeWidth={1.7} />
                <span
                  className={cn(
                    "whitespace-nowrap",
                    !active && "hidden @[460px]:inline",
                  )}
                >
                  {label}
                </span>
                {view === "changes" && changesCount > 0 && (
                  <span className="font-mono text-[10px] leading-none text-muted tabular-nums">
                    {changesCount}
                  </span>
                )}
                {view === "overview" && runningSubagentCount > 0 && (
                  <span
                    title={`${runningSubagentCount} running subagent${runningSubagentCount === 1 ? "" : "s"}`}
                    className="font-mono text-[10px] leading-none text-[var(--cds-clay,#d97757)] tabular-nums"
                  >
                    {runningSubagentCount}
                  </span>
                )}
              </button>
            );
          })}
        </div>

        <div className="cds-no-drag flex shrink-0 items-center gap-0.5">
          <IconButton
            icon={
              effectiveExpanded ? (
                <Minimize2 className="h-3.5 w-3.5" />
              ) : (
                <Maximize2 className="h-3.5 w-3.5" />
              )
            }
            label={effectiveExpanded ? "Restore panel width" : "Expand panel width"}
            tooltip={effectiveExpanded ? "Restore width" : "Expand panel"}
            size="xs"
            data-testid="right-pane-toggle-expand"
            onClick={() => {
              if (onToggleExpand) {
                onToggleExpand();
              } else {
                setUncontrolledExpanded((v) => !v);
                if (typeof window !== "undefined") {
                  window.dispatchEvent(
                    new CustomEvent("mare:toggle-right-pane-expand"),
                  );
                }
              }
            }}
          />
          <IconButton
            icon={<X className="h-3.5 w-3.5" />}
            label="Close workspace panel"
            tooltip="Close panel"
            size="xs"
            onClick={onClose}
          />
        </div>
      </header>

      {/* Active Multi-View Body */}
      <div className="relative min-h-0 flex-1 overflow-hidden">
        {mountedViews.changes && (
          <div
            role="tabpanel"
            aria-label="Changes"
            className={cn(
              "h-full w-full overflow-hidden",
              activeView !== "changes" && "hidden",
            )}
          >
            {changesContent}
          </div>
        )}

        {mountedViews.files && (
          <div
            role="tabpanel"
            aria-label="Files"
            className={cn(
              "h-full w-full overflow-hidden",
              activeView !== "files" && "hidden",
            )}
          >
            <FilesPreviewView
              workspaceRoot={workspaceRoot}
              fs={fs}
              active={activeView === "files"}
              requestedFile={effectiveRequestedFile}
              onOpenInEditor={onOpenInEditor}
            />
          </div>
        )}

        {mountedViews.preview && (
          <div
            role="tabpanel"
            aria-label="Preview"
            className={cn(
              "h-full w-full overflow-hidden",
              activeView !== "preview" && "hidden",
            )}
          >
            <WebPreviewView
              conversation={conversation}
              onOpenExternal={onOpenExternal}
            />
          </div>
        )}

        {mountedViews.terminal && (
          <div
            role="tabpanel"
            aria-label="Terminal"
            className={cn(
              "h-full w-full overflow-hidden",
              activeView !== "terminal" && "hidden",
            )}
          >
            <Suspense
              fallback={
                <div className="flex h-full items-center justify-center bg-surface-1 text-[12px] text-muted">
                  Loading terminal…
                </div>
              }
            >
              <LazyTerminalView
                workspaceRoot={workspaceRoot}
                terminal={terminal}
                onOpenFile={onOpenFile ?? handleOpenFileInPane}
                onOpenExternal={onOpenExternal}
                active={activeView === "terminal"}
              />
            </Suspense>
          </div>
        )}

        {mountedViews.overview && (
          <div
            role="tabpanel"
            aria-label="Overview"
            className={cn(
              "h-full w-full overflow-hidden",
              activeView !== "overview" && "hidden",
            )}
          >
            <SessionOverviewView
              conversation={conversation}
              workspaceRoot={workspaceRoot}
              subagentActions={subagentActions}
              onCompactSession={onCompactSession}
              onOpenFileInPane={fs ? handleOpenFileInPane : undefined}
              onOpenInEditor={onOpenInEditor}
            />
          </div>
        )}
      </div>
    </section>
  );
}

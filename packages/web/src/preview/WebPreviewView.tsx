import { useCallback, useMemo, useState, type FormEvent } from "react";
import type { ConversationView } from "@mare-gui/contracts";
import {
  ArrowLeft,
  ArrowRight,
  ExternalLink,
  Globe,
  Monitor,
  RotateCw,
  Smartphone,
  Tablet,
} from "lucide-react";
import { cn, IconButton, Tooltip } from "../primitives/index.js";

export interface WebPreviewViewProps {
  conversation?: ConversationView | null;
  onOpenExternal?: (url: string) => void;
}

type ViewportMode = "desktop" | "tablet" | "mobile";

const DEFAULT_SUGGESTED_URLS = [
  "http://localhost:5173",
  "http://localhost:3000",
  "http://localhost:8080",
];

const LOCAL_URL_REGEX =
  /https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]):\d{2,5}(?:\/[^\s"'`<>)\]]*)?/gi;

const CROSS_ORIGIN_SANDBOX =
  "allow-scripts allow-same-origin allow-forms allow-popups";
const RESTRICTED_SANDBOX = "allow-scripts allow-forms allow-popups";

export interface PreviewSandboxPolicy {
  blocked: boolean;
  sandbox: string;
  reason?: string;
}

/**
 * B-13: Never combine `allow-scripts` + `allow-same-origin` on an iframe pointing
 * to the same origin as the host GUI window (which both bypasses iframe sandboxing
 * and risks recursive self-embedding). Block same-origin URLs cleanly with a notice
 * and omit `allow-same-origin` from the sandbox string.
 */
export function resolvePreviewSandboxPolicy(
  targetUrl: string,
  currentOrigin: string | null | undefined,
): PreviewSandboxPolicy {
  try {
    const parsed = new URL(targetUrl);
    if (
      currentOrigin &&
      currentOrigin !== "null" &&
      parsed.origin === currentOrigin
    ) {
      return {
        blocked: true,
        sandbox: RESTRICTED_SANDBOX,
        reason:
          "Same-origin preview is blocked to prevent embedding Mare GUI inside itself. Open this URL in an external browser instead.",
      };
    }
  } catch {
    return {
      blocked: true,
      sandbox: RESTRICTED_SANDBOX,
      reason: "Invalid preview URL.",
    };
  }
  return {
    blocked: false,
    sandbox: CROSS_ORIGIN_SANDBOX,
  };
}

function normalizePreviewUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const withScheme = /^https?:\/\//i.test(trimmed)
    ? trimmed
    : `http://${trimmed}`;
  try {
    const parsed = new URL(withScheme);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return null;
    }
    if (parsed.hostname === "0.0.0.0") {
      parsed.hostname = "localhost";
    }
    return parsed.toString().replace(/\/$/, "");
  } catch {
    return null;
  }
}

function extractDetectedUrls(conversation?: ConversationView | null): string[] {
  if (!conversation?.items?.length) return [];
  const seen = new Set<string>();
  const recentItems = conversation.items.slice(-40);
  for (let i = recentItems.length - 1; i >= 0; i--) {
    const item = recentItems[i]!;
    let text = "";
    if (item.kind === "assistant" || item.kind === "user") {
      text = item.text;
    } else if (item.kind === "tool") {
      text = `${item.tool.outputText ?? ""} ${item.tool.argumentsText ?? ""}`;
    } else if (item.kind === "system") {
      text = item.text;
    }
    if (!text) continue;
    const matches = text.match(LOCAL_URL_REGEX);
    if (!matches) continue;
    for (const match of matches) {
      const cleaned = match.replace(/[.,;:!?]+$/, "");
      const norm = normalizePreviewUrl(cleaned);
      if (norm && !seen.has(norm)) {
        seen.add(norm);
        if (seen.size >= 6) return [...seen];
      }
    }
  }
  return [...seen];
}

const VIEWPORT_OPTIONS: Array<{
  mode: ViewportMode;
  label: string;
  widthPx: number | null;
  Icon: typeof Monitor;
}> = [
  { mode: "desktop", label: "Desktop (100%)", widthPx: null, Icon: Monitor },
  { mode: "tablet", label: "Tablet (768px)", widthPx: 768, Icon: Tablet },
  { mode: "mobile", label: "Mobile (390px)", widthPx: 390, Icon: Smartphone },
];

export function WebPreviewView({
  conversation,
  onOpenExternal,
}: WebPreviewViewProps) {
  const [history, setHistory] = useState<string[]>([]);
  const [cursor, setCursor] = useState(-1);
  const [inputUrl, setInputUrl] = useState("");
  const [inputError, setInputError] = useState<string | null>(null);
  const [reloadNonce, setReloadNonce] = useState(0);
  const [viewport, setViewport] = useState<ViewportMode>("desktop");

  const activeUrl = cursor >= 0 ? (history[cursor] ?? null) : null;
  const canGoBack = cursor > 0;
  const canGoForward = cursor >= 0 && cursor < history.length - 1;

  const detectedUrls = useMemo(
    () => extractDetectedUrls(conversation),
    [conversation],
  );

  const navigateTo = useCallback(
    (raw: string) => {
      const normalized = normalizePreviewUrl(raw);
      if (!normalized) {
        setInputError("Enter a valid http:// or https:// URL");
        return;
      }
      setInputError(null);
      setInputUrl(normalized);
      setHistory((prev) => {
        const sliced = prev.slice(0, cursor + 1);
        if (sliced[sliced.length - 1] === normalized) {
          setReloadNonce((n) => n + 1);
          return sliced;
        }
        const next = [...sliced, normalized];
        setCursor(next.length - 1);
        return next;
      });
    },
    [cursor],
  );

  const handleSubmit = (event: FormEvent) => {
    event.preventDefault();
    navigateTo(inputUrl);
  };

  const handleBack = () => {
    if (!canGoBack) return;
    const nextCursor = cursor - 1;
    setCursor(nextCursor);
    setInputUrl(history[nextCursor] ?? "");
    setInputError(null);
  };

  const handleForward = () => {
    if (!canGoForward) return;
    const nextCursor = cursor + 1;
    setCursor(nextCursor);
    setInputUrl(history[nextCursor] ?? "");
    setInputError(null);
  };

  const handleOpenExternal = () => {
    if (!activeUrl) return;
    if (onOpenExternal) {
      onOpenExternal(activeUrl);
    } else {
      window.open(activeUrl, "_blank", "noopener,noreferrer");
    }
  };

  const viewportSpec =
    VIEWPORT_OPTIONS.find((v) => v.mode === viewport) ?? VIEWPORT_OPTIONS[0]!;
  const currentOrigin =
    typeof window !== "undefined" ? window.location.origin : null;
  const sandboxPolicy = useMemo(
    () =>
      activeUrl ? resolvePreviewSandboxPolicy(activeUrl, currentOrigin) : null,
    [activeUrl, currentOrigin],
  );

  return (
    <div
      data-cds="WebPreviewView"
      className="flex h-full flex-col overflow-hidden bg-surface-1"
    >
      {/* Compact Browser URL & Viewport Chrome */}
      <div
        className="flex shrink-0 flex-col gap-1.5 bg-surface-1 px-2 py-1.5"
        style={{ borderBottom: "0.5px solid var(--cds-border)" }}
      >
        <div className="flex items-center gap-1">
          <IconButton
            icon={<ArrowLeft className="h-3.5 w-3.5" />}
            label="Back"
            tooltip="Back"
            size="xs"
            disabled={!canGoBack}
            onClick={handleBack}
          />
          <IconButton
            icon={<ArrowRight className="h-3.5 w-3.5" />}
            label="Forward"
            tooltip="Forward"
            size="xs"
            disabled={!canGoForward}
            onClick={handleForward}
          />
          <IconButton
            icon={<RotateCw className="h-3.5 w-3.5" />}
            label="Reload preview"
            tooltip="Reload"
            size="xs"
            disabled={!activeUrl}
            onClick={() => setReloadNonce((n) => n + 1)}
          />

          <form onSubmit={handleSubmit} className="min-w-0 flex-1">
            <input
              type="text"
              value={inputUrl}
              onChange={(e) => {
                setInputUrl(e.target.value);
                if (inputError) setInputError(null);
              }}
              placeholder="http://localhost:5173"
              aria-label="Preview URL"
              className="cds-focus-ring h-[24px] w-full rounded-[var(--cds-radius)] bg-fill-field px-2 font-mono text-[11.5px] text-primary placeholder:text-muted [box-shadow:inset_0_0_0_1px_var(--cds-fill-field-ring)]"
            />
          </form>

          <IconButton
            icon={<ExternalLink className="h-3.5 w-3.5" />}
            label="Open in browser"
            tooltip="Open in external browser"
            size="xs"
            disabled={!activeUrl}
            onClick={handleOpenExternal}
          />
        </div>

        {/* Row 2: Viewport Switcher + Auto-Detected Localhost Chips */}
        <div className="flex flex-wrap items-center justify-between gap-1.5">
          <div
            role="radiogroup"
            aria-label="Preview viewport width"
            className="inline-flex items-center gap-0.5 rounded-[7px] bg-[var(--cds-segmented-track)] p-[2px]"
          >
            {VIEWPORT_OPTIONS.map(({ mode, label, Icon }) => {
              const selected = viewport === mode;
              return (
                <Tooltip key={mode} content={label} side="bottom">
                  <button
                    type="button"
                    role="radio"
                    aria-checked={selected}
                    aria-label={label}
                    onClick={() => setViewport(mode)}
                    className={cn(
                      "cds-focus-ring inline-flex h-[20px] w-[24px] cursor-pointer items-center justify-center rounded-[5px] transition-colors",
                      selected
                        ? "bg-[var(--cds-segmented-thumb)] text-primary shadow-segmented-thumb"
                        : "text-muted hover:text-primary",
                    )}
                  >
                    <Icon className="h-3 w-3" strokeWidth={1.7} />
                  </button>
                </Tooltip>
              );
            })}
          </div>

          {detectedUrls.length > 0 && (
            <div className="flex min-w-0 flex-wrap items-center gap-1">
              {detectedUrls.map((url) => {
                const short = url.replace(/^https?:\/\//, "");
                const isCurrent = activeUrl === url;
                return (
                  <button
                    key={url}
                    type="button"
                    onClick={() => navigateTo(url)}
                    className={cn(
                      "cds-focus-ring max-w-[160px] cursor-pointer truncate rounded-full border px-2 py-[1px] font-mono text-[10.5px] transition-colors",
                      isCurrent
                        ? "border-border-strong bg-fill-ghost-selected text-primary"
                        : "border-border bg-alpha-1 text-secondary hover:bg-fill-ghost-hover hover:text-primary",
                    )}
                  >
                    {short}
                  </button>
                );
              })}
            </div>
          )}
        </div>

        {inputError && (
          <div className="text-[11px] text-danger">{inputError}</div>
        )}
      </div>

      {/* Preview Viewport Area */}
      <div className="min-h-0 flex-1 overflow-auto bg-surface-0">
        {!activeUrl ? (
          <div className="flex h-full flex-col items-center justify-center gap-3 p-6 text-center">
            <Globe className="h-6 w-6 text-muted opacity-60" />
            <div className="flex flex-col gap-1">
              <span className="text-[13px] font-medium text-primary cds-weight-medium">
                Localhost &amp; Web Preview
              </span>
              <span className="max-w-[280px] text-[12px] text-muted">
                Enter a dev server URL above or pick a port below to inspect it
                side-by-side.
              </span>
            </div>

            <div className="flex flex-wrap items-center justify-center gap-1.5 pt-1">
              {(detectedUrls.length > 0
                ? detectedUrls
                : DEFAULT_SUGGESTED_URLS
              ).map((url) => (
                <button
                  key={url}
                  type="button"
                  onClick={() => navigateTo(url)}
                  className="cds-btn-compact cds-focus-ring font-mono"
                >
                  {url.replace(/^https?:\/\//, "")}
                </button>
              ))}
            </div>
          </div>
        ) : sandboxPolicy?.blocked ? (
          <div
            data-testid="same-origin-blocked-notice"
            className="flex h-full flex-col items-center justify-center gap-3 p-6 text-center"
          >
            <Globe className="h-6 w-6 text-warning opacity-80" />
            <div className="flex flex-col gap-1">
              <span className="text-[13px] font-medium text-primary cds-weight-medium">
                Same-origin preview blocked
              </span>
              <span className="max-w-[300px] text-[12px] text-muted">
                {sandboxPolicy.reason}
              </span>
            </div>
            <button
              type="button"
              onClick={handleOpenExternal}
              className="cds-btn-compact cds-focus-ring"
            >
              <ExternalLink className="h-3.5 w-3.5" />
              <span>Open in external browser</span>
            </button>
          </div>
        ) : viewportSpec.widthPx === null ? (
          <iframe
            key={`${activeUrl}#${reloadNonce}`}
            src={activeUrl}
            title="Workspace Web Preview"
            sandbox={sandboxPolicy?.sandbox ?? RESTRICTED_SANDBOX}
            className="h-full w-full border-0 bg-white"
          />
        ) : (
          <div className="flex min-h-full flex-col items-center p-4">
            <span className="mb-2 font-mono text-[10.5px] text-muted tabular-nums">
              {viewportSpec.label}
            </span>
            <div
              className="min-h-[560px] flex-1 overflow-hidden rounded-[var(--cds-panel-radius)] bg-white shadow-panel-sm"
              style={{
                width: `${viewportSpec.widthPx}px`,
                maxWidth: "100%",
              }}
            >
              <iframe
                key={`${activeUrl}#${reloadNonce}`}
                src={activeUrl}
                title="Workspace Web Preview"
                sandbox={sandboxPolicy?.sandbox ?? RESTRICTED_SANDBOX}
                className="h-full min-h-[560px] w-full border-0 bg-white"
              />
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

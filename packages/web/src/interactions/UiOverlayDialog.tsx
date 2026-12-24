import type { ReactNode } from "react";
import type { ActiveUiOverlay } from "@mare-gui/contracts";
import { MarkdownView } from "../conversation/MarkdownView.js";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "../primitives/index.js";

export interface UiOverlayDialogProps {
  overlay: ActiveUiOverlay | null;
  onClose: (id?: string) => void;
  workspaceRoot?: string | null;
  onOpenFile?: (filePath: string, line?: number) => void;
  onOpenExternal?: (url: string) => void;
}

type UiNodeRecord = Record<string, unknown>;

function isRecord(value: unknown): value is UiNodeRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function getToneClass(node: UiNodeRecord): string {
  const tone =
    typeof node.tone === "string"
      ? node.tone
      : typeof node.color === "string"
        ? node.color
        : typeof node.style === "string"
          ? node.style
          : "";
  const classes: string[] = [];
  if (node.bold === true || node.weight === "bold") classes.push("font-semibold");
  if (node.italic === true) classes.push("italic");
  if (node.dim === true || node.muted === true || tone === "muted" || tone === "dim") {
    classes.push("text-[var(--cds-text-muted)]");
  } else if (tone === "accent" || tone === "info") {
    classes.push("text-[var(--cds-text-accent)]");
  } else if (tone === "danger" || tone === "error") {
    classes.push("text-[var(--cds-text-danger)]");
  } else if (tone === "warning") {
    classes.push("text-[var(--cds-text-warning)]");
  } else if (tone === "success") {
    classes.push("text-[var(--cds-text-success)]");
  }
  if (node.code === true || node.mono === true) {
    classes.push("mare-inline-code");
  }
  return classes.join(" ");
}

function renderSpanItem(span: unknown, key: string): ReactNode {
  if (typeof span === "string" || typeof span === "number") {
    return <span key={key}>{String(span)}</span>;
  }
  if (!isRecord(span)) return null;
  const text =
    typeof span.text === "string"
      ? span.text
      : typeof span.value === "string"
        ? span.value
        : typeof span.label === "string"
          ? span.label
          : "";
  return (
    <span key={key} className={getToneClass(span)}>
      {text}
    </span>
  );
}

function renderUiNode(
  node: unknown,
  key: string,
  ctx: {
    workspaceRoot?: string | null;
    onOpenFile?: (filePath: string, line?: number) => void;
    onOpenExternal?: (url: string) => void;
  },
): ReactNode {
  if (node === null || node === undefined) return null;
  if (typeof node === "string" || typeof node === "number") {
    const text = String(node);
    if (!text) return null;
    return (
      <div
        key={key}
        className="whitespace-pre-wrap break-words text-[12.5px] leading-[1.55] text-[var(--cds-text-primary)]"
      >
        {text}
      </div>
    );
  }

  if (Array.isArray(node)) {
    return (
      <div key={key} className="flex flex-col gap-1.5">
        {node.map((child, idx) => renderUiNode(child, `${key}-${idx}`, ctx))}
      </div>
    );
  }

  if (!isRecord(node)) {
    return (
      <div key={key} className="font-mono text-[12px] text-[var(--cds-text-secondary)]">
        {String(node)}
      </div>
    );
  }

  const rawType =
    typeof node.type === "string"
      ? node.type.toLowerCase()
      : typeof node.kind === "string"
        ? node.kind.toLowerCase()
        : "";

  if (rawType === "divider" || rawType === "rule" || rawType === "separator") {
    return (
      <hr
        key={key}
        className="my-1.5 border-0"
        style={{ borderTop: "0.5px solid var(--cds-divider)" }}
      />
    );
  }

  if (rawType === "markdown" || typeof node.markdown === "string") {
    const md =
      typeof node.markdown === "string"
        ? node.markdown
        : typeof node.text === "string"
          ? node.text
          : typeof node.content === "string"
            ? node.content
            : "";
    return (
      <div key={key} className="text-[13px]">
        <MarkdownView
          content={md}
          streaming={false}
          workspaceRoot={ctx.workspaceRoot ?? null}
          onOpenFile={ctx.onOpenFile}
          onOpenExternal={ctx.onOpenExternal}
        />
      </div>
    );
  }

  if (rawType === "table" || Array.isArray(node.rows)) {
    const headers = Array.isArray(node.headers) ? node.headers : null;
    const rows = Array.isArray(node.rows) ? node.rows : [];
    return (
      <div
        key={key}
        className="overflow-x-auto rounded-[8px] border border-[var(--cds-border)]"
      >
        <table className="w-full border-collapse text-left text-[12px]">
          {headers && headers.length > 0 && (
            <thead className="bg-[var(--cds-surface-2)] text-[11px] font-medium text-[var(--cds-text-secondary)]">
              <tr>
                {headers.map((cell, cIdx) => (
                  <th
                    key={`${key}-h-${cIdx}`}
                    className="border-b border-[var(--cds-border)] px-2.5 py-1.5 font-medium"
                  >
                    {typeof cell === "string"
                      ? cell
                      : renderUiNode(cell, `${key}-hc-${cIdx}`, ctx)}
                  </th>
                ))}
              </tr>
            </thead>
          )}
          <tbody>
            {rows.map((row, rIdx) => {
              const cells = Array.isArray(row) ? row : [row];
              return (
                <tr
                  key={`${key}-r-${rIdx}`}
                  className="border-b border-[var(--cds-divider)] last:border-b-0"
                >
                  {cells.map((cell, cIdx) => (
                    <td
                      key={`${key}-r-${rIdx}-c-${cIdx}`}
                      className="px-2.5 py-1.5 align-top text-[var(--cds-text-primary)]"
                    >
                      {typeof cell === "string" || typeof cell === "number"
                        ? String(cell)
                        : renderUiNode(cell, `${key}-rc-${rIdx}-${cIdx}`, ctx)}
                    </td>
                  ))}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    );
  }

  if (rawType === "line" || rawType === "spans" || Array.isArray(node.spans)) {
    const spans = Array.isArray(node.spans)
      ? node.spans
      : Array.isArray(node.children)
        ? node.children
        : typeof node.text === "string"
          ? [node.text]
          : [];
    return (
      <div
        key={key}
        className={`whitespace-pre-wrap break-words font-mono text-[12px] leading-[1.5] text-[var(--cds-text-primary)] ${getToneClass(node)}`}
      >
        {spans.length > 0
          ? spans.map((sp, idx) => renderSpanItem(sp, `${key}-sp-${idx}`))
          : "\u00A0"}
      </div>
    );
  }

  if (rawType === "lines" || Array.isArray(node.lines)) {
    const lines = Array.isArray(node.lines) ? node.lines : [];
    return (
      <div key={key} className="flex flex-col gap-0.5">
        {lines.map((line, idx) =>
          typeof line === "string" ? (
            <div
              key={`${key}-ln-${idx}`}
              className="whitespace-pre-wrap break-words font-mono text-[12px] leading-[1.5] text-[var(--cds-text-primary)]"
            >
              {line || "\u00A0"}
            </div>
          ) : (
            renderUiNode(line, `${key}-ln-${idx}`, ctx)
          ),
        )}
      </div>
    );
  }

  if (
    rawType === "block" ||
    rawType === "box" ||
    rawType === "panel" ||
    rawType === "section" ||
    rawType === "column" ||
    rawType === "vstack" ||
    rawType === "row" ||
    rawType === "hstack" ||
    Array.isArray(node.children) ||
    node.body !== undefined
  ) {
    const isHorizontal = rawType === "row" || rawType === "hstack";
    const blockTitle = typeof node.title === "string" ? node.title : null;
    const childContent =
      node.children ?? node.body ?? node.content ?? node.items ?? node.text;
    return (
      <div
        key={key}
        className={
          blockTitle
            ? "flex flex-col gap-1.5 rounded-[8px] border border-[var(--cds-border)] bg-[var(--cds-surface-2)]/60 p-2.5"
            : isHorizontal
              ? "flex flex-wrap items-baseline gap-x-3 gap-y-1"
              : "flex flex-col gap-1.5"
        }
      >
        {blockTitle && (
          <div className="text-[11.5px] font-medium text-[var(--cds-text-secondary)] cds-weight-medium">
            {blockTitle}
          </div>
        )}
        {childContent !== undefined
          ? renderUiNode(childContent, `${key}-body`, ctx)
          : null}
      </div>
    );
  }

  if (rawType === "text" || typeof node.text === "string") {
    const text = typeof node.text === "string" ? node.text : "";
    return (
      <div
        key={key}
        className={`whitespace-pre-wrap break-words text-[12.5px] leading-[1.55] text-[var(--cds-text-primary)] ${getToneClass(node)}`}
      >
        {text}
      </div>
    );
  }

  if (typeof node.content === "string" || typeof node.message === "string") {
    const text =
      typeof node.content === "string"
        ? node.content
        : String(node.message ?? "");
    return (
      <div
        key={key}
        className="whitespace-pre-wrap break-words text-[12.5px] leading-[1.55] text-[var(--cds-text-primary)]"
      >
        {text}
      </div>
    );
  }

  if (Array.isArray(node.items)) {
    return (
      <ul key={key} className="m-0 flex list-disc flex-col gap-1 pl-4 text-[12.5px]">
        {node.items.map((item, idx) => (
          <li key={`${key}-it-${idx}`}>
            {renderUiNode(item, `${key}-itc-${idx}`, ctx)}
          </li>
        ))}
      </ul>
    );
  }

  // Fallback for unknown structured overlay payloads
  let formatted = "";
  try {
    formatted = JSON.stringify(node, null, 2);
  } catch {
    formatted = String(node);
  }
  return (
    <pre
      key={key}
      className="m-0 overflow-x-auto rounded-[8px] bg-[var(--cds-surface-2)] p-3 font-mono text-[11.5px] leading-[1.5] text-[var(--cds-text-secondary)]"
    >
      {formatted}
    </pre>
  );
}

/**
 * Modal dialog rendering Mare `ui.overlay` payloads (`/help`, `/profile`,
 * `/commands`, `/news`) with clean typography and `Esc` dismissal.
 */
export function UiOverlayDialog({
  overlay,
  onClose,
  workspaceRoot,
  onOpenFile,
  onOpenExternal,
}: UiOverlayDialogProps) {
  return (
    <Dialog
      open={Boolean(overlay)}
      onOpenChange={(nextOpen) => {
        if (!nextOpen && overlay) {
          onClose(overlay.id);
        }
      }}
    >
      <DialogContent className="w-[min(94vw,660px)] overflow-hidden rounded-[12px] p-0">
        {overlay && (
          <div className="flex flex-col">
            <div
              className="px-5 pt-4 pb-3"
              style={{ borderBottom: "0.5px solid var(--cds-divider)" }}
            >
              <DialogHeader>
                <DialogTitle>{overlay.title || "Mare"}</DialogTitle>
                <DialogDescription className="sr-only">
                  Overlay output from Mare command
                </DialogDescription>
              </DialogHeader>
            </div>

            <div className="max-h-[68vh] overflow-y-auto px-5 py-4">
              {renderUiNode(overlay.node, "overlay-root", {
                workspaceRoot,
                onOpenFile,
                onOpenExternal,
              })}
            </div>

            <div
              className="flex items-center justify-end px-5 py-2.5"
              style={{ borderTop: "0.5px solid var(--cds-divider)" }}
            >
              <button
                type="button"
                onClick={() => onClose(overlay.id)}
                className="cds-btn-compact"
              >
                Close
              </button>
            </div>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}

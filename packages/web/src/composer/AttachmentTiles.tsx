import { FileCode2, Image as ImageIcon, X } from "lucide-react";
import type { AttachmentItem } from "@mare-gui/contracts";
import { formatByteSize } from "./draftStore.js";

export interface AttachmentTilesProps {
  attachments: AttachmentItem[];
  onRemove: (id: string) => void;
}

/**
 * CDS 2.0 middle-truncation preserving file extensions (`head…ext`).
 */
function middleTruncate(text: string, maxChars = 28): string {
  if (text.length <= maxChars) return text;
  const dotIdx = text.lastIndexOf(".");
  const slashIdx = text.lastIndexOf("/");
  const hasExtension = dotIdx > slashIdx + 1 && text.length - dotIdx <= 8;
  const tailLen = hasExtension
    ? Math.max(text.length - dotIdx + 3, 8)
    : Math.floor(maxChars * 0.4);
  const headLen = Math.max(4, maxChars - tailLen - 1);
  return `${text.slice(0, headLen)}…${text.slice(text.length - tailLen)}`;
}

export function AttachmentTiles({ attachments, onRemove }: AttachmentTilesProps) {
  if (attachments.length === 0) return null;

  return (
    <div
      data-cds="ChatComposerAttachments"
      className="flex flex-wrap items-center gap-1.5 px-0.5 pt-0.5 pb-0.5"
    >
      {attachments.map((att) => {
        const vtName = `cds-att-${att.id.replace(/[^a-zA-Z0-9_-]/g, "")}`;
        if (att.kind === "image") {
          return (
            <div
              key={att.id}
              title={att.name}
              style={{ viewTransitionName: vtName }}
              className="cds-attachment mare-attachment-grow-in group relative flex h-12 items-center gap-2 rounded-lg border border-[var(--cds-border,var(--border-100))] bg-[var(--cds-surface-2,var(--bg-200))] p-1 pr-2.5 text-xs transition-colors hover:border-[var(--cds-border-strong,var(--border-200))]"
            >
              {att.previewUrl ? (
                <img
                  src={att.previewUrl}
                  alt={att.name}
                  className="h-9 w-9 rounded-md object-cover"
                />
              ) : (
                <div className="flex h-9 w-9 items-center justify-center rounded-md bg-[var(--cds-alpha-1,rgba(11,11,11,0.05))] text-[var(--cds-text-muted,var(--text-400))]">
                  <ImageIcon className="h-4 w-4" />
                </div>
              )}
              <div className="flex max-w-[140px] flex-col">
                <span className="font-medium text-[var(--cds-text-primary,var(--text-100))]">
                  {middleTruncate(att.name, 20)}
                </span>
                <span className="text-[11px] tabular-nums text-[var(--cds-text-muted,var(--text-400))]">
                  {formatByteSize(att.size)}
                </span>
              </div>
              <button
                type="button"
                aria-label={`Remove ${att.name}`}
                onClick={() => onRemove(att.id)}
                className="absolute -top-1.5 -right-1.5 flex h-5 w-5 items-center justify-center rounded-full border border-[var(--cds-border-strong,var(--border-200))] bg-[var(--cds-surface-3,var(--bg-000))] text-[var(--cds-text-secondary,var(--text-300))] opacity-90 shadow-xs transition hover:bg-[var(--cds-fill-danger,#d03b3b)] hover:text-white group-hover:opacity-100"
              >
                <X className="h-3 w-3" />
              </button>
            </div>
          );
        }

        const displayPath = att.path ?? att.name;

        return (
          <div
            key={att.id}
            title={displayPath}
            style={{ viewTransitionName: vtName }}
            className="cds-attachment mare-attachment-grow-in group inline-flex max-w-[260px] items-center gap-1.5 rounded-lg border border-[var(--cds-border,var(--border-100))] bg-[var(--cds-alpha-1,rgba(11,11,11,0.05))] px-2 py-1 text-xs text-[var(--cds-text-primary,var(--text-100))] transition-colors hover:border-[var(--cds-border-strong,var(--border-200))]"
          >
            <FileCode2 className="h-3.5 w-3.5 shrink-0 text-[var(--cds-text-accent,var(--accent-brand))]" />
            <span className="font-mono text-[11.5px] whitespace-nowrap">
              {middleTruncate(displayPath, 30)}
            </span>
            {att.size > 0 && (
              <span className="shrink-0 text-[10.5px] tabular-nums text-[var(--cds-text-muted,var(--text-400))]">
                {formatByteSize(att.size)}
              </span>
            )}
            <button
              type="button"
              aria-label={`Remove ${att.name}`}
              onClick={() => onRemove(att.id)}
              className="ml-0.5 flex h-4 w-4 shrink-0 items-center justify-center rounded text-[var(--cds-text-muted,var(--text-400))] transition hover:bg-[var(--cds-alpha-2,rgba(11,11,11,0.1))] hover:text-[var(--cds-text-primary,var(--text-100))]"
            >
              <X className="h-3 w-3" />
            </button>
          </div>
        );
      })}
    </div>
  );
}

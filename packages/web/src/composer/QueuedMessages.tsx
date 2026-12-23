import { useCallback, useEffect, useRef, useState } from "react";
import {
  Check,
  CornerDownRight,
  Image as ImageIcon,
  Pencil,
  Trash2,
  X,
  Zap,
} from "lucide-react";
import { AnimatePresence, motion } from "motion/react";
import type {
  ComposerActions,
  QueuedInputItem,
  QueuedInputLane,
} from "@mare-gui/contracts";

export interface QueuedMessagesProps {
  items: QueuedInputItem[];
  actions: Pick<ComposerActions, "updateQueued" | "deleteQueued">;
}

/**
 * Claude 3P tucked QueuedMessages dock directly above ChatComposer.
 * No verbose header bar — sleek single-line rows tucked behind the composer's top edge.
 * Editing uses an auto-sizing multi-line textarea (`⌘/Ctrl+Enter` or Save commits, `Esc` cancels).
 */
export function QueuedMessages({ items, actions }: QueuedMessagesProps) {
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editDraft, setEditDraft] = useState("");
  const [busyId, setBusyId] = useState<string | null>(null);
  const isComposingRef = useRef(false);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);

  const resizeTextarea = useCallback(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 120)}px`;
  }, []);

  useEffect(() => {
    if (editingId) {
      resizeTextarea();
    }
  }, [editingId, editDraft, resizeTextarea]);

  if (items.length === 0) return null;

  const startEdit = (item: QueuedInputItem) => {
    setEditingId(item.inputId);
    setEditDraft(item.text);
  };

  const cancelEdit = () => {
    setEditingId(null);
    setEditDraft("");
  };

  const commitEdit = async (item: QueuedInputItem) => {
    const trimmed = editDraft.trim();
    if (!trimmed || trimmed === item.text.trim()) {
      cancelEdit();
      return;
    }
    setBusyId(item.inputId);
    try {
      await actions.updateQueued(item.inputId, { text: trimmed });
      setEditingId(null);
      setEditDraft("");
    } finally {
      setBusyId(null);
    }
  };

  const handleToggleLane = async (item: QueuedInputItem) => {
    const nextLane: QueuedInputLane =
      item.lane === "steer" ? "follow_up" : "steer";
    setBusyId(item.inputId);
    try {
      await actions.updateQueued(item.inputId, { lane: nextLane });
    } finally {
      setBusyId(null);
    }
  };

  const handleDelete = async (inputId: string) => {
    setBusyId(inputId);
    try {
      await actions.deleteQueued(inputId);
      if (editingId === inputId) {
        cancelEdit();
      }
    } finally {
      setBusyId(null);
    }
  };

  return (
    <motion.div
      data-cds="ChatComposerQueuedMessages"
      initial={{ opacity: 0, y: 4 }}
      animate={{ opacity: 1, y: 0 }}
      exit={{ opacity: 0, y: 4 }}
      transition={{ duration: 0.14, ease: [0.165, 0.84, 0.44, 1] }}
      className="mare-queued-dock relative z-0 mx-2 -mb-2 overflow-hidden pb-2"
    >
      <div className="divide-y divide-[var(--cds-border)]">
        <AnimatePresence initial={false}>
          {items.map((item) => {
            const isEditing = editingId === item.inputId;
            const isBusy = busyId === item.inputId;
            const isSteer = item.lane === "steer";

            return (
              <motion.div
                key={item.inputId}
                layout="position"
                initial={{ opacity: 0, height: 0 }}
                animate={{ opacity: 1, height: "auto" }}
                exit={{ opacity: 0, height: 0 }}
                transition={{ duration: 0.12 }}
                className={`group flex min-h-[32px] justify-between gap-2 px-3 py-1.5 text-[12.5px] ${
                  isEditing ? "items-start" : "items-center"
                }`}
              >
                <div
                  className={`flex min-w-0 flex-1 gap-2 ${
                    isEditing ? "items-start" : "items-center"
                  }`}
                >
                  <span
                    className={`flex shrink-0 items-center ${
                      isEditing ? "mt-1" : ""
                    } ${
                      isSteer
                        ? "text-[var(--cds-clay-emphasized,var(--cds-clay,#d97757))]"
                        : "text-[var(--cds-text-muted)]"
                    }`}
                    title={isSteer ? "Steer next" : "Queued follow-up"}
                  >
                    {isSteer ? (
                      <Zap className="h-[13px] w-[13px]" strokeWidth={1.8} />
                    ) : (
                      <CornerDownRight
                        className="h-[13px] w-[13px]"
                        strokeWidth={1.75}
                      />
                    )}
                  </span>

                  {isEditing ? (
                    <div className="flex min-w-0 flex-1 items-end gap-1.5">
                      <textarea
                        ref={textareaRef}
                        rows={1}
                        autoFocus
                        value={editDraft}
                        disabled={isBusy}
                        aria-label="Edit queued message text"
                        onChange={(e) => setEditDraft(e.target.value)}
                        onCompositionStart={() => {
                          isComposingRef.current = true;
                        }}
                        onCompositionEnd={() => {
                          isComposingRef.current = false;
                        }}
                        onKeyDown={(e) => {
                          if (
                            e.nativeEvent.isComposing ||
                            e.keyCode === 229 ||
                            isComposingRef.current
                          ) {
                            return;
                          }
                          if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
                            e.preventDefault();
                            void commitEdit(item);
                          } else if (e.key === "Escape") {
                            e.preventDefault();
                            e.stopPropagation();
                            cancelEdit();
                          }
                        }}
                        className="min-h-[26px] max-h-[120px] flex-1 resize-none overflow-y-auto rounded-[6px] border border-[var(--cds-border-strong,var(--cds-border))] bg-[var(--cds-surface-3)] px-2 py-1 text-[12.5px] leading-[18px] text-[var(--cds-text-primary)] outline-none focus:border-[var(--cds-fill-accent)]"
                      />
                      <button
                        type="button"
                        disabled={isBusy || !editDraft.trim()}
                        onClick={() => void commitEdit(item)}
                        aria-label="Save queued message"
                        title="Save (⌘↵)"
                        className="inline-flex h-[24px] w-[24px] shrink-0 items-center justify-center rounded-[5px] bg-[var(--cds-fill-primary)] text-[var(--cds-on-primary)] transition hover:bg-[var(--cds-fill-primary-hover)] disabled:opacity-45"
                      >
                        <Check className="h-3 w-3" />
                      </button>
                      <button
                        type="button"
                        disabled={isBusy}
                        onClick={cancelEdit}
                        aria-label="Cancel editing"
                        title="Cancel (Esc)"
                        className="inline-flex h-[24px] w-[24px] shrink-0 items-center justify-center rounded-[5px] text-[var(--cds-text-muted)] transition hover:bg-[var(--cds-fill-ghost-hover)] hover:text-[var(--cds-text-primary)]"
                      >
                        <X className="h-3 w-3" />
                      </button>
                    </div>
                  ) : (
                    <div className="flex min-w-0 flex-1 items-center gap-1.5">
                      <span className="min-w-0 truncate text-[var(--cds-text-primary)]">
                        {item.text}
                      </span>
                      {item.images.length > 0 && (
                        <span className="inline-flex shrink-0 items-center gap-0.5 text-[11px] text-[var(--cds-text-muted)]">
                          <ImageIcon className="h-3 w-3" />
                          {item.images.length}
                        </span>
                      )}
                    </div>
                  )}
                </div>

                {!isEditing && (
                  <div className="flex shrink-0 items-center gap-0.5 text-[var(--cds-text-muted)] opacity-75 transition-opacity group-hover:opacity-100 focus-within:opacity-100">
                    <button
                      type="button"
                      disabled={isBusy}
                      onClick={() => void handleToggleLane(item)}
                      title={
                        isSteer
                          ? "Move to follow-up queue"
                          : "Promote to steer immediately"
                      }
                      className="inline-flex h-[22px] items-center rounded-[5px] px-1.5 text-[11px] font-normal transition-colors hover:bg-[var(--cds-fill-ghost-hover)] hover:text-[var(--cds-text-primary)] disabled:opacity-40"
                    >
                      {isSteer ? "Follow up" : "Steer"}
                    </button>
                    <button
                      type="button"
                      disabled={isBusy}
                      onClick={() => startEdit(item)}
                      aria-label="Edit queued message"
                      title="Edit message"
                      className="inline-flex h-[22px] w-[22px] items-center justify-center rounded-[5px] transition-colors hover:bg-[var(--cds-fill-ghost-hover)] hover:text-[var(--cds-text-primary)] disabled:opacity-40"
                    >
                      <Pencil className="h-3 w-3" />
                    </button>
                    <button
                      type="button"
                      disabled={isBusy}
                      onClick={() => void handleDelete(item.inputId)}
                      aria-label="Delete queued message"
                      title="Remove from queue"
                      className="inline-flex h-[22px] w-[22px] items-center justify-center rounded-[5px] transition-colors hover:bg-[var(--cds-fill-ghost-hover)] hover:text-[var(--cds-text-danger)] disabled:opacity-40"
                    >
                      <Trash2 className="h-3 w-3" />
                    </button>
                  </div>
                )}
              </motion.div>
            );
          })}
        </AnimatePresence>
      </div>
    </motion.div>
  );
}

import {
  Fragment,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  Check,
  ChevronLeft,
  ChevronRight,
  Eye,
  EyeOff,
  Search,
  X,
} from "lucide-react";
import type {
  InteractionReply,
  JsonRpcId,
  PendingConfirmInteraction,
  PendingEditorInteraction,
  PendingInputInteraction,
  PendingQuestionsInteraction,
  PendingSelectInteraction,
  UiQuestionItemWire,
} from "@mare-gui/contracts";
import { Button, Input } from "../primitives/index.js";

export type QuestionInteraction =
  | PendingQuestionsInteraction
  | PendingSelectInteraction
  | PendingConfirmInteraction
  | PendingInputInteraction
  | PendingEditorInteraction;

export interface QuestionCardProps {
  interaction: QuestionInteraction;
  isPrimary?: boolean;
  onResolve: (requestId: JsonRpcId, reply: InteractionReply) => Promise<void>;
}

const INTERACTIVE_SELECTOR =
  'button, a, input, textarea, select, summary, [role="button"], [role="menuitem"], [role="option"], [role="tab"], [role="textbox"], [contenteditable="true"]';

function isInteractiveTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  if (target.matches(INTERACTIVE_SELECTOR)) return true;
  return Boolean(target.closest(INTERACTIVE_SELECTOR));
}

function attachConnectionGeneration(
  reply: InteractionReply,
  interaction: QuestionInteraction,
): InteractionReply {
  const gen = (interaction as { connectionGeneration?: number })
    .connectionGeneration;
  if (typeof gen === "number") {
    return { ...reply, connectionGeneration: gen } as InteractionReply;
  }
  return reply;
}

function renderPreviewValue(preview: unknown): string | null {
  if (preview === null || preview === undefined) return null;
  if (typeof preview === "string") return preview;
  try {
    return JSON.stringify(preview, null, 2);
  } catch {
    return String(preview);
  }
}

function optionAnswerValue(opt: { label: string; value?: unknown }): string {
  if (typeof opt.value === "string" && opt.value.length > 0) {
    return opt.value;
  }
  return opt.label;
}

/* -------------------------------------------------------------------------- */
/* 1. ui.questions — Exact Claude 3P AskUserQuestion Card                     */
/* -------------------------------------------------------------------------- */

function AskUserQuestionsView({
  interaction,
  isPrimary,
  onResolve,
}: {
  interaction: PendingQuestionsInteraction;
  isPrimary: boolean;
  onResolve: (requestId: JsonRpcId, reply: InteractionReply) => Promise<void>;
}) {
  const questions = interaction.questions;
  const [activeIdx, setActiveIdx] = useState(0);
  const [answers, setAnswers] = useState<
    Record<string, string | string[] | null>
  >({});
  const [customDrafts, setCustomDrafts] = useState<Record<string, string>>({});
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const isComposingRef = useRef(false);

  const clampedIdx = Math.min(activeIdx, Math.max(0, questions.length - 1));
  const currentQ: UiQuestionItemWire | undefined = questions[clampedIdx];
  const isSingleQuestion = questions.length === 1;

  const submitAnswers = useCallback(
    async (finalAnswers: Record<string, string | string[] | null>) => {
      if (submitting) return;
      setSubmitting(true);
      setError(null);
      try {
        await onResolve(
          interaction.requestId,
          attachConnectionGeneration(
            {
              kind: "questions",
              answers: finalAnswers,
            },
            interaction,
          ),
        );
      } catch (err) {
        setError(err instanceof Error ? err.message : "Failed to submit answer");
        setSubmitting(false);
      }
    },
    [submitting, onResolve, interaction],
  );

  const dismiss = useCallback(async () => {
    if (submitting) return;
    setSubmitting(true);
    setError(null);
    try {
      await onResolve(
        interaction.requestId,
        attachConnectionGeneration(
          {
            kind: "questions",
            answers: null,
            reason: "cancelled",
          },
          interaction,
        ),
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to dismiss");
      setSubmitting(false);
    }
  }, [submitting, onResolve, interaction]);

  const keyHandlerRef = useRef<(e: KeyboardEvent) => void>(() => {});

  useEffect(() => {
    if (!isPrimary) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented) return;
      if (e.isComposing || e.keyCode === 229) return;
      if (
        isInteractiveTarget(e.target) ||
        isInteractiveTarget(document.activeElement)
      ) {
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        void dismiss();
        return;
      }
      keyHandlerRef.current(e);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [isPrimary, dismiss]);

  if (!currentQ) return null;

  const qId = currentQ.question_id;
  const isMulti = Boolean(currentQ.multi_select);
  const allowCustom = currentQ.allow_custom !== false;
  const allowSkip = Boolean(currentQ.allow_skip);
  const currentAnswer = answers[qId];
  const currentCustom = customDrafts[qId] ?? "";
  const eyebrow = currentQ.header ?? interaction.title ?? null;

  const isQuestionAnswered = (q: UiQuestionItemWire): boolean => {
    const val = answers[q.question_id];
    if (val === undefined) return false;
    if (val === null) return Boolean(q.allow_skip);
    if (Array.isArray(val)) return val.length > 0;
    return val.trim().length > 0;
  };

  const handleSelectOption = (value: string) => {
    if (submitting) return;

    if (isMulti) {
      const existing = Array.isArray(currentAnswer) ? currentAnswer : [];
      const next = existing.includes(value)
        ? existing.filter((v) => v !== value)
        : [...existing, value];
      setAnswers((prev) => ({ ...prev, [qId]: next }));
      return;
    }

    const nextAnswers = { ...answers, [qId]: value };
    setAnswers(nextAnswers);

    if (isSingleQuestion) {
      void submitAnswers(nextAnswers);
    } else if (clampedIdx < questions.length - 1) {
      setActiveIdx(clampedIdx + 1);
    }
  };

  const handleApplyCustom = () => {
    const trimmed = currentCustom.trim();
    if (!trimmed) return;

    if (isMulti) {
      const existing = Array.isArray(currentAnswer) ? currentAnswer : [];
      const next = existing.includes(trimmed)
        ? existing
        : [...existing, trimmed];
      setAnswers((prev) => ({ ...prev, [qId]: next }));
      setCustomDrafts((prev) => ({ ...prev, [qId]: "" }));
      return;
    }

    const nextAnswers = { ...answers, [qId]: trimmed };
    setAnswers(nextAnswers);
    if (isSingleQuestion) {
      void submitAnswers(nextAnswers);
    } else if (clampedIdx < questions.length - 1) {
      setActiveIdx(clampedIdx + 1);
    }
  };

  const handleSkip = () => {
    const nextAnswers = { ...answers, [qId]: null };
    setAnswers(nextAnswers);
    if (isSingleQuestion) {
      void submitAnswers(nextAnswers);
    } else if (clampedIdx < questions.length - 1) {
      setActiveIdx(clampedIdx + 1);
    }
  };

  const handleFinalSubmit = () => {
    const merged: Record<string, string | string[] | null> = { ...answers };
    const trimmedCustom = currentCustom.trim();
    if (trimmedCustom) {
      if (isMulti) {
        const arr = Array.isArray(merged[qId]) ? [...(merged[qId] as string[])] : [];
        if (!arr.includes(trimmedCustom)) arr.push(trimmedCustom);
        merged[qId] = arr;
      } else {
        merged[qId] = trimmedCustom;
      }
    }
    void submitAnswers(merged);
  };

  const allReady = questions.every((q) => {
    if (q.question_id === qId && currentCustom.trim().length > 0) return true;
    return isQuestionAnswered(q);
  });

  // Wire live 1..9 option shortcut + Enter submit for primary card (never hijacks inputs/buttons)
  keyHandlerRef.current = (e: KeyboardEvent) => {
    if (submitting) return;
    if (!e.metaKey && !e.ctrlKey && !e.altKey && e.key >= "1" && e.key <= "9") {
      const idx = Number(e.key) - 1;
      const opt = currentQ.options[idx];
      if (!opt) return;
      e.preventDefault();
      handleSelectOption(optionAnswerValue(opt));
      return;
    }
    if (e.key === "Enter" && !e.shiftKey && !e.altKey && allReady) {
      e.preventDefault();
      handleFinalSubmit();
    }
  };

  const qPreview = renderPreviewValue(currentQ.preview);
  const showFooter = isMulti || !isSingleQuestion || allowSkip;

  return (
    <div
      data-cds="AskUserQuestion"
      role="region"
      aria-label={eyebrow ?? "Question"}
      className="mare-question-card shadow-composer flex flex-col overflow-hidden pt-3 font-normal"
    >
      {/* Optional plain eyebrow text (no pill badge!) */}
      {eyebrow && (
        <div className="flex items-center justify-between gap-2 ps-4 pe-3 pb-0.5 text-[12.5px] font-normal text-[var(--cds-text-secondary)]">
          <span className="truncate">{eyebrow}</span>
          {isMulti && (
            <span className="shrink-0 text-[11px] text-[var(--cds-text-muted)]">
              Select all that apply
            </span>
          )}
        </div>
      )}

      {/* Question heading + multi-question pager + quiet top-right X */}
      <div className="flex items-start gap-2 ps-4 pe-3 pb-1.5">
        <p className="min-w-0 flex-1 text-[13.5px] leading-[19px] font-semibold text-[var(--cds-text-primary)]">
          {currentQ.question}
        </p>

        <div className="flex shrink-0 items-center gap-0.5">
          {questions.length > 1 && (
            <div className="mr-1 flex items-center gap-0.5">
              <button
                type="button"
                disabled={clampedIdx === 0}
                onClick={() => setActiveIdx((i) => Math.max(0, i - 1))}
                aria-label="Previous question"
                className="inline-flex h-5 w-5 items-center justify-center rounded-[5px] text-[var(--cds-text-muted)] transition hover:bg-[var(--cds-fill-ghost-hover)] hover:text-[var(--cds-text-primary)] disabled:opacity-35"
              >
                <ChevronLeft className="h-3.5 w-3.5" />
              </button>
              <span className="px-0.5 text-[12px] tabular-nums text-[var(--cds-text-muted)]">
                {clampedIdx + 1} of {questions.length}
              </span>
              <button
                type="button"
                disabled={clampedIdx >= questions.length - 1}
                onClick={() =>
                  setActiveIdx((i) => Math.min(questions.length - 1, i + 1))
                }
                aria-label="Next question"
                className="inline-flex h-5 w-5 items-center justify-center rounded-[5px] text-[var(--cds-text-muted)] transition hover:bg-[var(--cds-fill-ghost-hover)] hover:text-[var(--cds-text-primary)] disabled:opacity-35"
              >
                <ChevronRight className="h-3.5 w-3.5" />
              </button>
            </div>
          )}

          <button
            type="button"
            disabled={submitting}
            onClick={() => void dismiss()}
            aria-label="Dismiss question"
            title="Dismiss (Esc)"
            className="inline-flex h-5 w-5 items-center justify-center rounded-[5px] text-[var(--cds-text-muted)] transition hover:bg-[var(--cds-fill-ghost-hover)] hover:text-[var(--cds-text-primary)] disabled:opacity-40"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>

      {/* Multi-question subtle step tabs */}
      {questions.length > 1 && (
        <div className="flex items-center gap-1 overflow-x-auto px-4 pb-1.5">
          {questions.map((q, idx) => {
            const answered = isQuestionAnswered(q);
            const active = idx === clampedIdx;
            return (
              <button
                key={q.question_id}
                type="button"
                onClick={() => setActiveIdx(idx)}
                className={`inline-flex shrink-0 items-center gap-1 rounded-[var(--cds-radius,6px)] px-2 py-0.5 text-[11.5px] transition-colors ${
                  active
                    ? "bg-[var(--cds-fill-ghost-selected)] font-medium text-[var(--cds-text-primary)]"
                    : "text-[var(--cds-text-muted)] hover:bg-[var(--cds-fill-ghost-hover)] hover:text-[var(--cds-text-secondary)]"
                }`}
              >
                {answered && (
                  <Check className="h-2.5 w-2.5 text-[var(--cds-text-success)]" />
                )}
                <span>{q.header ?? `Q${idx + 1}`}</span>
              </button>
            );
          })}
        </div>
      )}

      {qPreview && (
        <pre className="epitaxy-card-outline mx-4 mb-1.5 max-h-32 overflow-auto rounded-[6px] bg-[var(--cds-surface-0)] px-3 py-2 font-mono text-[11.5px] text-[var(--cds-text-secondary)]">
          {qPreview}
        </pre>
      )}

      {/* Options list with hairline 0.5px dividers */}
      <div className="max-h-[min(45vh,380px)] overflow-y-auto p-1.5">
        {currentQ.options.map((opt, idx) => {
          const val = optionAnswerValue(opt);
          const selected = isMulti
            ? Array.isArray(currentAnswer) && currentAnswer.includes(val)
            : currentAnswer === val;
          return (
            <Fragment key={`${qId}-${idx}-${opt.label}`}>
              {idx > 0 && (
                <div className="mx-3 h-[0.5px] bg-[var(--cds-alpha-2)]" />
              )}
              <button
                type="button"
                disabled={submitting}
                onClick={() => handleSelectOption(val)}
                className={`group flex min-h-[var(--cds-question-row-h,36px)] w-full items-center gap-2.5 rounded-[10px] px-2 py-1.5 text-left transition active:scale-[0.99] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--cds-fill-accent)] ${
                  selected
                    ? "bg-[var(--cds-alpha-1)]"
                    : "hover:bg-[var(--cds-alpha-1)]"
                }`}
              >
                <span
                  className={`flex size-6 shrink-0 items-center justify-center rounded-[6px] text-[12px] transition-colors ${
                    selected
                      ? "bg-[var(--cds-fill-accent)] text-[var(--cds-on-accent,#ffffff)]"
                      : "bg-[var(--cds-alpha-1)] text-[var(--cds-text-muted)] group-hover:bg-[var(--cds-alpha-2)] group-hover:text-[var(--cds-text-primary)]"
                  }`}
                >
                  {selected ? <Check className="h-3.5 w-3.5" /> : idx + 1}
                </span>
                <div className="min-w-0 flex-1">
                  <div className="text-[13px] leading-[18px] font-normal text-[var(--cds-text-primary)]">
                    {opt.label}
                  </div>
                  {opt.description && (
                    <div className="mt-0.5 text-[12px] leading-[16px] text-[var(--cds-text-muted)]">
                      {opt.description}
                    </div>
                  )}
                </div>
              </button>
            </Fragment>
          );
        })}

        {/* Seamless borderless inline "Other" row */}
        {allowCustom && (
          <>
            {currentQ.options.length > 0 && (
              <div className="mx-3 h-[0.5px] bg-[var(--cds-alpha-2)]" />
            )}
            <div className="flex min-h-[var(--cds-question-row-h,36px)] items-center gap-2.5 rounded-[10px] px-2 py-1">
              <span
                className={`flex size-6 shrink-0 items-center justify-center rounded-[6px] text-[12px] transition-colors ${
                  currentCustom.trim()
                    ? "bg-[var(--cds-fill-accent)] text-[var(--cds-on-accent,#ffffff)]"
                    : "bg-[var(--cds-alpha-1)] text-[var(--cds-text-muted)]"
                }`}
              >
                {currentQ.options.length + 1}
              </span>
              <input
                type="text"
                value={currentCustom}
                onChange={(e) =>
                  setCustomDrafts((prev) => ({
                    ...prev,
                    [qId]: e.target.value,
                  }))
                }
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
                  if (e.key === "Enter" && currentCustom.trim()) {
                    e.preventDefault();
                    handleApplyCustom();
                  }
                }}
                placeholder="Type something…"
                className="min-w-0 flex-1 bg-transparent text-[13px] text-[var(--cds-text-primary)] outline-none placeholder:text-[var(--cds-text-muted)]"
              />
              {currentCustom.trim().length > 0 && (
                <button
                  type="button"
                  disabled={submitting}
                  onClick={handleApplyCustom}
                  className="inline-flex h-[24px] shrink-0 items-center rounded-[var(--cds-radius,6px)] bg-[var(--cds-fill-primary)] px-2.5 text-[12px] font-medium text-[var(--cds-on-primary)] transition hover:bg-[var(--cds-fill-primary-hover)] disabled:opacity-40"
                >
                  {isMulti ? "Add" : isSingleQuestion ? "Send" : "Next"}
                </button>
              )}
            </div>
          </>
        )}
      </div>

      {error && (
        <div className="mx-3 mb-2 flex items-center justify-between rounded-[6px] bg-[var(--cds-bg-danger)] px-2.5 py-1.5 text-xs text-[var(--cds-text-danger)]">
          <span>{error}</span>
          <button type="button" onClick={() => setError(null)}>
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}

      {/* Transparent footer with hairline divider ONLY when needed (Skip / Multi / Multi-question) */}
      {showFooter && (
        <>
          <div className="h-[0.5px] bg-[var(--cds-alpha-2)]" />
          <div className="flex min-h-[38px] items-center justify-end gap-1.5 px-3.5 py-1.5">
            {allowSkip && (
              <button
                type="button"
                disabled={submitting}
                onClick={handleSkip}
                className="inline-flex h-[24px] items-center rounded-[var(--cds-radius,6px)] px-2 text-[12px] font-normal text-[var(--cds-text-secondary)] transition hover:bg-[var(--cds-fill-ghost-hover)] hover:text-[var(--cds-text-primary)] disabled:opacity-45"
              >
                Skip
              </button>
            )}

            {(isMulti || !isSingleQuestion) && (
              <button
                type="button"
                disabled={!allReady || submitting}
                onClick={handleFinalSubmit}
                className="inline-flex h-[24px] items-center rounded-[var(--cds-radius,6px)] bg-[var(--cds-fill-primary)] px-2.5 text-[12px] font-medium text-[var(--cds-on-primary)] transition hover:bg-[var(--cds-fill-primary-hover)] disabled:opacity-40"
              >
                {submitting ? "Submitting…" : "Submit"}
              </button>
            )}
          </div>
        </>
      )}
    </div>
  );
}

/* -------------------------------------------------------------------------- */
/* 2. ui.select — Live-updating Select Card (supports ui/select-updated)      */
/* -------------------------------------------------------------------------- */

type SelectItemWithId = PendingSelectInteraction["items"][number] & {
  item_id?: string | number | null;
};

export function getSelectItemKey(
  item: SelectItemWithId,
  index: number,
): { key: string; hasStableId: boolean } {
  const rawId = item.item_id;
  if (
    (typeof rawId === "string" && rawId.trim().length > 0) ||
    (typeof rawId === "number" && Number.isFinite(rawId))
  ) {
    return { key: `id:${String(rawId)}`, hasStableId: true };
  }
  return { key: `idx:${index}`, hasStableId: false };
}

/**
 * Reconciles a multi-select selection set whenever `interaction.items` updates
 * dynamically (`ui/select-updated`):
 * - Items with `item_id` retain selection across reorders/insertions unless removed or disabled.
 * - Lists without `item_id` reset selection when the item list changes so stale indices
 *   never silently target different options.
 */
export function reconcileMultiSelectKeys(
  prevSelectedKeys: readonly string[],
  prevItems: readonly SelectItemWithId[],
  nextItems: readonly SelectItemWithId[],
): string[] {
  const nextHasAnyStableId = nextItems.some(
    (it, idx) => getSelectItemKey(it, idx).hasStableId,
  );
  const prevHasAnyStableId = prevItems.some(
    (it, idx) => getSelectItemKey(it, idx).hasStableId,
  );

  // If list changed and items have no stable item_id, reset to avoid index drift
  if (!nextHasAnyStableId || !prevHasAnyStableId) {
    const sameShape =
      prevItems.length === nextItems.length &&
      prevItems.every(
        (prev, i) =>
          prev.label === nextItems[i]?.label &&
          prev.value === nextItems[i]?.value,
      );
    if (!sameShape) {
      return [];
    }
  }

  const validKeys = new Set<string>();
  nextItems.forEach((it, idx) => {
    if (!it.disabled) {
      validKeys.add(getSelectItemKey(it, idx).key);
    }
  });
  return prevSelectedKeys.filter((k) => validKeys.has(k));
}

export function resolveSubmittedMultiIndices(
  selectedKeys: readonly string[],
  items: readonly SelectItemWithId[],
): number[] {
  const selectedSet = new Set(selectedKeys);
  const indices: number[] = [];
  items.forEach((item, idx) => {
    if (item.disabled) return;
    if (selectedSet.has(getSelectItemKey(item, idx).key)) {
      indices.push(idx);
    }
  });
  return indices;
}

function SelectInteractionView({
  interaction,
  isPrimary,
  onResolve,
}: {
  interaction: PendingSelectInteraction;
  isPrimary: boolean;
  onResolve: (requestId: JsonRpcId, reply: InteractionReply) => Promise<void>;
}) {
  const typedItems = interaction.items as SelectItemWithId[];
  const [filterText, setFilterText] = useState(interaction.filter ?? "");
  const [activeIndex, setActiveIndex] = useState(interaction.selected ?? 0);
  const [selectedKeys, setSelectedKeys] = useState<string[]>(() => {
    if (!interaction.multi || interaction.selected < 0) return [];
    const initial = typedItems[interaction.selected];
    if (!initial || initial.disabled) return [];
    return [getSelectItemKey(initial, interaction.selected).key];
  });
  const prevItemsRef = useRef<readonly SelectItemWithId[]>(typedItems);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (interaction.filter !== undefined && interaction.filter !== null) {
      setFilterText(interaction.filter);
    }
  }, [interaction.filter]);

  useEffect(() => {
    if (typeof interaction.selected === "number") {
      setActiveIndex(interaction.selected);
    }
  }, [interaction.selected, interaction.items]);

  // Reconcile multi-select keys safely across dynamic item list updates
  useEffect(() => {
    if (prevItemsRef.current === typedItems) return;
    const prevItems = prevItemsRef.current;
    prevItemsRef.current = typedItems;
    if (!interaction.multi) return;
    setSelectedKeys((prev) =>
      reconcileMultiSelectKeys(prev, prevItems, typedItems),
    );
  }, [interaction.multi, typedItems]);

  const resolvedMultiIndices = useMemo(
    () => resolveSubmittedMultiIndices(selectedKeys, typedItems),
    [selectedKeys, typedItems],
  );

  const allowEmpty =
    (interaction as { allowEmpty?: boolean; allow_empty?: boolean }).allowEmpty ??
    (interaction as { allow_empty?: boolean }).allow_empty ??
    true;
  const minSelected =
    typeof (interaction as { minSelected?: number }).minSelected === "number"
      ? Math.max(0, (interaction as { minSelected?: number }).minSelected!)
      : allowEmpty
        ? 0
        : 1;
  const canSubmitMulti = !submitting && resolvedMultiIndices.length >= minSelected;

  const toggleMultiItem = useCallback(
    (item: SelectItemWithId, originalIndex: number) => {
      if (item.disabled) return;
      const { key } = getSelectItemKey(item, originalIndex);
      setSelectedKeys((prev) =>
        prev.includes(key) ? prev.filter((k) => k !== key) : [...prev, key],
      );
    },
    [],
  );

  const indexedItems = useMemo(() => {
    const q = filterText.trim().toLowerCase();
    return typedItems
      .map((item, originalIndex) => ({ item, originalIndex }))
      .filter(({ item }) => {
        if (!q) return true;
        return (
          item.label.toLowerCase().includes(q) ||
          (item.detail?.toLowerCase().includes(q) ?? false)
        );
      });
  }, [typedItems, filterText]);

  const cancel = useCallback(async () => {
    if (submitting) return;
    setSubmitting(true);
    setError(null);
    try {
      await onResolve(
        interaction.requestId,
        attachConnectionGeneration(
          {
            kind: "select",
            index: null,
            indices: null,
            reason: "cancelled",
          },
          interaction,
        ),
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to cancel selection");
      setSubmitting(false);
    }
  }, [submitting, onResolve, interaction]);

  const confirmSingle = useCallback(
    async (originalIndex: number) => {
      if (submitting) return;
      const item = interaction.items[originalIndex];
      if (!item || item.disabled) return;
      setSubmitting(true);
      setError(null);
      try {
        await onResolve(
          interaction.requestId,
          attachConnectionGeneration(
            {
              kind: "select",
              index: originalIndex,
              value: item.value ?? item.label,
            },
            interaction,
          ),
        );
      } catch (err) {
        setError(err instanceof Error ? err.message : "Failed to submit selection");
        setSubmitting(false);
      }
    },
    [submitting, interaction, onResolve],
  );

  const confirmMulti = useCallback(async () => {
    if (!canSubmitMulti) return;
    setSubmitting(true);
    setError(null);
    try {
      const sorted = resolveSubmittedMultiIndices(selectedKeys, typedItems);
      await onResolve(
        interaction.requestId,
        attachConnectionGeneration(
          {
            kind: "select",
            indices: sorted,
            value: sorted.map(
              (i) => interaction.items[i]?.value ?? interaction.items[i]?.label,
            ),
          },
          interaction,
        ),
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to submit selection");
      setSubmitting(false);
    }
  }, [canSubmitMulti, selectedKeys, typedItems, interaction, onResolve]);

  useEffect(() => {
    if (!isPrimary) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented) return;
      if (e.isComposing || e.keyCode === 229) return;
      if (
        isInteractiveTarget(e.target) ||
        isInteractiveTarget(document.activeElement)
      ) {
        return;
      }

      if (e.key === "Escape") {
        e.preventDefault();
        void cancel();
      } else if (
        !e.metaKey &&
        !e.ctrlKey &&
        !e.altKey &&
        e.key >= "1" &&
        e.key <= "9"
      ) {
        const entry = indexedItems[Number(e.key) - 1];
        if (!entry || entry.item.disabled) return;
        e.preventDefault();
        if (interaction.multi) {
          toggleMultiItem(entry.item, entry.originalIndex);
        } else {
          setActiveIndex(entry.originalIndex);
          void confirmSingle(entry.originalIndex);
        }
      } else if (e.key === "ArrowDown" && indexedItems.length > 0) {
        e.preventDefault();
        const curPos = indexedItems.findIndex(
          (x) => x.originalIndex === activeIndex,
        );
        const next = indexedItems[(curPos + 1) % indexedItems.length];
        if (next) setActiveIndex(next.originalIndex);
      } else if (e.key === "ArrowUp" && indexedItems.length > 0) {
        e.preventDefault();
        const curPos = indexedItems.findIndex(
          (x) => x.originalIndex === activeIndex,
        );
        const prev =
          indexedItems[
            (curPos - 1 + indexedItems.length) % indexedItems.length
          ];
        if (prev) setActiveIndex(prev.originalIndex);
      } else if (e.key === "Enter") {
        e.preventDefault();
        if (interaction.multi) {
          if (canSubmitMulti) {
            void confirmMulti();
          }
        } else {
          void confirmSingle(activeIndex);
        }
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    isPrimary,
    indexedItems,
    activeIndex,
    interaction.multi,
    canSubmitMulti,
    toggleMultiItem,
    cancel,
    confirmSingle,
    confirmMulti,
  ]);

  const showSearch =
    Boolean(interaction.allowSearch) || interaction.items.length > 6;

  return (
    <div
      data-cds="AskUserQuestion"
      role="region"
      aria-label={interaction.title || "Select an option"}
      className="mare-question-card shadow-composer flex flex-col overflow-hidden pt-3 font-normal"
    >
      <div className="flex items-start justify-between gap-2 ps-4 pe-3 pb-1.5">
        <div className="min-w-0 flex-1">
          <h3 className="text-[13.5px] leading-[19px] font-semibold text-[var(--cds-text-primary)]">
            {interaction.title || "Choose an option"}
          </h3>
          {interaction.body && interaction.body.length > 0 && (
            <div className="mt-0.5 text-[12px] text-[var(--cds-text-secondary)]">
              {interaction.body
                .map((line) =>
                  typeof line === "string" ? line : JSON.stringify(line),
                )
                .join("\n")}
            </div>
          )}
        </div>
        <button
          type="button"
          disabled={submitting}
          onClick={() => void cancel()}
          aria-label="Cancel selection"
          className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-[5px] text-[var(--cds-text-muted)] transition hover:bg-[var(--cds-fill-ghost-hover)] hover:text-[var(--cds-text-primary)]"
        >
          <X className="h-3.5 w-3.5" />
        </button>
      </div>

      {showSearch && (
        <div className="px-3.5 pb-1.5">
          <div className="flex items-center gap-1.5 rounded-[var(--cds-radius,6px)] border border-[var(--cds-border)] bg-[var(--cds-surface-1)] px-2.5 py-1">
            <Search className="h-3.5 w-3.5 text-[var(--cds-text-muted)]" />
            <input
              type="text"
              value={filterText}
              onChange={(e) => setFilterText(e.target.value)}
              placeholder="Filter options…"
              className="w-full bg-transparent text-[12.5px] text-[var(--cds-text-primary)] outline-none placeholder:text-[var(--cds-text-muted)]"
            />
          </div>
        </div>
      )}

      <div className="max-h-[min(45vh,340px)] overflow-y-auto p-1.5">
        {indexedItems.length === 0 ? (
          <div className="px-3 py-3 text-center text-xs text-[var(--cds-text-muted)]">
            No matching options
          </div>
        ) : (
          indexedItems.map(({ item, originalIndex }, idx) => {
            const itemKey = getSelectItemKey(item, originalIndex).key;
            const isSelected = interaction.multi
              ? !item.disabled && selectedKeys.includes(itemKey)
              : activeIndex === originalIndex;

            return (
              <Fragment key={`${itemKey}-${item.label}`}>
                {idx > 0 && (
                  <div className="mx-3 h-[0.5px] bg-[var(--cds-alpha-2)]" />
                )}
                <button
                  type="button"
                  disabled={item.disabled || submitting}
                  onMouseEnter={() => setActiveIndex(originalIndex)}
                  onClick={() => {
                    if (interaction.multi) {
                      toggleMultiItem(item, originalIndex);
                    } else {
                      setActiveIndex(originalIndex);
                      void confirmSingle(originalIndex);
                    }
                  }}
                  className={`group flex min-h-[var(--cds-question-row-h,36px)] w-full items-center gap-2.5 rounded-[10px] px-2 py-1.5 text-left transition ${
                    isSelected
                      ? "bg-[var(--cds-alpha-1)]"
                      : "hover:bg-[var(--cds-alpha-1)]"
                  } disabled:cursor-not-allowed disabled:opacity-45`}
                >
                  <span
                    className={`flex size-6 shrink-0 items-center justify-center rounded-[6px] text-[12px] ${
                      isSelected
                        ? "bg-[var(--cds-fill-accent)] text-[var(--cds-on-accent,#ffffff)]"
                        : "bg-[var(--cds-alpha-1)] text-[var(--cds-text-muted)] group-hover:bg-[var(--cds-alpha-2)] group-hover:text-[var(--cds-text-primary)]"
                    }`}
                  >
                    {isSelected ? (
                      <Check className="h-3.5 w-3.5" />
                    ) : (
                      originalIndex + 1
                    )}
                  </span>
                  <div className="min-w-0 flex-1">
                    <div className="text-[13px] font-normal text-[var(--cds-text-primary)]">
                      {item.label}
                    </div>
                    {item.detail && (
                      <div className="text-[12px] text-[var(--cds-text-muted)]">
                        {item.detail}
                      </div>
                    )}
                  </div>
                </button>
              </Fragment>
            );
          })
        )}
      </div>

      {error && (
        <div className="mx-3 mb-2 flex items-center justify-between rounded-[6px] bg-[var(--cds-bg-danger)] px-2.5 py-1.5 text-xs text-[var(--cds-text-danger)]">
          <span>{error}</span>
          <button type="button" onClick={() => setError(null)}>
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}

      {interaction.multi && (
        <>
          <div className="h-[0.5px] bg-[var(--cds-alpha-2)]" />
          <div className="flex items-center justify-end gap-1.5 px-3.5 py-1.5">
            <button
              type="button"
              disabled={!canSubmitMulti}
              onClick={() => void confirmMulti()}
              className="inline-flex h-[24px] items-center rounded-[var(--cds-radius,6px)] bg-[var(--cds-fill-primary)] px-2.5 text-[12px] font-medium text-[var(--cds-on-primary)] transition hover:bg-[var(--cds-fill-primary-hover)] disabled:opacity-40"
            >
              {interaction.acceptLabel ?? "Confirm"}
            </button>
          </div>
        </>
      )}
    </div>
  );
}

/* -------------------------------------------------------------------------- */
/* 3. ui.confirm                                                              */
/* -------------------------------------------------------------------------- */

function ConfirmInteractionView({
  interaction,
  isPrimary,
  onResolve,
}: {
  interaction: PendingConfirmInteraction;
  isPrimary: boolean;
  onResolve: (requestId: JsonRpcId, reply: InteractionReply) => Promise<void>;
}) {
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const defaultNo = interaction.defaultValue === false;

  const respond = useCallback(
    async (confirmed: boolean) => {
      if (submitting) return;
      setSubmitting(true);
      setError(null);
      try {
        await onResolve(
          interaction.requestId,
          attachConnectionGeneration({ kind: "confirm", confirmed }, interaction),
        );
      } catch (err) {
        setError(err instanceof Error ? err.message : "Failed to send confirmation");
        setSubmitting(false);
      }
    },
    [submitting, onResolve, interaction],
  );

  useEffect(() => {
    if (!isPrimary) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented) return;
      if (e.isComposing || e.keyCode === 229) return;
      if (
        isInteractiveTarget(e.target) ||
        isInteractiveTarget(document.activeElement)
      ) {
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        void respond(false);
      } else if (e.key === "Enter" && !e.shiftKey) {
        e.preventDefault();
        void respond(!defaultNo);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [isPrimary, defaultNo, respond]);

  return (
    <div
      data-cds="AskUserQuestion"
      role="region"
      aria-label="Confirmation required"
      className="epitaxy-approval-card flex flex-col gap-[10px] p-[12px]"
    >
      <p className="text-[13px] leading-[18px] font-medium text-[var(--cds-text-primary)]">
        {interaction.prompt}
      </p>
      {error && (
        <div className="flex items-center justify-between rounded-[6px] bg-[var(--cds-bg-danger)] px-2.5 py-1.5 text-xs text-[var(--cds-text-danger)]">
          <span>{error}</span>
          <button type="button" onClick={() => setError(null)}>
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}
      <div className="flex items-center justify-end gap-1.5">
        <Button
          variant={defaultNo ? "primary" : "secondary"}
          size="sm"
          disabled={submitting}
          onClick={() => void respond(false)}
          className={defaultNo ? undefined : "font-normal"}
        >
          Cancel
        </Button>
        <Button
          variant={!defaultNo ? "primary" : "secondary"}
          size="sm"
          disabled={submitting}
          onClick={() => void respond(true)}
          className={!defaultNo ? undefined : "font-normal"}
        >
          Confirm
        </Button>
      </div>
    </div>
  );
}

/* -------------------------------------------------------------------------- */
/* 4. ui.input                                                                */
/* -------------------------------------------------------------------------- */

function InputInteractionView({
  interaction,
  onResolve,
}: {
  interaction: PendingInputInteraction;
  onResolve: (requestId: JsonRpcId, reply: InteractionReply) => Promise<void>;
}) {
  const [value, setValue] = useState(interaction.defaultValue ?? "");
  const [revealed, setRevealed] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const isComposingRef = useRef(false);

  const submit = async () => {
    if (submitting) return;
    setSubmitting(true);
    setError(null);
    try {
      await onResolve(
        interaction.requestId,
        attachConnectionGeneration({ kind: "input", text: value }, interaction),
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to submit input");
      setSubmitting(false);
    }
  };

  const cancel = async () => {
    if (submitting) return;
    setSubmitting(true);
    setError(null);
    try {
      await onResolve(
        interaction.requestId,
        attachConnectionGeneration(
          {
            kind: "input",
            text: null,
            reason: "cancelled",
          },
          interaction,
        ),
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to cancel input");
      setSubmitting(false);
    }
  };

  return (
    <div
      data-cds="AskUserQuestion"
      role="region"
      aria-label={interaction.title || "Input requested"}
      className="epitaxy-approval-card flex flex-col gap-[10px] p-[12px]"
    >
      <div className="flex items-center justify-between gap-2">
        <h3 className="text-[13px] font-semibold text-[var(--cds-text-primary)]">
          {interaction.title || "Enter value"}
        </h3>
        <button
          type="button"
          disabled={submitting}
          onClick={() => void cancel()}
          aria-label="Cancel input"
          className="inline-flex h-5 w-5 items-center justify-center rounded-[5px] text-[var(--cds-text-muted)] transition hover:bg-[var(--cds-fill-ghost-hover)] hover:text-[var(--cds-text-primary)]"
        >
          <X className="h-3.5 w-3.5" />
        </button>
      </div>

      <div className="flex items-center gap-1.5">
        <Input
          type={interaction.secret && !revealed ? "password" : "text"}
          size="md"
          autoFocus
          value={value}
          onChange={(e) => setValue(e.target.value)}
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
            if (e.key === "Enter") {
              e.preventDefault();
              void submit();
            } else if (e.key === "Escape") {
              e.preventDefault();
              void cancel();
            }
          }}
          placeholder={interaction.placeholder || "Type your response…"}
          className="flex-1 bg-[var(--cds-surface-0)]"
        />
        {interaction.secret && (
          <button
            type="button"
            aria-label={revealed ? "Hide secret" : "Reveal secret"}
            onClick={() => setRevealed((r) => !r)}
            className="inline-flex h-[var(--cds-h-control,28px)] w-[var(--cds-h-control,28px)] shrink-0 items-center justify-center rounded-[var(--cds-radius,6px)] text-[var(--cds-text-muted)] transition hover:bg-[var(--cds-fill-ghost-hover)] hover:text-[var(--cds-text-primary)]"
          >
            {revealed ? (
              <EyeOff className="h-3.5 w-3.5" />
            ) : (
              <Eye className="h-3.5 w-3.5" />
            )}
          </button>
        )}
      </div>

      {error && (
        <div className="flex items-center justify-between rounded-[6px] bg-[var(--cds-bg-danger)] px-2.5 py-1.5 text-xs text-[var(--cds-text-danger)]">
          <span>{error}</span>
          <button type="button" onClick={() => setError(null)}>
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}

      <div className="flex items-center justify-end gap-1.5">
        <Button
          variant="ghost"
          size="sm"
          disabled={submitting}
          onClick={() => void cancel()}
          className="font-normal"
        >
          Cancel
        </Button>
        <Button
          variant="primary"
          size="sm"
          disabled={submitting}
          onClick={() => void submit()}
        >
          Submit
        </Button>
      </div>
    </div>
  );
}

/* -------------------------------------------------------------------------- */
/* 5. ui.editor                                                               */
/* -------------------------------------------------------------------------- */

function EditorInteractionView({
  interaction,
  onResolve,
}: {
  interaction: PendingEditorInteraction;
  onResolve: (requestId: JsonRpcId, reply: InteractionReply) => Promise<void>;
}) {
  const [text, setText] = useState(interaction.prefill ?? "");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async () => {
    if (submitting) return;
    setSubmitting(true);
    setError(null);
    try {
      await onResolve(
        interaction.requestId,
        attachConnectionGeneration({ kind: "editor", text }, interaction),
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to submit editor content");
      setSubmitting(false);
    }
  };

  const cancel = async () => {
    if (submitting) return;
    setSubmitting(true);
    setError(null);
    try {
      await onResolve(
        interaction.requestId,
        attachConnectionGeneration(
          {
            kind: "editor",
            text: null,
            reason: "cancelled",
          },
          interaction,
        ),
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to cancel editor");
      setSubmitting(false);
    }
  };

  const lineCount = text.split("\n").length;

  return (
    <div
      data-cds="AskUserQuestion"
      role="region"
      aria-label={interaction.title || "Editor requested"}
      className="epitaxy-approval-card flex flex-col gap-[10px] p-[12px]"
    >
      <div className="flex items-center justify-between gap-2">
        <h3 className="text-[13px] font-semibold text-[var(--cds-text-primary)]">
          {interaction.title || "Edit content"}
        </h3>
        <div className="flex items-center gap-2">
          <span className="font-mono text-[11px] tabular-nums text-[var(--cds-text-muted)]">
            {lineCount} {lineCount === 1 ? "line" : "lines"}
          </span>
          <button
            type="button"
            disabled={submitting}
            onClick={() => void cancel()}
            aria-label="Cancel editor"
            className="inline-flex h-5 w-5 items-center justify-center rounded-[5px] text-[var(--cds-text-muted)] transition hover:bg-[var(--cds-fill-ghost-hover)] hover:text-[var(--cds-text-primary)]"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>

      <textarea
        rows={6}
        autoFocus
        value={text}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing || e.keyCode === 229) return;
          if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
            e.preventDefault();
            void submit();
          } else if (e.key === "Escape") {
            e.preventDefault();
            void cancel();
          }
        }}
        className="w-full resize-y rounded-[var(--cds-radius,6px)] border border-[var(--cds-border-strong)] bg-[var(--cds-surface-0)] p-2.5 font-mono text-[12px] leading-[17px] text-[var(--cds-text-primary)] outline-none focus:border-[var(--cds-fill-accent)]"
      />

      {error && (
        <div className="flex items-center justify-between rounded-[6px] bg-[var(--cds-bg-danger)] px-2.5 py-1.5 text-xs text-[var(--cds-text-danger)]">
          <span>{error}</span>
          <button type="button" onClick={() => setError(null)}>
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}

      <div className="flex items-center justify-between gap-2">
        <span className="font-mono text-[11px] text-[var(--cds-text-muted)]">
          ⌘↵ to submit
        </span>
        <div className="flex items-center gap-1.5">
          <Button
            variant="ghost"
            size="sm"
            disabled={submitting}
            onClick={() => void cancel()}
            className="font-normal"
          >
            Cancel
          </Button>
          <Button
            variant="primary"
            size="sm"
            disabled={submitting}
            onClick={() => void submit()}
          >
            Submit
          </Button>
        </div>
      </div>
    </div>
  );
}

/* -------------------------------------------------------------------------- */
/* Unified QuestionCard Dispatcher                                            */
/* -------------------------------------------------------------------------- */

export function QuestionCard({
  interaction,
  isPrimary = true,
  onResolve,
}: QuestionCardProps) {
  switch (interaction.kind) {
    case "questions":
      return (
        <AskUserQuestionsView
          interaction={interaction}
          isPrimary={isPrimary}
          onResolve={onResolve}
        />
      );
    case "select":
      return (
        <SelectInteractionView
          interaction={interaction}
          isPrimary={isPrimary}
          onResolve={onResolve}
        />
      );
    case "confirm":
      return (
        <ConfirmInteractionView
          interaction={interaction}
          isPrimary={isPrimary}
          onResolve={onResolve}
        />
      );
    case "input":
      return (
        <InputInteractionView interaction={interaction} onResolve={onResolve} />
      );
    case "editor":
      return (
        <EditorInteractionView
          interaction={interaction}
          onResolve={onResolve}
        />
      );
  }
}

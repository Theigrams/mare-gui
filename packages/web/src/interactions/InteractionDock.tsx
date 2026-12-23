import { AnimatePresence, motion } from "motion/react";
import type {
  InteractionReply,
  JsonRpcId,
  PendingInteraction,
} from "@mare-gui/contracts";
import "./interactions.css";
import { ApprovalCard } from "./ApprovalCard.js";
import { QuestionCard } from "./QuestionCard.js";

export interface InteractionDockProps {
  interactions: PendingInteraction[];
  /** Active RPC connection generation used to namespace card React keys across reconnects. */
  connectionGeneration?: number;
  onResolve: (requestId: JsonRpcId, reply: InteractionReply) => Promise<void>;
}

export function buildInteractionCardKey(
  item: Pick<PendingInteraction, "requestId" | "connectionGeneration">,
  fallbackGeneration = 0,
): string {
  const gen = item.connectionGeneration ?? fallbackGeneration;
  return `${gen}:${typeof item.requestId}:${String(item.requestId)}`;
}

/**
 * Mounted outside the virtualized message list (directly docked above the composer)
 * so focus, keyboard shortcuts, and scrolling remain rock-solid during streaming.
 */
export function InteractionDock({
  interactions,
  connectionGeneration = 0,
  onResolve,
}: InteractionDockProps) {
  if (interactions.length === 0) return null;

  return (
    <div
      data-cds="InteractionDock"
      className="mx-auto flex w-full max-w-[var(--mare-composer-max-w,48rem)] flex-col gap-2 px-6 pt-1.5 pb-1.5"
    >
      <AnimatePresence initial={false}>
        {interactions.map((item, idx) => (
          <motion.div
            key={buildInteractionCardKey(item, connectionGeneration)}
            layout="position"
            initial={{ opacity: 0, y: 8, scale: 0.99 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: 4, scale: 0.99 }}
            transition={{ duration: 0.16, ease: [0.165, 0.84, 0.44, 1] }}
          >
            {item.kind === "approval" ? (
              <ApprovalCard
                interaction={item}
                isPrimary={idx === 0}
                onResolve={onResolve}
              />
            ) : (
              <QuestionCard
                interaction={item}
                isPrimary={idx === 0}
                onResolve={onResolve}
              />
            )}
          </motion.div>
        ))}
      </AnimatePresence>
    </div>
  );
}

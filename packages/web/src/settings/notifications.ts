import type { AttentionNotificationEvent } from "@mare-gui/contracts";
import type { UserPreferences } from "./preferences.js";

let hasUserInteracted = false;
let interactionListenerAttached = false;
let sharedAudioCtx: AudioContext | null = null;

function ensureInteractionTracking(): void {
  if (interactionListenerAttached || typeof window === "undefined") return;
  interactionListenerAttached = true;
  const markInteracted = () => {
    hasUserInteracted = true;
    window.removeEventListener("pointerdown", markInteracted);
    window.removeEventListener("keydown", markInteracted);
  };
  window.addEventListener("pointerdown", markInteracted, { passive: true });
  window.addEventListener("keydown", markInteracted, { passive: true });
}

ensureInteractionTracking();

function getAudioContext(): AudioContext | null {
  if (typeof window === "undefined") return null;
  const Ctor =
    window.AudioContext ??
    (window as unknown as { webkitAudioContext?: typeof AudioContext })
      .webkitAudioContext;
  if (!Ctor) return null;
  if (!sharedAudioCtx) {
    try {
      sharedAudioCtx = new Ctor();
    } catch {
      return null;
    }
  }
  return sharedAudioCtx;
}

/**
 * Plays a gentle 80ms synthesized Web Audio tone (zero external audio assets):
 * - "approval": soft "Pop" sweep 520Hz -> 740Hz
 * - "completed": gentle "Tink" sweep 880Hz -> 1175Hz
 */
export function playAttentionTone(
  kind: "approval" | "completed",
  opts?: { force?: boolean },
): boolean {
  if (!opts?.force && !hasUserInteracted) return false;
  const ctx = getAudioContext();
  if (!ctx) return false;

  try {
    if (ctx.state === "suspended") {
      void ctx.resume().catch(() => {});
    }
    const now = ctx.currentTime;
    const duration = 0.085;

    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = kind === "approval" ? "sine" : "triangle";

    if (kind === "approval") {
      osc.frequency.setValueAtTime(520, now);
      osc.frequency.exponentialRampToValueAtTime(740, now + duration);
    } else {
      osc.frequency.setValueAtTime(880, now);
      osc.frequency.exponentialRampToValueAtTime(1175, now + duration);
    }

    gain.gain.setValueAtTime(0.0001, now);
    gain.gain.exponentialRampToValueAtTime(0.065, now + 0.012);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + duration);

    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start(now);
    osc.stop(now + duration + 0.01);
    return true;
  } catch {
    return false;
  }
}

export function getNotificationPermission():
  | NotificationPermission
  | "unsupported" {
  if (typeof window === "undefined" || typeof Notification === "undefined") {
    return "unsupported";
  }
  return Notification.permission;
}

export async function requestNotificationPermission(): Promise<
  NotificationPermission | "unsupported"
> {
  if (typeof window === "undefined" || typeof Notification === "undefined") {
    return "unsupported";
  }
  if (Notification.permission === "granted") return "granted";
  try {
    return await Notification.requestPermission();
  } catch {
    return Notification.permission;
  }
}

/**
 * Triggers audio & OS desktop notification cues for background completions
 * or pending approvals, respecting user preferences.
 */
export function triggerAttentionCue(
  event: AttentionNotificationEvent,
  prefs: Pick<UserPreferences, "notificationsEnabled" | "soundCuesEnabled">,
): void {
  if (prefs.soundCuesEnabled) {
    playAttentionTone(event.kind);
  }

  if (
    prefs.notificationsEnabled &&
    typeof document !== "undefined" &&
    document.hidden &&
    typeof Notification !== "undefined" &&
    Notification.permission === "granted"
  ) {
    try {
      new Notification(event.title, {
        body: event.body,
        tag: `mare-${event.sessionId}-${event.kind}`,
        silent: prefs.soundCuesEnabled,
      });
    } catch {
      // ignore notification delivery failures
    }
  }
}

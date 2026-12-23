import type {
  BaselineReadParams,
  BaselineReadResult,
  BaselineSnapshot,
  ConnectionState,
  EventsSubscribeParams,
  EventsSubscribeResult,
  LaggedNotification,
  MareEventEnvelope,
  RpcClient,
  SubscribeMode,
  Unsubscribe,
} from "@mare-gui/contracts";
import { isBaselineStaleError } from "./errors.js";

export type RecoveryPhase =
  | "idle"
  | "subscribing"
  | "hydrating_baseline"
  | "live"
  | "error";

export interface BaselineHydrationPayload {
  sessionId: string;
  sessionEpoch: string;
  seq: number;
  retained: Record<string, unknown>;
  entries: unknown[];
  activeItems: unknown[];
  extraParts: Record<string, unknown[]>;
}

export interface SessionRecoveryState {
  sessionId: string;
  sessionEpoch: string | null;
  pendingEpoch?: string | null;
  lastSeq: number;
  phase: RecoveryPhase;
  bufferedCount: number;
  lastMode: SubscribeMode | null;
  lastError?: string | null;
}

export interface EventApplyFeedback {
  needsRebuild?: boolean;
}

export interface SessionStreamRecoveryOptions {
  client: RpcClient;
  /** Called atomically once all baseline parts (`entries`, `active_items`, etc.) finish paging. */
  onBaselineReady: (payload: BaselineHydrationPayload) => void;
  /** Called for each ordered live/replayed/drained event (`seq > lastSeq`). Return `{ needsRebuild: true }` on delta offset mismatch. */
  onEvent: (event: MareEventEnvelope) => EventApplyFeedback | void;
  /** Optional callback when a `lagged` notification arrives. */
  onLagged?: (lagged: LaggedNotification) => void;
  /** Optional callback when a recovery error occurs (after retries exhausted). */
  onError?: (sessionId: string, error: unknown) => void;
  /** Optional hook invoked before each `events.subscribe` during `resubscribeAll()` (e.g. `session.load` after host restart). */
  beforeResubscribe?: (sessionId: string) => Promise<void>;
  /** Max automatic re-subscribe retries on `baseline.stale` (default 3). */
  maxStaleRetries?: number;
  /** Max live events buffered during baseline hydration before aborting & re-subscribing baseline (default 2000). */
  maxBufferedEvents?: number;
  /** Max pages to fetch per baseline part before aborting (default 200). */
  maxBaselinePages?: number;
  /** Max serialized bytes to collect per baseline part before aborting (default 50 MiB). */
  maxBaselineBytes?: number;
  /** Optional page size limit passed to `baseline.read`. */
  pageLimit?: number;
}

interface InternalSessionState {
  sessionId: string;
  /** Committed epoch whose state has actually been applied locally (never mutated by uncommitted hydration). */
  sessionEpoch: string | null;
  /** Committed last applied sequence number for `sessionEpoch`. */
  lastSeq: number;
  /** Uncommitted epoch currently being hydrated in-flight; cleared on commit or failure. */
  pendingEpoch: string | null;
  /** When true (e.g., after a failed baseline hydration), the next subscribe omits `session_epoch`/`last_seq` to force a full baseline. */
  forceFullBaseline: boolean;
  phase: RecoveryPhase;
  lastMode: SubscribeMode | null;
  lastError: string | null;
  bufferedEvents: MareEventEnvelope[];
  /** Monotonic per-session attempt counter; discards stale `subscribe()` / `baseline.read` completions. */
  subscribeAttemptId: number;
  hydrationToken: number;
  staleRetries: number;
  pendingSnapshot: BaselineSnapshot | null;
  subscribeFilter?: Pick<EventsSubscribeParams, "include" | "exclude">;
}

/**
 * 3-mode (`live | replay | baseline`) per-`(session_id, session_epoch)` stream recovery
 * state machine for mare 1.0.0 RPC 3.0.
 *
 * Guarantees:
 * - Tracks `lastSeq` per `(session_id, session_epoch)`.
 * - Correctly interprets `events.subscribe` `result.seq` as `next_seq` (`tail + 1`) in `live` mode,
 *   setting `lastSeq = Math.max(0, result.seq - 1)` so the first event (`seq === next_seq`) is never dropped.
 * - Guards concurrent `subscribe()` calls & disconnects with monotonic `subscribeAttemptId` + `hydrationToken`.
 * - Caps `bufferedEvents` during baseline hydration (`maxBufferedEvents`, default 2000); on overflow aborts and re-subscribes cleanly.
 * - Exits `hydrating_baseline` cleanly to `"error"` (clearing buffered events) on non-`baseline.stale` errors so sessions never wedge.
 * - Automatically handles `error.data.code = "baseline.stale"` by re-subscribing without `last_seq`.
 */
export class SessionStreamRecovery {
  private readonly client: RpcClient;
  private readonly onBaselineReady: SessionStreamRecoveryOptions["onBaselineReady"];
  private readonly onEvent: SessionStreamRecoveryOptions["onEvent"];
  private readonly onLagged?: SessionStreamRecoveryOptions["onLagged"];
  private readonly onError?: SessionStreamRecoveryOptions["onError"];
  private readonly beforeResubscribe?: SessionStreamRecoveryOptions["beforeResubscribe"];
  private readonly maxStaleRetries: number;
  private readonly maxBufferedEvents: number;
  private readonly maxBaselinePages: number;
  private readonly maxBaselineBytes: number;
  private readonly pageLimit?: number;

  private readonly sessions = new Map<string, InternalSessionState>();
  private unsubEvent: Unsubscribe | null = null;
  private unsubSnapshot: Unsubscribe | null = null;
  private unsubLagged: Unsubscribe | null = null;
  private unsubState: Unsubscribe | null = null;
  private disposed = false;

  constructor(options: SessionStreamRecoveryOptions) {
    this.client = options.client;
    this.onBaselineReady = options.onBaselineReady;
    this.onEvent = options.onEvent;
    this.onLagged = options.onLagged;
    this.onError = options.onError;
    this.beforeResubscribe = options.beforeResubscribe;
    this.maxStaleRetries = options.maxStaleRetries ?? 3;
    this.maxBufferedEvents = options.maxBufferedEvents ?? 2000;
    this.maxBaselinePages = options.maxBaselinePages ?? 200;
    this.maxBaselineBytes = options.maxBaselineBytes ?? 50 * 1024 * 1024;
    this.pageLimit = options.pageLimit;

    this.bindClientListeners();
  }

  /** Re-activates a previously disposed recovery instance (useful for React StrictMode remounts). */
  reactivate(): void {
    if (!this.disposed) return;
    this.disposed = false;
    this.bindClientListeners();
  }

  getSessionState(sessionId: string): SessionRecoveryState | null {
    const entry = this.sessions.get(sessionId);
    if (!entry) return null;
    return {
      sessionId: entry.sessionId,
      sessionEpoch: entry.sessionEpoch,
      pendingEpoch: entry.pendingEpoch,
      lastSeq: entry.lastSeq,
      phase: entry.phase,
      bufferedCount: entry.bufferedEvents.length,
      lastMode: entry.lastMode,
      lastError: entry.lastError,
    };
  }

  /**
   * Subscribe (or resume) a session's event stream.
   * Pass `forceBaseline: true` to omit `session_epoch` and `last_seq` and force a clean baseline rebuild.
   */
  async subscribe(
    sessionId: string,
    opts?: {
      forceBaseline?: boolean;
      include?: string[];
      exclude?: string[];
    },
  ): Promise<EventsSubscribeResult> {
    const entry = this.getOrCreateEntry(sessionId);
    if (opts?.include !== undefined || opts?.exclude !== undefined) {
      entry.subscribeFilter = {
        include: opts.include,
        exclude: opts.exclude,
      };
    }

    const attemptId = ++entry.subscribeAttemptId;
    entry.hydrationToken += 1;

    const forceBaseline =
      opts?.forceBaseline === true || entry.forceFullBaseline;
    const params: EventsSubscribeParams = {
      session_id: sessionId,
      ...(entry.subscribeFilter?.include
        ? { include: entry.subscribeFilter.include }
        : {}),
      ...(entry.subscribeFilter?.exclude
        ? { exclude: entry.subscribeFilter.exclude }
        : {}),
    };

    if (!forceBaseline && entry.sessionEpoch && entry.lastSeq > 0) {
      params.session_epoch = entry.sessionEpoch;
      params.last_seq = entry.lastSeq;
    } else {
      // Fresh / forced-baseline subscription — clear uncommitted cursor and request full baseline
      entry.lastSeq = 0;
      entry.sessionEpoch = null;
      entry.pendingEpoch = null;
      entry.bufferedEvents = [];
    }

    entry.phase = "subscribing";
    entry.lastError = null;
    entry.pendingSnapshot = null;

    let result: EventsSubscribeResult;
    try {
      result = await this.client.call<
        EventsSubscribeResult,
        EventsSubscribeParams
      >("events.subscribe", params);
    } catch (err) {
      if (
        !this.disposed &&
        this.sessions.get(sessionId) === entry &&
        entry.subscribeAttemptId === attemptId
      ) {
        entry.phase = "error";
        entry.pendingEpoch = null;
        entry.lastError = err instanceof Error ? err.message : String(err);
        entry.bufferedEvents = [];
        entry.pendingSnapshot = null;
      }
      throw err;
    }

    // Discard stale subscribe completion if superseded by a newer subscribe, forget, or disconnect.
    if (
      this.disposed ||
      this.sessions.get(sessionId) !== entry ||
      entry.subscribeAttemptId !== attemptId
    ) {
      return result;
    }

    entry.lastMode = result.mode;

    if (result.mode === "live") {
      entry.staleRetries = 0;
      entry.sessionEpoch = result.session_epoch;
      entry.pendingEpoch = null;
      entry.forceFullBaseline = false;
      // mare `events.subscribe` returns `next_seq` (`tail + 1`), so the last delivered seq is `next_seq - 1`.
      const tailSeq = Math.max(0, result.seq - 1);
      if (tailSeq > entry.lastSeq) {
        entry.lastSeq = tailSeq;
      }
      entry.phase = "live";
      this.drainBufferedEvents(entry);
    } else if (result.mode === "replay") {
      entry.staleRetries = 0;
      entry.sessionEpoch = result.session_epoch;
      entry.pendingEpoch = null;
      entry.forceFullBaseline = false;
      entry.phase = "live";
      this.drainBufferedEvents(entry);
    } else {
      // mode === "baseline": record `pendingEpoch` ONLY — do NOT overwrite committed `sessionEpoch`
      // until baseline hydration actually commits atomically!
      entry.pendingEpoch = result.session_epoch;
      entry.forceFullBaseline = true;
      entry.phase = "hydrating_baseline";
      if (entry.pendingSnapshot) {
        const snap = entry.pendingSnapshot;
        entry.pendingSnapshot = null;
        void this.hydrateFromSnapshot(entry, snap, attemptId);
      }
    }

    return result;
  }

  /**
   * Force a clean baseline rebuild (e.g., after an `item/delta` UTF-8 byte-offset mismatch).
   */
  async rebuild(sessionId: string): Promise<EventsSubscribeResult> {
    return this.subscribe(sessionId, { forceBaseline: true });
  }

  /**
   * Re-subscribe all tracked sessions after a reconnect, preserving `(sessionEpoch, lastSeq)`
   * so mare can answer with `live`, `replay`, or `baseline` as appropriate.
   */
  async resubscribeAll(): Promise<void> {
    const ids = Array.from(this.sessions.keys());
    for (const id of ids) {
      if (this.disposed) break;
      if (!this.sessions.has(id)) continue;
      try {
        if (this.beforeResubscribe) {
          await this.beforeResubscribe(id);
          if (this.disposed) break;
          if (!this.sessions.has(id)) continue;
        }
        await this.subscribe(id);
      } catch (err) {
        if (!this.disposed && this.sessions.has(id)) {
          this.onError?.(id, err);
        }
      }
    }
  }

  forgetSession(sessionId: string): void {
    const entry = this.sessions.get(sessionId);
    if (entry) {
      entry.subscribeAttemptId += 1;
      entry.hydrationToken += 1;
      entry.bufferedEvents = [];
      entry.pendingSnapshot = null;
      this.sessions.delete(sessionId);
    }
  }

  dispose(): void {
    this.disposed = true;
    this.unsubEvent?.();
    this.unsubSnapshot?.();
    this.unsubLagged?.();
    this.unsubState?.();
    this.unsubEvent = null;
    this.unsubSnapshot = null;
    this.unsubLagged = null;
    this.unsubState = null;
    for (const entry of this.sessions.values()) {
      entry.subscribeAttemptId += 1;
      entry.hydrationToken += 1;
      entry.bufferedEvents = [];
      entry.pendingSnapshot = null;
    }
    this.sessions.clear();
  }

  private bindClientListeners(): void {
    this.unsubEvent?.();
    this.unsubSnapshot?.();
    this.unsubLagged?.();
    this.unsubState?.();

    this.unsubEvent = this.client.onEvent((ev) => this.handleIncomingEvent(ev));
    this.unsubSnapshot = this.client.onSnapshot((snap) =>
      this.handleIncomingSnapshot(snap),
    );
    this.unsubLagged = this.client.onLagged((lag) =>
      this.handleIncomingLagged(lag),
    );
    this.unsubState = this.client.onStateChange((state) =>
      this.handleClientStateChange(state),
    );
  }

  private handleClientStateChange(state: ConnectionState): void {
    if (this.disposed) return;
    if (
      state === "disconnected" ||
      state === "reconnecting" ||
      state === "auth_error" ||
      state === "rate_limited"
    ) {
      // Abort any in-flight subscribe / baseline.read so stale completions are discarded on reconnect.
      for (const entry of this.sessions.values()) {
        entry.subscribeAttemptId += 1;
        entry.hydrationToken += 1;
        entry.bufferedEvents = [];
        entry.pendingSnapshot = null;
        if (entry.phase === "subscribing" || entry.phase === "hydrating_baseline") {
          entry.phase = "idle";
        }
      }
    }
  }

  private getOrCreateEntry(sessionId: string): InternalSessionState {
    let entry = this.sessions.get(sessionId);
    if (!entry) {
      entry = {
        sessionId,
        sessionEpoch: null,
        lastSeq: 0,
        pendingEpoch: null,
        forceFullBaseline: false,
        phase: "idle",
        lastMode: null,
        lastError: null,
        bufferedEvents: [],
        subscribeAttemptId: 0,
        hydrationToken: 0,
        staleRetries: 0,
        pendingSnapshot: null,
      };
      this.sessions.set(sessionId, entry);
    }
    return entry;
  }

  private handleIncomingLagged(lagged: LaggedNotification): void {
    if (this.disposed) return;
    this.onLagged?.(lagged);

    const sessionId = lagged.session_id;
    if (!sessionId) return;

    const entry = this.sessions.get(sessionId);
    if (!entry) return;

    // A lagged cursor is immediately followed by a fresh `snapshot` notification.
    // Cancel any older hydration and buffer subsequent events until the new snapshot finishes.
    entry.hydrationToken += 1;
    entry.phase = "hydrating_baseline";
    entry.lastError = null;
    entry.bufferedEvents = [];
    entry.pendingSnapshot = null;
  }

  private handleIncomingSnapshot(snapshot: BaselineSnapshot): void {
    if (this.disposed) return;
    const sessionId = snapshot.session_id;
    if (!sessionId) return;

    // Never resurrect a session that was forgotten or never subscribed (B-04).
    const entry = this.sessions.get(sessionId);
    if (!entry) return;

    // If `snapshot` arrived before `events.subscribe` response resolved, stash it
    // (events are already being buffered during `"subscribing"`).
    if (entry.phase === "subscribing") {
      entry.pendingSnapshot = snapshot;
      return;
    }

    void this.hydrateFromSnapshot(entry, snapshot, entry.subscribeAttemptId);
  }

  private async hydrateFromSnapshot(
    entry: InternalSessionState,
    snapshot: BaselineSnapshot,
    attemptId: number,
  ): Promise<void> {
    const token = ++entry.hydrationToken;
    entry.phase = "hydrating_baseline";
    entry.lastError = null;
    // Track uncommitted hydration epoch separately so a failure NEVER corrupts the committed cursor!
    entry.pendingEpoch = snapshot.session_epoch;
    entry.forceFullBaseline = true;

    const isStale = () =>
      this.disposed ||
      this.sessions.get(entry.sessionId) !== entry ||
      entry.hydrationToken !== token ||
      entry.subscribeAttemptId !== attemptId;

    const entries: unknown[] = [];
    const activeItems: unknown[] = [];
    const extraParts: Record<string, unknown[]> = {};

    try {
      if (snapshot.baseline_id && Array.isArray(snapshot.parts)) {
        for (const part of snapshot.parts) {
          if (isStale()) return;
          const items = await this.readAllBaselinePartPages(
            snapshot.baseline_id,
            part,
            isStale,
          );
          if (isStale()) return;
          if (part === "entries") {
            entries.push(...items);
          } else if (part === "active_items") {
            activeItems.push(...items);
          } else {
            extraParts[part] = items;
          }
        }
      }
    } catch (err) {
      if (isStale()) return;
      if (isBaselineStaleError(err) && entry.staleRetries < this.maxStaleRetries) {
        entry.staleRetries += 1;
        entry.pendingEpoch = null;
        entry.bufferedEvents = [];
        try {
          await this.subscribe(entry.sessionId, { forceBaseline: true });
        } catch (resubErr) {
          if (!this.disposed && this.sessions.get(entry.sessionId) === entry) {
            entry.phase = "error";
            entry.pendingEpoch = null;
            entry.forceFullBaseline = true;
            entry.lastError =
              resubErr instanceof Error ? resubErr.message : String(resubErr);
            entry.bufferedEvents = [];
            this.onError?.(entry.sessionId, resubErr);
          }
        }
        return;
      }

      // Non-stale baseline failure (or exhausted retries): exit `hydrating_baseline` cleanly,
      // discard `pendingEpoch`, and require a full baseline on subsequent retry (never mixing
      // `{ session_epoch: newEpoch, last_seq: oldSeq }`!).
      entry.phase = "error";
      entry.pendingEpoch = null;
      entry.forceFullBaseline = true;
      entry.lastError = err instanceof Error ? err.message : String(err);
      entry.bufferedEvents = [];
      entry.pendingSnapshot = null;
      this.onError?.(entry.sessionId, err);
      return;
    }

    if (isStale()) return;

    entry.staleRetries = 0;

    // Atomically replace session state with the baseline snapshot + paged parts.
    this.onBaselineReady({
      sessionId: entry.sessionId,
      sessionEpoch: snapshot.session_epoch,
      seq: snapshot.seq,
      retained: snapshot.retained ?? {},
      entries,
      activeItems,
      extraParts,
    });

    // Commit epoch + seq ONLY after baseline hydration succeeded atomically.
    entry.sessionEpoch = snapshot.session_epoch;
    entry.lastSeq = snapshot.seq;
    entry.pendingEpoch = null;
    entry.forceFullBaseline = false;
    entry.phase = "live";
    entry.lastError = null;

    // Drain any buffered live events strictly after `snapshot.seq`.
    this.drainBufferedEvents(entry);
  }

  private async readAllBaselinePartPages(
    baselineId: string,
    part: string,
    isCancelled: () => boolean,
  ): Promise<unknown[]> {
    const collected: unknown[] = [];
    const seenCursors = new Set<string>();
    let cursor: string | null | undefined = undefined;
    let pageCount = 0;
    let totalBytes = 0;

    for (;;) {
      if (isCancelled()) return collected;
      if (pageCount >= this.maxBaselinePages) {
        throw new Error(
          `Baseline part "${part}" exceeded maximum page limit (${this.maxBaselinePages})`,
        );
      }
      pageCount += 1;

      const params: BaselineReadParams = {
        baseline_id: baselineId,
        part,
        ...(cursor ? { cursor } : {}),
        ...(this.pageLimit !== undefined ? { limit: this.pageLimit } : {}),
      };
      const page = await this.client.call<
        BaselineReadResult,
        BaselineReadParams
      >("baseline.read", params);
      if (Array.isArray(page.data)) {
        totalBytes += estimateBaselinePageBytes(page.data);
        if (totalBytes > this.maxBaselineBytes) {
          throw new Error(
            `Baseline part "${part}" exceeded maximum size limit (${this.maxBaselineBytes} bytes)`,
          );
        }
        collected.push(...page.data);
      }
      if (!page.next_cursor) {
        break;
      }
      if (seenCursors.has(page.next_cursor)) {
        throw new Error(
          `Baseline part "${part}" pagination cursor cycle detected: ${page.next_cursor}`,
        );
      }
      seenCursors.add(page.next_cursor);
      cursor = page.next_cursor;
    }

    return collected;
  }

  private handleIncomingEvent(event: MareEventEnvelope): void {
    if (this.disposed) return;

    const sessionId = event.session_id;
    if (!sessionId) {
      // Global (non-session-scoped) event: deliver immediately.
      this.onEvent(event);
      return;
    }

    const entry = this.sessions.get(sessionId);
    if (!entry || entry.phase === "idle" || entry.phase === "error") {
      return;
    }

    if (entry.phase === "subscribing" || entry.phase === "hydrating_baseline") {
      if (entry.bufferedEvents.length >= this.maxBufferedEvents) {
        // Buffer overflow during slow baseline hydration: abort current hydration & re-subscribe cleanly.
        entry.hydrationToken += 1;
        entry.bufferedEvents = [];
        entry.pendingSnapshot = null;
        void this.subscribe(entry.sessionId, { forceBaseline: true }).catch(
          (err) => {
            this.onError?.(entry.sessionId, err);
          },
        );
        return;
      }
      entry.bufferedEvents.push(event);
      return;
    }

    this.applyLiveEvent(entry, event);
  }

  private drainBufferedEvents(entry: InternalSessionState): void {
    if (entry.bufferedEvents.length === 0) return;

    const pending = entry.bufferedEvents.slice();
    entry.bufferedEvents = [];

    pending.sort((a, b) => a.seq - b.seq);

    for (const ev of pending) {
      if (this.disposed || entry.phase !== "live") {
        break;
      }
      this.applyLiveEvent(entry, ev);
    }
  }

  private applyLiveEvent(
    entry: InternalSessionState,
    event: MareEventEnvelope,
  ): void {
    // Drop events from an old session epoch.
    if (
      entry.sessionEpoch &&
      event.session_epoch &&
      event.session_epoch !== entry.sessionEpoch
    ) {
      // Epoch rotated without a snapshot: rebuild cleanly.
      void this.rebuild(entry.sessionId).catch((err) =>
        this.onError?.(entry.sessionId, err),
      );
      return;
    }

    // Deduplicate events already included in baseline or previously applied.
    if (event.seq > 0 && event.seq <= entry.lastSeq) {
      return;
    }

    if (event.seq > entry.lastSeq) {
      entry.lastSeq = event.seq;
    }

    const feedback = this.onEvent(event);
    if (feedback && feedback.needsRebuild) {
      void this.rebuild(entry.sessionId).catch((err) =>
        this.onError?.(entry.sessionId, err),
      );
    }
  }
}

const utf8ByteEncoder = new TextEncoder();

function estimateBaselinePageBytes(items: unknown[]): number {
  try {
    return utf8ByteEncoder.encode(JSON.stringify(items)).byteLength;
  } catch {
    return items.length * 64;
  }
}

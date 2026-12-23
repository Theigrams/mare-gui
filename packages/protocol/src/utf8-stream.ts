/**
 * Exact UTF-8 byte-offset delta accumulator for mare 1.0.0 `item/delta` streams.
 *
 * In mare 1.0.0 (Lua `#delta`), `item/delta.offset` for `text`, `reasoning`,
 * `tool_arguments`, and `tool_output` is a cumulative **UTF-8 byte offset** —
 * NOT a UTF-16 JS string code-unit index. Using `string.length` or `string.slice`
 * directly corrupts or misaligns streams containing CJK, emoji, or other multi-byte
 * UTF-8 characters.
 */

const textEncoder = new TextEncoder();

export function utf8ByteLength(text: string): number {
  return textEncoder.encode(text).byteLength;
}

export interface Utf8ApplyResult {
  ok: boolean;
  /** True if the buffer content changed (false for exact duplicate replays). */
  applied: boolean;
  /** True when the incoming offset conflicts with local buffer state and requires baseline rebuild. */
  mismatch: boolean;
  byteLength: number;
  text: string;
}

export class Utf8ByteAccumulator {
  private buffer: Uint8Array = new Uint8Array(0);
  private length = 0;
  private streamDecoder = new TextDecoder("utf-8", {
    fatal: false,
    ignoreBOM: false,
  });
  private pendingChunks: string[] = [];
  private cachedText = "";
  private dirty = false;
  /** Cumulative UTF-8 byte offset of `buffer[0]` when hydrated from a truncated tail (0 normally). */
  private baseByteOffset = 0;
  private truncatedTail = false;
  /** True when hydrated from a truncated tail whose exact cumulative byte origin is unknown until first live delta. */
  private tailAlignmentPending = false;

  constructor(initialText?: string) {
    if (initialText && initialText.length > 0) {
      this.seed(initialText);
    }
  }

  /** Number of UTF-8 bytes currently held in the local buffer. */
  get byteLength(): number {
    return this.length;
  }

  /** Cumulative UTF-8 byte offset of the end of the stream (`baseByteOffset + byteLength`). */
  get totalByteOffset(): number {
    return this.baseByteOffset + this.length;
  }

  get isTruncatedTail(): boolean {
    return this.truncatedTail;
  }

  get baseOffset(): number {
    return this.baseByteOffset;
  }

  /**
   * Lazily materializes accumulated decoded chunks into a string in O(new chunks)
   * without re-decoding previously decoded prefix bytes.
   */
  getText(): string {
    if (this.dirty) {
      if (this.pendingChunks.length === 1) {
        this.cachedText = this.cachedText + this.pendingChunks[0]!;
      } else if (this.pendingChunks.length > 1) {
        this.cachedText = this.cachedText + this.pendingChunks.join("");
      }
      this.pendingChunks.length = 0;
      this.dirty = false;
    }
    return this.cachedText;
  }

  /**
   * Flushes any trailing incomplete UTF-8 byte sequence buffered inside the streaming
   * decoder (emitting U+FFFD if truncated) and returns the finalized text.
   */
  flush(): string {
    const trailing = this.streamDecoder.decode(new Uint8Array(0), {
      stream: false,
    });
    if (trailing.length > 0) {
      this.pendingChunks.push(trailing);
      this.dirty = true;
    }
    return this.getText();
  }

  reset(): void {
    this.length = 0;
    this.baseByteOffset = 0;
    this.truncatedTail = false;
    this.tailAlignmentPending = false;
    this.streamDecoder = new TextDecoder("utf-8", {
      fatal: false,
      ignoreBOM: false,
    });
    this.pendingChunks.length = 0;
    this.cachedText = "";
    this.dirty = false;
  }

  /**
   * Replace buffer content from a full (non-truncated) baseline snapshot starting at byte 0.
   * Returns false if `expectedByteOffset` was provided and disagrees with encoded length.
   */
  seed(text: string, expectedByteOffset?: number): boolean {
    const bytes = textEncoder.encode(text);
    this.ensureCapacity(bytes.byteLength);
    this.buffer.set(bytes, 0);
    this.length = bytes.byteLength;
    this.baseByteOffset = 0;
    this.truncatedTail = false;
    this.tailAlignmentPending = false;
    // Only strip a leading BOM if we are still at stream byte 0; continuation deltas
    // after a non-empty prefix MUST preserve U+FEFF (matching full-buffer TextDecoder).
    this.streamDecoder = new TextDecoder("utf-8", {
      fatal: false,
      ignoreBOM: bytes.byteLength > 0,
    });
    this.pendingChunks.length = 0;
    this.cachedText = text;
    this.dirty = false;
    if (
      expectedByteOffset !== undefined &&
      expectedByteOffset !== bytes.byteLength
    ) {
      return false;
    }
    return true;
  }

  /**
   * Seed from a hydrated truncated tail (e.g., `tool_output` cut to the last 16 KiB in baseline `active_items`).
   *
   * - If `cumulativeByteOffset > utf8ByteLength(text)`: records exact `baseByteOffset = cumulativeByteOffset - bytes.length`
   *   so follow-up deltas at `offset === cumulativeByteOffset` append contiguously with zero false gap warnings.
   * - If `cumulativeByteOffset` is omitted or equals `utf8ByteLength(text)` and `isTruncated` is true (as mare's
   *   `activity.lua` emits `offset = #tail` for truncated output tails): marks `tailAlignmentPending = true` so the
   *   first post-baseline delta with `offset >= bytes.length` aligns `baseByteOffset` seamlessly.
   */
  seedTruncatedTail(
    text: string,
    cumulativeByteOffset?: number,
    isTruncated = true,
  ): void {
    const bytes = textEncoder.encode(text);
    this.ensureCapacity(bytes.byteLength);
    this.buffer.set(bytes, 0);
    this.length = bytes.byteLength;
    this.pendingChunks.length = 0;
    this.cachedText = text;
    this.dirty = false;

    if (
      cumulativeByteOffset !== undefined &&
      Number.isInteger(cumulativeByteOffset) &&
      cumulativeByteOffset > bytes.byteLength
    ) {
      this.baseByteOffset = cumulativeByteOffset - bytes.byteLength;
      this.truncatedTail = true;
      this.tailAlignmentPending = false;
    } else if (isTruncated) {
      this.baseByteOffset = 0;
      this.truncatedTail = true;
      this.tailAlignmentPending = true;
    } else {
      this.baseByteOffset = 0;
      this.truncatedTail = false;
      this.tailAlignmentPending = false;
    }

    // Continuation deltas after a truncated tail or non-empty prefix are never at stream byte 0.
    this.streamDecoder = new TextDecoder("utf-8", {
      fatal: false,
      ignoreBOM: this.truncatedTail || this.baseByteOffset > 0 || bytes.byteLength > 0,
    });
  }

  /**
   * Apply a string delta at cumulative UTF-8 byte `offset`.
   *
   * - `offset === this.totalByteOffset`: fast contiguous append.
   * - `offset < this.totalByteOffset`: verifies overlapping bytes match existing buffer (idempotent replay / partial overlap).
   *   If the overlapping bytes match, appends only the novel suffix; if they conflict, flags `mismatch: true`.
   * - `offset > this.totalByteOffset`:
   *   - If `tailAlignmentPending` (truncated baseline tail whose cumulative origin wasn't reported), aligns
   *     `baseByteOffset` to `offset - this.length` and appends cleanly.
   *   - Otherwise: forward gap detected -> flags `mismatch: true`.
   */
  apply(offset: number, delta: string): Utf8ApplyResult {
    return this.applyBytes(offset, textEncoder.encode(delta));
  }

  /**
   * Apply raw UTF-8 bytes at cumulative UTF-8 byte `offset`, incrementally decoding
   * only newly appended bytes with streaming multi-byte boundary safety.
   */
  applyBytes(offset: number, deltaBytes: Uint8Array): Utf8ApplyResult {
    if (!Number.isInteger(offset) || offset < 0) {
      return {
        ok: false,
        applied: false,
        mismatch: true,
        byteLength: this.totalByteOffset,
        text: this.getText(),
      };
    }

    // Handle first post-baseline live delta on a truncated tail whose cumulative origin wasn't reported.
    if (this.tailAlignmentPending && offset >= this.totalByteOffset) {
      this.baseByteOffset = offset - this.length;
      this.tailAlignmentPending = false;
      if (deltaBytes.byteLength === 0) {
        return {
          ok: true,
          applied: false,
          mismatch: false,
          byteLength: this.totalByteOffset,
          text: this.getText(),
        };
      }
      this.appendBytes(deltaBytes);
      return {
        ok: true,
        applied: true,
        mismatch: false,
        byteLength: this.totalByteOffset,
        text: this.getText(),
      };
    }

    // Exact contiguous append (common path).
    if (offset === this.totalByteOffset) {
      this.tailAlignmentPending = false;
      if (deltaBytes.byteLength === 0) {
        return {
          ok: true,
          applied: false,
          mismatch: false,
          byteLength: this.totalByteOffset,
          text: this.getText(),
        };
      }
      this.appendBytes(deltaBytes);
      return {
        ok: true,
        applied: true,
        mismatch: false,
        byteLength: this.totalByteOffset,
        text: this.getText(),
      };
    }

    // Forward gap -> mismatch (caller should rebuild via baseline subscribe).
    if (offset > this.totalByteOffset) {
      return {
        ok: false,
        applied: false,
        mismatch: true,
        byteLength: this.totalByteOffset,
        text: this.getText(),
      };
    }

    // Delta lies entirely before our retained truncated tail window -> idempotent no-op.
    const deltaEnd = offset + deltaBytes.byteLength;
    if (this.truncatedTail && deltaEnd <= this.baseByteOffset) {
      return {
        ok: true,
        applied: false,
        mismatch: false,
        byteLength: this.totalByteOffset,
        text: this.getText(),
      };
    }

    // Adjust start if delta straddles `baseByteOffset` on a truncated tail.
    let deltaStartIdx = 0;
    let localOffset = offset - this.baseByteOffset;
    if (localOffset < 0) {
      deltaStartIdx = -localOffset;
      localOffset = 0;
    }
    const relevantDelta =
      deltaStartIdx > 0 ? deltaBytes.subarray(deltaStartIdx) : deltaBytes;

    // Overlapping or replayed chunk (`localOffset < this.length`).
    const overlapLen = Math.min(this.length - localOffset, relevantDelta.byteLength);
    for (let i = 0; i < overlapLen; i++) {
      if (this.buffer[localOffset + i] !== relevantDelta[i]) {
        return {
          ok: false,
          applied: false,
          mismatch: true,
          byteLength: this.totalByteOffset,
          text: this.getText(),
        };
      }
    }

    // Entire delta already covered by existing bytes -> idempotent no-op.
    if (overlapLen === relevantDelta.byteLength) {
      return {
        ok: true,
        applied: false,
        mismatch: false,
        byteLength: this.totalByteOffset,
        text: this.getText(),
      };
    }

    // Partial overlap: append only the bytes past `this.length`.
    this.tailAlignmentPending = false;
    this.appendBytes(relevantDelta.subarray(overlapLen));
    return {
      ok: true,
      applied: true,
      mismatch: false,
      byteLength: this.totalByteOffset,
      text: this.getText(),
    };
  }

  /**
   * Unconditionally splice `delta` at UTF-8 byte `offset`, truncating any bytes after `offset`.
   * Throws RangeError if `offset > this.totalByteOffset` or `offset < this.baseByteOffset`.
   */
  splice(offset: number, delta: string): string {
    const localOffset = offset - this.baseByteOffset;
    if (!Number.isInteger(offset) || localOffset < 0 || localOffset > this.length) {
      throw new RangeError(
        `Invalid UTF-8 byte splice offset ${offset} (range=[${this.baseByteOffset}, ${this.totalByteOffset}])`,
      );
    }
    const deltaBytes = textEncoder.encode(delta);
    const nextLen = localOffset + deltaBytes.byteLength;
    this.ensureCapacity(nextLen);
    this.buffer.set(deltaBytes, localOffset);
    this.length = nextLen;
    // Strip BOM only if this buffer genuinely starts at stream byte 0 (not a truncated tail).
    this.streamDecoder = new TextDecoder("utf-8", {
      fatal: false,
      ignoreBOM: this.truncatedTail || this.baseByteOffset > 0,
    });
    this.pendingChunks.length = 0;
    this.cachedText = this.streamDecoder.decode(
      this.buffer.subarray(0, this.length),
      { stream: true },
    );
    this.dirty = false;
    return this.cachedText;
  }

  private appendBytes(bytes: Uint8Array): void {
    const nextLen = this.length + bytes.byteLength;
    this.ensureCapacity(nextLen);
    this.buffer.set(bytes, this.length);
    this.length = nextLen;
    const decoded = this.streamDecoder.decode(bytes, { stream: true });
    if (decoded.length > 0) {
      this.pendingChunks.push(decoded);
      this.dirty = true;
    }
  }

  private ensureCapacity(minBytes: number): void {
    if (minBytes <= this.buffer.byteLength) return;
    let nextCap = Math.max(256, this.buffer.byteLength * 2);
    while (nextCap < minBytes) {
      nextCap *= 2;
    }
    const next = new Uint8Array(nextCap);
    if (this.length > 0) {
      next.set(this.buffer.subarray(0, this.length), 0);
    }
    this.buffer = next;
  }
}

export type ItemDeltaKind =
  | "text"
  | "reasoning"
  | "tool_arguments"
  | "tool_output"
  | "event";

export interface ItemDeltaPayload {
  turn_id?: string;
  item_id: string;
  kind: ItemDeltaKind;
  delta: string;
  offset: number;
  tool_call_id?: string | null;
  partial?: unknown;
  event?: unknown;
  truncated?: boolean | null;
}

export interface ItemDeltaApplyOutcome {
  ok: boolean;
  mismatch: boolean;
  kind: ItemDeltaKind;
  text?: string;
  toolCallId?: string;
  event?: unknown;
  eventApplied?: boolean;
}

export interface HydratedBlockSeed {
  kind: string;
  text?: string;
  offset?: number;
  id?: string;
  truncated?: boolean;
}

/**
 * Per-item streaming delta accumulator handling all 5 `item/delta` kinds:
 * - `text`: UTF-8 byte offsets
 * - `reasoning`: UTF-8 byte offsets
 * - `tool_output`: UTF-8 byte offsets (plus truncated-tail continuation & `partial` snapshot fallback)
 * - `tool_arguments`: UTF-8 byte offsets keyed by `tool_call_id` (supporting both
 *   per-call 0-based byte offsets and mare's message-wide cumulative byte offsets)
 * - `event`: monotonically increasing integer count offsets (`0, 1, 2, ...`)
 */
export class ItemDeltaAccumulator {
  readonly itemId: string;
  readonly text = new Utf8ByteAccumulator();
  readonly reasoning = new Utf8ByteAccumulator();
  readonly toolOutput = new Utf8ByteAccumulator();
  private readonly toolArgsByCallId = new Map<string, Utf8ByteAccumulator>();
  private sharedToolArgsBytes = 0;
  private toolArgsOffsetMode: "unknown" | "per_call" | "shared" = "unknown";
  private nextEventOffset = 0;
  /** False after baseline hydration when server didn't provide an exact event count; anchored on first live `kind: "event"` delta. */
  private eventCountAnchored = true;

  constructor(itemId: string) {
    this.itemId = itemId;
  }

  getToolArguments(toolCallId: string): string {
    return this.toolArgsByCallId.get(toolCallId)?.getText() ?? "";
  }

  getToolArgumentsByteLength(toolCallId: string): number {
    return this.toolArgsByCallId.get(toolCallId)?.byteLength ?? 0;
  }

  getEventOffset(): number {
    return this.nextEventOffset;
  }

  isEventOffsetAnchored(): boolean {
    return this.eventCountAnchored;
  }

  seedEventOffset(count: number): void {
    if (Number.isInteger(count) && count >= 0) {
      this.nextEventOffset = count;
      this.eventCountAnchored = true;
    }
  }

  /**
   * Hydrate all blocks of an active item in one pass:
   * - Concatenates all `text` blocks before seeding `text` ONCE (so alternating `text`/`reasoning` blocks never clobber earlier prefixes).
   * - Concatenates all `reasoning` blocks before seeding `reasoning` ONCE.
   * - Concatenates `tool_call`/`tool_arguments` per `id` before seeding each tool call ONCE.
   * - Seeds `tool_output` with truncated-tail awareness so follow-up cumulative byte deltas continue without false gaps.
   * - Seeds `nextEventOffset` from explicit `eventCount` or hydrated `event` / `tool_call` blocks.
   */
  seedFromBlocks(
    blocks: readonly HydratedBlockSeed[],
    opts?: { eventCount?: number },
  ): void {
    const textParts: string[] = [];
    const reasoningParts: string[] = [];
    const toolOutputParts: string[] = [];
    let toolOutputOffset: number | undefined;
    let toolOutputTruncated = false;
    const toolArgPartsById = new Map<string, string[]>();
    let inferredEventOffset = 0;
    let sawExplicitEventBlock = false;
    let toolCallBlockCount = 0;

    for (const block of blocks) {
      const content = typeof block.text === "string" ? block.text : "";
      if (block.kind === "text") {
        textParts.push(content);
      } else if (block.kind === "reasoning") {
        reasoningParts.push(content);
      } else if (block.kind === "tool_output") {
        toolOutputParts.push(content);
        if (typeof block.offset === "number" && Number.isInteger(block.offset)) {
          toolOutputOffset = block.offset;
        }
        if (block.truncated === true) {
          toolOutputTruncated = true;
        }
      } else if (
        (block.kind === "tool_call" || block.kind === "tool_arguments") &&
        typeof block.id === "string" &&
        block.id.length > 0
      ) {
        if (block.kind === "tool_call") {
          toolCallBlockCount += 1;
        }
        let arr = toolArgPartsById.get(block.id);
        if (!arr) {
          arr = [];
          toolArgPartsById.set(block.id, arr);
        }
        arr.push(content);
      } else if (block.kind === "event") {
        sawExplicitEventBlock = true;
        if (typeof block.offset === "number" && Number.isInteger(block.offset)) {
          inferredEventOffset = Math.max(inferredEventOffset, block.offset);
        } else {
          inferredEventOffset += 1;
        }
      }
    }

    if (textParts.length > 0) {
      this.text.seed(textParts.join(""));
    }
    if (reasoningParts.length > 0) {
      this.reasoning.seed(reasoningParts.join(""));
    }
    if (toolOutputParts.length > 0) {
      const joined = toolOutputParts.join("");
      const joinedBytes = utf8ByteLength(joined);
      // B-09: Only mark as a truncated tail when server explicitly sets `truncated: true`
      // or reports cumulative `offset > byteLength` — NEVER swallow real UTF-8 byte gaps on
      // full non-truncated baselines!
      const isTruncated =
        toolOutputTruncated ||
        (toolOutputOffset !== undefined && toolOutputOffset > joinedBytes);
      if (isTruncated) {
        this.toolOutput.seedTruncatedTail(joined, toolOutputOffset, true);
      } else {
        this.toolOutput.seed(joined);
      }
    }

    this.sharedToolArgsBytes = 0;
    for (const [id, parts] of toolArgPartsById) {
      const acc = this.getOrCreateToolArgs(id);
      acc.seed(parts.join(""));
      this.sharedToolArgsBytes += acc.byteLength;
    }

    if (opts?.eventCount !== undefined && Number.isInteger(opts.eventCount) && opts.eventCount >= 0) {
      this.nextEventOffset = opts.eventCount;
      this.eventCountAnchored = true;
    } else if (sawExplicitEventBlock) {
      this.nextEventOffset = inferredEventOffset;
      this.eventCountAnchored = true;
    } else {
      // Mare's real `active_items` baseline does not carry `event_count` (and hosted tool/annotation events
      // also increment `offsets.event`), so anchor cleanly on the first live `kind: "event"` delta.
      this.nextEventOffset = toolCallBlockCount;
      this.eventCountAnchored = false;
    }
  }

  /**
   * Seed a single block (appending to existing seeded content rather than overwriting earlier blocks).
   */
  seedBlock(block: HydratedBlockSeed): void {
    const content = typeof block.text === "string" ? block.text : "";
    if (block.kind === "text") {
      this.text.apply(this.text.totalByteOffset, content);
    } else if (block.kind === "reasoning") {
      this.reasoning.apply(this.reasoning.totalByteOffset, content);
    } else if (block.kind === "tool_output") {
      const joined = this.toolOutput.getText() + content;
      const joinedBytes = utf8ByteLength(joined);
      const isTruncated =
        block.truncated === true ||
        (typeof block.offset === "number" && block.offset > joinedBytes);
      if (isTruncated) {
        this.toolOutput.seedTruncatedTail(joined, block.offset, true);
      } else {
        this.toolOutput.seed(joined);
      }
    } else if (
      (block.kind === "tool_call" || block.kind === "tool_arguments") &&
      typeof block.id === "string" &&
      block.id.length > 0
    ) {
      const acc = this.getOrCreateToolArgs(block.id);
      const prevLen = acc.byteLength;
      acc.apply(acc.totalByteOffset, content);
      this.sharedToolArgsBytes += acc.byteLength - prevLen;
    } else if (block.kind === "event") {
      if (typeof block.offset === "number" && Number.isInteger(block.offset)) {
        this.nextEventOffset = Math.max(this.nextEventOffset, block.offset);
      } else {
        this.nextEventOffset += 1;
      }
    }
  }

  apply(payload: ItemDeltaPayload): ItemDeltaApplyOutcome {
    switch (payload.kind) {
      case "text": {
        const res = this.text.apply(payload.offset, payload.delta);
        return {
          ok: res.ok,
          mismatch: res.mismatch,
          kind: "text",
          text: res.text,
        };
      }
      case "reasoning": {
        const res = this.reasoning.apply(payload.offset, payload.delta);
        return {
          ok: res.ok,
          mismatch: res.mismatch,
          kind: "reasoning",
          text: res.text,
        };
      }
      case "tool_output": {
        // mare's tool_exec emits incremental UTF-8 byte offsets in `delta` + `offset`,
        // and may also attach a `partial` object (`{ output }` or `{ content }`).
        const res = this.toolOutput.apply(payload.offset, payload.delta);
        if (res.ok) {
          return {
            ok: true,
            mismatch: false,
            kind: "tool_output",
            toolCallId: payload.tool_call_id ?? this.itemId,
            text: res.text,
          };
        }
        // If mare truncated a large tail into `partial.output`, seed from partial preserving cumulative byte offset.
        const partialText = extractPartialOutputText(payload.partial);
        if (partialText !== null) {
          const nextCumulative = payload.offset + utf8ByteLength(payload.delta);
          this.toolOutput.seedTruncatedTail(partialText, nextCumulative, true);
          return {
            ok: true,
            mismatch: false,
            kind: "tool_output",
            toolCallId: payload.tool_call_id ?? this.itemId,
            text: this.toolOutput.getText(),
          };
        }
        return {
          ok: false,
          mismatch: true,
          kind: "tool_output",
          toolCallId: payload.tool_call_id ?? this.itemId,
          text: res.text,
        };
      }
      case "tool_arguments": {
        const callId = payload.tool_call_id || this.itemId;
        const acc = this.getOrCreateToolArgs(callId);
        const deltaLen = utf8ByteLength(payload.delta);

        // Determine whether this stream uses per-call 0-based byte offsets or
        // mare's message-wide cumulative byte offset (`loop_request.lua`).
        if (this.toolArgsOffsetMode === "unknown" && this.toolArgsByCallId.size > 1) {
          if (payload.offset === 0 && this.sharedToolArgsBytes > 0) {
            this.toolArgsOffsetMode = "per_call";
          } else if (
            payload.offset === this.sharedToolArgsBytes &&
            payload.offset > acc.byteLength
          ) {
            this.toolArgsOffsetMode = "shared";
          }
        }

        if (this.toolArgsOffsetMode === "shared") {
          if (payload.offset === this.sharedToolArgsBytes) {
            const res = acc.apply(acc.byteLength, payload.delta);
            this.sharedToolArgsBytes += deltaLen;
            return {
              ok: res.ok,
              mismatch: res.mismatch,
              kind: "tool_arguments",
              toolCallId: callId,
              text: res.text,
            };
          }
          if (payload.offset < this.sharedToolArgsBytes) {
            // Duplicate / already-applied shared offset
            return {
              ok: true,
              mismatch: false,
              kind: "tool_arguments",
              toolCallId: callId,
              text: acc.getText(),
            };
          }
          return {
            ok: false,
            mismatch: true,
            kind: "tool_arguments",
            toolCallId: callId,
            text: acc.getText(),
          };
        }

        // Per-call mode (or single tool call so far)
        const prevLen = acc.byteLength;
        const res = acc.apply(payload.offset, payload.delta);
        if (res.ok) {
          if (acc.byteLength > prevLen) {
            this.sharedToolArgsBytes += acc.byteLength - prevLen;
          }
          return {
            ok: true,
            mismatch: false,
            kind: "tool_arguments",
            toolCallId: callId,
            text: res.text,
          };
        }

        // Fallback check: single-to-multi call transition using shared cumulative offset
        if (
          this.toolArgsOffsetMode === "unknown" &&
          payload.offset === this.sharedToolArgsBytes
        ) {
          this.toolArgsOffsetMode = "shared";
          const sharedRes = acc.apply(acc.byteLength, payload.delta);
          this.sharedToolArgsBytes += deltaLen;
          return {
            ok: sharedRes.ok,
            mismatch: sharedRes.mismatch,
            kind: "tool_arguments",
            toolCallId: callId,
            text: sharedRes.text,
          };
        }

        return {
          ok: false,
          mismatch: true,
          kind: "tool_arguments",
          toolCallId: callId,
          text: acc.getText(),
        };
      }
      case "event": {
        if (!Number.isInteger(payload.offset) || payload.offset < 0) {
          return { ok: false, mismatch: true, kind: "event" };
        }
        if (!this.eventCountAnchored) {
          // First live `kind: "event"` delta after baseline hydration anchors the event count cursor.
          this.nextEventOffset = payload.offset + 1;
          this.eventCountAnchored = true;
          return {
            ok: true,
            mismatch: false,
            kind: "event",
            event: payload.event,
            eventApplied: true,
          };
        }
        if (payload.offset < this.nextEventOffset) {
          // Duplicate / already-applied event count offset
          return {
            ok: true,
            mismatch: false,
            kind: "event",
            event: payload.event,
            eventApplied: false,
          };
        }
        if (payload.offset > this.nextEventOffset) {
          return {
            ok: false,
            mismatch: true,
            kind: "event",
            event: payload.event,
            eventApplied: false,
          };
        }
        this.nextEventOffset = payload.offset + 1;
        return {
          ok: true,
          mismatch: false,
          kind: "event",
          event: payload.event,
          eventApplied: true,
        };
      }
    }
  }

  private getOrCreateToolArgs(toolCallId: string): Utf8ByteAccumulator {
    let acc = this.toolArgsByCallId.get(toolCallId);
    if (!acc) {
      acc = new Utf8ByteAccumulator();
      this.toolArgsByCallId.set(toolCallId, acc);
    }
    return acc;
  }
}

function extractPartialOutputText(partial: unknown): string | null {
  if (!partial || typeof partial !== "object") return null;
  const obj = partial as Record<string, unknown>;
  if (typeof obj.output === "string") return obj.output;
  if (typeof obj.content === "string") return obj.content;
  if (Array.isArray(obj.content)) {
    const parts: string[] = [];
    for (const block of obj.content) {
      if (
        block &&
        typeof block === "object" &&
        (block as Record<string, unknown>).type === "text" &&
        typeof (block as Record<string, unknown>).text === "string"
      ) {
        parts.push((block as Record<string, unknown>).text as string);
      }
    }
    return parts.join("\n");
  }
  return null;
}

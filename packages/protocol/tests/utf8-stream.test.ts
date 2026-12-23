import { describe, expect, it } from "vitest";
import {
  ItemDeltaAccumulator,
  Utf8ByteAccumulator,
  utf8ByteLength,
} from "../src/utf8-stream.js";

describe("Utf8ByteAccumulator", () => {
  it("accumulates mixed Chinese/CJK and 4-byte emoji using exact UTF-8 byte offsets (not UTF-16 code units)", () => {
    const acc = new Utf8ByteAccumulator();
    const chunks = [
      "Checking workspace — ", // 23 UTF-8 bytes ("—" is 3 bytes) vs 21 UTF-16 units
      "检查中 ", // 10 UTF-8 bytes (3 CJK * 3 + 1 space) vs 4 UTF-16 units
      "🔍🚀", // 8 UTF-8 bytes (2 * 4) vs 4 UTF-16 units (surrogate pairs)
      " 完成! 👨‍👩‍👧‍👦", // ZWJ family emoji = 25 UTF-8 bytes
    ];

    let expectedUtf8Offset = 0;
    for (const chunk of chunks) {
      const res = acc.apply(expectedUtf8Offset, chunk);
      expect(res.ok).toBe(true);
      expect(res.mismatch).toBe(false);
      expect(res.applied).toBe(true);
      expectedUtf8Offset += utf8ByteLength(chunk);
      expect(res.byteLength).toBe(expectedUtf8Offset);
    }

    const expected = chunks.join("");
    expect(acc.getText()).toBe(expected);
    // Explicitly confirm UTF-8 byte length differs dramatically from JS UTF-16 .length
    expect(acc.byteLength).toBeGreaterThan(expected.length);
    expect(acc.byteLength).toBe(utf8ByteLength(expected));
  });

  it("rejects UTF-16 character length offset as a mismatch when multi-byte characters precede it", () => {
    const acc = new Utf8ByteAccumulator();
    const first = "中文🚀"; // 3 + 3 + 4 = 10 UTF-8 bytes, but JS .length === 4
    expect(first.length).toBe(4);
    expect(utf8ByteLength(first)).toBe(10);

    expect(acc.apply(0, first).ok).toBe(true);

    // Passing UTF-16 index 4 instead of UTF-8 byte offset 10 triggers mismatch (bytes differ)
    const wrong = acc.apply(first.length, "next");
    expect(wrong.ok).toBe(false);
    expect(wrong.mismatch).toBe(true);

    // Passing exact UTF-8 byte offset 10 succeeds
    const right = acc.apply(10, "next");
    expect(right.ok).toBe(true);
    expect(right.text).toBe("中文🚀next");
  });

  it("handles idempotent duplicate replays and partial overlaps cleanly", () => {
    const acc = new Utf8ByteAccumulator();
    expect(acc.apply(0, "你好世界").ok).toBe(true); // 12 bytes

    // Exact duplicate replay
    const dup = acc.apply(0, "你好世界");
    expect(dup.ok).toBe(true);
    expect(dup.applied).toBe(false);
    expect(dup.text).toBe("你好世界");

    // Partial overlap starting at "世界" (byte offset 6) and extending with "🚀"
    const overlap = acc.apply(6, "世界🚀");
    expect(overlap.ok).toBe(true);
    expect(overlap.applied).toBe(true);
    expect(overlap.text).toBe("你好世界🚀");
    expect(overlap.byteLength).toBe(16);
  });

  it("flags forward gaps as mismatch", () => {
    const acc = new Utf8ByteAccumulator();
    expect(acc.apply(0, "abc").ok).toBe(true);
    const gap = acc.apply(10, "def");
    expect(gap.ok).toBe(false);
    expect(gap.mismatch).toBe(true);
    expect(acc.getText()).toBe("abc");
  });

  it("supports exact UTF-8 byte splice", () => {
    const acc = new Utf8ByteAccumulator("你好世界");
    const next = acc.splice(6, "火星🚀"); // overwrite starting after "你好" (6 bytes)
    expect(next).toBe("你好火星🚀");
    expect(acc.byteLength).toBe(utf8ByteLength("你好火星🚀"));
  });

  it("incrementally decodes multi-byte UTF-8 sequences split across byte chunks and partial overlaps", () => {
    const acc = new Utf8ByteAccumulator();
    const encoder = new TextEncoder();
    const source = "café 中文测试 🚀 👨‍👩‍👧‍👦 done!";
    const raw = encoder.encode(source);

    // Feed 1 byte at a time — splitting every 2-byte, 3-byte, and 4-byte UTF-8 sequence!
    for (let i = 0; i < raw.byteLength; i++) {
      const res = acc.applyBytes(i, raw.subarray(i, i + 1));
      expect(res.ok).toBe(true);
      expect(res.mismatch).toBe(false);
      expect(res.applied).toBe(true);
      expect(res.byteLength).toBe(i + 1);
    }
    expect(acc.getText()).toBe(source);

    // Verify partial overlap across a split 3-byte CJK character ("中" = E4 B8 AD)
    const acc2 = new Utf8ByteAccumulator();
    const zhong = encoder.encode("中文"); // 6 bytes
    expect(acc2.applyBytes(0, zhong.subarray(0, 2)).ok).toBe(true); // [E4, B8]
    expect(acc2.getText()).toBe(""); // incomplete char held safely without U+FFFD
    // Replay byte 1 (0xB8) + complete byte 2 (0xAD) + start of "文" (0xE6)
    const overlap = acc2.applyBytes(1, zhong.subarray(1, 4));
    expect(overlap.ok).toBe(true);
    expect(overlap.applied).toBe(true);
    expect(overlap.text).toBe("中");
    // Finish remaining bytes of "文"
    const tail = acc2.applyBytes(4, zhong.subarray(4, 6));
    expect(tail.ok).toBe(true);
    expect(tail.text).toBe("中文");

    // Truncated trailing bytes emit replacement only on explicit flush()
    const acc3 = new Utf8ByteAccumulator();
    acc3.applyBytes(0, zhong.subarray(0, 2));
    expect(acc3.getText()).toBe("");
    expect(acc3.flush()).toBe("\uFFFD");
  });

  it("streams 10,000 multi-byte deltas incrementally without O(N^2) re-decoding", () => {
    const acc = new Utf8ByteAccumulator();
    const unit = "token中🚀 ";
    const unitBytes = utf8ByteLength(unit);
    const count = 10_000;

    const start = performance.now();
    let offset = 0;
    for (let i = 0; i < count; i++) {
      const res = acc.apply(offset, unit);
      if (!res.ok) throw new Error(`Unexpected failure at ${i}`);
      offset += unitBytes;
    }
    const elapsedMs = performance.now() - start;

    expect(acc.byteLength).toBe(count * unitBytes);
    expect(acc.getText().length).toBe(count * unit.length);
    // Incremental decoding of ~120 KiB across 10k deltas should finish well under 1s even on slow CI
    expect(elapsedMs).toBeLessThan(1500);
  });

  it("matches full-buffer TextDecoder BOM semantics across stream start, seed, truncated tail, and splice", () => {
    const encoder = new TextEncoder();
    const fullDecoder = new TextDecoder("utf-8", { fatal: false });

    // 1. Stream start strips leading BOM at byte 0, preserves mid-stream U+FEFF
    const accStream = new Utf8ByteAccumulator();
    const s1 = "\uFEFFhello";
    const s2 = "\uFEFFworld";
    const fullStreamBytes = encoder.encode(s1 + s2);
    expect(accStream.apply(0, s1).ok).toBe(true);
    expect(accStream.apply(utf8ByteLength(s1), s2).ok).toBe(true);
    expect(accStream.getText()).toBe(fullDecoder.decode(fullStreamBytes));
    expect(accStream.getText()).toBe("hello\uFEFFworld");

    // 2. Continuation delta starting with U+FEFF after non-empty seed() preserves U+FEFF
    const accSeed = new Utf8ByteAccumulator();
    accSeed.seed("prefix");
    const seedRes = accSeed.apply(utf8ByteLength("prefix"), "\uFEFFsuffix");
    expect(seedRes.ok).toBe(true);
    expect(seedRes.text).toBe(fullDecoder.decode(encoder.encode("prefix\uFEFFsuffix")));
    expect(seedRes.text).toBe("prefix\uFEFFsuffix");

    // 3. Continuation delta starting with U+FEFF after seedTruncatedTail() preserves U+FEFF
    const accTail = new Utf8ByteAccumulator();
    accTail.seedTruncatedTail("tail", 20_000, true);
    const tailRes = accTail.apply(20_000, "\uFEFFnext");
    expect(tailRes.ok).toBe(true);
    expect(tailRes.text).toBe("tail\uFEFFnext");

    // 4. splice() preserves U+FEFF at offset > 0 and strips byte-0 BOM on non-truncated stream
    const accSplice = new Utf8ByteAccumulator("prefix123");
    const splicedMid = accSplice.splice(utf8ByteLength("prefix"), "\uFEFFnext");
    expect(splicedMid).toBe(fullDecoder.decode(encoder.encode("prefix\uFEFFnext")));
    expect(splicedMid).toBe("prefix\uFEFFnext");

    const accSpliceZero = new Utf8ByteAccumulator("old");
    const splicedZero = accSpliceZero.splice(0, "\uFEFFabc");
    expect(splicedZero).toBe(fullDecoder.decode(encoder.encode("\uFEFFabc")));
    expect(splicedZero).toBe("abc");

    // On a truncated tail (baseByteOffset > 0), splicing at baseByteOffset is mid-stream -> preserves U+FEFF
    const accSpliceTail = new Utf8ByteAccumulator();
    accSpliceTail.seedTruncatedTail("old", 10_000, true);
    const splicedTail = accSpliceTail.splice(accSpliceTail.baseOffset, "\uFEFFkept");
    expect(splicedTail).toBe("\uFEFFkept");
  });
});

describe("ItemDeltaAccumulator", () => {
  it("handles interleaved tool_arguments keyed by tool_call_id (per-call offsets)", () => {
    const acc = new ItemDeltaAccumulator("msg-1");

    // Interleave multi-byte JSON chunks for two concurrent tool calls starting at offset 0 each
    const a1 = '{"path":"测试';
    const b1 = '{"cmd":"echo 🚀';
    const a2 = '.ts"}';
    const b2 = '"}';

    expect(
      acc.apply({
        item_id: "msg-1",
        kind: "tool_arguments",
        tool_call_id: "call_a",
        offset: 0,
        delta: a1,
      }).ok,
    ).toBe(true);

    expect(
      acc.apply({
        item_id: "msg-1",
        kind: "tool_arguments",
        tool_call_id: "call_b",
        offset: 0,
        delta: b1,
      }).ok,
    ).toBe(true);

    expect(
      acc.apply({
        item_id: "msg-1",
        kind: "tool_arguments",
        tool_call_id: "call_a",
        offset: utf8ByteLength(a1),
        delta: a2,
      }).ok,
    ).toBe(true);

    expect(
      acc.apply({
        item_id: "msg-1",
        kind: "tool_arguments",
        tool_call_id: "call_b",
        offset: utf8ByteLength(b1),
        delta: b2,
      }).ok,
    ).toBe(true);

    expect(acc.getToolArguments("call_a")).toBe('{"path":"测试.ts"}');
    expect(acc.getToolArguments("call_b")).toBe('{"cmd":"echo 🚀"}');
  });

  it("handles interleaved tool_arguments with mare message-wide cumulative byte offsets", () => {
    const acc = new ItemDeltaAccumulator("msg-2");

    const c1 = '{"a":"中';
    const c2 = '{"b":"文';
    const c3 = '"}';
    const c4 = '"}';

    let sharedOffset = 0;
    const steps: Array<[string, string]> = [
      ["call_1", c1],
      ["call_2", c2],
      ["call_1", c3],
      ["call_2", c4],
    ];

    for (const [callId, delta] of steps) {
      const out = acc.apply({
        item_id: "msg-2",
        kind: "tool_arguments",
        tool_call_id: callId,
        offset: sharedOffset,
        delta,
      });
      expect(out.ok).toBe(true);
      expect(out.mismatch).toBe(false);
      sharedOffset += utf8ByteLength(delta);
    }

    expect(acc.getToolArguments("call_1")).toBe('{"a":"中"}');
    expect(acc.getToolArguments("call_2")).toBe('{"b":"文"}');
  });

  it("tracks kind='event' integer count offsets, deduplicates replays, and flags gaps", () => {
    const acc = new ItemDeltaAccumulator("msg-3");

    const e0 = acc.apply({
      item_id: "msg-3",
      kind: "event",
      delta: "",
      offset: 0,
      event: { type: "tool_call_start", tool_call_id: "c1", name: "bash" },
    });
    expect(e0.ok).toBe(true);
    expect(e0.eventApplied).toBe(true);

    // Duplicate offset 0 -> ignored safely
    const e0Dup = acc.apply({
      item_id: "msg-3",
      kind: "event",
      delta: "",
      offset: 0,
      event: { type: "tool_call_start", tool_call_id: "c1", name: "bash" },
    });
    expect(e0Dup.ok).toBe(true);
    expect(e0Dup.eventApplied).toBe(false);

    // Gap at offset 2 (missing 1) -> mismatch
    const e2Gap = acc.apply({
      item_id: "msg-3",
      kind: "event",
      delta: "",
      offset: 2,
      event: { type: "tool_call_start", tool_call_id: "c2", name: "read" },
    });
    expect(e2Gap.ok).toBe(false);
    expect(e2Gap.mismatch).toBe(true);
  });

  it("concatenates alternating text and reasoning blocks on baseline hydration without losing earlier prefixes", () => {
    const acc = new ItemDeltaAccumulator("msg-alt");
    acc.seedFromBlocks([
      { kind: "reasoning", text: "思考一: " },
      { kind: "text", text: "段落A " },
      { kind: "reasoning", text: "思考二🔍" },
      { kind: "text", text: "段落B 🚀" },
    ]);

    expect(acc.reasoning.getText()).toBe("思考一: 思考二🔍");
    expect(acc.text.getText()).toBe("段落A 段落B 🚀");

    // Subsequent live deltas continue from exact concatenated UTF-8 byte lengths
    const nextR = acc.apply({
      item_id: "msg-alt",
      kind: "reasoning",
      offset: utf8ByteLength("思考一: 思考二🔍"),
      delta: " 完成",
    });
    expect(nextR.ok).toBe(true);
    expect(nextR.mismatch).toBe(false);
    expect(nextR.text).toBe("思考一: 思考二🔍 完成");

    const nextT = acc.apply({
      item_id: "msg-alt",
      kind: "text",
      offset: utf8ByteLength("段落A 段落B 🚀"),
      delta: " 结束",
    });
    expect(nextT.ok).toBe(true);
    expect(nextT.mismatch).toBe(false);
    expect(nextT.text).toBe("段落A 段落B 🚀 结束");
  });

  it("seeds kind='event' count offset strictly when explicit eventCount is provided", () => {
    const acc = new ItemDeltaAccumulator("msg-ev");
    acc.seedFromBlocks(
      [
        { kind: "tool_call", id: "call_1", text: '{"a":1}' },
        { kind: "tool_call", id: "call_2", text: '{"b":2}' },
      ],
      { eventCount: 2 },
    );
    expect(acc.isEventOffsetAnchored()).toBe(true);
    expect(acc.getEventOffset()).toBe(2);

    // Event at offset 1 is treated as already-applied duplicate
    const dup = acc.apply({
      item_id: "msg-ev",
      kind: "event",
      delta: "",
      offset: 1,
      event: { type: "tool_call_start", tool_call_id: "call_2" },
    });
    expect(dup.ok).toBe(true);
    expect(dup.eventApplied).toBe(false);

    // Next event at offset 2 applies cleanly
    const next = acc.apply({
      item_id: "msg-ev",
      kind: "event",
      delta: "",
      offset: 2,
      event: { type: "tool_call_start", tool_call_id: "call_3" },
    });
    expect(next.ok).toBe(true);
    expect(next.eventApplied).toBe(true);
    expect(acc.getEventOffset()).toBe(3);
  });

  it("anchors kind='event' on the first live event after real Mare baseline hydration (0 tool_call blocks) then enforces sequential offsets", () => {
    const acc = new ItemDeltaAccumulator("msg-real-mare");
    // Real Mare active_items baseline has NO event_count and may have 0 tool_call blocks even when hosted events incremented offsets.event
    acc.seedFromBlocks([{ kind: "text", text: "Working on it..." }]);
    expect(acc.isEventOffsetAnchored()).toBe(false);

    // First live kind='event' at offset 3 anchors cleanly (no false gap!)
    const first = acc.apply({
      item_id: "msg-real-mare",
      kind: "event",
      delta: "",
      offset: 3,
      event: { type: "tool_call_start", tool_call_id: "c3", name: "bash" },
    });
    expect(first.ok).toBe(true);
    expect(first.mismatch).toBe(false);
    expect(first.eventApplied).toBe(true);
    expect(acc.isEventOffsetAnchored()).toBe(true);
    expect(acc.getEventOffset()).toBe(4);

    // Subsequent sequential offset 4 succeeds
    const second = acc.apply({
      item_id: "msg-real-mare",
      kind: "event",
      delta: "",
      offset: 4,
      event: { type: "tool_call_start", tool_call_id: "c4", name: "read" },
    });
    expect(second.ok).toBe(true);
    expect(second.mismatch).toBe(false);
    expect(second.eventApplied).toBe(true);
    expect(acc.getEventOffset()).toBe(5);

    // Non-sequential gap at offset 99 is rejected as mismatch
    const gap = acc.apply({
      item_id: "msg-real-mare",
      kind: "event",
      delta: "",
      offset: 99,
      event: { type: "tool_call_start", tool_call_id: "c99", name: "edit" },
    });
    expect(gap.ok).toBe(false);
    expect(gap.mismatch).toBe(true);
    expect(gap.eventApplied).toBe(false);
  });

  it("continues truncated tool_output tails cleanly without false gap mismatches", () => {
    // Case A: explicit cumulative offset > tail byte length
    const accA = new ItemDeltaAccumulator("tool-a");
    accA.seedFromBlocks([
      {
        kind: "tool_output",
        text: "...tail 中文\n",
        offset: 20_000,
        truncated: true,
      },
    ]);
    expect(accA.toolOutput.isTruncatedTail).toBe(true);
    expect(accA.toolOutput.totalByteOffset).toBe(20_000);

    const contA = accA.apply({
      item_id: "tool-a",
      tool_call_id: "tool-a",
      kind: "tool_output",
      offset: 20_000,
      delta: "more output 🚀\n",
    });
    expect(contA.ok).toBe(true);
    expect(contA.mismatch).toBe(false);
    expect(contA.text).toBe("...tail 中文\nmore output 🚀\n");

    // Case B: mare activity.lua reports offset === #tail for a 16 KiB truncated tail,
    // while live tool_exec continues at cumulative offset > #tail
    const accB = new ItemDeltaAccumulator("tool-b");
    const tailText = "last-line-of-16k-tail\n";
    accB.seedFromBlocks([
      {
        kind: "tool_output",
        text: tailText,
        offset: utf8ByteLength(tailText),
        truncated: true,
      },
    ]);
    const contB1 = accB.apply({
      item_id: "tool-b",
      tool_call_id: "tool-b",
      kind: "tool_output",
      offset: 32_768,
      delta: "chunk-1\n",
    });
    expect(contB1.ok).toBe(true);
    expect(contB1.mismatch).toBe(false);
    expect(contB1.text).toBe(`${tailText}chunk-1\n`);

    // Subsequent contiguous delta aligns to 32768 + len("chunk-1\n")
    const contB2 = accB.apply({
      item_id: "tool-b",
      tool_call_id: "tool-b",
      kind: "tool_output",
      offset: 32_768 + utf8ByteLength("chunk-1\n"),
      delta: "chunk-2\n",
    });
    expect(contB2.ok).toBe(true);
    expect(contB2.mismatch).toBe(false);
    expect(contB2.text).toBe(`${tailText}chunk-1\nchunk-2\n`);
  });

  it("B-09: does NOT treat non-truncated full tool_output baseline as truncated tail (detects real forward UTF-8 byte gaps)", () => {
    const acc = new ItemDeltaAccumulator("tool-full");
    const fullText = "line1 中文\n";
    acc.seedFromBlocks([
      {
        kind: "tool_output",
        text: fullText,
        offset: utf8ByteLength(fullText),
        truncated: false,
      },
    ]);

    expect(acc.toolOutput.isTruncatedTail).toBe(false);
    expect(acc.toolOutput.byteLength).toBe(utf8ByteLength(fullText));

    // A forward gap (missing bytes between utf8ByteLength(fullText) and +100) MUST trigger mismatch!
    const gap = acc.apply({
      item_id: "tool-full",
      tool_call_id: "tool-full",
      kind: "tool_output",
      offset: utf8ByteLength(fullText) + 100,
      delta: "skipped-bytes\n",
    });
    expect(gap.ok).toBe(false);
    expect(gap.mismatch).toBe(true);

    // Exact contiguous offset still appends cleanly
    const exact = acc.apply({
      item_id: "tool-full",
      tool_call_id: "tool-full",
      kind: "tool_output",
      offset: utf8ByteLength(fullText),
      delta: "line2 🚀\n",
    });
    expect(exact.ok).toBe(true);
    expect(exact.mismatch).toBe(false);
    expect(exact.text).toBe("line1 中文\nline2 🚀\n");
  });
});

import { afterEach, describe, expect, it, vi } from "vitest";
import type { AttachmentItem, ComposerActions } from "@mare-gui/contracts";
import {
  MAX_SAVED_DRAFTS_PER_SESSION,
  MAX_TOTAL_ATTACHMENT_PAYLOAD_BYTES,
  WEB_NON_IMAGE_ATTACHMENT_NOTICE,
  addSavedDraft,
  clearSavedDrafts,
  clearSessionDraft,
  dismissSavedDraft,
  estimateAttachmentsEncodedBytes,
  getSavedDrafts,
  getSessionDraft,
  getSessionDraftRevision,
  processAttachedFile,
  resolveNativeFilePath,
  restoreSavedDraft,
  saveSessionDraft,
} from "./draftStore.js";

function stubComposerActions(): ComposerActions {
  return {
    sendPrompt: vi.fn(async () => {}),
    steer: vi.fn(async () => {}),
    cancel: vi.fn(async () => {}),
    updateQueued: vi.fn(async () => {}),
    deleteQueued: vi.fn(async () => {}),
    setModel: vi.fn(async () => {}),
    setEffort: vi.fn(async () => {}),
    setPermissionMode: vi.fn(async () => {}),
    uploadAttachment: vi.fn(
      async (file: File): Promise<AttachmentItem> => ({
        id: "att-1",
        kind: file.type.startsWith("image/") ? "image" : "file",
        name: file.name,
        mime: file.type || "application/octet-stream",
        size: file.size,
      }),
    ),
  };
}

describe("composer draftStore", () => {
  const originalWindow = globalThis.window;

  afterEach(() => {
    clearSessionDraft("sess-rev-a");
    clearSessionDraft("sess-rev-b");
    clearSavedDrafts("sess-rev-a");
    clearSavedDrafts("sess-rev-b");
    if (originalWindow === undefined) {
      delete (globalThis as { window?: unknown }).window;
    } else {
      Object.defineProperty(globalThis, "window", {
        value: originalWindow,
        configurable: true,
        writable: true,
      });
    }
  });

  it("increments getSessionDraftRevision monotonically on draft edits and clearSessionDraft", () => {
    const sid = "sess-rev-a";
    const r0 = getSessionDraftRevision(sid);

    const r1 = saveSessionDraft(sid, { text: "hello", attachments: [] });
    expect(r1).toBe(r0 + 1);
    expect(getSessionDraftRevision(sid)).toBe(r1);

    // Idempotent save with identical text & attachments does NOT spuriously bump revision
    const r1Same = saveSessionDraft(sid, { text: "hello", attachments: [] });
    expect(r1Same).toBe(r1);

    const r2 = saveSessionDraft(sid, { text: "hello world", attachments: [] });
    expect(r2).toBe(r1 + 1);

    const r3 = clearSessionDraft(sid);
    expect(r3).toBe(r2 + 1);
    expect(getSessionDraft(sid)).toEqual({
      text: "",
      attachments: [],
      pendingRequestId: undefined,
    });

    // Idempotent empty save right after clear leaves postSubmitRevision untouched
    const r3Same = saveSessionDraft(sid, { text: "", attachments: [] });
    expect(r3Same).toBe(r3);

    const r4 = saveSessionDraft(sid, { text: "newer draft", attachments: [] });
    expect(r4).toBe(r3 + 1);
  });

  it("preserves failed draft A across submitting draft B (clearSessionDraft never erases saved drafts)", () => {
    const sid = "sess-rev-a";
    const attA: AttachmentItem = {
      id: "ref-a",
      kind: "file",
      name: "a.ts",
      mime: "text/plain",
      size: 0,
      path: "src/a.ts",
    };

    const failedA = addSavedDraft(sid, {
      kind: "failed",
      text: "failed prompt A",
      attachments: [attA],
      requestId: "req-a",
      errorMessage: "Socket closed",
    });

    // User types and submits draft B -> clearSessionDraft clears ONLY the active editor
    saveSessionDraft(sid, { text: "new prompt B", attachments: [] });
    clearSessionDraft(sid);

    const remaining = getSavedDrafts(sid);
    expect(remaining).toHaveLength(1);
    expect(remaining[0]?.id).toBe(failedA.id);
    expect(remaining[0]?.text).toBe("failed prompt A");
    expect(remaining[0]?.attachments).toEqual([attA]);
    expect(getSavedDrafts("sess-rev-b")).toEqual([]);
  });

  it("swaps/stashes non-empty draft B when restoring failed draft A, then restores B cleanly with zero data loss", () => {
    const sid = "sess-rev-a";
    const attA: AttachmentItem = {
      id: "att-a",
      kind: "file",
      name: "a.ts",
      mime: "text/plain",
      size: 0,
      path: "src/a.ts",
    };
    const attB: AttachmentItem = {
      id: "att-b",
      kind: "image",
      name: "b.png",
      mime: "image/png",
      size: 1200,
      dataBase64: "AAAA",
    };

    const failedA = addSavedDraft(sid, {
      kind: "failed",
      text: "failed draft A",
      attachments: [attA],
      requestId: "req-a",
      errorMessage: "Network timeout",
    });

    // Live editor currently holds non-empty draft B (text + attachment)
    const swap1 = restoreSavedDraft(sid, failedA.id, {
      text: "in-progress draft B",
      attachments: [attB],
      pendingRequestId: "req-b",
    });

    expect(swap1.restored?.text).toBe("failed draft A");
    expect(swap1.restored?.attachments).toEqual([attA]);
    expect(swap1.stashed?.kind).toBe("stashed");
    expect(swap1.stashed?.text).toBe("in-progress draft B");
    expect(swap1.stashed?.attachments).toEqual([attB]);
    expect(swap1.savedDrafts).toHaveLength(1);
    expect(swap1.savedDrafts[0]?.id).toBe(swap1.stashed?.id);
    expect(getSessionDraft(sid)).toEqual({
      text: "failed draft A",
      attachments: [attA],
      pendingRequestId: "req-a",
    });

    // Restoring stashed B swaps A back into savedDrafts and brings B back intact
    const swap2 = restoreSavedDraft(sid, swap1.stashed!.id, {
      text: "failed draft A",
      attachments: [attA],
      pendingRequestId: "req-a",
    });

    expect(swap2.restored?.text).toBe("in-progress draft B");
    expect(swap2.restored?.attachments).toEqual([attB]);
    expect(swap2.restored?.requestId).toBe("req-b");
    expect(swap2.stashed?.text).toBe("failed draft A");
    expect(swap2.stashed?.attachments).toEqual([attA]);
    expect(getSessionDraft(sid)).toEqual({
      text: "in-progress draft B",
      attachments: [attB],
      pendingRequestId: "req-b",
    });
  });

  it("removes entry cleanly when restoring into an empty editor and supports targeted dismiss + per-session cap", () => {
    const sid = "sess-rev-a";
    const first = addSavedDraft(sid, {
      kind: "failed",
      text: "draft 1",
      attachments: [],
      errorMessage: "err 1",
    });
    const second = addSavedDraft(sid, {
      kind: "failed",
      text: "draft 2",
      attachments: [],
      errorMessage: "err 2",
    });

    // Dismissing only `first` leaves `second` intact
    const afterDismiss = dismissSavedDraft(sid, first.id);
    expect(afterDismiss).toHaveLength(1);
    expect(afterDismiss[0]?.id).toBe(second.id);

    // Restoring `second` into an empty editor removes it without stashing anything
    const restoreEmpty = restoreSavedDraft(sid, second.id, {
      text: "   ",
      attachments: [],
    });
    expect(restoreEmpty.restored?.text).toBe("draft 2");
    expect(restoreEmpty.stashed).toBeUndefined();
    expect(restoreEmpty.savedDrafts).toEqual([]);
    expect(getSavedDrafts(sid)).toEqual([]);

    // Enforces MAX_SAVED_DRAFTS_PER_SESSION cap (newest first)
    for (let i = 1; i <= MAX_SAVED_DRAFTS_PER_SESSION + 2; i += 1) {
      addSavedDraft(sid, {
        kind: "failed",
        text: `draft #${i}`,
        attachments: [],
      });
    }
    const capped = getSavedDrafts(sid);
    expect(capped).toHaveLength(MAX_SAVED_DRAFTS_PER_SESSION);
    expect(capped[0]?.text).toBe(`draft #${MAX_SAVED_DRAFTS_PER_SESSION + 2}`);
  });

  it("estimates encoded base64 attachment payload bytes against the 24 MiB budget", () => {
    expect(MAX_TOTAL_ATTACHMENT_PAYLOAD_BYTES).toBe(24 * 1024 * 1024);

    const tenMiBBase64 = "A".repeat(10 * 1024 * 1024);
    const fiveMiBBase64 = "B".repeat(5 * 1024 * 1024);

    const img1: AttachmentItem = {
      id: "img-1",
      kind: "image",
      name: "a.png",
      mime: "image/png",
      size: 7_500_000,
      dataBase64: tenMiBBase64,
    };
    const img2: AttachmentItem = {
      id: "img-2",
      kind: "image",
      name: "b.png",
      mime: "image/png",
      size: 7_500_000,
      dataBase64: tenMiBBase64,
    };
    const img3: AttachmentItem = {
      id: "img-3",
      kind: "image",
      name: "c.png",
      mime: "image/png",
      size: 3_750_000,
      dataBase64: fiveMiBBase64,
    };
    const fileRef: AttachmentItem = {
      id: "file-1",
      kind: "file",
      name: "README.md",
      mime: "text/markdown",
      size: 99_999,
      path: "/repo/README.md",
    };

    expect(estimateAttachmentsEncodedBytes([fileRef])).toBe(0);

    const withinCap = estimateAttachmentsEncodedBytes([img1, img2, fileRef]);
    expect(withinCap).toBe(20 * 1024 * 1024);
    expect(withinCap <= MAX_TOTAL_ATTACHMENT_PAYLOAD_BYTES).toBe(true);

    const overCap = estimateAttachmentsEncodedBytes([img1, img2, img3]);
    expect(overCap).toBe(25 * 1024 * 1024);
    expect(overCap > MAX_TOTAL_ATTACHMENT_PAYLOAD_BYTES).toBe(true);
  });

  it("resolves native file paths strictly via window.mareDesktop.getPathForFile and ignores legacy File.path", async () => {
    const legacyFile = new File(["hello"], "notes.txt", {
      type: "text/plain",
    }) as File & { path?: string };
    legacyFile.path = "/legacy/electron/notes.txt";

    Object.defineProperty(globalThis, "window", {
      value: {},
      configurable: true,
      writable: true,
    });
    expect(resolveNativeFilePath(legacyFile)).toBeNull();
    await expect(
      processAttachedFile(legacyFile, stubComposerActions()),
    ).rejects.toThrow(WEB_NON_IMAGE_ATTACHMENT_NOTICE);

    Object.defineProperty(globalThis, "window", {
      value: {
        mareDesktop: {
          getPathForFile: () => {
            throw new Error("boom");
          },
        },
      },
      configurable: true,
      writable: true,
    });
    expect(resolveNativeFilePath(legacyFile)).toBeNull();

    Object.defineProperty(globalThis, "window", {
      value: {
        mareDesktop: {
          getPathForFile: () => "notes.txt",
        },
      },
      configurable: true,
      writable: true,
    });
    expect(resolveNativeFilePath(legacyFile)).toBeNull();

    const getPathForFile = vi.fn(() => "/Users/demo/workspace/notes.txt");
    Object.defineProperty(globalThis, "window", {
      value: {
        mareDesktop: { getPathForFile },
      },
      configurable: true,
      writable: true,
    });
    expect(resolveNativeFilePath(legacyFile)).toBe(
      "/Users/demo/workspace/notes.txt",
    );
    expect(getPathForFile).toHaveBeenCalledWith(legacyFile);

    const attached = await processAttachedFile(
      legacyFile,
      stubComposerActions(),
    );
    expect(attached.kind).toBe("file");
    expect(attached.path).toBe("/Users/demo/workspace/notes.txt");
  });
});

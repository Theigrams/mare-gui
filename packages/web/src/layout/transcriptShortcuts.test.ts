import { describe, expect, it } from "vitest";
import {
  isPrimaryModActive,
  isTerminalFocusTarget,
  nextCycledTranscriptMode,
  nextThinkingToggleMode,
  nextVerboseToggleMode,
  resolveTranscriptShortcut,
  upsertToastEntry,
  type ClosestCapableElement,
} from "./transcriptShortcuts.js";

function makeMockTarget(matchesTerminal: boolean): EventTarget {
  const mock: ClosestCapableElement = {
    closest: (selector: string) =>
      matchesTerminal &&
      (selector.includes(".xterm") || selector.includes("[data-terminal-pane]"))
        ? {}
        : null,
  };
  return mock as unknown as EventTarget;
}

describe("transcriptShortcuts", () => {
  it("toggles Thinking with Ctrl+T across normal, thinking, and verbose", () => {
    expect(nextThinkingToggleMode("normal")).toBe("thinking");
    expect(nextThinkingToggleMode("thinking")).toBe("normal");
    expect(nextThinkingToggleMode("verbose")).toBe("thinking");

    const fromNormal = resolveTranscriptShortcut(
      { key: "t", ctrlKey: true, metaKey: false, altKey: false, shiftKey: false },
      "normal",
      true,
    );
    expect(fromNormal?.nextMode).toBe("thinking");
    expect(fromNormal?.toastText).toBe("Transcript view: Thinking (⌃T)");

    const fromThinking = resolveTranscriptShortcut(
      { key: "t", ctrlKey: true, metaKey: false, altKey: false, shiftKey: false },
      "thinking",
      true,
    );
    expect(fromThinking?.nextMode).toBe("normal");
    expect(fromThinking?.toastText).toBe("Transcript view: Normal");

    const fromVerbose = resolveTranscriptShortcut(
      { key: "T", ctrlKey: true, metaKey: false, altKey: false, shiftKey: false },
      "verbose",
      false,
    );
    expect(fromVerbose?.nextMode).toBe("thinking");
    expect(fromVerbose?.toastText).toBe("Transcript view: Thinking (Ctrl+T)");
  });

  it("toggles Verbose with Ctrl+O across normal, thinking, and verbose", () => {
    expect(nextVerboseToggleMode("normal")).toBe("verbose");
    expect(nextVerboseToggleMode("thinking")).toBe("verbose");
    expect(nextVerboseToggleMode("verbose")).toBe("normal");

    const fromNormal = resolveTranscriptShortcut(
      { key: "o", ctrlKey: true, metaKey: false, altKey: false, shiftKey: false },
      "normal",
      true,
    );
    expect(fromNormal?.nextMode).toBe("verbose");
    expect(fromNormal?.toastText).toBe("Transcript view: Verbose (⌃O)");

    const fromVerbose = resolveTranscriptShortcut(
      { key: "o", ctrlKey: true, metaKey: false, altKey: false, shiftKey: false },
      "verbose",
      true,
    );
    expect(fromVerbose?.nextMode).toBe("normal");
    expect(fromVerbose?.toastText).toBe("Transcript view: Normal");
  });

  it("cycles normal -> thinking -> verbose -> normal with Cmd/Ctrl+Shift+O", () => {
    expect(nextCycledTranscriptMode("normal")).toBe("thinking");
    expect(nextCycledTranscriptMode("thinking")).toBe("verbose");
    expect(nextCycledTranscriptMode("verbose")).toBe("normal");

    const macCycle = resolveTranscriptShortcut(
      { key: "O", ctrlKey: false, metaKey: true, altKey: false, shiftKey: true },
      "normal",
      true,
    );
    expect(macCycle?.nextMode).toBe("thinking");
    expect(macCycle?.toastText).toBe("Transcript view: Thinking (⌘⇧O)");

    const winCycle = resolveTranscriptShortcut(
      { key: "o", ctrlKey: true, metaKey: false, altKey: false, shiftKey: true },
      "verbose",
      false,
    );
    expect(winCycle?.nextMode).toBe("normal");
    expect(winCycle?.toastText).toBe("Transcript view: Normal (Ctrl+Shift+O)");
  });

  it("does NOT intercept Ctrl+T or Ctrl+O when focus is inside an xterm terminal pane", () => {
    const termTarget = makeMockTarget(true);
    const canvasTarget = makeMockTarget(false);

    expect(isTerminalFocusTarget(termTarget)).toBe(true);
    expect(isTerminalFocusTarget(canvasTarget)).toBe(false);

    expect(
      resolveTranscriptShortcut(
        {
          key: "t",
          ctrlKey: true,
          metaKey: false,
          altKey: false,
          shiftKey: false,
          target: termTarget,
        },
        "normal",
        true,
      ),
    ).toBeNull();

    expect(
      resolveTranscriptShortcut(
        {
          key: "o",
          ctrlKey: true,
          metaKey: false,
          altKey: false,
          shiftKey: false,
          target: termTarget,
        },
        "normal",
        true,
      ),
    ).toBeNull();

    // Non-terminal targets (main canvas, sidebar, composer) still trigger normally
    expect(
      resolveTranscriptShortcut(
        {
          key: "t",
          ctrlKey: true,
          metaKey: false,
          altKey: false,
          shiftKey: false,
          target: canvasTarget,
        },
        "normal",
        true,
      )?.nextMode,
    ).toBe("thinking");
  });

  it("ignores Cmd+T / Cmd+O (non-Ctrl) and Alt-modified combos", () => {
    expect(
      resolveTranscriptShortcut(
        { key: "t", ctrlKey: false, metaKey: true, altKey: false, shiftKey: false },
        "normal",
        true,
      ),
    ).toBeNull();
    expect(
      resolveTranscriptShortcut(
        { key: "o", ctrlKey: false, metaKey: true, altKey: false, shiftKey: false },
        "normal",
        true,
      ),
    ).toBeNull();
    expect(
      resolveTranscriptShortcut(
        { key: "t", ctrlKey: true, metaKey: false, altKey: true, shiftKey: false },
        "normal",
        true,
      ),
    ).toBeNull();
  });

  it("never intercepts macOS Ctrl+B / Ctrl+N / Ctrl+K as primary shortcuts", () => {
    // On macOS (isMac = true), Ctrl-only must NOT trigger primary shortcuts
    expect(
      isPrimaryModActive({ metaKey: false, ctrlKey: true, altKey: false }, true),
    ).toBe(false);
    expect(
      isPrimaryModActive({ metaKey: true, ctrlKey: false, altKey: false }, true),
    ).toBe(true);
    expect(
      isPrimaryModActive({ metaKey: true, ctrlKey: true, altKey: false }, true),
    ).toBe(false);

    // On non-macOS (isMac = false), Ctrl-only IS the primary modifier (not Meta)
    expect(
      isPrimaryModActive({ metaKey: false, ctrlKey: true, altKey: false }, false),
    ).toBe(true);
    expect(
      isPrimaryModActive({ metaKey: true, ctrlKey: false, altKey: false }, false),
    ).toBe(false);
    expect(
      isPrimaryModActive({ metaKey: false, ctrlKey: true, altKey: true }, false),
    ).toBe(false);
  });

  it("replaces keyed toasts in-place without stacking duplicates", () => {
    const step1 = upsertToastEntry([], {
      id: 1,
      keyId: "permission-mode",
      tone: "info",
      message: "Permission mode: Auto",
    });
    expect(step1.list).toHaveLength(1);
    expect(step1.replacedId).toBeNull();

    const step2 = upsertToastEntry(step1.list, {
      id: 2,
      keyId: "permission-mode",
      tone: "info",
      message: "Permission mode: Read only",
    });
    expect(step2.list).toHaveLength(1);
    expect(step2.replacedId).toBe(1);
    expect(step2.list[0]?.message).toBe("Permission mode: Read only");

    // Distinct keys coexist cleanly
    const step3 = upsertToastEntry(step2.list, {
      id: 3,
      keyId: "transcript-view",
      tone: "info",
      message: "Transcript view: Thinking (⌃T)",
    });
    expect(step3.list).toHaveLength(2);
    expect(step3.replacedId).toBeNull();
  });
});

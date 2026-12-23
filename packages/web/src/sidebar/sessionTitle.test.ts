import { describe, expect, it } from "vitest";
import {
  getSessionDisplayTitle,
  getTitleBarDisplayTitle,
  isOpaqueSessionId,
  UNTITLED_SESSION_TITLE,
} from "./sessionTitle.js";

describe("getSessionDisplayTitle", () => {
  it("falls back to 'New session' when name is empty or undefined", () => {
    expect(getSessionDisplayTitle({ sessionId: "sess-123" })).toBe(
      UNTITLED_SESSION_TITLE,
    );
    expect(getSessionDisplayTitle({ sessionId: "sess-123", name: "" })).toBe(
      UNTITLED_SESSION_TITLE,
    );
    expect(getSessionDisplayTitle({ sessionId: "sess-123", name: null })).toBe(
      UNTITLED_SESSION_TITLE,
    );
    expect(getSessionDisplayTitle(null)).toBe(UNTITLED_SESSION_TITLE);
  });

  it("falls back to 'New session' when name is whitespace-only", () => {
    expect(
      getSessionDisplayTitle({ sessionId: "sess-123", name: "   \t\n  " }),
    ).toBe(UNTITLED_SESSION_TITLE);
  });

  it("falls back to 'New session' when name equals sessionId", () => {
    expect(
      getSessionDisplayTitle({ sessionId: "abc-123", name: "abc-123" }),
    ).toBe(UNTITLED_SESSION_TITLE);
    expect(
      getSessionDisplayTitle({ sessionId: "abc-123", name: "  abc-123  " }),
    ).toBe(UNTITLED_SESSION_TITLE);
  });

  it("falls back to 'New session' when name/title is a raw UUID, hex ID, ULID, or prefixed session ID", () => {
    expect(
      getSessionDisplayTitle({
        sessionId: "other",
        name: "550e8400-e29b-41d4-a716-446655440000",
      }),
    ).toBe(UNTITLED_SESSION_TITLE);
    expect(
      getSessionDisplayTitle({
        sessionId: "other",
        name: "deadbeef0123456789abcdef",
      }),
    ).toBe(UNTITLED_SESSION_TITLE);
    expect(
      getSessionDisplayTitle({
        sessionId: "other",
        title: "01ARZ3NDEKTSV4RRFFQ69G5FAV",
      }),
    ).toBe(UNTITLED_SESSION_TITLE);
    expect(
      getSessionDisplayTitle({
        sessionId: "other",
        name: "ses_01HYZ9A8B7C6D5E4F3G2H1",
      }),
    ).toBe(UNTITLED_SESSION_TITLE);
  });

  it("returns trimmed human-readable title for normal titled sessions", () => {
    expect(
      getSessionDisplayTitle({
        sessionId: "550e8400-e29b-41d4-a716-446655440000",
        name: "  Refactor authentication flow  ",
      }),
    ).toBe("Refactor authentication flow");
    expect(
      getSessionDisplayTitle({
        sessionId: "ses_1234567890",
        name: "refactor-auth",
      }),
    ).toBe("refactor-auth");
    expect(
      getSessionDisplayTitle({
        sessionId: "ses_1234567890",
        title: "Fix bug #2",
      }),
    ).toBe("Fix bug #2");
  });

  it("identifies opaque IDs without false positives on normal words", () => {
    expect(isOpaqueSessionId("550e8400-e29b-41d4-a716-446655440000")).toBe(
      true,
    );
    expect(isOpaqueSessionId("README.md")).toBe(false);
    expect(isOpaqueSessionId("cafebabe")).toBe(false);
    expect(isOpaqueSessionId("Fix PTY teardown")).toBe(false);
  });

  it("normalizes untitled TitleBar titles to 'New session' matching SessionRail", () => {
    expect(getTitleBarDisplayTitle("", "sess-1")).toBe("New session");
    expect(getTitleBarDisplayTitle("Session", "sess-1")).toBe("New session");
    expect(getTitleBarDisplayTitle("sess-1", "sess-1")).toBe("New session");
    expect(
      getTitleBarDisplayTitle(
        "550e8400-e29b-41d4-a716-446655440000",
        "550e8400-e29b-41d4-a716-446655440000",
      ),
    ).toBe("New session");
    expect(getTitleBarDisplayTitle("Session", null)).toBe("New session");
    expect(getTitleBarDisplayTitle("mare", null)).toBe("mare");
    expect(getTitleBarDisplayTitle("Fix login", "sess-1")).toBe("Fix login");
  });
});

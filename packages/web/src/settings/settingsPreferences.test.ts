import { describe, expect, it } from "vitest";
import {
  classifyNetworkPermission,
  extractNetworkAllowlistHosts,
  formatSettingsPermissionLabel,
  parseNetworkAllowlistInput,
  serializeNetworkAllowlist,
} from "./networkPermission.js";
import {
  DEFAULT_PREFERENCES,
  TRANSCRIPT_WIDTH_PX,
  applyPreferencesToDocument,
  updateUserPreferences,
  resetUserPreferences,
} from "./preferences.js";

describe("Settings helpers (F-3, V-3, B-17)", () => {
  it("F-3: classifies 3-state network permission and round-trips allowlist hosts", () => {
    expect(classifyNetworkPermission(false)).toEqual({ mode: "off" });
    expect(classifyNetworkPermission(null)).toEqual({ mode: "off" });
    expect(classifyNetworkPermission(undefined)).toEqual({ mode: "off" });
    expect(classifyNetworkPermission(true)).toEqual({ mode: "open" });

    const objAllowlist = { allow: ["api.github.com", "registry.npmjs.org"] };
    expect(classifyNetworkPermission(objAllowlist)).toEqual({
      mode: "custom",
      allowlist: objAllowlist,
    });
    expect(extractNetworkAllowlistHosts(objAllowlist)).toEqual([
      "api.github.com",
      "registry.npmjs.org",
    ]);
    expect(extractNetworkAllowlistHosts(["example.com"])).toEqual([
      "example.com",
    ]);

    const parsed = parseNetworkAllowlistInput(
      "api.github.com, registry.npmjs.org\napi.github.com; docs.rs ",
    );
    expect(parsed).toEqual([
      "api.github.com",
      "registry.npmjs.org",
      "docs.rs",
    ]);

    expect(serializeNetworkAllowlist(parsed)).toEqual({ allow: parsed });
    expect(
      serializeNetworkAllowlist(parsed, { hosts: ["old.com"], strict: true }),
    ).toEqual({ hosts: parsed, strict: true });
    expect(serializeNetworkAllowlist(parsed, ["old.com"])).toEqual(parsed);
  });

  it("V-3: formats permission mode labels cleanly without uppercase AUTO", () => {
    expect(formatSettingsPermissionLabel({ name: "auto", label: "AUTO" })).toBe(
      "Auto",
    );
    expect(
      formatSettingsPermissionLabel({ name: "read-only", label: "READ ONLY" }),
    ).toBe("Read only");
    expect(
      formatSettingsPermissionLabel({ name: "bypass", label: "BYPASS" }),
    ).toBe("Bypass");
    expect(
      formatSettingsPermissionLabel({
        name: "full-access",
        label: "FULL ACCESS",
      }),
    ).toBe("Bypass");
    expect(
      formatSettingsPermissionLabel({ name: "custom", label: "CUSTOM MODE" }),
    ).toBe("Custom mode");
  });

  it("B-17: normalizes codeFont & transcriptWidth preferences and applies CSS variables", () => {
    const props = new Map<string, string>();
    const prevDoc = (globalThis as { document?: unknown }).document;
    (globalThis as { document?: unknown }).document = {
      documentElement: {
        dataset: {} as Record<string, string>,
        style: {
          fontSize: "",
          setProperty: (k: string, v: string) => props.set(k, v),
          removeProperty: (k: string) => props.delete(k),
        },
      },
    };

    try {
      const updated = updateUserPreferences({
        codeFont: "JetBrains Mono",
        transcriptWidth: "wide",
      });
      expect(updated.codeFont).toBe("JetBrains Mono");
      expect(updated.transcriptWidth).toBe("wide");
      expect(props.get("--cds-transcript-max-width")).toBe(
        TRANSCRIPT_WIDTH_PX.wide,
      );
      expect(props.get("--cds-code-font")).toContain("JetBrains Mono");

      applyPreferencesToDocument({
        ...DEFAULT_PREFERENCES,
        codeFont: "",
        transcriptWidth: "narrow",
      });
      expect(props.get("--cds-transcript-max-width")).toBe("680px");
      expect(props.has("--cds-code-font")).toBe(false);

      const reset = resetUserPreferences();
      expect(reset.transcriptWidth).toBe("medium");
      expect(reset.codeFont).toBe("");
    } finally {
      if (prevDoc === undefined) {
        delete (globalThis as { document?: unknown }).document;
      } else {
        (globalThis as { document?: unknown }).document = prevDoc;
      }
    }
  });
});

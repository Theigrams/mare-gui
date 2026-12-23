import { describe, expect, it } from "vitest";
import {
  computeShellLayout,
  MAIN_MIN,
  OVERLAY_BACKDROP_MIN,
  RIGHT_DEFAULT,
  RIGHT_MAX,
  RIGHT_MIN,
  RIGHT_NARROW_MIN,
  SIDEBAR_DEFAULT,
  SIDEBAR_MAX,
  SIDEBAR_MIN,
} from "./shellLayout.js";

describe("computeShellLayout", () => {
  it("preserves full preferred widths on wide desktop windows (1440px)", () => {
    const layout = computeShellLayout({
      containerWidth: 1440,
      isSidebarOpen: true,
      isRightPanelOpen: true,
      preferredSidebarWidth: SIDEBAR_DEFAULT,
      preferredRightWidth: RIGHT_DEFAULT,
    });

    expect(layout.mode).toBe("docked");
    expect(layout.backdropDismissible).toBe(false);
    expect(layout.sidebarDocked).toBe(true);
    expect(layout.sidebarAutoCollapsed).toBe(false);
    expect(layout.rightOverlay).toBe(false);
    expect(layout.effectiveSidebarWidth).toBe(SIDEBAR_DEFAULT);
    expect(layout.effectiveRightWidth).toBe(RIGHT_DEFAULT);
    expect(layout.mainWidth).toBe(1440 - SIDEBAR_DEFAULT - RIGHT_DEFAULT);
    expect(layout.unobstructedMainWidth).toBe(layout.mainWidth);
    expect(layout.unobstructedMainWidth).toBeGreaterThanOrEqual(MAIN_MIN);
    expect(layout.sidebarDragMax).toBe(SIDEBAR_MAX);
    expect(layout.rightDragMax).toBe(RIGHT_MAX);
  });

  it("clamps right pane width on medium windows (900px) without collapsing sidebar", () => {
    const layout = computeShellLayout({
      containerWidth: 900,
      isSidebarOpen: true,
      isRightPanelOpen: true,
      preferredSidebarWidth: 228,
      preferredRightWidth: 440,
    });

    // 900 - 228 - 320 = 352px available for right pane (>= 260)
    expect(layout.mode).toBe("docked");
    expect(layout.sidebarDocked).toBe(true);
    expect(layout.sidebarAutoCollapsed).toBe(false);
    expect(layout.rightOverlay).toBe(false);
    expect(layout.effectiveSidebarWidth).toBe(228);
    expect(layout.effectiveRightWidth).toBe(352);
    expect(layout.mainWidth).toBe(MAIN_MIN);
    expect(layout.unobstructedMainWidth).toBe(MAIN_MIN);
    expect(layout.rightDragMax).toBe(352);
  });

  it("strictly guarantees docked mode with unobstructedMainWidth >= 320px across >= 580px narrow/half-screen windows", () => {
    for (const width of [580, 620, 640, 700, 720, 760, 800]) {
      const layout = computeShellLayout({
        containerWidth: width,
        isSidebarOpen: true,
        isRightPanelOpen: true,
        preferredSidebarWidth: 228,
        preferredRightWidth: 440,
      });

      expect(layout.mode).toBe("docked");
      expect(layout.backdropDismissible).toBe(false);
      expect(layout.sidebarDocked).toBe(false);
      expect(layout.sidebarAutoCollapsed).toBe(true);
      expect(layout.effectiveSidebarWidth).toBe(0);
      expect(layout.rightOverlay).toBe(false);
      expect(layout.mainWidth).toBeGreaterThanOrEqual(MAIN_MIN);
      expect(layout.unobstructedMainWidth).toBe(layout.mainWidth);
      expect(layout.unobstructedMainWidth).toBeGreaterThanOrEqual(MAIN_MIN);
      expect(layout.effectiveRightWidth).toBeGreaterThanOrEqual(
        RIGHT_NARROW_MIN,
      );
      expect(layout.unobstructedMainWidth + layout.effectiveRightWidth).toBe(
        width,
      );
    }
  });

  it("clamps saved wide right-pane preference (680px) on narrow windows while preserving unobstructedMainWidth >= MAIN_MIN", () => {
    const layout = computeShellLayout({
      containerWidth: 720,
      isSidebarOpen: false,
      isRightPanelOpen: true,
      preferredSidebarWidth: 228,
      preferredRightWidth: 680,
    });

    expect(layout.mode).toBe("docked");
    expect(layout.rightOverlay).toBe(false);
    expect(layout.effectiveRightWidth).toBe(720 - MAIN_MIN);
    expect(layout.mainWidth).toBe(MAIN_MIN);
    expect(layout.unobstructedMainWidth).toBe(MAIN_MIN);
    expect(layout.rightDragMax).toBe(400);
  });

  it("switches to explicit modal overlay drawer on ultra-narrow viewports (< 580px) with dismissible backdrop geometry", () => {
    for (const width of [579, 500, 420, 360]) {
      const layout = computeShellLayout({
        containerWidth: width,
        isSidebarOpen: true,
        isRightPanelOpen: true,
        preferredSidebarWidth: 228,
        preferredRightWidth: 440,
      });

      expect(layout.mode).toBe("overlay");
      expect(layout.rightOverlay).toBe(true);
      expect(layout.backdropDismissible).toBe(true);
      expect(layout.sidebarDocked).toBe(false);
      expect(layout.sidebarAutoCollapsed).toBe(true);
      // Underlying <main> stays full width (no squish), while modal backdrop marks unobstructedMainWidth = 0
      expect(layout.mainWidth).toBe(width);
      expect(layout.unobstructedMainWidth).toBe(0);
      expect(layout.effectiveRightWidth).toBeLessThanOrEqual(width);
      expect(layout.effectiveRightWidth).toBeGreaterThanOrEqual(
        RIGHT_NARROW_MIN,
      );
      // Clickable backdrop strip remains available beside the drawer
      expect(width - layout.effectiveRightWidth).toBeGreaterThanOrEqual(
        OVERLAY_BACKDROP_MIN,
      );
    }
  });

  it("keeps sidebar docked when right pane is closed on >= 500px and switches to modal overlay below 500px", () => {
    const docked = computeShellLayout({
      containerWidth: 600,
      isSidebarOpen: true,
      isRightPanelOpen: false,
      preferredSidebarWidth: 320,
      preferredRightWidth: 440,
    });
    expect(docked.mode).toBe("docked");
    expect(docked.sidebarDocked).toBe(true);
    expect(docked.sidebarOverlay).toBe(false);
    expect(docked.backdropDismissible).toBe(false);
    expect(docked.effectiveSidebarWidth).toBe(280);
    expect(docked.mainWidth).toBe(MAIN_MIN);
    expect(docked.unobstructedMainWidth).toBe(MAIN_MIN);

    const overlay = computeShellLayout({
      containerWidth: 460,
      isSidebarOpen: true,
      isRightPanelOpen: false,
      preferredSidebarWidth: 228,
      preferredRightWidth: 440,
    });
    expect(overlay.mode).toBe("overlay");
    expect(overlay.sidebarDocked).toBe(false);
    expect(overlay.sidebarOverlay).toBe(true);
    expect(overlay.backdropDismissible).toBe(true);
    expect(overlay.mainWidth).toBe(460);
    expect(overlay.unobstructedMainWidth).toBe(0);
    expect(overlay.effectiveSidebarWidth).toBe(228);
    expect(460 - overlay.effectiveSidebarWidth).toBeGreaterThanOrEqual(
      OVERLAY_BACKDROP_MIN,
    );
  });

  it("dynamically clamps drag max to containerWidth - otherPane - MAIN_MIN", () => {
    const layout = computeShellLayout({
      containerWidth: 1000,
      isSidebarOpen: true,
      isRightPanelOpen: true,
      preferredSidebarWidth: 228,
      preferredRightWidth: 380,
    });

    expect(layout.mode).toBe("docked");
    expect(layout.sidebarDocked).toBe(true);
    expect(layout.effectiveSidebarWidth).toBe(228);
    expect(layout.effectiveRightWidth).toBe(380);
    expect(layout.mainWidth).toBe(392);
    expect(layout.unobstructedMainWidth).toBe(392);
    expect(layout.rightDragMin).toBe(RIGHT_MIN);
    expect(layout.rightDragMax).toBe(1000 - 228 - MAIN_MIN);
    expect(layout.sidebarDragMax).toBe(
      Math.min(SIDEBAR_MAX, 1000 - 380 - MAIN_MIN),
    );
    expect(layout.sidebarDragMax).toBe(300);
  });

  it("never drops sidebarDragMax below SIDEBAR_MIN", () => {
    const layout = computeShellLayout({
      containerWidth: 500,
      isSidebarOpen: true,
      isRightPanelOpen: false,
      preferredSidebarWidth: 228,
      preferredRightWidth: 440,
    });

    expect(layout.mode).toBe("docked");
    expect(layout.sidebarDragMax).toBe(SIDEBAR_MIN);
    expect(layout.effectiveSidebarWidth).toBe(SIDEBAR_MIN);
    expect(layout.mainWidth).toBe(MAIN_MIN);
    expect(layout.unobstructedMainWidth).toBe(MAIN_MIN);
  });

  it("expands right pane width when isRightExpanded is true while strictly preserving unobstructedMainWidth >= MAIN_MIN", () => {
    const normal = computeShellLayout({
      containerWidth: 1440,
      isSidebarOpen: true,
      isRightPanelOpen: true,
      isRightExpanded: false,
      preferredSidebarWidth: 228,
      preferredRightWidth: 440,
    });
    const expanded = computeShellLayout({
      containerWidth: 1440,
      isSidebarOpen: true,
      isRightPanelOpen: true,
      isRightExpanded: true,
      preferredSidebarWidth: 228,
      preferredRightWidth: 440,
    });

    expect(expanded.effectiveRightWidth).toBeGreaterThan(
      normal.effectiveRightWidth,
    );
    expect(expanded.effectiveRightWidth).toBe(RIGHT_MAX);
    expect(expanded.unobstructedMainWidth).toBeGreaterThanOrEqual(MAIN_MIN);
  });
});

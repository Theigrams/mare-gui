export const SIDEBAR_DEFAULT = 228;
export const SIDEBAR_MIN = 180;
export const SIDEBAR_MAX = 360;

export const RIGHT_DEFAULT = 440;
export const RIGHT_MIN = 300;
export const RIGHT_NARROW_MIN = 260;
export const RIGHT_MAX = 720;

export const MAIN_MIN = 320;

/** Minimum clickable backdrop strip preserved beside modal drawers on narrow viewports. */
export const OVERLAY_BACKDROP_MIN = 48;

export type ShellLayoutMode = "docked" | "overlay";

export function clamp(value: number, min: number, max: number): number {
  if (max < min) return Math.round(min);
  return Math.min(max, Math.max(min, Math.round(value)));
}

export interface ShellLayoutInput {
  /** Measured width of the AppShell container in CSS pixels. */
  containerWidth: number;
  isSidebarOpen: boolean;
  isRightPanelOpen: boolean;
  /** When true, expands the docked right pane to a generous split while preserving MAIN_MIN. */
  isRightExpanded?: boolean;
  /** User's saved/preferred sidebar width (never mutated by responsive clamping). */
  preferredSidebarWidth: number;
  /** User's saved/preferred right pane width (never mutated by responsive clamping). */
  preferredRightWidth: number;
}

export interface ShellLayoutMetrics {
  /**
   * Explicit layout mode:
   * - `"docked"`: All visible panes sit side-by-side in the flex row, and
   *   `unobstructedMainWidth === mainWidth >= MAIN_MIN` (for `containerWidth >= 580px`,
   *   or `>= 500px` when only the sidebar is open).
   * - `"overlay"`: Viewport is too narrow to dock the active side pane alongside
   *   `MAIN_MIN`; the active side pane renders as a modal drawer with a dismissible
   *   backdrop (`Escape` or backdrop click) above the full-width `<main>` surface.
   */
  mode: ShellLayoutMode;
  /** Whether the sidebar is rendered docked in the flex row. */
  sidebarDocked: boolean;
  /** Whether the sidebar was auto-collapsed to preserve MAIN_MIN alongside the right pane. */
  sidebarAutoCollapsed: boolean;
  /** Whether the sidebar renders as a modal overlay drawer (ultra-narrow viewport < 500px). */
  sidebarOverlay: boolean;
  /** Effective rendered width of the sidebar (docked or overlay; 0 when closed or auto-collapsed). */
  effectiveSidebarWidth: number;
  /** Whether the right pane renders as a modal overlay drawer (ultra-narrow viewport < 580px). */
  rightOverlay: boolean;
  /** Effective rendered width of the right pane (0 when closed). */
  effectiveRightWidth: number;
  /** Whether a modal overlay backdrop is active and dismissible via click or Escape. */
  backdropDismissible: boolean;
  /** Layout width of the center `<main>` flex element (never squished to 0). */
  mainWidth: number;
  /**
   * Interactive, unobstructed width of the center conversation column.
   * Strictly `>= MAIN_MIN` (320px) in `"docked"` mode on all `>= 580px` windows
   * (and `>= 500px` when right pane is closed); `0` in `"overlay"` mode while
   * the modal drawer + backdrop sits above `<main>`.
   */
  unobstructedMainWidth: number;
  /** Dynamic max width allowed when dragging the sidebar handle. */
  sidebarDragMax: number;
  /** Dynamic min width allowed when dragging the right pane handle. */
  rightDragMin: number;
  /** Dynamic max width allowed when dragging the right pane handle. */
  rightDragMax: number;
}

function computeOverlayDrawerWidth(
  preferredWidth: number,
  minWidth: number,
  containerWidth: number,
  ratio: number,
): number {
  const maxWithBackdrop = Math.max(
    minWidth,
    containerWidth - OVERLAY_BACKDROP_MIN,
  );
  const ratioTarget = Math.max(minWidth, Math.floor(containerWidth * ratio));
  return Math.min(preferredWidth, ratioTarget, maxWithBackdrop, containerWidth);
}

/**
 * Pure responsive 3-pane layout solver guaranteeing that:
 * 1. On desktop/half-screen windows (`>= 580px` with right pane, or `>= 500px`
 *    with sidebar only), `mode === "docked"` and `unobstructedMainWidth >= MAIN_MIN` (320px).
 * 2. On ultra-narrow viewports (`< 580px` with right pane, or `< 500px` with
 *    sidebar only), `mode === "overlay"` renders the active side pane as a modal
 *    drawer with a dismissible backdrop (`backdropDismissible === true`) without
 *    squishing `<main>` underneath (`mainWidth === containerWidth`, `unobstructedMainWidth === 0`).
 */
export function computeShellLayout(
  input: ShellLayoutInput,
): ShellLayoutMetrics {
  const width = Math.max(0, Math.round(input.containerWidth));
  const prefSidebar = clamp(
    input.preferredSidebarWidth,
    SIDEBAR_MIN,
    SIDEBAR_MAX,
  );
  const basePrefRight = clamp(
    input.preferredRightWidth,
    RIGHT_NARROW_MIN,
    RIGHT_MAX,
  );
  const prefRight =
    input.isRightExpanded && width > 0
      ? Math.max(
          basePrefRight,
          Math.min(RIGHT_MAX, Math.floor(width * 0.62)),
        )
      : basePrefRight;

  // Fallback for unmeasured 0px container
  if (width === 0) {
    const effectiveSidebarWidth = input.isSidebarOpen ? prefSidebar : 0;
    const effectiveRightWidth = input.isRightPanelOpen ? prefRight : 0;
    return {
      mode: "docked",
      sidebarDocked: input.isSidebarOpen,
      sidebarAutoCollapsed: false,
      sidebarOverlay: false,
      effectiveSidebarWidth,
      rightOverlay: false,
      effectiveRightWidth,
      backdropDismissible: false,
      mainWidth: 0,
      unobstructedMainWidth: 0,
      sidebarDragMax: SIDEBAR_MAX,
      rightDragMin: RIGHT_MIN,
      rightDragMax: RIGHT_MAX,
    };
  }

  // Case 1: Both panels closed
  if (!input.isSidebarOpen && !input.isRightPanelOpen) {
    return {
      mode: "docked",
      sidebarDocked: false,
      sidebarAutoCollapsed: false,
      sidebarOverlay: false,
      effectiveSidebarWidth: 0,
      rightOverlay: false,
      effectiveRightWidth: 0,
      backdropDismissible: false,
      mainWidth: width,
      unobstructedMainWidth: width,
      sidebarDragMax: Math.max(
        SIDEBAR_MIN,
        Math.min(SIDEBAR_MAX, width - MAIN_MIN),
      ),
      rightDragMin: RIGHT_MIN,
      rightDragMax: Math.max(
        RIGHT_NARROW_MIN,
        Math.min(RIGHT_MAX, width - MAIN_MIN),
      ),
    };
  }

  // Case 2: Only sidebar is open
  if (input.isSidebarOpen && !input.isRightPanelOpen) {
    const availForSidebar = width - MAIN_MIN;
    if (availForSidebar < SIDEBAR_MIN) {
      // Ultra-narrow viewport (< 500px): render sidebar as a modal overlay drawer
      const overlayWidth = computeOverlayDrawerWidth(
        prefSidebar,
        SIDEBAR_MIN,
        width,
        0.8,
      );
      return {
        mode: "overlay",
        sidebarDocked: false,
        sidebarAutoCollapsed: false,
        sidebarOverlay: true,
        effectiveSidebarWidth: overlayWidth,
        rightOverlay: false,
        effectiveRightWidth: 0,
        backdropDismissible: true,
        mainWidth: width,
        unobstructedMainWidth: 0,
        sidebarDragMax: SIDEBAR_MIN,
        rightDragMin: RIGHT_NARROW_MIN,
        rightDragMax: RIGHT_NARROW_MIN,
      };
    }

    const sidebarDragMax = Math.min(SIDEBAR_MAX, availForSidebar);
    const effectiveSidebarWidth = clamp(
      prefSidebar,
      SIDEBAR_MIN,
      sidebarDragMax,
    );
    const mainWidth = width - effectiveSidebarWidth;
    return {
      mode: "docked",
      sidebarDocked: true,
      sidebarAutoCollapsed: false,
      sidebarOverlay: false,
      effectiveSidebarWidth,
      rightOverlay: false,
      effectiveRightWidth: 0,
      backdropDismissible: false,
      mainWidth,
      unobstructedMainWidth: mainWidth,
      sidebarDragMax,
      rightDragMin: RIGHT_MIN,
      rightDragMax: Math.max(
        RIGHT_NARROW_MIN,
        Math.min(RIGHT_MAX, width - effectiveSidebarWidth - MAIN_MIN),
      ),
    };
  }

  // Case 3: Right pane is open (with or without sidebar)
  // Step 1: Can we dock sidebar + right pane + MAIN_MIN together?
  if (input.isSidebarOpen) {
    const availForRightWithSidebar = width - prefSidebar - MAIN_MIN;
    if (availForRightWithSidebar >= RIGHT_NARROW_MIN) {
      const rightDragMax = Math.min(RIGHT_MAX, availForRightWithSidebar);
      const rightDragMin = Math.min(RIGHT_MIN, rightDragMax);
      const effectiveRightWidth = clamp(prefRight, rightDragMin, rightDragMax);
      const sidebarDragMax = Math.max(
        SIDEBAR_MIN,
        Math.min(SIDEBAR_MAX, width - effectiveRightWidth - MAIN_MIN),
      );
      const effectiveSidebarWidth = clamp(
        prefSidebar,
        SIDEBAR_MIN,
        sidebarDragMax,
      );
      const mainWidth = width - effectiveSidebarWidth - effectiveRightWidth;
      return {
        mode: "docked",
        sidebarDocked: true,
        sidebarAutoCollapsed: false,
        sidebarOverlay: false,
        effectiveSidebarWidth,
        rightOverlay: false,
        effectiveRightWidth,
        backdropDismissible: false,
        mainWidth,
        unobstructedMainWidth: mainWidth,
        sidebarDragMax,
        rightDragMin,
        rightDragMax,
      };
    }
  }

  // Step 2: Sidebar is either closed or auto-collapsed to protect MAIN_MIN.
  const sidebarAutoCollapsed = input.isSidebarOpen;
  const availForRight = width - MAIN_MIN;

  if (availForRight >= RIGHT_NARROW_MIN) {
    const rightDragMax = Math.min(RIGHT_MAX, availForRight);
    const rightDragMin = Math.min(RIGHT_MIN, rightDragMax);
    const effectiveRightWidth = clamp(prefRight, rightDragMin, rightDragMax);
    const mainWidth = width - effectiveRightWidth;
    return {
      mode: "docked",
      sidebarDocked: false,
      sidebarAutoCollapsed,
      sidebarOverlay: false,
      effectiveSidebarWidth: 0,
      rightOverlay: false,
      effectiveRightWidth,
      backdropDismissible: false,
      mainWidth,
      unobstructedMainWidth: mainWidth,
      sidebarDragMax: SIDEBAR_MIN,
      rightDragMin,
      rightDragMax,
    };
  }

  // Step 3: Ultra-narrow viewport (< MAIN_MIN + RIGHT_NARROW_MIN = 580px):
  // render the right pane as a modal overlay drawer with a dismissible backdrop.
  const overlayRightWidth = computeOverlayDrawerWidth(
    prefRight,
    RIGHT_NARROW_MIN,
    width,
    0.85,
  );
  return {
    mode: "overlay",
    sidebarDocked: false,
    sidebarAutoCollapsed,
    sidebarOverlay: false,
    effectiveSidebarWidth: 0,
    rightOverlay: true,
    effectiveRightWidth: overlayRightWidth,
    backdropDismissible: true,
    mainWidth: width,
    unobstructedMainWidth: 0,
    sidebarDragMax: SIDEBAR_MIN,
    rightDragMin: RIGHT_NARROW_MIN,
    rightDragMax: overlayRightWidth,
  };
}

import type { UserStyleStatus } from "@mare-gui/contracts";

export const USER_CUSTOM_CSS_LINK_ID = "mare-user-custom-css";
export const USER_CUSTOM_CSS_HREF = "/user-assets/custom.css";
export const USER_CUSTOM_CSS_LOADED_EVENT = "mare:user-custom-css-loaded";

export interface ActiveFonts {
  ui: string;
  prose: string;
  code: string;
}

const GENERIC_FONT_FAMILIES = new Set([
  "serif",
  "sans-serif",
  "monospace",
  "cursive",
  "fantasy",
  "system-ui",
  "ui-serif",
  "ui-sans-serif",
  "ui-monospace",
  "ui-rounded",
  "emoji",
  "math",
  "fangsong",
  "inherit",
  "initial",
  "unset",
  "revert",
]);

function dispatchUserCustomCssLoaded(): void {
  if (
    typeof window === "undefined" ||
    typeof window.dispatchEvent !== "function"
  ) {
    return;
  }
  try {
    window.dispatchEvent(new Event(USER_CUSTOM_CSS_LOADED_EVENT));
  } catch {
    // ignore environments without Event constructor
  }
}

function isUserStyleStatus(value: unknown): value is UserStyleStatus {
  if (!value || typeof value !== "object") return false;
  const obj = value as Record<string, unknown>;
  return (
    typeof obj.configDir === "string" &&
    typeof obj.customCssPath === "string" &&
    typeof obj.fontsDir === "string" &&
    typeof obj.hasCustomCss === "boolean" &&
    Array.isArray(obj.fontFiles) &&
    obj.fontFiles.every((f) => typeof f === "string")
  );
}

function stripSurroundingQuotes(token: string): string {
  const trimmed = token.trim();
  if (
    trimmed.length >= 2 &&
    ((trimmed.startsWith('"') && trimmed.endsWith('"')) ||
      (trimmed.startsWith("'") && trimmed.endsWith("'")))
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

function expandCssVarReferences(
  rawValue: string,
  getPropertyValue: (name: string) => string,
  maxHops = 6,
): string {
  let current = rawValue.trim();
  for (let hop = 0; hop < maxHops && current.includes("var("); hop++) {
    let changed = false;
    current = current.replace(
      /var\(\s*(--[a-zA-Z0-9_-]+)\s*(?:,\s*([^()]+))?\)/g,
      (_match, varName: string, fallbackExpr?: string) => {
        changed = true;
        const resolved = getPropertyValue(varName).trim();
        if (resolved) return resolved;
        return fallbackExpr ? fallbackExpr.trim() : "";
      },
    );
    if (!changed) break;
  }
  return current.trim();
}

/**
 * Resolves the primary display font family currently active for `cssVar` on
 * `document.documentElement`, expanding nested `var(--...)` references up to
 * 6 hops and stripping surrounding quotes. Returns `fallback` when unavailable.
 */
export function resolveActivePrimaryFont(
  cssVar: string,
  fallback: string,
): string {
  if (
    typeof document === "undefined" ||
    !document.documentElement ||
    typeof getComputedStyle !== "function"
  ) {
    return fallback;
  }
  try {
    const style = getComputedStyle(document.documentElement);
    const getProp = (name: string) => style.getPropertyValue(name) ?? "";
    const raw = getProp(cssVar);
    if (!raw.trim()) return fallback;

    const expanded = expandCssVarReferences(raw, getProp, 6);
    if (!expanded) return fallback;

    const tokens = expanded
      .split(",")
      .map(stripSurroundingQuotes)
      .filter((t) => t.length > 0 && !t.includes("var("));

    if (tokens.length === 0) return fallback;

    const nonGeneric = tokens.find(
      (token) => !GENERIC_FONT_FAMILIES.has(token.toLowerCase()),
    );
    return nonGeneric ?? tokens[0] ?? fallback;
  } catch {
    return fallback;
  }
}

/**
 * Reads the currently rendered UI, Prose, and Code primary font families from
 * computed root CSS custom properties.
 */
export function readActiveFonts(): ActiveFonts {
  return {
    ui: resolveActivePrimaryFont("--cds-font-sans", "Inter Variable"),
    prose: resolveActivePrimaryFont("--cds-font-voice", "Newsreader Variable"),
    code: resolveActivePrimaryFont("--cds-font-mono", "SF Mono"),
  };
}

/**
 * Appends `<link id="mare-user-custom-css" rel="stylesheet" href="/user-assets/custom.css">`
 * to `document.head` so user rules override bundled defaults while still yielding
 * to inline Scheme A overrides when set. Idempotent and safe when `document` is absent.
 */
export function initUserCustomCss(): HTMLLinkElement | null {
  if (typeof document === "undefined" || !document.head) return null;
  const existing = document.getElementById(USER_CUSTOM_CSS_LINK_ID);
  if (existing && existing.tagName === "LINK") {
    return existing as HTMLLinkElement;
  }
  const link = document.createElement("link");
  link.id = USER_CUSTOM_CSS_LINK_ID;
  link.rel = "stylesheet";
  if (typeof link.addEventListener === "function") {
    link.addEventListener("load", dispatchUserCustomCssLoaded);
  }
  link.href = USER_CUSTOM_CSS_HREF;
  document.head.appendChild(link);
  return link;
}

/**
 * Forces immediate hot-reload of `/user-assets/custom.css` by busting the link
 * query string. Resolves when the updated stylesheet finishes loading or errors.
 */
export function reloadUserCustomCss(): Promise<void> {
  if (typeof document === "undefined" || !document.head) {
    return Promise.resolve();
  }
  const link = initUserCustomCss();
  if (!link) return Promise.resolve();

  const nextHref = `${USER_CUSTOM_CSS_HREF}?t=${Date.now()}`;
  return new Promise<void>((resolve) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const finish = (loaded: boolean) => {
      if (settled) return;
      settled = true;
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      if (typeof link.removeEventListener === "function") {
        link.removeEventListener("load", onLoad);
        link.removeEventListener("error", onError);
      }
      if (loaded) {
        dispatchUserCustomCssLoaded();
      }
      resolve();
    };
    const onLoad = () => finish(true);
    const onError = () => finish(false);

    if (typeof link.addEventListener === "function") {
      link.addEventListener("load", onLoad, { once: true });
      link.addEventListener("error", onError, { once: true });
      timer = setTimeout(() => finish(false), 2000);
    }
    link.href = nextHref;
    if (typeof link.addEventListener !== "function") {
      finish(true);
    }
  });
}

export async function fetchUserStyleStatus(): Promise<UserStyleStatus | null> {
  if (typeof window === "undefined") return null;
  try {
    const desktopBridge = window.mareDesktop;
    if (desktopBridge?.getUserStyleStatus) {
      const status = await desktopBridge.getUserStyleStatus();
      return isUserStyleStatus(status) ? status : null;
    }
    if (typeof fetch !== "function") return null;
    const res = await fetch("/api/user-styles/status", {
      cache: "no-store",
    });
    if (!res.ok) return null;
    const data: unknown = await res.json();
    return isUserStyleStatus(data) ? data : null;
  } catch {
    return null;
  }
}

export async function openUserStyleFolder(): Promise<UserStyleStatus | null> {
  if (typeof window === "undefined") return null;
  try {
    const desktopBridge = window.mareDesktop;
    if (desktopBridge?.openUserStyleFolder) {
      const status = await desktopBridge.openUserStyleFolder();
      return isUserStyleStatus(status) ? status : null;
    }
    if (typeof fetch !== "function") return null;
    const res = await fetch("/api/user-styles/open-folder", {
      method: "POST",
      cache: "no-store",
    });
    if (!res.ok) return null;
    const data: unknown = await res.json();
    return isUserStyleStatus(data) ? data : null;
  } catch {
    return null;
  }
}

/**
 * Formats an absolute config directory path with `~/` when inside the user's
 * home directory so it fits cleanly in Settings UI.
 */
export function formatShortConfigPath(
  configDir: string,
  homeDir?: string,
): string {
  if (!configDir) return "~/.config/mare/gui";
  const normDir = configDir.replace(/\/+$/, "");
  if (homeDir) {
    const normHome = homeDir.replace(/\/+$/, "");
    if (normDir === normHome) return "~";
    if (normDir.startsWith(`${normHome}/`)) {
      return `~/${normDir.slice(normHome.length + 1)}`;
    }
  }
  const macHomeMatch = normDir.match(/^\/Users\/[^/]+(\/.*)$/);
  if (macHomeMatch?.[1]) return `~${macHomeMatch[1]}`;
  const linuxHomeMatch = normDir.match(/^\/home\/[^/]+(\/.*)$/);
  if (linuxHomeMatch?.[1]) return `~${linuxHomeMatch[1]}`;
  return normDir;
}

import type { UserStyleStatus } from "@mare-gui/contracts";

export const USER_CUSTOM_CSS_LINK_ID = "mare-user-custom-css";
export const USER_CUSTOM_CSS_HREF = "/user-assets/custom.css";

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
    const finish = () => {
      if (settled) return;
      settled = true;
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      if (typeof link.removeEventListener === "function") {
        link.removeEventListener("load", finish);
        link.removeEventListener("error", finish);
      }
      resolve();
    };
    if (typeof link.addEventListener === "function") {
      link.addEventListener("load", finish, { once: true });
      link.addEventListener("error", finish, { once: true });
      timer = setTimeout(finish, 2000);
    }
    link.href = nextHref;
    if (typeof link.addEventListener !== "function") {
      finish();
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

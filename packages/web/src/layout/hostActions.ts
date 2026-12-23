import type { DesktopBridge, MareAppController } from "@mare-gui/contracts";
import { dispatchMareToast } from "./transcriptShortcuts.js";

export interface MareHostStatus {
  state: string;
  error?: string | null;
  stderrTail?: string | null;
  mareBin?: string;
}

/**
 * Structural extension of `DesktopBridge` for optional host lifecycle & RPC
 * recovery methods so layout components compile cleanly across contract builds.
 */
export type DesktopBridgeWithHostControls = DesktopBridge & {
  resetRpcConnection?: () => Promise<void>;
  getHostStatus?: () => Promise<MareHostStatus>;
  restartHost?: () => Promise<void>;
  setKeepAwake?: (enabled: boolean) => Promise<{ active: boolean }>;
  getKeepAwake?: () => Promise<{ active: boolean }>;
};

export function getHostControls(
  controller: MareAppController | null,
): DesktopBridgeWithHostControls | null {
  if (!controller) return null;
  return controller.desktop as DesktopBridgeWithHostControls;
}

export async function retryMareConnection(
  controller: MareAppController | null,
): Promise<void> {
  if (!controller) return;
  const desktop = getHostControls(controller);
  try {
    if (desktop?.resetRpcConnection) {
      await desktop.resetRpcConnection();
    }
    if (controller.connect) {
      await controller.connect();
    }
  } catch (err) {
    dispatchMareToast({
      tone: "error",
      message: "Reconnect failed",
      detail: err instanceof Error ? err.message : String(err),
    });
  }
}

export async function restartMareHost(
  controller: MareAppController | null,
): Promise<void> {
  const desktop = getHostControls(controller);
  if (!desktop?.restartHost) return;
  try {
    await desktop.restartHost();
    dispatchMareToast({
      tone: "info",
      message: "Restarting mare host…",
    });
  } catch (err) {
    dispatchMareToast({
      tone: "error",
      message: "Failed to restart mare",
      detail: err instanceof Error ? err.message : String(err),
    });
  }
}

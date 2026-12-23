import {
  Menu,
  app,
  dialog,
  type BrowserWindow,
  type MenuItemConstructorOptions,
} from "electron";
import { MARE_IPC, type MenuActionName } from "./ipc.js";

export interface AppMenuOptions {
  getMainWindow: () => BrowserWindow | null;
  onQuitRequested: () => void;
}

function sendMenuAction(
  getMainWindow: () => BrowserWindow | null,
  action: MenuActionName,
): void {
  const win = getMainWindow();
  if (!win || win.isDestroyed()) return;
  win.webContents.send(MARE_IPC.menuAction, action);
}

/**
 * Installs a clean macOS-first native application menu matching Claude 3P Code View
 * shortcuts (New Session, Settings, Toggle Sidebar, Toggle Changes, DevTools, Quit).
 */
export function installAppMenu(options: AppMenuOptions): void {
  const isMac = process.platform === "darwin";
  const { getMainWindow, onQuitRequested } = options;

  const showAbout = () => {
    if (isMac) {
      app.showAboutPanel();
      return;
    }
    const win = getMainWindow();
    const boxOptions: Electron.MessageBoxOptions = {
      type: "info",
      title: "About Mare",
      message: "Mare",
      detail: `Version ${app.getVersion()}\nLocal AI coding workspace for mare 1.0`,
      buttons: ["OK"],
    };
    if (win && !win.isDestroyed()) {
      void dialog.showMessageBox(win, boxOptions);
    } else {
      void dialog.showMessageBox(boxOptions);
    }
  };

  const template: MenuItemConstructorOptions[] = [];

  if (isMac) {
    template.push({
      label: "Mare",
      submenu: [
        { label: "About Mare", click: showAbout },
        { type: "separator" },
        {
          label: "Settings…",
          accelerator: "CommandOrControl+,",
          click: () => sendMenuAction(getMainWindow, "open-settings"),
        },
        { type: "separator" },
        { role: "services" },
        { type: "separator" },
        { label: "Hide Mare", role: "hide" },
        { role: "hideOthers" },
        { role: "unhide" },
        { type: "separator" },
        {
          label: "Quit Mare",
          accelerator: "CommandOrControl+Q",
          click: onQuitRequested,
        },
      ],
    });
  }

  template.push({
    label: "File",
    submenu: [
      {
        label: "New Session",
        accelerator: "CommandOrControl+N",
        click: () => sendMenuAction(getMainWindow, "new-session"),
      },
      { type: "separator" },
      ...(isMac
        ? [{ role: "close" as const }]
        : [
            {
              label: "Settings…",
              accelerator: "CommandOrControl+,",
              click: () => sendMenuAction(getMainWindow, "open-settings"),
            },
            { type: "separator" as const },
            {
              label: "Quit",
              accelerator: "CommandOrControl+Q",
              click: onQuitRequested,
            },
          ]),
    ],
  });

  template.push({
    label: "Edit",
    submenu: [
      { role: "undo" },
      { role: "redo" },
      { type: "separator" },
      { role: "cut" },
      { role: "copy" },
      { role: "paste" },
      ...(isMac
        ? [
            { role: "pasteAndMatchStyle" as const },
            { role: "delete" as const },
            { role: "selectAll" as const },
          ]
        : [
            { role: "delete" as const },
            { type: "separator" as const },
            { role: "selectAll" as const },
          ]),
    ],
  });

  template.push({
    label: "View",
    submenu: [
      {
        label: "Toggle Sidebar",
        accelerator: "CommandOrControl+B",
        click: () => sendMenuAction(getMainWindow, "toggle-sidebar"),
      },
      {
        label: "Toggle Changes",
        accelerator: "CommandOrControl+Shift+D",
        click: () => sendMenuAction(getMainWindow, "toggle-changes"),
      },
      { type: "separator" },
      { role: "reload" },
      { role: "forceReload" },
      {
        label: "Toggle Developer Tools",
        accelerator: isMac ? "Alt+Command+I" : "Ctrl+Shift+I",
        click: () => {
          const win = getMainWindow();
          if (win && !win.isDestroyed()) {
            win.webContents.toggleDevTools();
          }
        },
      },
      { type: "separator" },
      { role: "resetZoom" },
      { role: "zoomIn" },
      { role: "zoomOut" },
      { type: "separator" },
      { role: "togglefullscreen" },
    ],
  });

  template.push({
    label: "Window",
    submenu: [
      { role: "minimize" },
      { role: "zoom" },
      ...(isMac
        ? [
            { type: "separator" as const },
            { role: "front" as const },
          ]
        : [{ role: "close" as const }]),
    ],
  });

  if (!isMac) {
    template.push({
      label: "Help",
      submenu: [{ label: "About Mare", click: showAbout }],
    });
  }

  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

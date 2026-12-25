import type { MenuItemConstructorOptions } from "electron";
import type { DesktopCommandId } from "../shared/ipc.js";

export interface DesktopMenuOptions {
  platform: NodeJS.Platform;
  onCommand: (commandId: DesktopCommandId) => void;
  onRequestQuit: () => void;
}

export function buildDesktopMenuTemplate(
  options: DesktopMenuOptions,
): MenuItemConstructorOptions[] {
  const isMac = options.platform === "darwin";
  const template: MenuItemConstructorOptions[] = [];

  if (isMac) {
    template.push({
      label: "YOAO",
      submenu: [
        { role: "about" },
        { type: "separator" },
        { role: "services" },
        { type: "separator" },
        { role: "hide" },
        { role: "hideOthers" },
        { role: "unhide" },
        { type: "separator" },
        {
          label: "退出 YOAO",
          accelerator: "Command+Q",
          click: () => options.onRequestQuit(),
        },
      ],
    });
  }

  template.push({
    label: "文件",
    submenu: [
      {
        id: "desktop.open_folder",
        label: "授权本机文件夹…",
        click: () => options.onCommand("open_folder"),
      },
      {
        id: "desktop.open_diagnostics",
        label: "查看脱敏诊断…",
        click: () => options.onCommand("open_diagnostics"),
      },
      ...(isMac
        ? []
        : [
            { type: "separator" as const },
            {
              label: "退出",
              accelerator: "Control+Q",
              click: () => options.onRequestQuit(),
            },
          ]),
    ],
  });

  template.push({
    label: "编辑",
    submenu: [
      { role: "undo" },
      { role: "redo" },
      { type: "separator" },
      { role: "cut" },
      { role: "copy" },
      { role: "paste" },
      { role: "selectAll" },
    ],
  });

  template.push({
    label: "窗口",
    submenu: isMac
      ? [{ role: "minimize" }, { role: "zoom" }, { type: "separator" }, { role: "front" }]
      : [{ role: "minimize" }, { role: "close" }],
  });

  return template;
}

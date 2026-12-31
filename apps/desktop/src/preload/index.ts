import { contextBridge, ipcRenderer } from "electron";
import {
  IPC_CHANNELS,
  type DesktopAssetCapabilityInfo,
  type DesktopAssetRevocationPayload,
  type DesktopAssetTelemetrySnapshot,
  type DesktopCommandId,
  type DesktopDiagnosticsSnapshot,
  type DesktopFocusStateEvent,
  type DesktopGraphicsProfile,
  type DesktopManagedRemoteTask,
  type DesktopNotificationRequest,
  type DesktopReleaseInfo,
  type DesktopRemoteComputeSnapshot,
  type DesktopRemoteContinuityNotice,
  type DesktopRemoteTaskSource,
  type DesktopUninstallPlan,
  type DesktopUpdateCheckResult,
  type FolderGrantActionResult,
  type OpaqueFolderGrant,
  type StartupState,
  type YoaoDesktopBridge,
} from "../shared/ipc.js";

const unsavedGuards = new Set<() => Promise<boolean> | boolean>();

ipcRenderer.on(IPC_CHANNELS.eventCheckUnsaved, async (_event, payload: { requestId?: string }) => {
  const requestId = typeof payload?.requestId === "string" ? payload.requestId : "";
  let dirty = false;
  for (const guard of unsavedGuards) {
    try {
      if (await guard()) {
        dirty = true;
        break;
      }
    } catch {
      dirty = true;
      break;
    }
  }
  ipcRenderer.send(IPC_CHANNELS.checkUnsavedResponse, { requestId, dirty });
});

const localSessionBootstrap = {
  consumeBootstrapToken: (): Promise<string | null> =>
    ipcRenderer.invoke(IPC_CHANNELS.consumeBootstrapToken),
};

let remoteTaskSource: DesktopRemoteTaskSource | undefined;

const desktopBridge: YoaoDesktopBridge = {
  platform: process.platform,
  getStartupState: (): Promise<StartupState> => ipcRenderer.invoke(IPC_CHANNELS.getStartupState),
  retryStartup: (): Promise<StartupState> => ipcRenderer.invoke(IPC_CHANNELS.retryStartup),
  openRedactedDiagnostics: (): Promise<DesktopDiagnosticsSnapshot> =>
    ipcRenderer.invoke(IPC_CHANNELS.openDiagnostics),
  pickAndGrantFolder: (options?: {
    handle?: string;
    label?: string;
  }): Promise<FolderGrantActionResult> =>
    ipcRenderer.invoke(IPC_CHANNELS.pickAndGrantFolder, options ?? {}),
  relocateFolder: (rootHandle: string): Promise<FolderGrantActionResult> =>
    ipcRenderer.invoke(IPC_CHANNELS.relocateFolder, { rootHandle }),
  revokeFolder: (rootHandle: string): Promise<FolderGrantActionResult> =>
    ipcRenderer.invoke(IPC_CHANNELS.revokeFolder, { rootHandle }),
  listFolderGrants: (): Promise<OpaqueFolderGrant[]> =>
    ipcRenderer.invoke(IPC_CHANNELS.listFolderGrants),
  getAssetCapability: (): Promise<DesktopAssetCapabilityInfo | null> =>
    ipcRenderer.invoke(IPC_CHANNELS.getAssetCapability),
  getAssetTelemetry: (): Promise<DesktopAssetTelemetrySnapshot> =>
    ipcRenderer.invoke(IPC_CHANNELS.getAssetTelemetry),
  getGraphicsProfile: (): Promise<DesktopGraphicsProfile> =>
    ipcRenderer.invoke(IPC_CHANNELS.getGraphicsProfile),
  resetGraphicsProfile: (): Promise<DesktopGraphicsProfile> =>
    ipcRenderer.invoke(IPC_CHANNELS.resetGraphicsProfile),
  registerRemoteTaskSource: (read) => {
    remoteTaskSource = read;
  },
  getRemoteComputeSnapshot: async (scope = "all"): Promise<DesktopRemoteComputeSnapshot> => {
    const observed = await remoteTaskSource?.(scope);
    const snapshot = await ipcRenderer.invoke(
      IPC_CHANNELS.getRemoteComputeSnapshot,
      observed?.tasks,
    );
    return { ...snapshot, unavailable: observed?.unavailable ?? [] };
  },
  evaluateRemoteContinuity: async (
    trigger: "suspend" | "network_switch" | "quit",
    tasks?: DesktopManagedRemoteTask[],
  ): Promise<DesktopRemoteContinuityNotice[]> =>
    ipcRenderer.invoke(IPC_CHANNELS.evaluateRemoteContinuity, {
      trigger,
      tasks: tasks ?? (await remoteTaskSource?.("all"))?.tasks,
    }),
  getReleaseInfo: (): Promise<DesktopReleaseInfo> =>
    ipcRenderer.invoke(IPC_CHANNELS.getReleaseInfo),
  checkForUpdates: (feedUrl: string): Promise<DesktopUpdateCheckResult> =>
    ipcRenderer.invoke(IPC_CHANNELS.checkForUpdates, { feedUrl }),
  prepareUninstall: (): Promise<DesktopUninstallPlan> =>
    ipcRenderer.invoke(IPC_CHANNELS.prepareUninstall),
  showNotification: (payload: DesktopNotificationRequest): Promise<boolean> =>
    ipcRenderer.invoke(IPC_CHANNELS.showNotification, payload),
  onStartupProgress: (listener: (state: StartupState) => void): (() => void) => {
    const handler = (_event: Electron.IpcRendererEvent, state: StartupState) => {
      listener(state);
    };
    ipcRenderer.on(IPC_CHANNELS.eventStartupProgress, handler);
    return () => ipcRenderer.removeListener(IPC_CHANNELS.eventStartupProgress, handler);
  },
  onCommand: (listener: (commandId: DesktopCommandId) => void): (() => void) => {
    const handler = (_event: Electron.IpcRendererEvent, commandId: DesktopCommandId) => {
      listener(commandId);
    };
    ipcRenderer.on(IPC_CHANNELS.eventCommand, handler);
    return () => ipcRenderer.removeListener(IPC_CHANNELS.eventCommand, handler);
  },
  onFocusState: (listener: (event: DesktopFocusStateEvent) => void): (() => void) => {
    const handler = (_event: Electron.IpcRendererEvent, event: DesktopFocusStateEvent) => {
      listener(event);
    };
    ipcRenderer.on(IPC_CHANNELS.eventFocusState, handler);
    return () => ipcRenderer.removeListener(IPC_CHANNELS.eventFocusState, handler);
  },
  onNavigate: (listener: (route: string) => void): (() => void) => {
    const handler = (_event: Electron.IpcRendererEvent, route: string) => {
      listener(route);
    };
    ipcRenderer.on(IPC_CHANNELS.eventNavigate, handler);
    return () => ipcRenderer.removeListener(IPC_CHANNELS.eventNavigate, handler);
  },
  onAssetRevoked: (listener: (event: DesktopAssetRevocationPayload) => void): (() => void) => {
    const handler = (_event: Electron.IpcRendererEvent, event: DesktopAssetRevocationPayload) => {
      listener(event);
    };
    ipcRenderer.on(IPC_CHANNELS.eventAssetRevoked, handler);
    return () => ipcRenderer.removeListener(IPC_CHANNELS.eventAssetRevoked, handler);
  },
  registerUnsavedGuard: (checkDirty: () => Promise<boolean> | boolean): (() => void) => {
    unsavedGuards.add(checkDirty);
    return () => {
      unsavedGuards.delete(checkDirty);
    };
  },
};

if (window === window.top) {
  contextBridge.exposeInMainWorld("__YOAO_LOCAL_SESSION_BOOTSTRAP__", localSessionBootstrap);
  contextBridge.exposeInMainWorld("__YOAO_DESKTOP__", desktopBridge);
}

if (location.protocol === "data:" && location.hash === "#rustfs-setup") {
  window.addEventListener("DOMContentLoaded", () => {
    for (const action of ["download", "select", "cancel"]) {
      document.getElementById(action)!.onclick = () =>
        ipcRenderer.send(IPC_CHANNELS.rustfsSetup, action);
    }
    ipcRenderer.on(IPC_CHANNELS.rustfsProgress, (_event, { message, percent, error }) => {
      document.getElementById("choices")!.hidden = Boolean(message);
      document.getElementById("working")!.hidden = !message;
      document.getElementById("status")!.textContent = message;
      document.getElementById("error")!.textContent = error ?? "";
      const bar = document.querySelector("progress")!;
      if (percent === undefined) bar.removeAttribute("value");
      else bar.value = percent;
    });
  });
}

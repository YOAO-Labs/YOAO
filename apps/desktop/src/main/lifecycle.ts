import type { DesktopCommandId, DesktopFocusStateEvent } from "../shared/ipc.js";
import type { ShutdownResult } from "./hostBridge.js";
import { isSafeInAppRoute } from "./security.js";

const ALLOWED_COMMANDS = new Set<DesktopCommandId>(["open_folder", "open_diagnostics"]);

export interface DesktopWindowAdapter {
  isDestroyed: () => boolean;
  isMinimized: () => boolean;
  isVisible: () => boolean;
  restore: () => void;
  show: () => void;
  hide: () => void;
  focus: () => void;
  sendFocusState: (event: DesktopFocusStateEvent) => void;
  sendCommand: (commandId: DesktopCommandId) => void;
  sendNavigate: (route: string) => void;
}

export interface DesktopLifecycleOptions {
  minimizeToTray: boolean;
  window: DesktopWindowAdapter;
  checkUnsavedWork: () => Promise<boolean>;
  confirmDiscardUnsaved: () => Promise<boolean>;
  shutdownHost: () => Promise<ShutdownResult>;
  onShutdownWarning?: (warning: string) => void;
  exitApp: () => void;
}

export type CloseActionResult =
  | { action: "hide_to_tray" }
  | { action: "cancelled_unsaved" }
  | { action: "quit"; shutdown: ShutdownResult }
  | { action: "already_quitting" };

export class DesktopLifecycleController {
  private readonly options: DesktopLifecycleOptions;
  private focused = false;
  private visible = true;
  private inNativeDialog = false;
  private suspended = false;
  private rendererReady = false;
  private quitting = false;
  private quitPromise: Promise<CloseActionResult> | null = null;

  constructor(options: DesktopLifecycleOptions) {
    this.options = options;
  }

  getFocusState(reason: DesktopFocusStateEvent["reason"]): DesktopFocusStateEvent {
    return {
      focused: this.focused && !this.suspended,
      visible: this.visible && !this.suspended,
      inNativeDialog: this.inNativeDialog,
      reason,
    };
  }

  isQuitting(): boolean {
    return this.quitting;
  }

  setRendererReady(ready: boolean): void {
    this.rendererReady = ready;
  }

  canDispatchCommand(): boolean {
    return (
      this.focused &&
      this.visible &&
      this.rendererReady &&
      !this.inNativeDialog &&
      !this.suspended &&
      !this.quitting &&
      !this.options.window.isDestroyed()
    );
  }

  dispatchCommand(commandId: DesktopCommandId): boolean {
    if (!ALLOWED_COMMANDS.has(commandId)) {
      return false;
    }
    if (!this.canDispatchCommand()) {
      return false;
    }
    this.options.window.sendCommand(commandId);
    return true;
  }

  private emitFocusState(reason: DesktopFocusStateEvent["reason"]): void {
    if (!this.options.window.isDestroyed()) {
      this.options.window.sendFocusState(this.getFocusState(reason));
    }
  }

  handleFocus(): void {
    this.focused = true;
    this.visible = true;
    this.emitFocusState("focus");
  }

  handleBlur(): void {
    this.focused = false;
    this.emitFocusState("blur");
  }

  handleShow(): void {
    this.visible = true;
    this.emitFocusState("show");
  }

  handleHide(): void {
    this.visible = false;
    this.focused = false;
    this.emitFocusState("hide");
  }

  setNativeDialogOpen(open: boolean): void {
    this.inNativeDialog = open;
    this.emitFocusState(open ? "dialog_open" : "dialog_close");
  }

  handleSuspend(): void {
    this.suspended = true;
    this.focused = false;
    this.emitFocusState("suspend");
  }

  handleResume(): void {
    this.suspended = false;
    this.emitFocusState("resume");
  }

  focusExistingWindow(): void {
    const win = this.options.window;
    if (win.isDestroyed()) {
      return;
    }
    if (win.isMinimized()) {
      win.restore();
    }
    if (!win.isVisible()) {
      win.show();
    }
    win.focus();
    this.visible = true;
    this.focused = true;
    this.emitFocusState("focus");
  }

  handleSecondInstance(): void {
    this.focusExistingWindow();
  }

  handleNotificationClick(route?: unknown): boolean {
    this.focusExistingWindow();
    if (!isSafeInAppRoute(route)) {
      return false;
    }
    if (this.options.window.isDestroyed()) {
      return false;
    }
    this.options.window.sendNavigate(route);
    return true;
  }

  async handleWindowCloseRequest(): Promise<CloseActionResult> {
    if (this.quitting) {
      return { action: "already_quitting" };
    }
    if (this.options.minimizeToTray) {
      if (!this.options.window.isDestroyed()) {
        this.options.window.hide();
      }
      this.handleHide();
      return { action: "hide_to_tray" };
    }
    return this.requestQuit();
  }

  async requestQuit(): Promise<CloseActionResult> {
    if (this.quitPromise) {
      return this.quitPromise;
    }
    if (this.quitting) {
      return { action: "already_quitting" };
    }
    this.quitPromise = this.performQuit();
    try {
      return await this.quitPromise;
    } finally {
      this.quitPromise = null;
    }
  }

  private async performQuit(): Promise<CloseActionResult> {
    let dirty = false;
    try {
      dirty = await this.options.checkUnsavedWork();
    } catch {
      dirty = false;
    }

    if (dirty) {
      this.setNativeDialogOpen(true);
      let confirmed = false;
      try {
        confirmed = await this.options.confirmDiscardUnsaved();
      } finally {
        this.setNativeDialogOpen(false);
      }
      if (!confirmed) {
        return { action: "cancelled_unsaved" };
      }
    }

    this.quitting = true;
    const shutdown = await this.options.shutdownHost();
    if (!shutdown.clean && shutdown.warning) {
      this.options.onShutdownWarning?.(shutdown.warning);
    }
    this.options.exitApp();
    return { action: "quit", shutdown };
  }
}

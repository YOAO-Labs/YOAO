export const IPC_CHANNELS = {
  consumeBootstrapToken: "yoao:session:consume-bootstrap",
  getStartupState: "yoao:startup:get-state",
  retryStartup: "yoao:startup:retry",
  openDiagnostics: "yoao:startup:open-diagnostics",
  pickAndGrantFolder: "yoao:grants:pick-and-grant",
  relocateFolder: "yoao:grants:relocate",
  revokeFolder: "yoao:grants:revoke",
  listFolderGrants: "yoao:grants:list",
  showNotification: "yoao:notifications:show",
  checkUnsavedResponse: "yoao:lifecycle:unsaved-response",
  eventStartupProgress: "yoao:event:startup-progress",
  eventCommand: "yoao:event:command",
  eventFocusState: "yoao:event:focus-state",
  eventNavigate: "yoao:event:navigate",
  eventCheckUnsaved: "yoao:event:check-unsaved",
} as const;

export type StartupPhase =
  | "idle"
  | "checking"
  | "starting_infra"
  | "initializing"
  | "starting_app"
  | "handshake"
  | "ready"
  | "failed"
  | "stopping";

export interface StartupState {
  phase: StartupPhase;
  detail: string;
  failedComponent: string | null;
  errorMessage: string | null;
  canRetry: boolean;
  appOrigin: string | null;
}

export interface OpaqueFolderGrant {
  rootHandle: string;
  grantRevision: number;
  status: string;
  label: string | null;
}

export interface FolderGrantActionResult {
  ok: boolean;
  cancelled: boolean;
  grant: OpaqueFolderGrant | null;
  error?: string;
}

export type DesktopCommandId = "open_folder" | "open_diagnostics";

export interface DesktopNotificationRequest {
  title: string;
  body: string;
  route?: string;
}

export interface DesktopDiagnosticsSnapshot {
  generatedAt: string;
  startupState: StartupState;
  hostStatus: string;
  recentLogs: string;
}

export interface DesktopFocusStateEvent {
  focused: boolean;
  visible: boolean;
  inNativeDialog: boolean;
  reason:
    | "focus"
    | "blur"
    | "hide"
    | "show"
    | "dialog_open"
    | "dialog_close"
    | "suspend"
    | "resume";
}

export interface YoaoDesktopBridge {
  readonly platform: string;
  getStartupState: () => Promise<StartupState>;
  retryStartup: () => Promise<StartupState>;
  openRedactedDiagnostics: () => Promise<DesktopDiagnosticsSnapshot>;
  pickAndGrantFolder: (options?: {
    handle?: string;
    label?: string;
  }) => Promise<FolderGrantActionResult>;
  relocateFolder: (rootHandle: string) => Promise<FolderGrantActionResult>;
  revokeFolder: (rootHandle: string) => Promise<FolderGrantActionResult>;
  listFolderGrants: () => Promise<OpaqueFolderGrant[]>;
  showNotification: (payload: DesktopNotificationRequest) => Promise<boolean>;
  onStartupProgress: (listener: (state: StartupState) => void) => () => void;
  onCommand: (listener: (commandId: DesktopCommandId) => void) => () => void;
  onFocusState: (listener: (event: DesktopFocusStateEvent) => void) => () => void;
  onNavigate: (listener: (route: string) => void) => () => void;
  registerUnsavedGuard: (checkDirty: () => Promise<boolean> | boolean) => () => void;
}

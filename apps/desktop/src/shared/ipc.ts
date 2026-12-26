export const IPC_CHANNELS = {
  consumeBootstrapToken: "yoao:session:consume-bootstrap",
  getStartupState: "yoao:startup:get-state",
  retryStartup: "yoao:startup:retry",
  openDiagnostics: "yoao:startup:open-diagnostics",
  pickAndGrantFolder: "yoao:grants:pick-and-grant",
  relocateFolder: "yoao:grants:relocate",
  revokeFolder: "yoao:grants:revoke",
  listFolderGrants: "yoao:grants:list",
  getAssetCapability: "yoao:asset:get-capability",
  getAssetTelemetry: "yoao:asset:get-telemetry",
  getGraphicsProfile: "yoao:graphics:get-profile",
  resetGraphicsProfile: "yoao:graphics:reset-profile",
  showNotification: "yoao:notifications:show",
  checkUnsavedResponse: "yoao:lifecycle:unsaved-response",
  eventStartupProgress: "yoao:event:startup-progress",
  eventCommand: "yoao:event:command",
  eventFocusState: "yoao:event:focus-state",
  eventNavigate: "yoao:event:navigate",
  eventCheckUnsaved: "yoao:event:check-unsaved",
  eventAssetRevoked: "yoao:event:asset-revoked",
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

export interface DesktopAssetCapabilityInfo {
  readonly protocol: "yoao-asset:";
  readonly host: string;
  readonly allowedOrigin: string;
  readonly rootHandleRevision: number;
  readonly capabilityToken: string;
  readonly sessionId: string;
  readonly authorizationGeneration: number;
}

export interface DesktopAssetRevocationPayload {
  readonly reason: string;
  readonly rootHandle: string | null;
  readonly nextRootHandleRevision: number;
  readonly authorizationGeneration: number;
  readonly sessionId: string;
  readonly clearCaches: boolean;
}

export interface DesktopAssetTelemetrySnapshot {
  readonly directBytesDelivered: number;
  readonly apiMediaProxyBytes: number;
  readonly requestsServed: number;
  readonly requestsRejected: number;
  readonly streamsAbortedOnRevocation: number;
}

export type DesktopGraphicsMode = "hardware" | "conservative";

export interface DesktopGraphicsProfile {
  readonly mode: DesktopGraphicsMode;
  readonly consecutiveCrashes: number;
  readonly lastCrashAt: string | null;
  readonly lastCrashReason: string | null;
  readonly platform: string;
  readonly hardwareBackend: string;
  readonly switches: string[];
  readonly updatedAt: string;
  readonly gpuFeatureStatus?: Record<string, string>;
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
  getAssetCapability: () => Promise<DesktopAssetCapabilityInfo | null>;
  getAssetTelemetry: () => Promise<DesktopAssetTelemetrySnapshot>;
  getGraphicsProfile: () => Promise<DesktopGraphicsProfile>;
  resetGraphicsProfile: () => Promise<DesktopGraphicsProfile>;
  showNotification: (payload: DesktopNotificationRequest) => Promise<boolean>;
  onStartupProgress: (listener: (state: StartupState) => void) => () => void;
  onCommand: (listener: (commandId: DesktopCommandId) => void) => () => void;
  onFocusState: (listener: (event: DesktopFocusStateEvent) => void) => () => void;
  onNavigate: (listener: (route: string) => void) => () => void;
  onAssetRevoked: (listener: (event: DesktopAssetRevocationPayload) => void) => () => void;
  registerUnsavedGuard: (checkDirty: () => Promise<boolean> | boolean) => () => void;
}

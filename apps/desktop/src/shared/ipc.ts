export const IPC_CHANNELS = {
  rustfsSetup: "yoao:rustfs:setup",
  rustfsProgress: "yoao:rustfs:progress",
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
  getRemoteComputeSnapshot: "yoao:remote:get-snapshot",
  evaluateRemoteContinuity: "yoao:remote:evaluate-continuity",
  getReleaseInfo: "yoao:release:get-info",
  checkForUpdates: "yoao:updater:check",
  prepareUninstall: "yoao:uninstall:prepare",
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

export type DesktopRemoteTransportMode =
  | "bidirectional_lan"
  | "outbound_ssh_only"
  | "return_blocked";

export type DesktopRemoteWakeAction =
  | "attach_running"
  | "resume_artifact_upload"
  | "already_completed"
  | "reauth_required"
  | "guide_recovery"
  | "ignored_stale_response"
  | "ignored_cancelled"
  | "cancelled";

export interface DesktopRemoteNodeSnapshot {
  readonly nodeId: string;
  readonly label: string;
  readonly host: string;
  readonly port: number;
  readonly pinnedFingerprint: string;
  readonly observedFingerprint: string | null;
  readonly pairingState: "paired" | "fingerprint_changed" | "unpaired" | "unpaired_pending_cleanup";
  readonly managementSshConnected: boolean;
  readonly dataGrantActive: boolean;
  readonly pendingRemoteCleanup: boolean;
  readonly localManagementExposed: false;
}

export interface DesktopRemoteTaskSnapshot {
  readonly taskId: string;
  readonly attemptId: string;
  readonly attemptGeneration: number;
  readonly nodeId: string;
  readonly kind: "inference" | "training";
  readonly transportMode: DesktopRemoteTransportMode;
  readonly status:
    | "running"
    | "suspended_continuing"
    | "suspended_paused"
    | "completed"
    | "cancelled";
  readonly leaseExpiresAtMs: number;
  readonly totalBytes: number;
  readonly transferredBytes: number;
  readonly datasetCacheHit: boolean;
  readonly hasRemoteCheckpoint: boolean;
  readonly hasPendingArtifacts: boolean;
  readonly lastRecoveryAction: DesktopRemoteWakeAction | null;
  readonly detail: string;
}

export type DesktopManagedRemoteTask = {
  readonly taskId: string;
  readonly nodeId: string;
  readonly nodeLabel: string;
  readonly inputMode: "direct_url" | "ssh_data_channel" | "blocked";
} & (
  | { readonly kind: "inference"; readonly status: "running" }
  | { readonly kind: "training"; readonly status: "slot_occupied" | "heartbeat_missing" }
);

export type DesktopRemoteScope = DesktopManagedRemoteTask["kind"] | "all";
export type DesktopRemoteTaskSource = (scope: DesktopRemoteScope) => Promise<{
  tasks: DesktopManagedRemoteTask[];
  unavailable: DesktopManagedRemoteTask["kind"][];
}>;

export interface DesktopRemoteContinuityNotice {
  readonly taskId: string;
  readonly nodeId: string;
  readonly trigger: "suspend" | "network_switch" | "quit";
  readonly kind: DesktopManagedRemoteTask["kind"];
  readonly canContinueOffline: boolean | null;
  readonly preservesRemoteLogsAndCheckpoints: boolean | null;
  readonly stopsUserManagedRemoteServices: false;
  readonly blocksLocalAnnotation: false;
  readonly summary: string;
}

export interface DesktopRemoteWakeOutcome {
  readonly taskId: string;
  readonly action: DesktopRemoteWakeAction;
  readonly autoRestartedTraining: false;
  readonly blocksLocalAnnotation: false;
  readonly task: DesktopRemoteTaskSnapshot;
}

export interface DesktopRemoteComputeSnapshot {
  readonly nodes: DesktopRemoteNodeSnapshot[];
  readonly tasks: (DesktopRemoteTaskSnapshot | DesktopManagedRemoteTask)[];
  readonly unavailable: DesktopManagedRemoteTask["kind"][];
  readonly localAnnotationBlocked: false;
}

export interface DesktopReleaseInfo {
  readonly name: string;
  readonly version: string;
  readonly platform: string;
  readonly arch: string;
  readonly signing: string;
  readonly notarization: string;
  readonly releaseEligible: boolean;
  readonly bundledComponents: string[];
  readonly runtimeIncluded: boolean;
  readonly complianceBlockers: string[];
  readonly licenses: Record<string, string>;
  readonly supportedMaxSchema: number;
  readonly persistedDataSchemaVersion: number | null;
}

export interface DesktopUpdateCheckResult {
  readonly ok: boolean;
  readonly updateAvailable: boolean;
  readonly currentVersion: string;
  readonly latestVersion: string | null;
  readonly downloadUrl: string | null;
  readonly sha256: string | null;
  readonly targetSchemaVersion: number | null;
  readonly error: string | null;
}

export interface DesktopUninstallPlan {
  readonly appDir: string;
  readonly userDataDir: string;
  readonly preservesUserDataByDefault: true;
  readonly authorizedOriginalsPreserved: true;
  readonly authorizedRootCount: number;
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
  registerRemoteTaskSource: (read: DesktopRemoteTaskSource) => void;
  getRemoteComputeSnapshot: (scope?: DesktopRemoteScope) => Promise<DesktopRemoteComputeSnapshot>;
  evaluateRemoteContinuity: (
    trigger: "suspend" | "network_switch" | "quit",
    tasks?: DesktopManagedRemoteTask[],
  ) => Promise<DesktopRemoteContinuityNotice[]>;
  getReleaseInfo: () => Promise<DesktopReleaseInfo>;
  checkForUpdates: (feedUrl: string) => Promise<DesktopUpdateCheckResult>;
  prepareUninstall: () => Promise<DesktopUninstallPlan>;
  showNotification: (payload: DesktopNotificationRequest) => Promise<boolean>;
  onStartupProgress: (listener: (state: StartupState) => void) => () => void;
  onCommand: (listener: (commandId: DesktopCommandId) => void) => () => void;
  onFocusState: (listener: (event: DesktopFocusStateEvent) => void) => () => void;
  onNavigate: (listener: (route: string) => void) => () => void;
  onAssetRevoked: (listener: (event: DesktopAssetRevocationPayload) => void) => () => void;
  registerUnsavedGuard: (checkDirty: () => Promise<boolean> | boolean) => () => void;
}

import { readDesktopRemoteTasks } from "./desktopRemoteTasks";

export type DesktopCommandId = "open_folder" | "open_diagnostics";

export interface OpaqueFolderGrant {
  readonly rootHandle: string;
  readonly grantRevision: number;
  readonly status: string;
  readonly label: string | null;
}

export interface FolderGrantActionResult {
  readonly ok: boolean;
  readonly cancelled: boolean;
  readonly grant: OpaqueFolderGrant | null;
  readonly error?: string;
}

export interface DesktopFocusStateEvent {
  readonly focused: boolean;
  readonly visible: boolean;
  readonly inNativeDialog: boolean;
  readonly reason:
    | "focus"
    | "blur"
    | "hide"
    | "show"
    | "dialog_open"
    | "dialog_close"
    | "suspend"
    | "resume";
}

export interface DesktopStartupState {
  readonly phase: string;
  readonly detail: string;
  readonly failedComponent: string | null;
  readonly errorMessage: string | null;
  readonly canRetry: boolean;
  readonly appOrigin: string | null;
}

export interface DesktopDiagnosticsSnapshot {
  readonly generatedAt: string;
  readonly startupState: DesktopStartupState;
  readonly hostStatus: string;
  readonly recentLogs: string;
}

export interface DesktopAssetTelemetrySnapshot {
  readonly directBytesDelivered: number;
  readonly apiMediaProxyBytes: number;
  readonly requestsServed: number;
  readonly requestsRejected: number;
  readonly streamsAbortedOnRevocation: number;
}

export interface DesktopGraphicsProfile {
  readonly mode: "hardware" | "conservative";
  readonly consecutiveCrashes: number;
  readonly lastCrashAt: string | null;
  readonly lastCrashReason: string | null;
  readonly platform: string;
  readonly hardwareBackend: string;
  readonly switches: string[];
  readonly updatedAt: string;
  readonly gpuFeatureStatus?: Record<string, string>;
}

export interface DesktopRemoteNodeSnapshot {
  readonly nodeId: string;
  readonly label: string;
  readonly host: string;
  readonly port: number;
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
  readonly transportMode: "bidirectional_lan" | "outbound_ssh_only" | "return_blocked";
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
  readonly lastRecoveryAction: string | null;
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

export interface DesktopRemoteComputeSnapshot {
  readonly nodes: DesktopRemoteNodeSnapshot[];
  readonly tasks: (DesktopRemoteTaskSnapshot | DesktopManagedRemoteTask)[];
  readonly unavailable?: DesktopManagedRemoteTask["kind"][];
  readonly localAnnotationBlocked: false;
}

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
  readonly platform?: string;
  readonly getStartupState?: () => Promise<DesktopStartupState>;
  readonly retryStartup?: () => Promise<DesktopStartupState>;
  readonly openRedactedDiagnostics?: () => Promise<DesktopDiagnosticsSnapshot>;
  readonly pickAndGrantFolder?: (options?: {
    handle?: string;
    label?: string;
  }) => Promise<FolderGrantActionResult>;
  readonly relocateFolder?: (rootHandle: string) => Promise<FolderGrantActionResult>;
  readonly revokeFolder?: (rootHandle: string) => Promise<FolderGrantActionResult>;
  readonly listFolderGrants?: () => Promise<OpaqueFolderGrant[]>;
  readonly getAssetTelemetry?: () => Promise<DesktopAssetTelemetrySnapshot>;
  readonly getGraphicsProfile?: () => Promise<DesktopGraphicsProfile>;
  readonly resetGraphicsProfile?: () => Promise<DesktopGraphicsProfile>;
  readonly registerRemoteTaskSource?: (read: DesktopRemoteTaskSource) => void;
  readonly getRemoteComputeSnapshot?: (
    scope?: DesktopRemoteScope,
  ) => Promise<DesktopRemoteComputeSnapshot>;
  readonly evaluateRemoteContinuity?: (
    trigger: "suspend" | "network_switch" | "quit",
    tasks?: DesktopManagedRemoteTask[],
  ) => Promise<DesktopRemoteContinuityNotice[]>;
  readonly getReleaseInfo?: () => Promise<DesktopReleaseInfo>;
  readonly checkForUpdates?: (feedUrl: string) => Promise<DesktopUpdateCheckResult>;
  readonly prepareUninstall?: () => Promise<DesktopUninstallPlan>;
  readonly onCommand?: (listener: (commandId: DesktopCommandId) => void) => () => void;
  readonly onFocusState?: (listener: (event: DesktopFocusStateEvent) => void) => () => void;
  readonly onNavigate?: (listener: (route: string) => void) => () => void;
  readonly registerUnsavedGuard?: (checkDirty: () => Promise<boolean> | boolean) => () => void;
}

export function getDesktopBridge(): YoaoDesktopBridge | null {
  if (typeof globalThis === "undefined") return null;
  const candidate = (globalThis as { __YOAO_DESKTOP__?: unknown }).__YOAO_DESKTOP__;
  if (!candidate || typeof candidate !== "object") return null;
  return candidate as YoaoDesktopBridge;
}

getDesktopBridge()?.registerRemoteTaskSource?.(readDesktopRemoteTasks);

export function shouldResetOnDesktopFocusEvent(event: DesktopFocusStateEvent): boolean {
  return (
    !event.focused ||
    !event.visible ||
    event.inNativeDialog ||
    event.reason === "blur" ||
    event.reason === "hide" ||
    event.reason === "dialog_open" ||
    event.reason === "suspend"
  );
}

const unsavedGuards = new Set<() => Promise<boolean> | boolean>();

export function registerDesktopUnsavedGuard(
  checkDirty: () => Promise<boolean> | boolean,
): () => void {
  unsavedGuards.add(checkDirty);
  const bridge = getDesktopBridge();
  const unregisterBridge =
    typeof bridge?.registerUnsavedGuard === "function"
      ? bridge.registerUnsavedGuard(checkDirty)
      : () => {};
  return () => {
    unsavedGuards.delete(checkDirty);
    unregisterBridge();
  };
}

export async function hasRegisteredUnsavedWork(): Promise<boolean> {
  for (const guard of unsavedGuards) {
    try {
      if (await guard()) return true;
    } catch {
      return true;
    }
  }
  return false;
}

export function sanitizeDesktopNavigateRoute(route: string): string | null {
  const trimmed = route.trim();
  if (!trimmed.startsWith("/") || trimmed.startsWith("//") || trimmed.includes("\\")) {
    return null;
  }
  if (/[\r\n\0]/.test(trimmed)) return null;
  return trimmed;
}

const DESKTOP_DIAGNOSTICS_EVENT = "yoao:desktop-open-diagnostics";

export function requestOpenDesktopDiagnostics(): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent(DESKTOP_DIAGNOSTICS_EVENT));
}

export function subscribeOpenDesktopDiagnostics(listener: () => void): () => void {
  if (typeof window === "undefined") return () => {};
  const handler = () => listener();
  window.addEventListener(DESKTOP_DIAGNOSTICS_EVENT, handler);
  return () => window.removeEventListener(DESKTOP_DIAGNOSTICS_EVENT, handler);
}

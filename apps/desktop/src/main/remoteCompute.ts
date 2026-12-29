import type {
  DesktopManagedRemoteTask,
  DesktopRemoteContinuityNotice,
  DesktopRemoteNodeSnapshot,
  DesktopRemoteTaskSnapshot,
  DesktopRemoteTransportMode,
  DesktopRemoteWakeAction,
  DesktopRemoteWakeOutcome,
} from "../shared/ipc.js";

const FINGERPRINT_RE = /^SHA256:[A-Za-z0-9+/=]{32,64}$/;

export function parseManagedRemoteTasks(input: unknown): DesktopManagedRemoteTask[] {
  if (input === undefined) return [];
  if (!Array.isArray(input)) throw new TypeError("Invalid managed task list");
  return input.map<DesktopManagedRemoteTask>((value: Record<string, unknown>) => {
    const { taskId, nodeId, nodeLabel, kind, inputMode, status } = value;
    if (
      typeof taskId !== "string" ||
      !taskId ||
      typeof nodeId !== "string" ||
      !nodeId ||
      typeof nodeLabel !== "string" ||
      (inputMode !== "direct_url" && inputMode !== "ssh_data_channel" && inputMode !== "blocked")
    ) {
      throw new TypeError("Invalid managed task observation");
    }
    if (kind === "inference" && status === "running") {
      return { taskId, nodeId, nodeLabel, kind, inputMode, status };
    }
    if (kind === "training" && (status === "slot_occupied" || status === "heartbeat_missing")) {
      return { taskId, nodeId, nodeLabel, kind, inputMode, status };
    }
    throw new TypeError("Invalid managed task status");
  });
}

const managedImpact = {
  direct_url: "存储直连不代表任务可独立续跑，尚未核实执行租约。",
  ssh_data_channel: "SSH 数据通道可能中断，影响数据读取或结果回传。",
  blocked: "当前数据回程受阻，任务可能无法读取数据或回传结果。",
};

function managedNotice(
  task: DesktopManagedRemoteTask,
  trigger: DesktopRemoteContinuityNotice["trigger"],
): DesktopRemoteContinuityNotice {
  const event = trigger === "quit" ? "退出应用" : trigger === "suspend" ? "系统休眠" : "切换网络";
  const check = task.kind === "training" ? "训练尝试和检查点" : "推理任务和结果";
  return {
    taskId: task.taskId,
    nodeId: task.nodeId,
    kind: task.kind,
    trigger,
    canContinueOffline: null,
    preservesRemoteLogsAndCheckpoints: null,
    stopsUserManagedRemoteServices: false,
    blocksLocalAnnotation: false,
    summary: `${event}后，${managedImpact[task.inputMode]}恢复连接后请核对${check}。`,
  };
}

export interface RemoteAttemptObservation {
  readonly taskId: string;
  readonly attemptId: string;
  readonly attemptGeneration: number;
  readonly remoteState:
    | "running"
    | "completed_pending_artifacts"
    | "completed"
    | "failed"
    | "expired"
    | "unreachable";
  readonly leaseExpiresAtMs: number | null;
  readonly hasCheckpoint: boolean;
  readonly pendingArtifactBytes: number;
  readonly credentialExpired?: boolean;
}

export class RemoteComputeCoordinator {
  private readonly nodes = new Map<string, DesktopRemoteNodeSnapshot>();
  private readonly tasks = new Map<string, DesktopRemoteTaskSnapshot>();
  private readonly activeReconcilePromises = new Map<string, Promise<DesktopRemoteWakeOutcome>>();
  private readonly now: () => number;
  private readonly onStateChange?: () => void;

  constructor(options?: { now?: () => number; onStateChange?: () => void }) {
    this.now = options?.now ?? (() => Date.now());
    this.onStateChange = options?.onStateChange;
  }

  private emitChange(): void {
    this.onStateChange?.();
  }

  pairNode(input: {
    nodeId: string;
    label: string;
    host: string;
    port: number;
    fingerprint: string;
  }): DesktopRemoteNodeSnapshot {
    if (!FINGERPRINT_RE.test(input.fingerprint)) {
      throw new Error("Invalid SSH host fingerprint format");
    }
    const node: DesktopRemoteNodeSnapshot = {
      nodeId: input.nodeId,
      label: input.label,
      host: input.host,
      port: input.port,
      pinnedFingerprint: input.fingerprint,
      observedFingerprint: input.fingerprint,
      pairingState: "paired",
      managementSshConnected: true,
      dataGrantActive: true,
      pendingRemoteCleanup: false,
      localManagementExposed: false,
    };
    this.nodes.set(node.nodeId, node);
    this.emitChange();
    return { ...node };
  }

  reconnectNode(
    nodeId: string,
    observedFingerprint: string,
  ): { ok: boolean; reusedPairing: boolean; node: DesktopRemoteNodeSnapshot } {
    const existing = this.nodes.get(nodeId);
    if (!existing) {
      throw new Error(`Unknown remote node: ${nodeId}`);
    }
    if (!FINGERPRINT_RE.test(observedFingerprint)) {
      throw new Error("Invalid SSH host fingerprint format");
    }
    if (observedFingerprint !== existing.pinnedFingerprint) {
      const flagged: DesktopRemoteNodeSnapshot = {
        ...existing,
        observedFingerprint,
        pairingState: "fingerprint_changed",
        managementSshConnected: false,
      };
      this.nodes.set(nodeId, flagged);
      this.emitChange();
      return { ok: false, reusedPairing: false, node: { ...flagged } };
    }
    const reconnected: DesktopRemoteNodeSnapshot = {
      ...existing,
      observedFingerprint,
      pairingState: "paired",
      managementSshConnected: true,
    };
    this.nodes.set(nodeId, reconnected);
    this.emitChange();
    return { ok: true, reusedPairing: true, node: { ...reconnected } };
  }

  confirmFingerprintChange(
    nodeId: string,
    confirmedFingerprint: string,
  ): DesktopRemoteNodeSnapshot {
    const existing = this.nodes.get(nodeId);
    if (!existing) {
      throw new Error(`Unknown remote node: ${nodeId}`);
    }
    if (!FINGERPRINT_RE.test(confirmedFingerprint)) {
      throw new Error("Invalid SSH host fingerprint format");
    }
    if (existing.observedFingerprint && existing.observedFingerprint !== confirmedFingerprint) {
      throw new Error("Confirmed fingerprint does not match observed host key");
    }
    const updated: DesktopRemoteNodeSnapshot = {
      ...existing,
      pinnedFingerprint: confirmedFingerprint,
      observedFingerprint: confirmedFingerprint,
      pairingState: "paired",
      managementSshConnected: true,
    };
    this.nodes.set(nodeId, updated);
    this.emitChange();
    return { ...updated };
  }

  handleManagementSshDisconnect(nodeId: string): DesktopRemoteNodeSnapshot {
    const existing = this.nodes.get(nodeId);
    if (!existing) {
      throw new Error(`Unknown remote node: ${nodeId}`);
    }
    const updated: DesktopRemoteNodeSnapshot = {
      ...existing,
      managementSshConnected: false,
    };
    this.nodes.set(nodeId, updated);
    this.emitChange();
    return { ...updated };
  }

  unbindNode(nodeId: string, options: { remoteReachable: boolean }): DesktopRemoteNodeSnapshot {
    const existing = this.nodes.get(nodeId);
    if (!existing) {
      throw new Error(`Unknown remote node: ${nodeId}`);
    }
    const updated: DesktopRemoteNodeSnapshot = {
      ...existing,
      pairingState: options.remoteReachable ? "unpaired" : "unpaired_pending_cleanup",
      managementSshConnected: false,
      dataGrantActive: false,
      pendingRemoteCleanup: !options.remoteReachable,
    };
    this.nodes.set(nodeId, updated);
    this.emitChange();
    return { ...updated };
  }

  registerTask(input: {
    taskId: string;
    attemptId: string;
    attemptGeneration: number;
    nodeId: string;
    kind: "inference" | "training";
    transportMode: DesktopRemoteTransportMode;
    leaseExpiresAtMs: number;
    totalBytes: number;
    transferredBytes?: number;
    datasetCacheHit?: boolean;
  }): DesktopRemoteTaskSnapshot {
    const node = this.nodes.get(input.nodeId);
    if (!node || node.pairingState !== "paired" || !node.dataGrantActive) {
      throw new Error(`Remote node ${input.nodeId} is not authorized for dispatch`);
    }
    const task: DesktopRemoteTaskSnapshot = {
      taskId: input.taskId,
      attemptId: input.attemptId,
      attemptGeneration: input.attemptGeneration,
      nodeId: input.nodeId,
      kind: input.kind,
      transportMode: input.transportMode,
      status: "running",
      leaseExpiresAtMs: input.leaseExpiresAtMs,
      totalBytes: input.totalBytes,
      transferredBytes: input.transferredBytes ?? 0,
      datasetCacheHit: Boolean(input.datasetCacheHit),
      hasRemoteCheckpoint: false,
      hasPendingArtifacts: false,
      lastRecoveryAction: null,
      detail: "远端任务运行中",
    };
    this.tasks.set(task.taskId, task);
    this.emitChange();
    return { ...task };
  }

  cancelTask(taskId: string): DesktopRemoteTaskSnapshot {
    const existing = this.tasks.get(taskId);
    if (!existing) {
      throw new Error(`Unknown remote task: ${taskId}`);
    }
    const cancelled: DesktopRemoteTaskSnapshot = {
      ...existing,
      status: "cancelled",
      lastRecoveryAction: "cancelled",
      detail: "用户已取消远端任务",
    };
    this.tasks.set(taskId, cancelled);
    this.emitChange();
    return { ...cancelled };
  }

  evaluateContinuity(
    trigger: "suspend" | "network_switch" | "quit",
    managedTasks: readonly DesktopManagedRemoteTask[] = [],
  ): DesktopRemoteContinuityNotice[] {
    const nowMs = this.now();
    const notices = managedTasks.map((task) => managedNotice(task, trigger));
    for (const task of this.tasks.values()) {
      if (task.status !== "running" && task.status !== "suspended_continuing") {
        continue;
      }
      const leaseValid = task.leaseExpiresAtMs > nowMs;
      const canContinueOffline = task.transportMode === "bidirectional_lan" && leaseValid;
      notices.push({
        taskId: task.taskId,
        nodeId: task.nodeId,
        kind: task.kind,
        trigger,
        canContinueOffline,
        preservesRemoteLogsAndCheckpoints: true,
        stopsUserManagedRemoteServices: false,
        blocksLocalAnnotation: false,
        summary: canContinueOffline
          ? "存在独立可达回程且租约有效，远端任务将继续按原协议运行。"
          : "当前依赖桌面通道或租约即将到期，无法保证离线继续；已保留远端日志、检查点与待传产物供唤醒恢复。",
      });
    }
    return notices;
  }

  handleSystemSuspend(): DesktopRemoteContinuityNotice[] {
    const notices = this.evaluateContinuity("suspend");
    for (const notice of notices) {
      const task = this.tasks.get(notice.taskId);
      if (!task) continue;
      this.tasks.set(notice.taskId, {
        ...task,
        status: notice.canContinueOffline ? "suspended_continuing" : "suspended_paused",
        detail: notice.summary,
      });
    }
    this.emitChange();
    return notices;
  }

  async reconcileTaskOnWake(
    taskId: string,
    probeRemote: (task: DesktopRemoteTaskSnapshot) => Promise<RemoteAttemptObservation>,
  ): Promise<DesktopRemoteWakeOutcome> {
    const inFlight = this.activeReconcilePromises.get(taskId);
    if (inFlight) {
      return inFlight;
    }
    const run = this.performWakeReconcile(taskId, probeRemote);
    this.activeReconcilePromises.set(taskId, run);
    try {
      return await run;
    } finally {
      this.activeReconcilePromises.delete(taskId);
    }
  }

  private async performWakeReconcile(
    taskId: string,
    probeRemote: (task: DesktopRemoteTaskSnapshot) => Promise<RemoteAttemptObservation>,
  ): Promise<DesktopRemoteWakeOutcome> {
    const current = this.tasks.get(taskId);
    if (!current) {
      throw new Error(`Unknown remote task: ${taskId}`);
    }
    if (current.status === "cancelled") {
      return {
        taskId,
        action: "ignored_cancelled",
        autoRestartedTraining: false,
        blocksLocalAnnotation: false,
        task: { ...current },
      };
    }

    let obs: RemoteAttemptObservation;
    try {
      obs = await probeRemote({ ...current });
    } catch {
      const offline: DesktopRemoteTaskSnapshot = {
        ...current,
        status: "suspended_paused",
        lastRecoveryAction: "guide_recovery",
        detail: "远端节点暂不可达，不影响本地标注与保存，网络恢复后可继续核验。",
      };
      this.tasks.set(taskId, offline);
      this.emitChange();
      return {
        taskId,
        action: "guide_recovery",
        autoRestartedTraining: false,
        blocksLocalAnnotation: false,
        task: { ...offline },
      };
    }

    const latest = this.tasks.get(taskId);
    if (!latest || latest.status === "cancelled") {
      return {
        taskId,
        action: "ignored_cancelled",
        autoRestartedTraining: false,
        blocksLocalAnnotation: false,
        task: { ...(latest ?? current) },
      };
    }

    if (
      obs.attemptGeneration < latest.attemptGeneration ||
      (obs.attemptGeneration === latest.attemptGeneration && obs.attemptId !== latest.attemptId)
    ) {
      return {
        taskId,
        action: "ignored_stale_response",
        autoRestartedTraining: false,
        blocksLocalAnnotation: false,
        task: { ...latest },
      };
    }

    if (obs.credentialExpired) {
      const expiredAuth: DesktopRemoteTaskSnapshot = {
        ...latest,
        status: "suspended_paused",
        hasRemoteCheckpoint: obs.hasCheckpoint,
        hasPendingArtifacts: obs.pendingArtifactBytes > 0,
        lastRecoveryAction: "reauth_required",
        detail: "远端数据凭据已过期，需重新签发后继续补传或恢复，未自动重开训练。",
      };
      this.tasks.set(taskId, expiredAuth);
      this.emitChange();
      return {
        taskId,
        action: "reauth_required",
        autoRestartedTraining: false,
        blocksLocalAnnotation: false,
        task: { ...expiredAuth },
      };
    }

    const nowMs = this.now();
    let action: DesktopRemoteWakeAction;
    let nextStatus: DesktopRemoteTaskSnapshot["status"] = latest.status;
    let detail = latest.detail;

    if (obs.remoteState === "completed_pending_artifacts" || obs.pendingArtifactBytes > 0) {
      action = "resume_artifact_upload";
      nextStatus = "running";
      detail = "已核实原尝试完成，正在断点续传待回传权重与产物。";
    } else if (
      obs.remoteState === "running" &&
      (obs.leaseExpiresAtMs ?? latest.leaseExpiresAtMs) > nowMs
    ) {
      action = "attach_running";
      nextStatus = "running";
      detail = "原尝试与租约仍有效，已重新接管进度监控。";
    } else if (obs.remoteState === "completed") {
      action = "already_completed";
      nextStatus = "completed";
      detail = "远端尝试已完成并同步结果。";
    } else {
      action = "guide_recovery";
      nextStatus = "suspended_paused";
      detail = "原尝试租约已过期或中断，已保留远端日志与检查点，请确认后手工恢复（不自动重训）。";
    }

    const updated: DesktopRemoteTaskSnapshot = {
      ...latest,
      status: nextStatus,
      leaseExpiresAtMs: obs.leaseExpiresAtMs ?? latest.leaseExpiresAtMs,
      hasRemoteCheckpoint: obs.hasCheckpoint,
      hasPendingArtifacts: obs.pendingArtifactBytes > 0,
      lastRecoveryAction: action,
      detail,
    };
    this.tasks.set(taskId, updated);
    this.emitChange();
    return {
      taskId,
      action,
      autoRestartedTraining: false,
      blocksLocalAnnotation: false,
      task: { ...updated },
    };
  }

  getSnapshot(managedTasks: readonly DesktopManagedRemoteTask[] = []) {
    const tasks: (DesktopManagedRemoteTask | DesktopRemoteTaskSnapshot)[] = [...managedTasks];
    for (const task of this.tasks.values()) tasks.push({ ...task });
    return {
      nodes: Array.from(this.nodes.values(), (node) => ({ ...node })),
      tasks,
      localAnnotationBlocked: false as const,
    };
  }
}

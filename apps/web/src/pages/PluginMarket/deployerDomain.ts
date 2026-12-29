import {
  resolveDeployerNodes,
  type JobInspectionKind,
  type PluginDeployerNodeOut,
  type PluginDeployerStatusOut,
  type PluginDeployJobOut,
  type PluginDeployJobSummaryOut,
  type PluginDeployNodeRecordOut,
} from "@/api/adminPluginDeployments";

export type DeployerCredentialState = "active" | "revoked" | "unpaired" | "unknown";

export type DeployerConnectivityState = "online" | "waiting_for_first_heartbeat" | "offline";

export type DeployerRequirement = "any_online" | "container" | "uv_venv" | "build" | "ssh_proxy";

export interface MergedDeployerNode {
  key: string;
  deployment: string;
  nodeId: string | null;
  record: PluginDeployNodeRecordOut | null;
  heartbeat: PluginDeployerNodeOut | null;
  transport: "local" | "http" | null;
  hostname: string | null;
  endpointHost: string | null;
  lastSeenAt: string | null;
  credentialState: DeployerCredentialState;
  connectivity: DeployerConnectivityState;
  hasIdentityConflict: boolean;
  hasRuntimeEnvironment: boolean;
  requiresInspection: boolean;
  activeJobId: string | null;
  ownedInstallationsCount: number | null;
  gpuCount: number | null;
  freePortCount: number | null;
  allowedPortCount: number | null;
  canRotateCredential: boolean;
  canRevokeCredential: boolean;
  canRunCheck: boolean;
  canDeployContainer: boolean;
  canDeployUv: boolean;
  canBuildImage: boolean;
  canRunSshProxy: boolean;
}

export interface JobInspectionGuidance {
  kind: JobInspectionKind;
  label: string;
  description: string;
  canAcknowledge: boolean;
  actionType: "acknowledge" | "ssh_recovery" | "wait_cutover" | "instance_governance";
}

export function deployerFreePorts(node: PluginDeployerNodeOut): number[] {
  if (node.free_ports) return node.free_ports;
  if (!node.occupied_ports?.length) return node.allowed_ports;
  const occupied = new Set(node.occupied_ports);
  return node.allowed_ports.filter((port) => !occupied.has(port));
}

function buildMergedEntry(params: {
  key: string;
  deployment: string;
  record: PluginDeployNodeRecordOut | null;
  heartbeat: PluginDeployerNodeOut | null;
  hasIdentityConflict: boolean;
  ledgerFailed: boolean;
}): MergedDeployerNode {
  const { key, deployment, record, heartbeat, hasIdentityConflict, ledgerFailed } = params;
  const nodeId = record?.node_id ?? heartbeat?.node_id ?? null;

  const credentialState: DeployerCredentialState = record
    ? record.status
    : ledgerFailed
      ? "unknown"
      : "unpaired";

  const isRevoked = credentialState === "revoked";
  const hbOnline = Boolean(heartbeat?.online) && !isRevoked;
  const connectivity: DeployerConnectivityState = hbOnline
    ? "online"
    : record && !record.last_seen_at && !heartbeat
      ? "waiting_for_first_heartbeat"
      : "offline";

  const executionModes: Array<"container" | "uv_venv"> = Array.isArray(heartbeat?.execution_modes)
    ? heartbeat.execution_modes
    : heartbeat
      ? [
          ...(heartbeat.docker_available !== false ? (["container"] as const) : []),
          ...(heartbeat.uv_available ? (["uv_venv"] as const) : []),
        ]
      : [];
  const hasRuntimeEnvironment = hbOnline && executionModes.length > 0;
  const requiresInspection = Boolean(heartbeat?.requires_inspection);
  const activeJobId = heartbeat?.active_job_id ?? null;

  const baseSelectable =
    !ledgerFailed &&
    !hasIdentityConflict &&
    hasRuntimeEnvironment &&
    Boolean(heartbeat?.available) &&
    !requiresInspection;

  const canDeployContainer =
    baseSelectable &&
    Boolean(heartbeat?.docker_available ?? true) &&
    executionModes.includes("container");
  const canDeployUv =
    baseSelectable && Boolean(heartbeat?.uv_available) && executionModes.includes("uv_venv");
  const canBuildImage = canDeployContainer && Boolean(heartbeat?.build_enabled);
  const hasConfirmedRecord =
    !ledgerFailed &&
    !hasIdentityConflict &&
    record !== null &&
    (!heartbeat || heartbeat.node_id === record.node_id);

  return {
    key,
    deployment,
    nodeId,
    record,
    heartbeat,
    transport: heartbeat?.transport ?? (record ? "http" : null),
    hostname: heartbeat?.hostname ?? record?.hostname ?? null,
    endpointHost: heartbeat?.endpoint_host ?? record?.endpoint_host ?? null,
    lastSeenAt: heartbeat?.last_seen_at ?? record?.last_seen_at ?? null,
    credentialState,
    connectivity,
    hasIdentityConflict,
    hasRuntimeEnvironment,
    requiresInspection,
    activeJobId,
    ownedInstallationsCount: heartbeat ? heartbeat.owned_installations.length : null,
    gpuCount: heartbeat ? heartbeat.available_gpus.length : null,
    freePortCount: heartbeat ? deployerFreePorts(heartbeat).length : null,
    allowedPortCount: heartbeat ? heartbeat.allowed_ports.length : null,
    canRotateCredential: hasConfirmedRecord,
    canRevokeCredential: hasConfirmedRecord && record?.status === "active",
    canRunCheck: Boolean(heartbeat),
    canDeployContainer,
    canDeployUv,
    canBuildImage,
    canRunSshProxy: baseSelectable,
  };
}

export function mergeDeployerNodes(
  status: PluginDeployerStatusOut | null | undefined,
  records: readonly PluginDeployNodeRecordOut[] | null | undefined,
  options: { ledgerFailed?: boolean } = {},
): MergedDeployerNode[] {
  const ledgerFailed = Boolean(options.ledgerFailed);
  const heartbeats = resolveDeployerNodes(status);
  const ledgerRows = records ?? [];

  const recordsById = new Map<string, PluginDeployNodeRecordOut>();
  const recordsByName = new Map<string, PluginDeployNodeRecordOut>();
  const conflicts = new Set<string>();
  for (const record of ledgerRows) {
    if (recordsByName.has(record.deployment)) conflicts.add(record.deployment);
    recordsByName.set(record.deployment, record);
    recordsById.set(record.node_id, record);
  }

  const seenNames = new Set<string>();
  for (const hb of heartbeats) {
    if (seenNames.has(hb.deployment)) conflicts.add(hb.deployment);
    seenNames.add(hb.deployment);
    if (!hb.node_id) continue;
    const sameName = recordsByName.get(hb.deployment);
    if (sameName && sameName.node_id !== hb.node_id) conflicts.add(hb.deployment);
    const sameId = recordsById.get(hb.node_id);
    if (sameId && sameId.deployment !== hb.deployment) {
      conflicts.add(hb.deployment);
      conflicts.add(sameId.deployment);
    }
  }

  const matchedRecordIds = new Set<string>();
  const merged = heartbeats.map((heartbeat) => {
    const { deployment, node_id, runner_id } = heartbeat;
    const hasIdentityConflict = conflicts.has(deployment);
    const record = node_id
      ? recordsById.get(node_id)
      : !hasIdentityConflict
        ? recordsByName.get(deployment)
        : null;
    if (record) matchedRecordIds.add(record.node_id);
    return buildMergedEntry({
      key:
        record && !hasIdentityConflict
          ? `node:${record.node_id}`
          : `heartbeat:${node_id ?? "legacy"}:${deployment}:${runner_id}`,
      deployment,
      record: record ?? null,
      heartbeat,
      hasIdentityConflict,
      ledgerFailed,
    });
  });

  for (const record of ledgerRows) {
    if (matchedRecordIds.has(record.node_id)) continue;
    merged.push(
      buildMergedEntry({
        key: `node:${record.node_id}`,
        deployment: record.deployment,
        record,
        heartbeat: null,
        hasIdentityConflict: conflicts.has(record.deployment),
        ledgerFailed,
      }),
    );
  }

  return merged.sort((a, b) => {
    const rank = (node: MergedDeployerNode) => {
      if (node.credentialState === "revoked") return 4;
      if (node.requiresInspection || node.hasIdentityConflict) return 0;
      if (node.connectivity === "online") return 1;
      if (node.connectivity === "waiting_for_first_heartbeat") return 2;
      return 3;
    };
    const diff = rank(a) - rank(b);
    if (diff !== 0) return diff;
    return a.deployment.localeCompare(b.deployment);
  });
}

export function isDeployerNodeEligibleFor(
  node: MergedDeployerNode,
  requirement: DeployerRequirement,
): boolean {
  switch (requirement) {
    case "container":
      return node.canDeployContainer;
    case "uv_venv":
      return node.canDeployUv;
    case "build":
      return node.canBuildImage;
    case "ssh_proxy":
    case "any_online":
      return node.canRunSshProxy;
    default: {
      const _exhaustive: never = requirement;
      return _exhaustive;
    }
  }
}

export function isFreshPostIssuanceHeartbeat(
  node: PluginDeployerNodeOut | null | undefined,
  issuedNodeId: string,
  issuedAtMs: number,
): boolean {
  if (!node || !node.online || node.transport !== "http") return false;
  if (node.node_id !== issuedNodeId) return false;
  const seenMs = Date.parse(node.last_seen_at);
  if (!Number.isFinite(seenMs)) return false;
  return seenMs > issuedAtMs;
}

export function describeJobInspection(
  job: Pick<
    PluginDeployJobOut | PluginDeployJobSummaryOut,
    "action" | "requires_inspection" | "inspection_kind" | "can_acknowledge"
  > & {
    result?: Record<string, unknown> | null;
    result_outcome?: string | null;
  },
): JobInspectionGuidance | null {
  if (!job.requires_inspection) return null;

  let kind: JobInspectionKind = job.inspection_kind ?? "manual_acknowledge";
  if (!job.inspection_kind) {
    const outcome =
      job.result_outcome ??
      (job.result && typeof job.result.outcome === "string" ? job.result.outcome : null);
    if (job.action === "recover_inference_container") {
      kind = "recovery_governance";
    } else if (
      job.action === "update_inference_plugin" &&
      (outcome === "switching_routing" || outcome === "cutover_uncertain")
    ) {
      kind = "cutover_pending";
    } else {
      kind = "manual_acknowledge";
    }
  }

  switch (kind) {
    case "manual_acknowledge":
      return {
        kind,
        label: "中断待核查",
        description: "请先查看原任务日志并核实宿主机状态，确认无残留后再解除该任务锁定。",
        canAcknowledge: job.can_acknowledge ?? true,
        actionType: "acknowledge",
      };
    case "ssh_launch_pending":
      return {
        kind,
        label: "SSH 启动结果未决",
        description: "远端 SSH 启动结果尚未确认。请前往对应实例执行受管恢复或清理，不可手动解锁。",
        canAcknowledge: false,
        actionType: "ssh_recovery",
      };
    case "cutover_pending":
      return {
        kind,
        label: "升级切流未决",
        description:
          "路由切流状态尚未确认。请查看原升级任务并等待部署器核实切流结果，不可手动解锁。",
        canAcknowledge: false,
        actionType: "wait_cutover",
      };
    case "recovery_governance":
      return {
        kind,
        label: "自动恢复待治理",
        description: "实例级自动恢复异常，请前往对应实例的「三态治理与异常恢复」处理。",
        canAcknowledge: false,
        actionType: "instance_governance",
      };
    default: {
      const _exhaustive: never = kind;
      return _exhaustive;
    }
  }
}

export function describeDeployerNodeIssue(
  node: MergedDeployerNode,
  requirement: DeployerRequirement = "any_online",
): string | null {
  if (node.credentialState === "unknown") {
    return "部署器台账未刷新，请刷新后重试。";
  }
  if (node.credentialState === "revoked") {
    return "该部署器独立凭据已吊销，不可作为部署目标。";
  }
  if (node.hasIdentityConflict) {
    return "检测到同名部署器存在身份冲突，请先在部署器页核实节点台账与心跳来源。";
  }
  if (node.connectivity === "waiting_for_first_heartbeat") {
    return "该部署器已登记但尚未上报心跳，请在宿主机启动 Runner 并等待接入。";
  }
  if (node.connectivity === "offline") {
    return "该部署器当前离线或心跳已过期，请检查宿主机 Runner 进程状态。";
  }
  if (node.requiresInspection) {
    return "该部署器存在待核查任务，请先核查阻塞项后再继续。";
  }
  if (!node.hasRuntimeEnvironment) {
    return "部署器在线，但宿主机未检测到可用的 Docker 或 uv 运行环境。";
  }
  if (!node.heartbeat?.available) {
    return node.heartbeat?.reason || "部署器暂不可用，请检查连接。";
  }
  if (requirement === "container" && !node.canDeployContainer) {
    return "该部署器未启用 Docker 容器运行模式。";
  }
  if (requirement === "uv_venv" && !node.canDeployUv) {
    return "该部署器未启用 uv 独立环境运行模式。";
  }
  if (requirement === "build" && !node.canBuildImage) {
    return "该部署器未启用镜像构建能力（需要 Docker 与 --enable-build）。";
  }
  return null;
}

export function formatDeployerInProgressCount(
  status: PluginDeployerStatusOut | null | undefined,
): number {
  if (!status) return 0;
  if (typeof status.in_progress_jobs_count === "number") {
    return status.in_progress_jobs_count;
  }
  return (status.jobs ?? []).filter((job) => job.status === "queued" || job.status === "running")
    .length;
}

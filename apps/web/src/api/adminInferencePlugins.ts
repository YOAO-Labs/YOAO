import { ApiError, apiClient } from "./client";
import type {
  DirectPluginCredentialsUpdate,
  DirectPluginProbeResponse,
  InferencePluginSummary,
  ManagedModelCompatibility,
  PluginActivateRequest,
  PluginAssetApprovalState,
  PluginAssetApprovalUpdate,
  PluginDesiredStateRequest,
  PluginDisableRequest,
  PluginInstallation,
  PluginInstallationCommand,
  PluginInstallationResponse,
  PluginLaunchReceipt,
  PluginManifest,
  PluginModelCapability,
  PluginPoolTopology,
  PluginQuiesceResponse,
  PluginResourceBinding,
  PluginSchedulingUpdate,
  RegisterDirectPluginRequest,
} from "./generated/types.gen";

export type {
  DirectPluginCredentialsUpdate,
  DirectPluginProbeResponse,
  InferencePluginSummary,
  ManagedModelCompatibility,
  PluginActivateRequest,
  PluginAssetApprovalState,
  PluginAssetApprovalUpdate,
  PluginInstallation,
  PluginInstallationCommand,
  PluginInstallationResponse,
  PluginLaunchReceipt,
  PluginManifest,
  PluginModelCapability,
  PluginPoolTopology,
  PluginQuiesceResponse,
  PluginResourceBinding,
  PluginSchedulingUpdate,
  RegisterDirectPluginRequest,
};

export type PluginDesiredState = PluginDesiredStateRequest["desired_state"];

export type PluginRemovalKind = "uninstall" | "disconnect";
export type PluginRemovalStatus =
  | "queued"
  | "draining"
  | "removing"
  | "succeeded"
  | "failed"
  | "uncertain";

export interface PluginRemovalJobOut {
  id: string;
  installation_id: string;
  registry_id: string;
  removal_kind: PluginRemovalKind;
  execution_mode: "container" | "uv_venv" | "direct";
  status: PluginRemovalStatus;
  deploy_job_id?: string | null;
  expected_revision?: number;
  launch_identity?: Record<string, unknown> | null;
  requested_by_id?: string | null;
  error_code?: string | null;
  error_message?: string | null;
  dispatch_stopped_at?: string | null;
  created_at?: string | null;
  updated_at?: string | null;
  completed_at?: string | null;
  deduplicated?: boolean;
}

export interface PluginRemovalJobListResponse {
  items: PluginRemovalJobOut[];
}

export const INFERENCE_PLUGIN_INSTALLATIONS_QUERY_KEY = [
  "admin",
  "ml-integrations",
  "plugin-installations",
] as const;

export const PLUGIN_REMOVAL_JOBS_QUERY_KEY = [
  "admin",
  "ml-integrations",
  "plugin-removal-jobs",
] as const;

export const adminInferencePluginsApi = {
  list: () =>
    apiClient.get<PluginInstallationResponse[]>("/admin/ml-integrations/plugins/installations"),
  get: (id: string) =>
    apiClient.get<PluginInstallationResponse>(`/admin/ml-integrations/plugins/installations/${id}`),
  configureScheduling: (id: string, payload: PluginSchedulingUpdate) =>
    apiClient.put<PluginInstallationResponse>(
      `/admin/ml-integrations/plugins/installations/${id}/scheduling`,
      payload,
    ),
  updateDirectCredentials: (id: string, payload: DirectPluginCredentialsUpdate) =>
    apiClient.put<PluginInstallationResponse>(
      `/admin/ml-integrations/plugins/installations/${id}/credentials`,
      payload,
    ),
  removeInstallation: (id: string) =>
    apiClient.silentPost<PluginRemovalJobOut>(
      `/admin/ml-integrations/plugins/installations/${id}/remove`,
      {},
    ),
  listRemovalJobs: (installationId?: string) =>
    apiClient.get<PluginRemovalJobListResponse>(
      installationId
        ? `/admin/ml-integrations/plugins/remove-jobs?installation_id=${encodeURIComponent(installationId)}`
        : "/admin/ml-integrations/plugins/remove-jobs",
    ),
  getRemovalJob: (jobId: string) =>
    apiClient.get<PluginRemovalJobOut>(
      `/admin/ml-integrations/plugins/remove-jobs/${encodeURIComponent(jobId)}`,
    ),
  recheckRemovalJob: (jobId: string) =>
    apiClient.silentPost<PluginRemovalJobOut>(
      `/admin/ml-integrations/plugins/remove-jobs/${encodeURIComponent(jobId)}/recheck`,
      {},
    ),
  registerDirect: (payload: RegisterDirectPluginRequest) =>
    apiClient.silentPost<PluginInstallationResponse>(
      "/admin/ml-integrations/plugins/direct",
      payload,
    ),
  probe: (id: string) =>
    apiClient.silentPost<DirectPluginProbeResponse>(
      `/admin/ml-integrations/plugins/installations/${id}/probe`,
    ),
  activateDirect: (id: string, expectedRevision: number) =>
    apiClient.silentPost<PluginInstallationResponse>(
      `/admin/ml-integrations/plugins/installations/${id}/activate`,
      { expected_revision: expectedRevision } satisfies PluginActivateRequest,
    ),
  disable: (id: string, expectedRevision: number, desiredState?: PluginDesiredState) =>
    apiClient.silentPost<PluginInstallationResponse>(
      `/admin/ml-integrations/plugins/installations/${id}/disable`,
      {
        expected_revision: expectedRevision,
        ...(desiredState ? { desired_state: desiredState } : {}),
      } satisfies PluginDisableRequest,
    ),
  setDesiredState: (
    id: string,
    expectedRevision: number,
    desiredState: PluginDesiredState,
    expectedIntentRevision?: number,
  ) =>
    apiClient.silentPost<PluginInstallationResponse>(
      `/admin/ml-integrations/plugins/installations/${id}/desired-state`,
      {
        expected_revision: expectedRevision,
        desired_state: desiredState,
        ...(expectedIntentRevision != null
          ? { expected_intent_revision: expectedIntentRevision }
          : {}),
      } satisfies PluginDesiredStateRequest,
    ),
  quiesce: (id: string, expectedRevision: number) =>
    apiClient.silentPost<PluginQuiesceResponse>(
      `/admin/ml-integrations/plugins/installations/${id}/quiesce`,
      { expected_revision: expectedRevision } satisfies PluginInstallationCommand,
    ),
  retire: (id: string, expectedRevision: number) =>
    apiClient.silentPost<PluginInstallationResponse>(
      `/admin/ml-integrations/plugins/installations/${id}/retire`,
      { expected_revision: expectedRevision } satisfies PluginInstallationCommand,
    ),
  cancelPrepared: (id: string, expectedRevision: number) =>
    apiClient.silentPost<PluginInstallationResponse>(
      `/admin/ml-integrations/plugins/installations/${id}/cancel-prepared`,
      { expected_revision: expectedRevision } satisfies PluginInstallationCommand,
    ),
  getAssets: (id: string) =>
    apiClient.get<PluginAssetApprovalState>(
      `/admin/ml-integrations/plugins/installations/${id}/assets`,
    ),
  setAssets: (id: string, payload: PluginAssetApprovalUpdate) =>
    apiClient.put<PluginAssetApprovalState>(
      `/admin/ml-integrations/plugins/installations/${id}/assets`,
      payload,
    ),
};

export function resolveInferencePluginSummary(
  item: PluginInstallationResponse,
): InferencePluginSummary {
  if (item.summary) {
    return item.summary;
  }
  const inst = item.installation;
  const executionMode = inst.execution_mode ?? inst.manifest.execution_mode ?? "container";
  const device = inst.manifest.resource.device;
  return {
    extension_point: "inference",
    plugin_id: inst.manifest.plugin_id,
    version: inst.manifest.version,
    display_name: inst.manifest.display_name ?? null,
    description: inst.manifest.description ?? null,
    homepage: inst.manifest.homepage ?? null,
    icon_url: inst.icon_url ?? null,
    source_tier: inst.source_tier ?? "third_party",
    execution_mode: executionMode,
    status: inst.status,
    device,
    locally_arbitrated_gpu:
      inst.resource.gpu_resource_id != null || (executionMode !== "direct" && device === "cuda"),
  };
}

interface ParsedPluginErrorDetail {
  errorCode?: string;
  message?: string;
  reason?: string;
  activeReleases?: number;
  frozenExecutions?: number;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return null;
}

function readStringField(record: Record<string, unknown> | null, key: string): string | undefined {
  const raw = record?.[key];
  return typeof raw === "string" && raw.trim().length > 0 ? raw.trim() : undefined;
}

function readNumberField(record: Record<string, unknown> | null, key: string): number | undefined {
  const raw = record?.[key];
  return typeof raw === "number" && Number.isFinite(raw) ? raw : undefined;
}

export function extractInferencePluginErrorDetail(error: unknown): ParsedPluginErrorDetail {
  const rawObject =
    error instanceof ApiError
      ? asRecord(error.detailRaw)
      : asRecord(asRecord(error)?.detailRaw ?? asRecord(error)?.detail);
  const fallbackMessage =
    error instanceof Error
      ? error.message.trim() || undefined
      : readStringField(asRecord(error), "message");

  return {
    errorCode: readStringField(rawObject, "error_code") ?? readStringField(rawObject, "code"),
    message: readStringField(rawObject, "message") ?? fallbackMessage,
    reason: readStringField(rawObject, "reason"),
    activeReleases: readNumberField(rawObject, "active_releases"),
    frozenExecutions: readNumberField(rawObject, "frozen_executions"),
  };
}

const GENERIC_HTTP_STATUS_TEXTS = new Set([
  "Bad Request",
  "Conflict",
  "Forbidden",
  "Internal Server Error",
  "Not Found",
  "Service Unavailable",
  "Unprocessable Content",
  "Unprocessable Entity",
]);

function appendDetail(base: string, detail?: string): string {
  if (!detail || GENERIC_HTTP_STATUS_TEXTS.has(detail)) return base;
  return `${base}（${detail}）`;
}

export function formatInferencePluginError(error: unknown): string {
  const parsed = extractInferencePluginErrorDetail(error);
  switch (parsed.errorCode) {
    case "inference_auth_required":
      return parsed.message && !GENERIC_HTTP_STATUS_TEXTS.has(parsed.message)
        ? parsed.message
        : "目标推理服务需要 Bearer Token 认证，请填写服务访问令牌后重试（当前平台会话未退出）。";
    case "inference_auth_failed":
    case "backend_auth_failed":
      return parsed.message && !GENERIC_HTTP_STATUS_TEXTS.has(parsed.message)
        ? parsed.message
        : "目标推理服务认证失败（令牌无效或权限不足），不会降级为匿名连接，请核对 Bearer Token。";
    case "strict_mode_requires_auth":
      return parsed.message && !GENERIC_HTTP_STATUS_TEXTS.has(parsed.message)
        ? parsed.message
        : "当前为严格安全模式，连接外部推理服务必须提供访问令牌，不允许匿名连接。";
    case "ml_backend_url_conflict":
      return parsed.message && !GENERIC_HTTP_STATUS_TEXTS.has(parsed.message)
        ? parsed.message
        : "该推理服务地址已存在，不能重复创建冲突实例。";
    case "plugin_direct_gpu_local_collision":
      return appendDetail(
        "检测到直连插件使用的 GPU UUID 命中本机受管 GPU 仲裁资源，不能以非仲裁直连档注册或启用",
        parsed.message,
      );
    case "plugin_installation_host_denied":
      return appendDetail(
        "目标地址被安全出网策略拒绝；若部署在严格安全模式下，请检查可信内网网段（TRUSTED_INTERNAL_NETWORKS）配置",
        parsed.message,
      );
    case "plugin_installation_in_use": {
      const parts: string[] = [];
      if (parsed.activeReleases !== undefined) parts.push(`活跃发布 ${parsed.activeReleases}`);
      if (parsed.frozenExecutions !== undefined) parts.push(`冻结执行 ${parsed.frozenExecutions}`);
      return appendDetail(
        "该插件安装仍被模型发布或冻结执行引用，无法退役或取消预留",
        parts.length > 0 ? parts.join("，") : parsed.message,
      );
    }
    case "plugin_endpoint_mismatch":
      return appendDetail("端点实时探活结果与插件安装清单或已批准能力不匹配", parsed.message);
    case "plugin_terminal_drain_required":
      return appendDetail(
        "该直连插件声明了终端排空能力，需在端点可达且返回终端排空证明后才能排空",
        parsed.message,
      );
    case "plugin_installation_not_found":
      return "未找到该插件安装记录，请刷新列表。";
    case "plugin_installation_conflict":
      return "插件安装状态或修订版本已变更，已刷新列表，请确认后重试。";
    case "plugin_installation_retired":
      return "已退役的插件安装不支持只读探活。";
    case "plugin_endpoint_unavailable":
      return appendDetail("无法连接推理插件端点，请检查服务状态与网络可达性", parsed.message);
    case "plugin_installation_invalid_endpoint":
      return "插件端点地址或访问令牌格式不符合要求。";
    case "plugin_routing_replacement_rejected":
    case "plugin_routing_control_rejected":
      return appendDetail("推理路由替换或控制请求被拒绝", parsed.reason ?? parsed.message);
    case "plugin_routing_control_unavailable":
    case "plugin_routing_control_incomplete":
    case "plugin_control_invalid":
    case "inference_backend_control_unavailable":
    case "inference_health_observation_unavailable":
      return "推理路由、健康观测或控制通道暂不可用，请稍后重试。";
    case "ml_backend_member_draining":
    case "ml_backend_member_not_quiescent":
    case "ml_backend_active_scopes":
    case "ml_backend_routing_uncertain":
      return appendDetail("插件仍有在途请求或未完成的路由作用域，暂不能完成排空", parsed.message);
    case "plugin_launch_unrecorded":
      return "容器插件尚未记录启动收据，请通过 yoao plugins CLI 执行。";
    case "plugin_launch_receipt_required":
      return "容器插件激活需要通过 yoao plugins install CLI 提供启动收据。";
    case "plugin_direct_receipt_unexpected":
      return "直连插件激活不接受容器启动收据或资格报告。";
    case "plugin_not_active":
      return parsed.message && !GENERIC_HTTP_STATUS_TEXTS.has(parsed.message)
        ? parsed.message
        : "只有已启用的实例可以修改配置。请先启用实例。";
    case "plugin_pause_required":
      return parsed.message && !GENERIC_HTTP_STATUS_TEXTS.has(parsed.message)
        ? parsed.message
        : "请先暂停接流，等待在途任务结束后再保存。";
    case "plugin_work_pending":
      return parsed.message && !GENERIC_HTTP_STATUS_TEXTS.has(parsed.message)
        ? parsed.message
        : "实例仍有任务或控制操作未结束。请等待结束后再保存。";
    case "plugin_gpu_not_idle":
      return parsed.message && !GENERIC_HTTP_STATUS_TEXTS.has(parsed.message)
        ? parsed.message
        : "尚未确认显存已释放。请卸载模型，稍后执行健康检查再保存。";
    case "invalid_plugin_configuration":
      return parsed.message && !GENERIC_HTTP_STATUS_TEXTS.has(parsed.message)
        ? parsed.message
        : "物理 GPU 由部署决定。请刷新配置；如需换卡，请部署新实例。";
    case "plugin_not_direct":
      return "仅外部直连推理服务支持原地更新访问凭据。";
    case "plugin_credentials_auth_required":
    case "plugin_credentials_auth_failed":
    case "plugin_credentials_unreachable":
    case "plugin_credentials_invalid":
      return parsed.message && !GENERIC_HTTP_STATUS_TEXTS.has(parsed.message)
        ? parsed.message
        : "新凭据探测未通过，未修改已保存配置，请检查访问令牌与服务连通性。";
    default:
      return parsed.message && !GENERIC_HTTP_STATUS_TEXTS.has(parsed.message)
        ? parsed.message
        : "插件操作失败，请稍后重试。";
  }
}

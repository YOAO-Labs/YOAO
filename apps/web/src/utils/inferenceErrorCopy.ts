export type GpuSchedulingMode = "off" | "observe" | "enforce";

export function gpuSchedulingModeLabel(mode: string | null | undefined): string {
  switch (mode) {
    case "enforce":
      return "自动调度（已生效）";
    case "observe":
      return "仅监控（不签发凭证）";
    case "off":
      return "已关闭";
    default:
      return mode ? `未知模式（${mode}）` : "未配置";
  }
}

export function gpuSchedulingModeShortLabel(mode: string | null | undefined): string {
  switch (mode) {
    case "enforce":
      return "自动调度";
    case "observe":
      return "仅监控";
    case "off":
      return "已关闭";
    default:
      return mode ?? "未配置";
  }
}

export function gpuSchedulingModeDescription(mode: string | null | undefined): string {
  switch (mode) {
    case "enforce":
      return "平台自动管理显存并签发推理运行凭证，受管 GPU 插件可正常提供推理服务。";
    case "observe":
      return "仅采集显存占用数据，不签发推理凭证；受管 GPU 插件会拒绝无凭证推理请求（403）。";
    case "off":
      return "未启用显存自动调度，仅适用于直连或非受管推理服务。";
    default:
      return "当前显卡调度模式未知，请刷新或检查节点配置。";
  }
}

export function translateInferenceErrorMessage(
  rawMessage: string | undefined,
  errorCode?: string,
): string | undefined {
  const code = (errorCode ?? "").toLowerCase();
  const msg = rawMessage ?? "";
  const lowerMsg = msg.toLowerCase();

  if (code === "inference_auth_required") {
    return rawMessage && rawMessage.trim().length > 0
      ? rawMessage
      : "目标推理服务需要 Bearer Token 认证；当前平台会话未受影响，请提供服务访问令牌后重试。";
  }

  if (code === "inference_auth_failed" || code === "backend_auth_failed") {
    return rawMessage && rawMessage.trim().length > 0
      ? rawMessage
      : "目标推理服务认证失败（Bearer Token 无效或无权限），不会降级为匿名连接；当前平台会话未受影响。";
  }

  if (code === "strict_mode_requires_auth") {
    return rawMessage && rawMessage.trim().length > 0
      ? rawMessage
      : "当前处于严格安全模式，连接外部推理服务必须提供 Bearer Token，不允许匿名连接。";
  }

  if (code === "gpu_admission_denied" || lowerMsg.includes("gpu_admission_denied")) {
    return "显卡尚未接入自动调度或运行凭证被拒绝（gpu_admission_denied）。请前往「插件市场 → 推理服务实例」检查该实例的显存自动调度与账本同步状态。";
  }

  if (
    code === "plugin_asset_unapproved" ||
    code === "plugin_asset_unavailable" ||
    lowerMsg.includes("plugin asset selection is not approved") ||
    lowerMsg.includes("plugin_asset_unapproved")
  ) {
    return "推理插件的模型权重资产尚未审批或已变更。请前往「插件市场 → 推理服务实例」打开该实例并完成「审批权重资产」。";
  }

  if (code === "ml_backend_pool_unavailable" || lowerMsg.includes("ml_backend_pool_unavailable")) {
    return "当前项目的推理服务池暂不可用（无健康、已审批且正常接流的在线实例）。请前往「插件市场 → 推理服务实例」查看 5 项就绪检查。";
  }

  if (
    lowerMsg.includes("getbucketversioning") ||
    lowerMsg.includes("bucket versioning") ||
    lowerMsg.includes("versioning is not enabled")
  ) {
    return "临时推理存储桶未开启版本控制或缺少版本权限。请前往「插件市场 → 推理服务实例」查看「临时推理存储就绪」检查项。";
  }

  return rawMessage;
}

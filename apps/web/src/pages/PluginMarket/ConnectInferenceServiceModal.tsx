import { useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from "react";
import { Link, useNavigate } from "react-router-dom";
import { useQuery, useQueryClient } from "@tanstack/react-query";

import {
  formatInferencePluginError,
  INFERENCE_PLUGIN_INSTALLATIONS_QUERY_KEY,
  type ManagedModelCompatibility,
} from "@/api/adminInferencePlugins";
import {
  adminMlIntegrationsApi,
  type InferenceConnectInspectResponse,
  type InferenceConnectResponse,
} from "@/api/adminMlIntegrations";
import { mlBackendsApi } from "@/api/ml-backends";
import { projectsApi } from "@/api/projects";
import { Checkbox } from "@/components/shadcn/ui/checkbox";
import { Input } from "@/components/shadcn/ui/input";
import { Spinner } from "@/components/shadcn/ui/spinner";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { Icon } from "@/components/ui/Icon";
import { Modal } from "@/components/ui/Modal";
import { useToastStore } from "@/components/ui/Toast";
import { cn } from "@/lib/utils";
import { invalidateRegistryQueries } from "@/pages/ModelMarket/useGlobalRegistry";

import {
  PLUGIN_CATALOG_STATUS_QUERY_KEY,
  type ExternalPluginSourceTier,
  type PlatformRegisterPrefill,
} from "./pluginMarketTypes";
import {
  REGISTER_FIELD_ERROR_CLASS,
  REGISTER_HINT_CLASS,
  REGISTER_LABEL_CLASS,
  REGISTER_SELECT_CLASS,
  REGISTER_TEXTAREA_CLASS,
  RegisterPrefillSourceBanner,
  RegisterSubmitErrorAlert,
  SHA256_HEX_RE,
  SourceTierField,
  scrubSecret,
  validatePublicHomepageUrl,
} from "./pluginRegisterFormHelpers";

interface CompatibilityDraftRow {
  rowKey: number;
  framework: string;
  format: string;
  runtime_device: "cpu" | "cuda";
}

function generateHighEntropyToken(): string {
  const bytes = new Uint8Array(36);
  crypto.getRandomValues(bytes);
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function validateAddressInput(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) {
    return "请填写推理服务地址，例如 192.168.1.100:8080 或 http://127.0.0.1:8080。";
  }
  if (/\s/.test(trimmed) || trimmed.includes("?") || trimmed.includes("#")) {
    return "服务地址不能包含空格、查询参数或锚点。";
  }
  const candidate = trimmed.includes("://") ? trimmed : `http://${trimmed}`;
  try {
    const parsed = new URL(candidate);
    if (
      (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
      !parsed.hostname ||
      parsed.username ||
      parsed.password
    ) {
      return "请输入有效的 HTTP(S) 主机和端口，例如 192.168.1.100:8080。";
    }
    return null;
  } catch {
    return "服务地址格式无效，请输入主机与端口，例如 192.168.1.100:8080。";
  }
}

export interface ConnectInferenceServiceModalProps {
  open: boolean;
  prefill?: PlatformRegisterPrefill | null;
  defaultProjectId?: string | null;
  onClose: () => void;
  onConnected?: (connected: InferenceConnectResponse) => void;
}

export function ConnectInferenceServiceModal({
  open,
  prefill = null,
  defaultProjectId = null,
  onClose,
  onConnected,
}: ConnectInferenceServiceModalProps): ReactNode {
  const formId = useId();
  const idPrefix = useId();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const pushToast = useToastStore((s) => s.push);

  const [address, setAddress] = useState("");
  const [authToken, setAuthToken] = useState("");
  const [tokenVisible, setTokenVisible] = useState(false);
  const [customName, setCustomName] = useState("");
  const [selectedProjectId, setSelectedProjectId] = useState("");
  const [sourceTier, setSourceTier] = useState<ExternalPluginSourceTier>("third_party");
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [description, setDescription] = useState("");
  const [homepage, setHomepage] = useState("");
  const [publisher, setPublisher] = useState("");
  const [license, setLicense] = useState("");
  const [assetManifestSha256, setAssetManifestSha256] = useState("");
  const [compatRows, setCompatRows] = useState<CompatibilityDraftRow[]>([]);
  const [nextRowKey, setNextRowKey] = useState(1);
  const [approvedManagedEvaluation, setApprovedManagedEvaluation] = useState(false);
  const [maxConcurrency, setMaxConcurrency] = useState("");
  const [generatedTokenNotice, setGeneratedTokenNotice] = useState(false);

  const [inspecting, setInspecting] = useState(false);
  const [inspectResult, setInspectResult] = useState<InferenceConnectInspectResponse | null>(null);
  const [inspectError, setInspectError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [connected, setConnected] = useState<InferenceConnectResponse | null>(null);
  const [bindingProject, setBindingProject] = useState(false);
  const [disconnecting, setDisconnecting] = useState(false);

  const addressRef = useRef<HTMLInputElement | null>(null);
  const tokenRef = useRef<HTMLInputElement | null>(null);

  const projectsQ = useQuery({
    queryKey: ["projects", "connect-modal-options"],
    queryFn: () => projectsApi.list(),
    staleTime: 30_000,
    enabled: open,
  });

  useEffect(() => {
    if (!open) return;
    setAddress("");
    setAuthToken("");
    setTokenVisible(false);
    setCustomName(prefill?.name ?? prefill?.displayName ?? "");
    setSelectedProjectId(defaultProjectId ?? "");
    setSourceTier(prefill?.sourceTier ?? "third_party");
    setAdvancedOpen(false);
    setDescription(prefill?.description ?? "");
    setHomepage(prefill?.homepage ?? "");
    setPublisher(prefill?.publisher ?? "");
    setLicense(prefill?.license ?? "");
    setAssetManifestSha256("");
    setCompatRows([]);
    setNextRowKey(1);
    setApprovedManagedEvaluation(false);
    setMaxConcurrency("");
    setGeneratedTokenNotice(false);
    setInspecting(false);
    setInspectResult(null);
    setInspectError(null);
    setSubmitting(false);
    setSubmitError(null);
    setErrors({});
    setConnected(null);
    setBindingProject(false);
    setDisconnecting(false);
  }, [open, prefill, defaultProjectId]);

  const hasValidCompatibility = compatRows.some((row) => row.framework.trim().length > 0);
  useEffect(() => {
    if (!hasValidCompatibility && approvedManagedEvaluation) {
      setApprovedManagedEvaluation(false);
    }
  }, [hasValidCompatibility, approvedManagedEvaluation]);

  const invalidateAll = async () => {
    invalidateRegistryQueries(queryClient);
    await queryClient.invalidateQueries({ queryKey: INFERENCE_PLUGIN_INSTALLATIONS_QUERY_KEY });
    await queryClient.invalidateQueries({ queryKey: PLUGIN_CATALOG_STATUS_QUERY_KEY });
  };

  const handleGenerateToken = () => {
    setAuthToken(generateHighEntropyToken());
    setTokenVisible(true);
    setGeneratedTokenNotice(true);
    setInspectResult(null);
    setInspectError(null);
  };

  const handleInspect = async () => {
    const addrErr = validateAddressInput(address);
    if (addrErr) {
      setErrors((prev) => ({ ...prev, address: addrErr }));
      addressRef.current?.focus();
      return;
    }
    setErrors((prev) => {
      const next = { ...prev };
      delete next.address;
      return next;
    });
    setInspecting(true);
    setInspectError(null);
    setSubmitError(null);
    const trimmedToken = authToken.trim();
    try {
      const result = await adminMlIntegrationsApi.inspectConnect({
        address: address.trim(),
        ...(trimmedToken ? { auth_token: trimmedToken } : {}),
      });
      setInspectResult(result);
      if (
        result.status === "auth_required" ||
        result.status === "auth_failed" ||
        result.strict_auth_required
      ) {
        setTokenVisible(true);
        setTimeout(() => tokenRef.current?.focus(), 0);
      }
      if (result.status === "ready") {
        if (!customName.trim() && result.suggested_name) {
          setCustomName(result.suggested_name);
        }
        if (result.asset_manifest_sha256) {
          setAssetManifestSha256(result.asset_manifest_sha256);
        }
        if (result.managed_model_compatibility.length > 0 && compatRows.length === 0) {
          setCompatRows(
            result.managed_model_compatibility.map((entry, idx) => ({
              rowKey: idx + 1,
              framework: entry.framework,
              format: entry.format ?? "",
              runtime_device: entry.runtime_device === "cuda" ? "cuda" : "cpu",
            })),
          );
          setNextRowKey(result.managed_model_compatibility.length + 1);
        }
      }
    } catch (err) {
      setInspectResult(null);
      setInspectError(scrubSecret(formatInferencePluginError(err), trimmedToken));
    } finally {
      setInspecting(false);
    }
  };

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const nextErrors: Record<string, string> = {};
    const addrErr = validateAddressInput(address);
    if (addrErr) nextErrors.address = addrErr;

    const trimmedHomepage = homepage.trim();
    if (trimmedHomepage) {
      const hpErr = validatePublicHomepageUrl(trimmedHomepage);
      if (hpErr) {
        nextErrors.homepage = hpErr;
        setAdvancedOpen(true);
      }
    }
    const trimmedAssetSha = assetManifestSha256.trim().toLowerCase();
    if (trimmedAssetSha && !SHA256_HEX_RE.test(trimmedAssetSha)) {
      nextErrors.assetManifestSha256 = "资产清单 SHA-256 必须是 64 位小写十六进制字符串。";
      setAdvancedOpen(true);
    }
    let parsedMaxConcurrency: number | undefined;
    if (maxConcurrency.trim()) {
      const n = Number(maxConcurrency.trim());
      if (!Number.isInteger(n) || n < 1 || n > 32) {
        nextErrors.maxConcurrency = "最大并发数需为 1 到 32 的整数。";
        setAdvancedOpen(true);
      } else {
        parsedMaxConcurrency = n;
      }
    }

    const approvedCompatibility: ManagedModelCompatibility[] = [];
    for (const row of compatRows) {
      const fw = row.framework.trim();
      if (!fw) {
        nextErrors.compat = "兼容框架名称不能为空，请补全或删除空白行。";
        setAdvancedOpen(true);
        break;
      }
      approvedCompatibility.push({
        framework: fw,
        format: row.format.trim() || null,
        runtime_device: row.runtime_device,
      });
    }
    if (approvedManagedEvaluation && approvedCompatibility.length === 0) {
      nextErrors.compat = "批准受控评估前，请至少填写一条受控模型兼容项。";
      setAdvancedOpen(true);
    }

    if (Object.keys(nextErrors).length > 0) {
      setErrors(nextErrors);
      if (nextErrors.address) addressRef.current?.focus();
      return;
    }

    const trimmedToken = authToken.trim();
    setErrors({});
    setSubmitError(null);
    setSubmitting(true);
    try {
      const res = await adminMlIntegrationsApi.connectService({
        address: address.trim(),
        ...(trimmedToken ? { auth_token: trimmedToken } : {}),
        ...(customName.trim() ? { name: customName.trim() } : {}),
        ...(selectedProjectId ? { project_id: selectedProjectId } : {}),
        source_tier: sourceTier,
        ...(description.trim() ? { description: description.trim() } : {}),
        ...(trimmedHomepage ? { homepage: trimmedHomepage } : {}),
        ...(publisher.trim() ? { publisher: publisher.trim() } : {}),
        ...(license.trim() ? { license: license.trim() } : {}),
        ...(trimmedAssetSha ? { asset_manifest_sha256: trimmedAssetSha } : {}),
        ...(approvedCompatibility.length > 0
          ? { approved_managed_model_compatibility: approvedCompatibility }
          : {}),
        approved_managed_evaluation: approvedManagedEvaluation,
        ...(parsedMaxConcurrency !== undefined ? { max_concurrency: parsedMaxConcurrency } : {}),
      });
      await invalidateAll();
      setConnected(res);
      pushToast({ msg: `已连接推理服务「${res.name}」`, kind: "success" });
      onConnected?.(res);
    } catch (err) {
      const apiErr = err as {
        status?: number;
        detailRaw?: { error_code?: string; message?: string; missing_capabilities?: string[] };
      };
      const code = apiErr.detailRaw?.error_code;
      if (
        code === "inference_auth_required" ||
        code === "inference_auth_failed" ||
        code === "strict_mode_requires_auth"
      ) {
        setTokenVisible(true);
        setTimeout(() => tokenRef.current?.focus(), 0);
      }
      const baseMsg = scrubSecret(formatInferencePluginError(err), trimmedToken);
      const missing = apiErr.detailRaw?.missing_capabilities;
      setSubmitError(
        missing && missing.length > 0 ? `${baseMsg} 缺失能力：${missing.join("；")}` : baseMsg,
      );
    } finally {
      setSubmitting(false);
    }
  };

  const handleEnableForProject = async () => {
    if (!connected || !selectedProjectId) return;
    setBindingProject(true);
    setSubmitError(null);
    try {
      await mlBackendsApi.setEnablement(selectedProjectId, connected.registry_id, {
        enabled: true,
      });
      await invalidateAll();
      setConnected({
        ...connected,
        project_id: selectedProjectId,
        project_enabled: true,
      });
      pushToast({ msg: "已为所选项目启用该推理服务", kind: "success" });
    } catch (err) {
      setSubmitError(formatInferencePluginError(err));
    } finally {
      setBindingProject(false);
    }
  };

  const handleDisconnect = async () => {
    if (!connected) return;
    setDisconnecting(true);
    setSubmitError(null);
    try {
      await adminMlIntegrationsApi.disconnectRegistry(connected.registry_id);
      await invalidateAll();
      pushToast({ msg: `已解除「${connected.name}」的连接并停止派发`, kind: "success" });
      onClose();
    } catch (err) {
      setSubmitError(formatInferencePluginError(err));
    } finally {
      setDisconnecting(false);
    }
  };

  const addressId = `${idPrefix}-address`;
  const tokenId = `${idPrefix}-token`;
  const nameId = `${idPrefix}-name`;
  const projectIdField = `${idPrefix}-project`;
  const tierId = `${idPrefix}-tier`;
  const descId = `${idPrefix}-desc`;
  const hpId = `${idPrefix}-hp`;
  const pubId = `${idPrefix}-pub`;
  const licId = `${idPrefix}-lic`;
  const assetShaId = `${idPrefix}-asset-sha`;
  const maxCcId = `${idPrefix}-max-cc`;
  const evalId = `${idPrefix}-managed-eval`;

  const projects = projectsQ.data ?? [];
  const connectDisabled =
    submitting ||
    inspecting ||
    inspectResult?.status === "incompatible" ||
    inspectResult?.status === "gpu_collision" ||
    Boolean(inspectResult?.existing_backend_id);

  const modalTitle = connected
    ? `已连接推理服务 · ${connected.name}`
    : prefill?.displayName
      ? `连接已有服务 · ${prefill.displayName}`
      : "连接已有推理服务";

  return (
    <Modal
      open={open}
      onClose={submitting || disconnecting ? () => {} : onClose}
      title={modalTitle}
      width={620}
      footer={
        connected ? (
          <div className="flex flex-wrap items-center justify-between gap-2">
            {connected.registration_mode === "external_backend" ? (
              <Button
                type="button"
                variant="ghost"
                onClick={() => void handleDisconnect()}
                disabled={disconnecting}
              >
                {disconnecting ? "正在解除连接…" : "解除连接"}
              </Button>
            ) : (
              <span />
            )}
            <div className="flex items-center gap-2">
              {connected.project_enabled && connected.project_id ? (
                <Button
                  type="button"
                  variant="primary"
                  onClick={() => {
                    const targetProject = connected.project_id;
                    onClose();
                    navigate(`/projects/${targetProject}/tasks`);
                  }}
                >
                  前往项目试跑
                </Button>
              ) : null}
              <Button
                type="button"
                variant={connected.project_enabled ? "ghost" : "primary"}
                onClick={onClose}
              >
                完成
              </Button>
            </div>
          </div>
        ) : (
          <div className="flex justify-end gap-2">
            <Button type="button" variant="ghost" onClick={onClose} disabled={submitting}>
              取消
            </Button>
            <Button type="submit" form={formId} variant="primary" disabled={connectDisabled}>
              {submitting ? (
                <>
                  <Spinner className="size-3.5" />
                  正在连接并启用…
                </>
              ) : (
                "连接并启用"
              )}
            </Button>
          </div>
        )
      }
    >
      {connected ? (
        <div className="flex flex-col gap-4">
          <RegisterSubmitErrorAlert message={submitError} />
          <div className="flex flex-wrap items-center gap-2 border-b border-border pb-3">
            <Badge variant="success" dot>
              已连接
            </Badge>
            <Badge variant="outline">
              {connected.registration_mode === "direct_plugin" ? "直连推理插件" : "外部推理服务"}
            </Badge>
            {connected.device && <Badge variant="outline">{connected.device}</Badge>}
            {connected.version && (
              <span className="font-mono text-xs text-muted-foreground">{connected.version}</span>
            )}
          </div>

          <dl className="m-0 grid grid-cols-[96px_1fr] gap-x-3 gap-y-2 text-xs">
            <dt className="text-muted-foreground">运行位置</dt>
            <dd className="m-0 break-all font-mono text-foreground">{connected.normalized_url}</dd>
            <dt className="text-muted-foreground">服务名称</dt>
            <dd className="m-0 text-foreground">{connected.name}</dd>
            <dt className="text-muted-foreground">可用模型</dt>
            <dd className="m-0 flex flex-wrap gap-1.5">
              {connected.models.length > 0 ? (
                connected.models.map((m, idx) => {
                  const id = String(m.display_name ?? m.id ?? `model-${idx + 1}`);
                  const task = typeof m.task === "string" ? m.task : "";
                  return (
                    <Badge key={`${id}-${idx}`} variant="outline">
                      {task ? `${id} · ${task}` : id}
                    </Badge>
                  );
                })
              ) : (
                <span className="text-muted-foreground">已通过能力探测</span>
              )}
            </dd>
          </dl>

          <div className="flex flex-col gap-2 border-t border-border pt-3">
            <label htmlFor={projectIdField} className={REGISTER_LABEL_CLASS}>
              为单个项目启用并试跑（可选）
            </label>
            <div className="flex flex-wrap items-center gap-2">
              <select
                id={projectIdField}
                value={selectedProjectId}
                onChange={(e) => setSelectedProjectId(e.target.value)}
                aria-describedby={`${projectIdField}-hint`}
                className={cn(REGISTER_SELECT_CLASS, "min-w-0 flex-1")}
              >
                <option value="">暂不绑定项目</option>
                {projects.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </select>
              <Button
                type="button"
                variant="default"
                size="sm"
                disabled={
                  !selectedProjectId ||
                  bindingProject ||
                  (connected.project_enabled && connected.project_id === selectedProjectId)
                }
                onClick={() => void handleEnableForProject()}
              >
                {bindingProject
                  ? "正在启用…"
                  : connected.project_enabled && connected.project_id === selectedProjectId
                    ? "已在所选项目启用"
                    : "为该项目启用"}
              </Button>
            </div>
            <p id={`${projectIdField}-hint`} className={REGISTER_HINT_CLASS}>
              全局连接不会自动授权给所有项目；选择具体项目启用后可直接进入任务页试跑预标注。
            </p>
          </div>
        </div>
      ) : (
        <form
          id={formId}
          noValidate
          onSubmit={(e) => void handleSubmit(e)}
          className="flex flex-col gap-4"
        >
          <RegisterPrefillSourceBanner sourceUrl={prefill?.sourceUrl} />
          <RegisterSubmitErrorAlert message={submitError} />

          <div>
            <label htmlFor={addressId} className={REGISTER_LABEL_CLASS}>
              服务地址
            </label>
            <div className="flex items-center gap-2">
              <Input
                id={addressId}
                ref={addressRef}
                value={address}
                maxLength={512}
                placeholder="192.168.1.100:8080"
                aria-invalid={Boolean(errors.address)}
                aria-describedby={
                  errors.address ? `${addressId}-hint ${addressId}-err` : `${addressId}-hint`
                }
                onChange={(e) => {
                  setAddress(e.target.value);
                  setInspectResult(null);
                  setInspectError(null);
                }}
                className="min-w-0 flex-1 font-mono"
              />
              <Button
                type="button"
                variant="default"
                size="sm"
                onClick={() => void handleInspect()}
                disabled={inspecting || submitting}
              >
                {inspecting ? (
                  <>
                    <Spinner className="size-3.5" />
                    检测中…
                  </>
                ) : (
                  "检测服务"
                )}
              </Button>
            </div>
            <p id={`${addressId}-hint`} className={REGISTER_HINT_CLASS}>
              支持直接输入 <span className="font-mono">192.168.1.100:8080</span> 或完整{" "}
              <span className="font-mono">http(s)://</span> 地址，自动读取{" "}
              <span className="font-mono">/health</span> 与{" "}
              <span className="font-mono">/setup</span> 识别模型与设备。严格模式下可在{" "}
              <Link
                to="/settings/system#plugin-egress-allowlists"
                className="text-foreground underline underline-offset-2"
              >
                插件安全设置
              </Link>{" "}
              查看放行策略。
            </p>
            {errors.address && (
              <p id={`${addressId}-err`} className={REGISTER_FIELD_ERROR_CLASS}>
                {errors.address}
              </p>
            )}
          </div>

          {tokenVisible && (
            <div>
              <div className="mb-1 flex items-center justify-between gap-2">
                <label htmlFor={tokenId} className={cn(REGISTER_LABEL_CLASS, "mb-0")}>
                  访问令牌（Bearer Token）
                </label>
                <Button type="button" variant="ghost" size="sm" onClick={handleGenerateToken}>
                  生成高熵令牌
                </Button>
              </div>
              <Input
                id={tokenId}
                ref={tokenRef}
                type="password"
                value={authToken}
                maxLength={512}
                placeholder="输入目标服务配置的 Bearer Token"
                aria-describedby={`${tokenId}-hint`}
                onChange={(e) => {
                  setAuthToken(e.target.value);
                  setInspectResult(null);
                  setInspectError(null);
                }}
                className="font-mono"
              />
              <p id={`${tokenId}-hint`} className={REGISTER_HINT_CLASS}>
                {generatedTokenNotice
                  ? "已生成高熵令牌，请同步配置到远端推理服务后再点击检测或连接。"
                  : "服务要求认证或当前处于严格模式时需填写令牌；认证失败不会退回匿名连接。"}
              </p>
            </div>
          )}

          {inspectError && <RegisterSubmitErrorAlert message={inspectError} />}

          {inspectResult && (
            <div className="flex flex-col gap-2 border-y border-border py-3 text-xs">
              <div className="flex flex-wrap items-center gap-2">
                <Badge
                  variant={
                    inspectResult.status === "ready" && !inspectResult.existing_backend_id
                      ? "success"
                      : inspectResult.status === "auth_required"
                        ? "warning"
                        : "danger"
                  }
                  dot
                >
                  {inspectResult.status === "ready"
                    ? inspectResult.existing_backend_id
                      ? "地址已存在"
                      : "检测通过"
                    : inspectResult.status === "auth_required"
                      ? "需要认证"
                      : inspectResult.status === "auth_failed"
                        ? "认证失败"
                        : inspectResult.status === "incompatible"
                          ? "协议不兼容"
                          : inspectResult.status === "gpu_collision"
                            ? "GPU 冲突"
                            : "不可达"}
                </Badge>
                <span className="font-mono text-muted-foreground">
                  {inspectResult.normalized_url}
                </span>
                <span className="font-sans tabular-nums text-muted-foreground">
                  {inspectResult.latency_ms} ms
                </span>
              </div>

              {inspectResult.message && (
                <p className="m-0 text-xs text-status-danger">{inspectResult.message}</p>
              )}

              {inspectResult.existing_backend_id && (
                <p className="m-0 text-xs text-status-caution">
                  该地址已连接为「{inspectResult.existing_backend_name ?? "现有服务"}
                  」，无需重复注册。
                </p>
              )}

              {inspectResult.missing_capabilities.length > 0 && (
                <ul className="m-0 list-disc pl-4 text-xs text-status-danger">
                  {inspectResult.missing_capabilities.map((cap, idx) => (
                    <li key={idx}>{cap}</li>
                  ))}
                </ul>
              )}

              {inspectResult.status === "ready" && (
                <div className="flex flex-col gap-1.5">
                  <div className="flex flex-wrap items-center gap-3 text-muted-foreground">
                    <span>
                      识别名称：
                      <strong className="font-medium text-foreground">
                        {inspectResult.suggested_name}
                      </strong>
                    </span>
                    {inspectResult.version && (
                      <span>
                        版本：
                        <span className="font-mono text-foreground">{inspectResult.version}</span>
                      </span>
                    )}
                    {inspectResult.device && (
                      <span>
                        设备：
                        <span className="font-mono text-foreground">{inspectResult.device}</span>
                      </span>
                    )}
                    <span>
                      模式：
                      <span className="text-foreground">
                        {inspectResult.registration_mode === "direct_plugin"
                          ? "直连推理插件"
                          : "外部推理服务"}
                      </span>
                    </span>
                  </div>
                  {inspectResult.models.length > 0 && (
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="text-muted-foreground">可用模型：</span>
                      {inspectResult.models.map((m, idx) => (
                        <Badge key={idx} variant="outline">
                          {String(m.display_name ?? m.id ?? `model-${idx + 1}`)}
                        </Badge>
                      ))}
                    </div>
                  )}
                  {inspectResult.strict_auth_required && (
                    <p className="m-0 text-xs text-status-caution">
                      当前为严格模式，请填写访问令牌后再提交连接。
                    </p>
                  )}
                </div>
              )}
            </div>
          )}

          {projects.length > 0 && (
            <div>
              <label htmlFor={projectIdField} className={REGISTER_LABEL_CLASS}>
                连接后为指定项目启用（可选）
              </label>
              <select
                id={projectIdField}
                value={selectedProjectId}
                onChange={(e) => setSelectedProjectId(e.target.value)}
                aria-describedby={`${projectIdField}-hint`}
                className={REGISTER_SELECT_CLASS}
              >
                <option value="">仅全局注册，暂不绑定项目</option>
                {projects.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </select>
              <p id={`${projectIdField}-hint`} className={REGISTER_HINT_CLASS}>
                留空则只注册到全局服务列表，不自动开放给任何项目。
              </p>
            </div>
          )}

          <div className="border-t border-border pt-3">
            <button
              type="button"
              onClick={() => setAdvancedOpen((prev) => !prev)}
              className="flex w-full items-center justify-between text-left text-xs font-medium text-muted-foreground hover:text-foreground"
            >
              <span>高级选项（名称、认证令牌、并发与直连插件元数据）</span>
              <Icon name={advancedOpen ? "chevDown" : "chevRight"} size={14} />
            </button>

            {advancedOpen && (
              <div className="mt-3 flex flex-col gap-3">
                <div>
                  <label htmlFor={nameId} className={REGISTER_LABEL_CLASS}>
                    自定义名称（留空自动从服务识别）
                  </label>
                  <Input
                    id={nameId}
                    value={customName}
                    maxLength={120}
                    placeholder="留空自动使用服务声明名称或地址"
                    onChange={(e) => setCustomName(e.target.value)}
                  />
                </div>

                {!tokenVisible && (
                  <div>
                    <div className="mb-1 flex items-center justify-between gap-2">
                      <label htmlFor={tokenId} className={cn(REGISTER_LABEL_CLASS, "mb-0")}>
                        访问令牌（选填）
                      </label>
                      <Button type="button" variant="ghost" size="sm" onClick={handleGenerateToken}>
                        生成高熵令牌
                      </Button>
                    </div>
                    <Input
                      id={tokenId}
                      type="password"
                      value={authToken}
                      maxLength={512}
                      placeholder="无认证内网服务可留空"
                      onChange={(e) => setAuthToken(e.target.value)}
                      className="font-mono"
                    />
                  </div>
                )}

                <div className="grid grid-cols-2 gap-3 max-sm:grid-cols-1">
                  <div>
                    <label htmlFor={maxCcId} className={REGISTER_LABEL_CLASS}>
                      最大并发请求数（1–32）
                    </label>
                    <Input
                      id={maxCcId}
                      type="number"
                      min={1}
                      max={32}
                      value={maxConcurrency}
                      placeholder="默认 4"
                      onChange={(e) => setMaxConcurrency(e.target.value)}
                    />
                    {errors.maxConcurrency && (
                      <p className={REGISTER_FIELD_ERROR_CLASS}>{errors.maxConcurrency}</p>
                    )}
                  </div>
                  <SourceTierField id={tierId} value={sourceTier} onChange={setSourceTier} />
                </div>

                <div>
                  <label htmlFor={descId} className={REGISTER_LABEL_CLASS}>
                    简介（直连插件可选）
                  </label>
                  <textarea
                    id={descId}
                    rows={2}
                    maxLength={280}
                    value={description}
                    onChange={(e) => setDescription(e.target.value)}
                    className={REGISTER_TEXTAREA_CLASS}
                  />
                </div>

                <div className="grid grid-cols-3 gap-2 max-sm:grid-cols-1">
                  <div>
                    <label htmlFor={hpId} className={REGISTER_LABEL_CLASS}>
                      主页 HTTPS
                    </label>
                    <Input
                      id={hpId}
                      value={homepage}
                      onChange={(e) => setHomepage(e.target.value)}
                      className="font-mono"
                    />
                    {errors.homepage && (
                      <p className={REGISTER_FIELD_ERROR_CLASS}>{errors.homepage}</p>
                    )}
                  </div>
                  <div>
                    <label htmlFor={pubId} className={REGISTER_LABEL_CLASS}>
                      发布者
                    </label>
                    <Input
                      id={pubId}
                      value={publisher}
                      onChange={(e) => setPublisher(e.target.value)}
                    />
                  </div>
                  <div>
                    <label htmlFor={licId} className={REGISTER_LABEL_CLASS}>
                      许可证
                    </label>
                    <Input
                      id={licId}
                      value={license}
                      onChange={(e) => setLicense(e.target.value)}
                    />
                  </div>
                </div>

                <div>
                  <label htmlFor={assetShaId} className={REGISTER_LABEL_CLASS}>
                    资产清单 SHA-256（直连插件可选）
                  </label>
                  <Input
                    id={assetShaId}
                    value={assetManifestSha256}
                    onChange={(e) => setAssetManifestSha256(e.target.value)}
                    placeholder="64 位小写十六进制"
                    className="font-mono"
                  />
                  {errors.assetManifestSha256 && (
                    <p className={REGISTER_FIELD_ERROR_CLASS}>{errors.assetManifestSha256}</p>
                  )}
                </div>

                {compatRows.length > 0 && (
                  <div className="flex flex-col gap-2 border-t border-border pt-2">
                    <div className="text-xs font-medium text-foreground">
                      受控模型回流兼容项（直连插件）
                    </div>
                    {compatRows.map((row) => (
                      <div key={row.rowKey} className="grid grid-cols-[1fr_1fr_92px_auto] gap-2">
                        <Input
                          value={row.framework}
                          placeholder="framework"
                          onChange={(e) =>
                            setCompatRows((prev) =>
                              prev.map((r) =>
                                r.rowKey === row.rowKey ? { ...r, framework: e.target.value } : r,
                              ),
                            )
                          }
                        />
                        <Input
                          value={row.format}
                          placeholder="format"
                          onChange={(e) =>
                            setCompatRows((prev) =>
                              prev.map((r) =>
                                r.rowKey === row.rowKey ? { ...r, format: e.target.value } : r,
                              ),
                            )
                          }
                        />
                        <select
                          value={row.runtime_device}
                          onChange={(e) =>
                            setCompatRows((prev) =>
                              prev.map((r) =>
                                r.rowKey === row.rowKey
                                  ? {
                                      ...r,
                                      runtime_device: e.target.value === "cuda" ? "cuda" : "cpu",
                                    }
                                  : r,
                              ),
                            )
                          }
                          className={REGISTER_SELECT_CLASS}
                        >
                          <option value="cpu">cpu</option>
                          <option value="cuda">cuda</option>
                        </select>
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          onClick={() =>
                            setCompatRows((prev) => prev.filter((r) => r.rowKey !== row.rowKey))
                          }
                        >
                          移除
                        </Button>
                      </div>
                    ))}
                    <label
                      htmlFor={evalId}
                      className="flex items-center gap-2 text-xs text-foreground"
                    >
                      <Checkbox
                        id={evalId}
                        checked={approvedManagedEvaluation}
                        onCheckedChange={(checked) =>
                          setApprovedManagedEvaluation(checked === true)
                        }
                        disabled={!hasValidCompatibility}
                      />
                      允许该插件执行受控自动评估
                    </label>
                    {errors.compat && <p className={REGISTER_FIELD_ERROR_CLASS}>{errors.compat}</p>}
                  </div>
                )}
              </div>
            )}
          </div>
        </form>
      )}
    </Modal>
  );
}

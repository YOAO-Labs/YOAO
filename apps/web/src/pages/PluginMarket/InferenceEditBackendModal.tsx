import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { clsx } from "clsx";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";

import {
  adminInferencePluginsApi,
  formatInferencePluginError,
  INFERENCE_PLUGIN_INSTALLATIONS_QUERY_KEY,
  type PluginInstallation,
} from "@/api/adminInferencePlugins";
import {
  adminMlIntegrationsApi,
  type GlobalBackendItem,
  type GPUConfigDiagnostic,
  type MLBackendAuthMethod,
  type MLBackendRegistryUpdatePayload,
  type ProbeResponse,
} from "@/api/adminMlIntegrations";
import { Button } from "@/components/ui/Button";
import { CopyValueButton } from "@/components/ui/CopyValueButton";
import { CopyableError } from "@/components/ui/CopyableError";
import { Icon } from "@/components/ui/Icon";
import { InfoHint } from "@/components/ui/InfoHint";
import { Modal } from "@/components/ui/Modal";
import { useToastStore } from "@/components/ui/Toast";
import { formatGpuResourceLabel } from "@/pages/ModelMarket/registry/registryModel";
import {
  invalidateRegistryQueries,
  useDrainPoolMember,
  useUpdateRegistry,
} from "@/pages/ModelMarket/useGlobalRegistry";
import { gpuSchedulingModeLabel } from "@/utils/inferenceErrorCopy";

import { scrubSecret } from "./pluginRegisterFormHelpers";

export interface GlobalRegistryEditTarget {
  id: string;
  name: string;
  url: string;
  auth_method: string;
  gpu_resource_id: string | null;
  vram_budget_mb: number | null;
  eviction_priority: number;
  plugin?: {
    id: string;
    revision: number;
    active: boolean;
    executionMode?: "container" | "uv_venv" | "direct";
    maxConcurrency: number | null;
    activePoolId: string | null;
  };
}

export function registryEditTarget(
  backend: GlobalBackendItem,
  activePoolId: string | null,
  installation?: PluginInstallation,
): GlobalRegistryEditTarget {
  const embedded = backend.extra_params.plugin;
  const embeddedRecord =
    embedded &&
    typeof embedded === "object" &&
    "revision" in embedded &&
    typeof embedded.revision === "number" &&
    "installation_id" in embedded &&
    typeof embedded.installation_id === "string" &&
    "status" in embedded
      ? {
          installation_id: embedded.installation_id,
          revision: embedded.revision,
          status: String(embedded.status),
          execution_mode:
            "execution_mode" in embedded &&
            (embedded.execution_mode === "direct" ||
              embedded.execution_mode === "container" ||
              embedded.execution_mode === "uv_venv")
              ? embedded.execution_mode
              : installation?.execution_mode,
        }
      : installation
        ? {
            installation_id: installation.installation_id,
            revision: installation.revision,
            status: installation.status,
            execution_mode: installation.execution_mode ?? installation.manifest.execution_mode,
          }
        : undefined;
  const max = backend.extra_params.max_concurrency;
  return {
    id: backend.id,
    name: backend.name,
    url: backend.url,
    auth_method: backend.auth_method,
    gpu_resource_id: backend.gpu_resource_id,
    vram_budget_mb: backend.vram_budget_mb,
    eviction_priority: backend.eviction_priority ?? 0,
    plugin: embeddedRecord && {
      id: embeddedRecord.installation_id,
      revision: embeddedRecord.revision,
      active: embeddedRecord.status === "active",
      executionMode: embeddedRecord.execution_mode,
      maxConcurrency: typeof max === "number" ? max : null,
      activePoolId,
    },
  };
}

interface Props {
  open: boolean;
  backend: GlobalRegistryEditTarget;
  onDeploy?: () => void;
  onClose: () => void;
}

const LABEL_CLASS = "mb-1.5 block text-xs font-medium text-foreground";
const INPUT_CLASS =
  "box-border h-(--sc-ctrl-h-md) w-full min-w-0 rounded-md border border-input bg-card px-(--sc-ctrl-px-md-icon) py-0 text-sm leading-none text-foreground aria-invalid:border-destructive disabled:opacity-50";

const HELP_CLASS = "mt-1 text-xs leading-normal text-muted-foreground";

type Field =
  | "name"
  | "url"
  | "auth-token"
  | "max-concurrency"
  | "vram-budget"
  | "eviction-priority"
  | "extra";

export function InferenceEditBackendModal({ open, backend, onClose, onDeploy }: Props): ReactNode {
  const pushToast = useToastStore((s) => s.push);
  const formId = useId();
  const update = useUpdateRegistry();
  const plugin = backend.plugin;
  const showGpu = !plugin || !!backend.gpu_resource_id;
  const queryClient = useQueryClient();
  const drain = useDrainPoolMember();
  const scheduling = useMutation({
    mutationFn: ({
      id,
      policy,
    }: {
      id: string;
      policy: Parameters<typeof adminInferencePluginsApi.configureScheduling>[1];
    }) => adminInferencePluginsApi.configureScheduling(id, policy),
    onSettled: () => {
      invalidateRegistryQueries(queryClient);
      void queryClient.invalidateQueries({ queryKey: INFERENCE_PLUGIN_INSTALLATIONS_QUERY_KEY });
    },
  });

  const [pluginRevision, setPluginRevision] = useState(plugin?.revision ?? 1);
  const [name, setName] = useState(backend.name);
  const [url, setUrl] = useState(backend.url);
  const [authMethod, setAuthMethod] = useState<MLBackendAuthMethod>(
    (backend.auth_method as MLBackendAuthMethod) ?? "none",
  );
  const [authToken, setAuthToken] = useState("");
  const [directToken, setDirectToken] = useState("");
  const [updatingCreds, setUpdatingCreds] = useState(false);
  const [credsFeedback, setCredsFeedback] = useState<{
    kind: "success" | "error";
    message: string;
  } | null>(null);
  const [maxConcurrency, setMaxConcurrency] = useState(
    String(backend.plugin?.maxConcurrency ?? ""),
  );
  const [extraText, setExtraText] = useState("");
  const advancedRef = useRef<HTMLDetailsElement>(null);
  const [gpuResourceId, setGpuResourceId] = useState(backend.gpu_resource_id ?? "");
  const [vramBudgetMb, setVramBudgetMb] = useState(
    backend.vram_budget_mb == null ? "" : String(backend.vram_budget_mb),
  );
  const [evictionPriority, setEvictionPriority] = useState(String(backend.eviction_priority));
  const [gpuDiagnostics, setGpuDiagnostics] = useState<GPUConfigDiagnostic[]>([]);
  const [error, setError] = useState<{ field?: Field; message: string } | null>(null);

  function invalid(fieldKey: Field, message: string) {
    setError({ field: fieldKey, message });
  }

  useEffect(() => {
    if (!error?.field) return;
    if ((error.field === "extra" || error.field === "eviction-priority") && advancedRef.current)
      advancedRef.current.open = true;
    const input = document.getElementById(`global-backend-${error.field}`);
    input?.focus({ preventScroll: true });
    input?.parentElement?.scrollIntoView({ block: "nearest" });
  }, [error]);

  function field(key: Field, hint?: string) {
    const id = `global-backend-${key}`;
    return {
      id,
      "aria-invalid": error?.field === key,
      "aria-describedby": error?.field === key ? `${id}-error` : hint,
    };
  }

  function fieldError(key: Field) {
    return (
      error?.field === key && (
        <p
          role="alert"
          id={`global-backend-${key}-error`}
          className="mt-1 text-xs text-status-danger"
        >
          {error.message}
        </p>
      )
    );
  }

  const hintsQ = useQuery({
    queryKey: ["admin", "ml-integrations", "runtime-hints"],
    queryFn: () => adminMlIntegrationsApi.runtimeHints(),
    staleTime: Infinity,
    enabled: open && !plugin,
  });
  const urlPlaceholder = hintsQ.data?.ml_backend_default_url ?? "http://172.17.0.1:8001";
  const resourcesQ = useQuery({
    queryKey: ["admin", "ml-integrations", "gpu-resources"],
    queryFn: () => adminMlIntegrationsApi.gpuResources(),
    staleTime: 30_000,
    enabled: open && showGpu,
  });
  const resources = resourcesQ.data?.resources ?? [];
  const selectedResource = resources.find((resource) => resource.gpu_resource_id === gpuResourceId);
  const hasUnknownCurrentResource =
    !!gpuResourceId &&
    !resourcesQ.isLoading &&
    !selectedResource &&
    backend.gpu_resource_id === gpuResourceId;

  const [probing, setProbing] = useState(false);
  const [probeResult, setProbeResult] = useState<ProbeResponse | null>(null);

  const probeSequence = useRef(0);
  useEffect(() => {
    probeSequence.current++;
    setProbeResult(null);
    setProbing(false);
  }, [url, authMethod, authToken, open]);

  const onProbe = async () => {
    const sequence = ++probeSequence.current;
    const trimmedUrl = url.trim();
    if (!trimmedUrl) {
      setProbeResult({ ok: false, latency_ms: 0, error: "请先填 URL" });
      return;
    }
    if (!/^https?:\/\//i.test(trimmedUrl)) {
      setProbeResult({ ok: false, latency_ms: 0, error: "URL 需 http(s):// 开头" });
      return;
    }
    setProbing(true);
    setProbeResult(null);
    try {
      const res = await adminMlIntegrationsApi.probe({
        url: trimmedUrl,
        auth_method: authMethod as "none" | "token",
        auth_token: authMethod === "token" && authToken.trim() ? authToken.trim() : null,
      });
      if (sequence === probeSequence.current) setProbeResult(res);
    } catch (e) {
      if (sequence === probeSequence.current)
        setProbeResult({ ok: false, latency_ms: 0, error: (e as Error).message ?? "请求失败" });
    } finally {
      if (sequence === probeSequence.current) setProbing(false);
    }
  };

  useEffect(() => {
    if (!open) return;
    setError(null);
    setGpuDiagnostics([]);
    setProbeResult(null);
    setPluginRevision(backend.plugin?.revision ?? 1);
    setName(backend.name);
    setUrl(backend.url);
    setAuthMethod((backend.auth_method as MLBackendAuthMethod) ?? "none");
    setAuthToken("");
    setDirectToken("");
    setCredsFeedback(null);
    setMaxConcurrency(String(backend.plugin?.maxConcurrency ?? ""));
    setExtraText("");
    if (advancedRef.current) advancedRef.current.open = false;
    setGpuResourceId(backend.gpu_resource_id ?? "");
    setVramBudgetMb(backend.vram_budget_mb == null ? "" : String(backend.vram_budget_mb));
    setEvictionPriority(String(backend.eviction_priority));
  }, [open, backend]);

  const handleUpdateDirectCredentials = async () => {
    if (!plugin || plugin.executionMode !== "direct") return;
    const trimmedToken = directToken.trim();
    setUpdatingCreds(true);
    setCredsFeedback(null);
    try {
      const updated = await adminInferencePluginsApi.updateDirectCredentials(plugin.id, {
        expected_revision: pluginRevision,
        auth_token: trimmedToken || null,
      });
      setPluginRevision(updated.installation.revision);
      setDirectToken("");
      invalidateRegistryQueries(queryClient);
      void queryClient.invalidateQueries({ queryKey: INFERENCE_PLUGIN_INSTALLATIONS_QUERY_KEY });
      setCredsFeedback({ kind: "success", message: "访问凭据已通过探活验证并更新。" });
      pushToast({ msg: `已更新「${backend.name}」的访问凭据`, kind: "success" });
    } catch (err) {
      setCredsFeedback({
        kind: "error",
        message: scrubSecret(formatInferencePluginError(err), trimmedToken),
      });
    } finally {
      setUpdatingCreds(false);
    }
  };

  const submitting = update.isPending || scheduling.isPending || drain.isPending || updatingCreds;
  const parsedBudget = Number(vramBudgetMb);
  const previousBudgetOnResource =
    backend.gpu_resource_id === gpuResourceId ? (backend.vram_budget_mb ?? 0) : 0;
  const projectedClaimedBudget = selectedResource
    ? selectedResource.claimed_budget_mb -
      previousBudgetOnResource +
      (Number.isInteger(parsedBudget) && parsedBudget > 0 ? parsedBudget : 0)
    : null;
  const projectedOversubscribed =
    selectedResource != null &&
    projectedClaimedBudget != null &&
    projectedClaimedBudget > selectedResource.allocatable_mb;

  const gpuChanged =
    gpuResourceId !== (backend.gpu_resource_id ?? "") ||
    (gpuResourceId && parsedBudget !== backend.vram_budget_mb) ||
    Number(evictionPriority) !== backend.eviction_priority;
  const scheduleChanged =
    gpuChanged || (maxConcurrency !== "" && Number(maxConcurrency) !== plugin?.maxConcurrency);

  const onSubmit = async () => {
    setError(null);
    setGpuDiagnostics([]);
    const trimmedName = name.trim();
    const trimmedUrl = url.trim();
    if (!trimmedName) {
      invalid("name", "名称不能为空");
      return;
    }
    if (!trimmedUrl) {
      invalid("url", "URL 不能为空");
      return;
    }
    if (!/^https?:\/\//i.test(trimmedUrl)) {
      invalid("url", "URL 需以 http:// 或 https:// 开头");
      return;
    }

    const priority = Number(evictionPriority);
    if (!Number.isInteger(priority) || priority < -2_147_483_648 || priority > 2_147_483_647) {
      invalid("eviction-priority", "驱逐优先级需为 32 位整数");
      return;
    }

    let budget: number | null = null;
    if (gpuResourceId) {
      budget = Number(vramBudgetMb);
      if (!Number.isInteger(budget) || budget < 1 || budget > 2_147_483_647) {
        invalid("vram-budget", "选择 GPU 资源后，显存预算需为正整数 MiB");
        return;
      }
      if (selectedResource && budget > selectedResource.allocatable_mb) {
        invalid(
          "vram-budget",
          `显存预算 ${budget} MiB 超过该卡可分配容量 ${selectedResource.allocatable_mb} MiB`,
        );
        return;
      }
    }

    let extraParams: Record<string, unknown> | undefined;
    if (extraText.trim()) {
      try {
        const parsed = JSON.parse(extraText);
        if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
          throw new Error("extra_params 必须是 JSON 对象");
        }
        extraParams = parsed as Record<string, unknown>;
      } catch {
        invalid("extra", '请输入 JSON 对象，例如 {"threshold": 0.5}。');
        return;
      }
    }
    let limit: number | null = null;
    if (maxConcurrency.trim()) {
      const mc = Number(maxConcurrency);
      if (!Number.isInteger(mc) || mc < 1 || mc > 32) {
        invalid("max-concurrency", "请输入 1 到 32 之间的整数");
        return;
      }
      limit = mc;
      if (!plugin) extraParams = { ...extraParams, max_concurrency: mc };
    }

    const token = authMethod === "token" && authToken.trim() ? authToken.trim() : undefined;
    if (authMethod === "token" && !token && backend.auth_method !== "token") {
      invalid("auth-token", "请填写服务端使用的 Token；留空不会自动生成。");
      return;
    }

    try {
      if (plugin) {
        await scheduling.mutateAsync({
          id: plugin.id,
          policy: {
            expected_revision: pluginRevision,
            name: trimmedName,
            gpu_resource_id: backend.gpu_resource_id,
            vram_budget_mb: budget,
            eviction_priority: priority,
            max_concurrency: limit,
          },
        });
        pushToast({
          msg: "已保存实例配置",
          sub: scheduleChanged ? "请执行健康检查，确认就绪后恢复接流。" : undefined,
          kind: "success",
        });
        onClose();
        return;
      }
      const payload: MLBackendRegistryUpdatePayload = {
        name: trimmedName,
        url: trimmedUrl,
        auth_method: authMethod,
      };
      if (extraParams !== undefined) payload.extra_params = extraParams;
      if (token) payload.auth_token = token;
      if (gpuResourceId !== (backend.gpu_resource_id ?? "") || budget !== backend.vram_budget_mb) {
        payload.gpu_resource_id = gpuResourceId || null;
        payload.vram_budget_mb = budget;
      }
      if (priority !== backend.eviction_priority) payload.eviction_priority = priority;
      await update.mutateAsync({ id: backend.id, payload });
      pushToast({ msg: "已更新实例配置", kind: "success" });
      onClose();
    } catch (e) {
      const apiErr = e as {
        status?: number;
        message?: string;
        detailRaw?: {
          error_code?: string;
          message?: string;
          diagnostics?: GPUConfigDiagnostic[];
        };
      };
      const detail = apiErr.detailRaw;
      if (apiErr.status === 409) {
        if (detail?.error_code === "plugin_installation_conflict") {
          setError({ message: "实例已更新。请关闭后重新打开，核对最新配置再保存。" });
          return;
        }
        if (
          detail?.error_code === "plugin_pause_required" ||
          detail?.error_code === "plugin_work_pending" ||
          detail?.error_code === "plugin_gpu_not_idle" ||
          detail?.error_code === "plugin_not_active" ||
          detail?.error_code === "invalid_plugin_configuration"
        ) {
          setError({ message: formatInferencePluginError(e) });
          return;
        }
        setError({
          message:
            detail?.error_code === "gpu_backend_active"
              ? detail.message ||
                "模型服务仍有活动工作，请先停止接收新工作，等待活动工作实际结束并卸载模型后再修改 GPU 资源配置"
              : detail?.message || apiErr.message || "该 URL 已被注册，请换用其他地址",
        });
        return;
      }
      if (apiErr.status === 422 && detail?.error_code === "gpu_config_invalid") {
        setGpuDiagnostics(detail.diagnostics ?? []);
        setError({ message: detail.message || "请按提示修正 GPU 资源配置" });
        return;
      }
      setError({ message: apiErr.message || "保存失败，请检查连接后重试" });
    }
  };

  const pausePool = plugin?.activePoolId;
  const paused = drain.isSuccess && drain.variables.registryId === backend.id;

  return (
    <Modal
      open={open}
      onClose={submitting ? () => {} : onClose}
      title={`编辑实例 · ${backend.name}`}
      width={680}
      footer={
        <div className="flex flex-wrap items-center justify-end gap-2">
          {error && !error.field && (
            <div
              role="alert"
              className="mr-auto min-w-0 basis-80 text-xs text-status-danger [overflow-wrap:anywhere]"
            >
              <CopyableError message={error.message} />
            </div>
          )}
          <Button type="button" variant="ghost" onClick={onClose} disabled={submitting}>
            取消
          </Button>
          <Button
            type="submit"
            form={formId}
            variant="primary"
            disabled={submitting || plugin?.active === false}
          >
            {submitting ? "保存中…" : "保存"}
          </Button>
        </div>
      }
    >
      <form
        id={formId}
        noValidate
        className="flex min-w-0 flex-col gap-4 [overflow-wrap:anywhere]"
        onSubmit={(event) => {
          event.preventDefault();
          if (!submitting) void onSubmit();
        }}
        onChange={(event) => {
          if (
            error &&
            (!error.field ||
              (event.target instanceof HTMLElement &&
                event.target.id === `global-backend-${error.field}`))
          )
            setError(null);
        }}
      >
        <fieldset className="m-0 grid min-w-0 grid-cols-1 gap-3 border-0 p-0 sm:grid-cols-[minmax(0,1fr)_minmax(0,2fr)]">
          <legend className="mb-3 text-sm font-medium">{plugin ? "实例信息" : "连接与认证"}</legend>
          <div>
            <label
              htmlFor="global-backend-name"
              className={clsx(LABEL_CLASS, "sm:flex sm:h-6 sm:items-center")}
            >
              实例名称
            </label>
            <input
              {...field("name")}
              className={INPUT_CLASS}
              value={name}
              onChange={(e) => setName(e.target.value)}
              maxLength={plugin ? 255 : 120}
            />
            {fieldError("name")}
          </div>
          <div>
            <div className="mb-1.5 flex items-center gap-1 text-xs font-medium">
              <label htmlFor="global-backend-url">服务地址</label>
              <InfoHint
                kind="help"
                label="查看地址与能力探测说明"
                content="使用平台可访问的 HTTP 或 HTTPS 地址。容器访问宿主机请用宿主机 IP，裸机可用 127.0.0.1。平台从 /setup 自动读取标注和追踪能力。"
              />
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <input
                {...field("url")}
                readOnly={!!plugin}
                type="url"
                placeholder={urlPlaceholder}
                value={url}
                onChange={(e) => setUrl(e.target.value)}
                className={clsx(INPUT_CLASS, "min-w-0 flex-1 basis-48")}
              />
              {!plugin && (
                <Button type="button" size="sm" onClick={onProbe} disabled={probing}>
                  {probing ? "测试中…" : "测试连接"}
                </Button>
              )}
            </div>
            {fieldError("url")}
            <div role="status">
              {probeResult && (
                <span
                  className={clsx(
                    "inline-flex items-center gap-1 text-xs",
                    probeResult.ok ? "text-status-positive" : "text-status-danger",
                  )}
                >
                  <Icon name={probeResult.ok ? "check" : "warning"} size={11} />
                  {probeResult.ok ? (
                    <>
                      端点可访问（{probeResult.latency_ms}ms
                      {probeResult.model_version ? `, ${probeResult.model_version}` : ""}）
                    </>
                  ) : (
                    <>
                      请检查地址和认证信息后重试：
                      <CopyableError message={probeResult.error ?? "未知错误"} />
                    </>
                  )}
                </span>
              )}
            </div>
          </div>
          {plugin ? (
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground sm:col-span-2">
              <span>
                {plugin.executionMode === "direct"
                  ? "地址和物理 GPU 由服务部署决定；外部直连服务支持在下方原地更新访问凭据。"
                  : "地址、认证和物理 GPU 由部署决定，换卡需部署新实例。"}
              </span>
              {onDeploy && (
                <Button
                  type="button"
                  size="xs"
                  onClick={() => {
                    onClose();
                    onDeploy();
                  }}
                >
                  部署新实例
                </Button>
              )}
            </div>
          ) : (
            <div>
              <label htmlFor="global-backend-auth-method" className={LABEL_CLASS}>
                认证方式
              </label>
              <select
                id="global-backend-auth-method"
                value={authMethod}
                aria-describedby="global-backend-auth-method-help"
                onChange={(e) => setAuthMethod(e.target.value as MLBackendAuthMethod)}
                className={INPUT_CLASS}
              >
                <option value="none">无认证</option>
                <option value="token">手动 Token</option>
              </select>
              <p id="global-backend-auth-method-help" className={HELP_CLASS}>
                严格安全模式下需选择手动 Token 认证。
              </p>
            </div>
          )}
          {!plugin && authMethod === "token" && (
            <div>
              <label htmlFor="global-backend-auth-token" className={LABEL_CLASS}>
                Token
              </label>
              <input
                {...field("auth-token", "global-backend-auth-help")}
                type="password"
                autoComplete="new-password"
                value={authToken}
                onChange={(e) => setAuthToken(e.target.value)}
                className={INPUT_CLASS}
              />
              <div className={HELP_CLASS} id="global-backend-auth-help">
                {backend.auth_method === "token"
                  ? "留空保留原值，测试连接不会使用已保存的 Token。"
                  : "请填写与服务端相同的 Token。"}
                YOLO 模型回流需至少 32 个字符，并与 YOLO_MANAGED_MODELS_TOKEN 一致。
              </div>
              {fieldError("auth-token")}
            </div>
          )}
        </fieldset>

        {plugin && plugin.executionMode === "direct" && (
          <section
            aria-label="更新访问凭据"
            className="flex min-w-0 flex-col gap-2 border-t border-border pt-3"
          >
            <h3 className="m-0 text-sm font-medium">更新访问凭据</h3>
            <div className="flex flex-wrap items-end gap-2">
              <div className="min-w-0 flex-1 basis-56">
                <label htmlFor="global-backend-direct-token" className={LABEL_CLASS}>
                  新的 Bearer Token
                </label>
                <input
                  id="global-backend-direct-token"
                  type="password"
                  autoComplete="new-password"
                  value={directToken}
                  onChange={(e) => {
                    setDirectToken(e.target.value);
                    setCredsFeedback(null);
                  }}
                  placeholder="填写新令牌（非严格模式留空可清除）"
                  aria-describedby="global-backend-direct-token-help"
                  className={clsx(INPUT_CLASS, "font-mono")}
                />
              </div>
              <Button
                type="button"
                size="sm"
                variant="default"
                disabled={submitting}
                onClick={() => void handleUpdateDirectCredentials()}
              >
                {updatingCreds ? "验证并更新中…" : "验证并更新凭据"}
              </Button>
            </div>
            <p id="global-backend-direct-token-help" className={HELP_CLASS}>
              提交前会先向目标服务实时探活，探测失败不会覆盖现有已保存凭据。
            </p>
            {credsFeedback && (
              <div
                role={credsFeedback.kind === "error" ? "alert" : "status"}
                className={clsx(
                  "text-xs",
                  credsFeedback.kind === "error" ? "text-status-danger" : "text-status-positive",
                )}
              >
                {credsFeedback.message}
              </div>
            )}
          </section>
        )}

        <section className="flex min-w-0 flex-col gap-3 border-t border-border pt-3">
          {showGpu && <h3 className="m-0 text-sm font-medium">GPU 与并发</h3>}
          <div
            className={clsx(
              "grid grid-cols-1 gap-3",
              showGpu && "sm:grid-cols-[minmax(0,1.6fr)_minmax(0,1fr)_minmax(0,1fr)]",
            )}
          >
            {showGpu && (
              <>
                <div className="min-w-0">
                  <label htmlFor="global-backend-gpu-resource" className={LABEL_CLASS}>
                    物理 GPU
                  </label>
                  <select
                    id="global-backend-gpu-resource"
                    disabled={!!plugin}
                    aria-describedby="global-backend-gpu-help"
                    value={gpuResourceId}
                    className={INPUT_CLASS}
                    onChange={(e) => {
                      setGpuResourceId(e.target.value);
                      setGpuDiagnostics([]);
                      if (!e.target.value) {
                        setVramBudgetMb("");
                        setError(null);
                      }
                    }}
                  >
                    <option value="">未声明 GPU</option>
                    {gpuResourceId && !selectedResource && (
                      <option value={gpuResourceId}>{gpuResourceId}</option>
                    )}
                    {resources.map(({ gpu_resource_id: id }) => (
                      <option key={id} value={id}>
                        {formatGpuResourceLabel(id)}
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <label htmlFor="global-backend-vram-budget" className={LABEL_CLASS}>
                    显存预算（MiB）
                  </label>
                  <input
                    {...field("vram-budget", "global-backend-gpu-help")}
                    className={INPUT_CLASS}
                    type="number"
                    min={1}
                    max={selectedResource?.allocatable_mb ?? 2_147_483_647}
                    disabled={!gpuResourceId}
                    value={vramBudgetMb}
                    onChange={(e) => {
                      setVramBudgetMb(e.target.value);
                      setGpuDiagnostics([]);
                    }}
                  />
                  {fieldError("vram-budget")}
                </div>
              </>
            )}
            <div>
              <label htmlFor="global-backend-max-concurrency" className={LABEL_CLASS}>
                最大并发
              </label>
              <input
                {...field("max-concurrency", "global-backend-concurrency-help")}
                className={INPUT_CLASS}
                type="number"
                min={1}
                max={32}
                value={maxConcurrency}
                onChange={(e) => setMaxConcurrency(e.target.value)}
              />
              <div id="global-backend-concurrency-help" className={HELP_CLASS}>
                1 至 32，留空保持原值。
                {plugin && plugin.maxConcurrency == null && "当前使用默认值 4。"}
              </div>
              {fieldError("max-concurrency")}
            </div>
          </div>
          {showGpu && (
            <div
              id="global-backend-gpu-help"
              className="flex flex-col gap-1 text-xs text-muted-foreground"
            >
              {resourcesQ.isLoading && <span role="status">正在读取 GPU 配置…</span>}
              {resourcesQ.isError && (
                <div role="alert" className="text-status-danger">
                  GPU 配置加载失败。
                  <Button type="button" size="xs" onClick={() => void resourcesQ.refetch()}>
                    重试
                  </Button>
                </div>
              )}
              {gpuResourceId ? (
                <>
                  {selectedResource && (
                    <span>
                      可分配 {selectedResource.allocatable_mb.toLocaleString("zh-CN")} MiB · 已声明{" "}
                      {selectedResource.claimed_budget_mb.toLocaleString("zh-CN")} MiB ·{" "}
                      {gpuSchedulingModeLabel(selectedResource.effective_mode)}
                      {selectedResource.desired_mode !== selectedResource.effective_mode &&
                        " · 尚未同步"}
                    </span>
                  )}
                  {hasUnknownCurrentResource && !resourcesQ.isError && (
                    <span className="text-status-caution">
                      原 GPU 已不在配置中，{plugin ? "请检查部署节点配置。" : "请重新选择。"}
                    </span>
                  )}
                  <details>
                    <summary className="w-fit cursor-pointer">查看 GPU 标识与预算说明</summary>
                    <div className="flex items-center gap-1">
                      <span className="min-w-0 break-all font-mono">{gpuResourceId}</span>
                      <CopyValueButton value={gpuResourceId} kind="id" label="复制 GPU 标识" />
                    </div>
                    预算应覆盖同时运行的模型、临时缓冲和安全余量。
                  </details>
                </>
              ) : (
                <span>未声明不代表使用 CPU。平台不会从容器设备或服务地址推断物理 GPU。</span>
              )}
            </div>
          )}
          {plugin && !plugin.active ? (
            <div role="status" className="text-xs text-status-caution">
              请先启用实例，再修改配置。
            </div>
          ) : (
            (plugin ? scheduleChanged : gpuChanged) && (
              <div
                role="status"
                className="flex flex-wrap items-center gap-2 text-xs text-status-caution"
              >
                <span>
                  {paused ? "已暂停接流。" : plugin && !pausePool ? "" : "请先暂停接流，"}
                  等待在途任务结束
                  {gpuResourceId ? "并卸载模型" : ""}后再保存。保存后需手动恢复接流。
                </span>
                {pausePool && !paused && (
                  <Button
                    type="button"
                    size="xs"
                    disabled={submitting}
                    onClick={() => {
                      drain.mutate(
                        { poolId: pausePool, registryId: backend.id },
                        {
                          onSuccess: () => setError(null),
                          onError: (err) => setError({ message: `暂停接流失败：${err.message}` }),
                        },
                      );
                    }}
                  >
                    暂停接流
                  </Button>
                )}
              </div>
            )
          )}
          {projectedOversubscribed && (
            <div className="text-xs text-status-caution">
              保存后该卡静态预算合计预计为 {projectedClaimedBudget}{" "}
              MiB，超过可分配容量；这是允许驱逐的弹性超售告警，不会阻止保存。
            </div>
          )}
          {gpuDiagnostics.length > 0 && (
            <ul className="m-0 flex list-none flex-col gap-1 p-0 text-xs text-status-danger">
              {gpuDiagnostics.map((diagnostic, index) => (
                <li key={`${diagnostic.code}-${diagnostic.field ?? ""}-${index}`}>
                  <CopyableError
                    message={`${diagnostic.field ? `${diagnostic.field}：` : ""}${diagnostic.message}`}
                  />
                </li>
              ))}
            </ul>
          )}
        </section>
        {(!plugin || gpuResourceId) && (
          <details ref={advancedRef} className="border-t border-border pt-3">
            <summary className="w-fit cursor-pointer text-sm font-medium">
              高级配置{" "}
              <span className="ml-1 text-xs font-normal text-muted-foreground">
                {plugin ? "驱逐优先级" : "驱逐优先级、额外参数"}
              </span>
            </summary>
            <div className="mt-3 grid gap-3 sm:grid-cols-[minmax(0,1fr)_minmax(0,2fr)]">
              <div>
                <label className={LABEL_CLASS} htmlFor="global-backend-eviction-priority">
                  驱逐优先级
                </label>
                <input
                  {...field("eviction-priority", "eviction-help")}
                  type="number"
                  className={INPUT_CLASS}
                  min={-2147483648}
                  max={2147483647}
                  value={evictionPriority}
                  onChange={(e) => setEvictionPriority(e.target.value)}
                />
                <div id="eviction-help" className={HELP_CLASS}>
                  值越大越晚被驱逐，不影响请求排队。
                </div>
                {fieldError("eviction-priority")}
              </div>
              {!plugin && (
                <div>
                  <label htmlFor="global-backend-extra" className={LABEL_CLASS}>
                    额外参数（JSON）
                  </label>
                  <textarea
                    {...field("extra", "extra-help")}
                    rows={4}
                    className="w-full resize-y rounded-md border border-input bg-card px-(--sc-ctrl-px-md-icon) py-2 font-mono text-xs aria-invalid:border-destructive"
                    value={extraText}
                    onChange={(e) => setExtraText(e.target.value)}
                    placeholder='{ "model_size": "large" }'
                  />
                  <div id="extra-help" className={HELP_CLASS}>
                    留空保留现有参数。
                  </div>
                  {fieldError("extra")}
                </div>
              )}
            </div>
          </details>
        )}
      </form>
    </Modal>
  );
}

import { useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from "react";
import { useNavigate } from "react-router-dom";
import { useQuery, useQueryClient } from "@tanstack/react-query";

import {
  adminInferencePluginsApi,
  formatInferencePluginError,
  INFERENCE_PLUGIN_INSTALLATIONS_QUERY_KEY,
  type ManagedModelCompatibility,
} from "@/api/adminInferencePlugins";
import {
  adminMlIntegrationsApi,
  type InferenceConnectInspectResponse,
  type InferenceConnectNextStep,
  type InferenceConnectResponse,
} from "@/api/adminMlIntegrations";
import { ApiError } from "@/api/client";
import { mlBackendsApi } from "@/api/ml-backends";
import { pluginsApi, type ManageablePluginProjectItem } from "@/api/plugins";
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
import { useAuthStore } from "@/stores/authStore";

import {
  InferenceEditBackendModal,
  registryEditTarget,
  type GlobalRegistryEditTarget,
} from "./InferenceEditBackendModal";
import { PLUGIN_CATALOG_STATUS_QUERY_KEY, type PlatformRegisterPrefill } from "./pluginMarketTypes";

export { registryEditTarget, type GlobalRegistryEditTarget };
import {
  REGISTER_FIELD_ERROR_CLASS,
  REGISTER_HINT_CLASS,
  REGISTER_LABEL_CLASS,
  REGISTER_SELECT_CLASS,
  REGISTER_TEXTAREA_CLASS,
  RegisterPrefillSourceBanner,
  RegisterSubmitErrorAlert,
  scrubSecret,
  validatePublicHomepageUrl,
} from "./pluginRegisterFormHelpers";

export const TRIAL_BACKEND_STORAGE_PREFIX = "yoao:preannotate-trial-backend:";

interface CompatibilityDraftRow {
  rowKey: number;
  framework: string;
  format: string;
  runtime_device: "cpu" | "cuda";
}

type ConnectModalStep =
  | { kind: "form" }
  | { kind: "connected"; connection: InferenceConnectResponse };

interface ResumableUrlConflict {
  existingRegistryId: string;
  existingPoolId: string | null;
  existingBackendName: string | null;
  nextStep: InferenceConnectNextStep;
}

interface ParsedConnectFailure {
  errorCode?: string;
  missingCapabilities: string[];
  resumableConflict: ResumableUrlConflict | null;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function parseNextStep(raw: unknown, hasPool: boolean): InferenceConnectNextStep {
  if (
    raw === "ready" ||
    raw === "bind_project" ||
    raw === "check_health_then_bind" ||
    raw === "check_health"
  ) {
    return raw;
  }
  return hasPool ? "bind_project" : "check_health_then_bind";
}

function parseConnectFailure(err: unknown): ParsedConnectFailure {
  const detailRaw =
    err instanceof ApiError
      ? err.detailRaw
      : isPlainRecord(err)
        ? (err.detailRaw ?? err.detail)
        : undefined;
  if (!isPlainRecord(detailRaw)) {
    return { missingCapabilities: [], resumableConflict: null };
  }
  const errorCode =
    typeof detailRaw.error_code === "string"
      ? detailRaw.error_code
      : typeof detailRaw.code === "string"
        ? detailRaw.code
        : undefined;
  const missingCapabilities = Array.isArray(detailRaw.missing_capabilities)
    ? detailRaw.missing_capabilities.filter((cap): cap is string => typeof cap === "string")
    : [];
  if (
    errorCode === "ml_backend_url_conflict" &&
    detailRaw.resumable === true &&
    typeof detailRaw.existing_registry_id === "string" &&
    detailRaw.existing_registry_id.length > 0
  ) {
    const existingPoolId =
      typeof detailRaw.existing_pool_id === "string" && detailRaw.existing_pool_id.length > 0
        ? detailRaw.existing_pool_id
        : null;
    const existingBackendName =
      typeof detailRaw.existing_backend_name === "string" &&
      detailRaw.existing_backend_name.length > 0
        ? detailRaw.existing_backend_name
        : null;
    return {
      errorCode,
      missingCapabilities,
      resumableConflict: {
        existingRegistryId: detailRaw.existing_registry_id,
        existingPoolId,
        existingBackendName,
        nextStep: parseNextStep(detailRaw.next_step, existingPoolId !== null),
      },
    };
  }
  return { errorCode, missingCapabilities, resumableConflict: null };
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

function normalizeAddressKey(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, "");
  if (!trimmed) return "";
  return (trimmed.includes("://") ? trimmed : `http://${trimmed}`).toLowerCase();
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

function inspectStatusBadgeLabel(result: InferenceConnectInspectResponse): string {
  switch (result.status) {
    case "ready":
      if (result.existing_backend_id) {
        return result.existing_resumable === false ? "地址冲突" : "已登记可续办";
      }
      return "检测通过";
    case "auth_required":
      return "需要认证";
    case "auth_failed":
      return "服务认证失败";
    case "incompatible":
      return "协议不兼容";
    case "gpu_collision":
      return "GPU 冲突";
    case "unreachable":
      return "不可达";
    default: {
      const _exhaustive: never = result.status;
      return _exhaustive;
    }
  }
}

function inspectStatusBadgeVariant(
  result: InferenceConnectInspectResponse,
): "success" | "warning" | "danger" {
  switch (result.status) {
    case "ready":
      if (!result.existing_backend_id) return "success";
      return result.existing_resumable === false ? "danger" : "warning";
    case "auth_required":
      return "warning";
    case "auth_failed":
    case "incompatible":
    case "gpu_collision":
    case "unreachable":
      return "danger";
    default: {
      const _exhaustive: never = result.status;
      return _exhaustive;
    }
  }
}

export interface ConnectInferenceServiceModalProps {
  open: boolean;
  backend?: GlobalRegistryEditTarget | null;
  prefill?: PlatformRegisterPrefill | null;
  defaultProjectId?: string | null;
  edition?: "team" | "personal";
  onDeploy?: () => void;
  onClose: () => void;
  onConnected?: (connected: InferenceConnectResponse) => void;
}

export function ConnectInferenceServiceModal({
  open,
  backend = null,
  prefill = null,
  defaultProjectId = null,
  edition: editionProp,
  onDeploy,
  onClose,
  onConnected,
}: ConnectInferenceServiceModalProps): ReactNode {
  if (backend) {
    return (
      <InferenceEditBackendModal
        open={open}
        backend={backend}
        onDeploy={onDeploy}
        onClose={onClose}
      />
    );
  }
  return (
    <ConnectInferenceServiceModalInner
      open={open}
      prefill={prefill}
      defaultProjectId={defaultProjectId}
      edition={editionProp}
      onClose={onClose}
      onConnected={onConnected}
    />
  );
}

function ConnectInferenceServiceModalInner({
  open,
  prefill = null,
  defaultProjectId = null,
  edition: editionProp,
  onClose,
  onConnected,
}: Omit<ConnectInferenceServiceModalProps, "backend" | "onDeploy">): ReactNode {
  const formId = useId();
  const idPrefix = useId();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const pushToast = useToastStore((s) => s.push);
  const userEdition = useAuthStore((s) => s.user?.edition);

  const [address, setAddress] = useState("");
  const [authToken, setAuthToken] = useState("");
  const [tokenVisible, setTokenVisible] = useState(false);
  const [authLockedAddressKey, setAuthLockedAddressKey] = useState<string | null>(null);
  const [customName, setCustomName] = useState("");
  const [selectedProjectIds, setSelectedProjectIds] = useState<string[]>([]);
  const [failedProjectEnables, setFailedProjectEnables] = useState<
    Array<{ id: string; name: string; error: string }>
  >([]);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [description, setDescription] = useState("");
  const [homepage, setHomepage] = useState("");
  const [publisher, setPublisher] = useState("");
  const [license, setLicense] = useState("");
  const [discoveredAssetManifestSha256, setDiscoveredAssetManifestSha256] = useState<string | null>(
    null,
  );
  const [compatRows, setCompatRows] = useState<CompatibilityDraftRow[]>([]);
  const [approvedManagedEvaluation, setApprovedManagedEvaluation] = useState(false);
  const [maxConcurrency, setMaxConcurrency] = useState("");
  const [generatedTokenNotice, setGeneratedTokenNotice] = useState(false);

  const [inspecting, setInspecting] = useState(false);
  const [inspectResult, setInspectResult] = useState<InferenceConnectInspectResponse | null>(null);
  const [inspectError, setInspectError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [pendingConflictResume, setPendingConflictResume] = useState<ResumableUrlConflict | null>(
    null,
  );
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [step, setStep] = useState<ConnectModalStep>({ kind: "form" });
  const [bindingProject, setBindingProject] = useState(false);
  const [disconnecting, setDisconnecting] = useState(false);

  const addressRef = useRef<HTMLInputElement | null>(null);
  const tokenRef = useRef<HTMLInputElement | null>(null);

  const connectedForQuery = step.kind === "connected" ? step.connection : null;
  const projectsQ = useQuery({
    queryKey: [
      "plugins",
      "manageable-projects",
      connectedForQuery?.registry_id ?? null,
      connectedForQuery?.pool_id ?? null,
      prefill?.name ?? null,
    ],
    queryFn: () =>
      pluginsApi.listManageableProjects(
        connectedForQuery
          ? {
              registry_id: connectedForQuery.registry_id,
              pool_id: connectedForQuery.pool_id,
            }
          : prefill?.name
            ? { plugin_id: prefill.name }
            : {},
      ),
    staleTime: 30_000,
    enabled: open,
  });

  const effectiveEdition: "team" | "personal" =
    projectsQ.data?.edition ?? editionProp ?? userEdition ?? "team";
  const isPersonalEdition = effectiveEdition === "personal";
  const selectedProjectId = selectedProjectIds[0] ?? "";

  useEffect(() => {
    if (!open) return;
    setAddress("");
    setAuthToken("");
    setTokenVisible(false);
    setAuthLockedAddressKey(null);
    setCustomName(prefill?.name ?? prefill?.displayName ?? "");
    setSelectedProjectIds(defaultProjectId ? [defaultProjectId] : []);
    setFailedProjectEnables([]);
    setAdvancedOpen(false);
    setDescription(prefill?.description ?? "");
    setHomepage(prefill?.homepage ?? "");
    setPublisher(prefill?.publisher ?? "");
    setLicense(prefill?.license ?? "");
    setDiscoveredAssetManifestSha256(null);
    setCompatRows([]);
    setApprovedManagedEvaluation(false);
    setMaxConcurrency("");
    setGeneratedTokenNotice(false);
    setInspecting(false);
    setInspectResult(null);
    setInspectError(null);
    setSubmitting(false);
    setSubmitError(null);
    setPendingConflictResume(null);
    setErrors({});
    setStep({ kind: "form" });
    setBindingProject(false);
    setDisconnecting(false);
  }, [open, prefill, defaultProjectId]);

  const hasValidCompatibility = compatRows.some((row) => row.framework.trim().length > 0);
  useEffect(() => {
    if (!hasValidCompatibility && approvedManagedEvaluation) {
      setApprovedManagedEvaluation(false);
    }
  }, [hasValidCompatibility, approvedManagedEvaluation]);

  const currentAddressKey = normalizeAddressKey(address);
  const authRequiredForTarget =
    authLockedAddressKey !== null &&
    currentAddressKey.length > 0 &&
    authLockedAddressKey === currentAddressKey;

  const invalidateAll = async (projectId?: string | null) => {
    invalidateRegistryQueries(queryClient);
    await queryClient.invalidateQueries({ queryKey: INFERENCE_PLUGIN_INSTALLATIONS_QUERY_KEY });
    await queryClient.invalidateQueries({ queryKey: PLUGIN_CATALOG_STATUS_QUERY_KEY });
    await queryClient.invalidateQueries({ queryKey: ["model-catalog"] });
    if (projectId) {
      await queryClient.invalidateQueries({ queryKey: ["ml-backends", projectId] });
      await queryClient.invalidateQueries({ queryKey: ["project", projectId] });
      await queryClient.invalidateQueries({ queryKey: ["projects"] });
    }
  };

  const validateTokenNoAnonymousDowngrade = (): string | null => {
    if (authToken.length > 0 && authToken.trim().length === 0) {
      return "访问令牌不能全为空白字符，请填写有效的 Bearer Token。";
    }
    if (authRequiredForTarget && authToken.trim().length === 0) {
      return "该服务需要有效的 Bearer Token，认证失败后不会降级为匿名连接。";
    }
    return null;
  };

  const revealAndFocusToken = (lockForCurrentAddress: boolean) => {
    if (lockForCurrentAddress && currentAddressKey) {
      setAuthLockedAddressKey(currentAddressKey);
    }
    setTokenVisible(true);
    setTimeout(() => tokenRef.current?.focus(), 0);
  };

  const handleGenerateToken = () => {
    setAuthToken(generateHighEntropyToken());
    setTokenVisible(true);
    setGeneratedTokenNotice(true);
    setErrors((prev) => {
      const next = { ...prev };
      delete next.token;
      return next;
    });
    setInspectResult(null);
    setInspectError(null);
  };

  const handleInspect = async () => {
    const addrErr = validateAddressInput(address);
    const tokenErr = validateTokenNoAnonymousDowngrade();
    if (addrErr || tokenErr) {
      setErrors((prev) => ({
        ...prev,
        ...(addrErr ? { address: addrErr } : {}),
        ...(tokenErr ? { token: tokenErr } : {}),
      }));
      if (addrErr) {
        addressRef.current?.focus();
      } else if (tokenErr) {
        revealAndFocusToken(false);
      }
      return;
    }
    setErrors((prev) => {
      const next = { ...prev };
      delete next.address;
      delete next.token;
      return next;
    });
    setInspecting(true);
    setInspectError(null);
    setSubmitError(null);
    setPendingConflictResume(null);
    const trimmedToken = authToken.trim();
    if (trimmedToken && currentAddressKey) {
      setAuthLockedAddressKey(currentAddressKey);
    }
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
        revealAndFocusToken(true);
      }
      if (result.status === "ready") {
        if (!customName.trim() && result.suggested_name) {
          setCustomName(result.suggested_name);
        }
        setDiscoveredAssetManifestSha256(result.asset_manifest_sha256 ?? null);
        if (result.managed_model_compatibility.length > 0 && compatRows.length === 0) {
          setCompatRows(
            result.managed_model_compatibility.map((entry, idx) => ({
              rowKey: idx + 1,
              framework: entry.framework,
              format: entry.format ?? "",
              runtime_device: entry.runtime_device === "cuda" ? "cuda" : "cpu",
            })),
          );
        }
      }
    } catch (err) {
      setInspectResult(null);
      const parsed = parseConnectFailure(err);
      if (
        parsed.errorCode === "inference_auth_required" ||
        parsed.errorCode === "inference_auth_failed" ||
        parsed.errorCode === "strict_mode_requires_auth"
      ) {
        revealAndFocusToken(true);
      }
      setInspectError(scrubSecret(formatInferencePluginError(err), trimmedToken));
    } finally {
      setInspecting(false);
    }
  };

  const enableExtraProjects = async (
    res: InferenceConnectResponse,
    targetProjectIds: string[],
    projectLookup: readonly ManageablePluginProjectItem[],
  ) => {
    const remaining = targetProjectIds.filter(
      (pid) => !(res.project_enabled && res.project_id === pid),
    );
    if (remaining.length === 0) {
      setFailedProjectEnables([]);
      return [];
    }
    const failures: Array<{ id: string; name: string; error: string }> = [];
    for (const pid of remaining) {
      try {
        if (res.pool_id) {
          await mlBackendsApi.setPoolEnablement(pid, res.pool_id, { enabled: true });
        } else {
          await mlBackendsApi.setEnablement(pid, res.registry_id, { enabled: true });
        }
        await invalidateAll(pid);
      } catch (err) {
        const name = projectLookup.find((p) => p.id === pid)?.name ?? pid;
        failures.push({ id: pid, name, error: formatInferencePluginError(err) });
      }
    }
    setFailedProjectEnables(failures);
    return failures;
  };

  const applyConnectedResponse = async (
    res: InferenceConnectResponse,
    requestedProjectIds: string[],
  ) => {
    const firstRequested = requestedProjectIds[0] ?? "";
    const effectiveProjectId = res.project_id ?? (firstRequested || null);
    await invalidateAll(effectiveProjectId);

    const extraTargets = isPersonalEdition ? [] : requestedProjectIds.slice(1);
    const extraFailures =
      extraTargets.length > 0 && res.next_step !== "check_health_then_bind"
        ? await enableExtraProjects(res, extraTargets, projectsQ.data?.items ?? [])
        : [];

    const firstFailed =
      !isPersonalEdition && firstRequested && !res.project_enabled
        ? [
            {
              id: firstRequested,
              name:
                (projectsQ.data?.items ?? []).find((p) => p.id === firstRequested)?.name ??
                firstRequested,
              error:
                res.bind_error ??
                "推理服务已登记保存，但项目启用未完成；无需重新注册，可直接重试项目启用。",
            },
          ]
        : [];
    const allFailures = [...firstFailed, ...extraFailures];
    setFailedProjectEnables(allFailures);

    const updatedConnection: InferenceConnectResponse =
      !isPersonalEdition && requestedProjectIds.length > 0 && allFailures.length === 0
        ? {
            ...res,
            project_id: res.project_id ?? requestedProjectIds[0] ?? null,
            project_enabled: true,
            next_step: "ready",
            bind_error: null,
          }
        : res;

    setStep({ kind: "connected", connection: updatedConnection });
    if (effectiveProjectId && selectedProjectIds.length === 0) {
      setSelectedProjectIds([effectiveProjectId]);
    }

    const hasPendingBind =
      !isPersonalEdition &&
      (allFailures.length > 0 ||
        Boolean(res.bind_error) ||
        (res.next_step !== undefined && res.next_step !== "ready"));

    if (hasPendingBind) {
      setSubmitError(
        allFailures[0]?.error ??
          res.bind_error ??
          "推理服务已登记保存，但部分项目启用未完成；请点击「仅重试项目启用」。",
      );
      pushToast({
        msg: `已保存推理服务「${res.name}」，请继续完成项目启用`,
        kind: "warning",
      });
    } else {
      setSubmitError(null);
      pushToast({
        msg: res.reused_existing
          ? `已复用推理服务「${res.name}」`
          : `已连接推理服务「${res.name}」`,
        kind: "success",
      });
    }
    onConnected?.(updatedConnection);
  };

  const handleResumeInspectedExisting = async (inspected: InferenceConnectInspectResponse) => {
    if (!inspected.existing_backend_id) return;
    const trimmedToken = authToken.trim();
    const targetProjectIds = isPersonalEdition ? [] : selectedProjectIds;
    const primaryProjectId = targetProjectIds[0] ?? "";
    const baseConnection: InferenceConnectResponse = {
      registry_id: inspected.existing_backend_id,
      pool_id: inspected.existing_pool_id ?? null,
      installation_id: null,
      name:
        inspected.existing_backend_name ??
        (customName.trim() || inspected.suggested_name || inspected.normalized_url),
      normalized_url: inspected.normalized_url,
      state: "connected",
      version: inspected.version ?? null,
      device: inspected.device ?? null,
      models: inspected.models,
      is_interactive: inspected.is_interactive,
      project_id: primaryProjectId || null,
      project_enabled: false,
      reused_existing: true,
      next_step:
        inspected.existing_pool_id && inspected.existing_pool_enabled !== false
          ? "bind_project"
          : "check_health_then_bind",
      bind_error: null,
    };

    if (!primaryProjectId) {
      setStep({ kind: "connected", connection: baseConnection });
      setSubmitError(null);
      return;
    }

    setSubmitting(true);
    setSubmitError(null);
    try {
      const res = await adminMlIntegrationsApi.connectService({
        address: address.trim(),
        ...(trimmedToken ? { auth_token: trimmedToken } : {}),
        project_id: primaryProjectId,
        resume_registry_id: inspected.existing_backend_id,
      });
      await applyConnectedResponse(res, targetProjectIds);
    } catch (err) {
      setStep({ kind: "connected", connection: baseConnection });
      setSubmitError(scrubSecret(formatInferencePluginError(err), trimmedToken));
    } finally {
      setSubmitting(false);
    }
  };

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const nextErrors: Record<string, string> = {};
    const addrErr = validateAddressInput(address);
    if (addrErr) nextErrors.address = addrErr;

    const tokenErr = validateTokenNoAnonymousDowngrade();
    if (tokenErr) nextErrors.token = tokenErr;

    const trimmedHomepage = homepage.trim();
    if (trimmedHomepage) {
      const hpErr = validatePublicHomepageUrl(trimmedHomepage);
      if (hpErr) {
        nextErrors.homepage = hpErr;
        setAdvancedOpen(true);
      }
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
      setSubmitError(null);
      setPendingConflictResume(null);
      if (nextErrors.address) {
        addressRef.current?.focus();
      } else if (nextErrors.token) {
        revealAndFocusToken(false);
      }
      return;
    }

    if (
      inspectResult &&
      inspectResult.status === "ready" &&
      inspectResult.existing_backend_id &&
      inspectResult.existing_resumable !== false
    ) {
      setErrors({});
      setPendingConflictResume(null);
      await handleResumeInspectedExisting(inspectResult);
      return;
    }

    const trimmedToken = authToken.trim();
    if (trimmedToken && currentAddressKey) {
      setAuthLockedAddressKey(currentAddressKey);
    }
    setErrors({});
    setSubmitError(null);
    setPendingConflictResume(null);
    setSubmitting(true);
    const targetProjectIds = isPersonalEdition ? [] : selectedProjectIds;
    const primaryProjectId = targetProjectIds[0] ?? "";
    try {
      const res = await adminMlIntegrationsApi.connectService({
        address: address.trim(),
        ...(trimmedToken ? { auth_token: trimmedToken } : {}),
        ...(customName.trim() ? { name: customName.trim() } : {}),
        ...(primaryProjectId ? { project_id: primaryProjectId } : {}),
        ...(description.trim() ? { description: description.trim() } : {}),
        ...(trimmedHomepage ? { homepage: trimmedHomepage } : {}),
        ...(publisher.trim() ? { publisher: publisher.trim() } : {}),
        ...(license.trim() ? { license: license.trim() } : {}),
        ...(discoveredAssetManifestSha256
          ? { asset_manifest_sha256: discoveredAssetManifestSha256 }
          : {}),
        ...(approvedCompatibility.length > 0
          ? { approved_managed_model_compatibility: approvedCompatibility }
          : {}),
        ...(approvedManagedEvaluation ? { approved_managed_evaluation: true } : {}),
        ...(parsedMaxConcurrency !== undefined ? { max_concurrency: parsedMaxConcurrency } : {}),
      });
      await applyConnectedResponse(res, targetProjectIds);
    } catch (err) {
      const parsed = parseConnectFailure(err);
      setPendingConflictResume(parsed.resumableConflict);
      if (
        parsed.errorCode === "inference_auth_required" ||
        parsed.errorCode === "inference_auth_failed" ||
        parsed.errorCode === "strict_mode_requires_auth"
      ) {
        revealAndFocusToken(true);
      }
      const baseMsg = scrubSecret(formatInferencePluginError(err), trimmedToken);
      setSubmitError(
        parsed.missingCapabilities.length > 0
          ? `${baseMsg} 缺失能力：${parsed.missingCapabilities.join("；")}`
          : baseMsg,
      );
    } finally {
      setSubmitting(false);
    }
  };

  const handleConfirmConflictResume = async (conflict: ResumableUrlConflict) => {
    const trimmedToken = authToken.trim();
    const normalizedUrl =
      inspectResult?.normalized_url ??
      (address.trim().includes("://") ? address.trim() : `http://${address.trim()}`);
    const baseConnection: InferenceConnectResponse = {
      registry_id: conflict.existingRegistryId,
      pool_id: conflict.existingPoolId,
      installation_id: null,
      name: conflict.existingBackendName ?? (customName.trim() || normalizedUrl),
      normalized_url: normalizedUrl,
      state: "connected",
      version: inspectResult?.version ?? null,
      device: inspectResult?.device ?? null,
      models: inspectResult?.models ?? [],
      is_interactive: inspectResult?.is_interactive ?? false,
      project_id: selectedProjectId || null,
      project_enabled: false,
      reused_existing: true,
      next_step: conflict.nextStep,
      bind_error: null,
    };

    const targetProjectIds = isPersonalEdition ? [] : selectedProjectIds;
    const primaryProjectId = targetProjectIds[0] ?? "";
    setPendingConflictResume(null);
    if (!primaryProjectId) {
      setSubmitError(null);
      setStep({ kind: "connected", connection: baseConnection });
      return;
    }

    setSubmitting(true);
    setSubmitError(null);
    try {
      const res = await adminMlIntegrationsApi.connectService({
        address: address.trim() || normalizedUrl,
        ...(trimmedToken ? { auth_token: trimmedToken } : {}),
        project_id: primaryProjectId,
        resume_registry_id: conflict.existingRegistryId,
      });
      await applyConnectedResponse(res, targetProjectIds);
    } catch (err) {
      setSubmitError(scrubSecret(formatInferencePluginError(err), trimmedToken));
    } finally {
      setSubmitting(false);
    }
  };

  const handleEnableForProject = async (overrideIds?: string[]) => {
    if (step.kind !== "connected") return;
    const targetIds = overrideIds ?? selectedProjectIds;
    if (targetIds.length === 0) return;
    const connected = step.connection;
    const trimmedToken = authToken.trim();
    setBindingProject(true);
    setSubmitError(null);
    try {
      const canBindPoolDirectly =
        Boolean(connected.pool_id) &&
        connected.next_step !== "check_health_then_bind" &&
        connected.next_step !== "check_health";

      if (canBindPoolDirectly && connected.pool_id) {
        const failures = await enableExtraProjects(
          connected,
          targetIds,
          projectsQ.data?.items ?? [],
        );
        if (failures.length === 0) {
          const updated: InferenceConnectResponse = {
            ...connected,
            project_id: targetIds[0] ?? connected.project_id,
            project_enabled: true,
            next_step: "ready",
            bind_error: null,
          };
          setStep({ kind: "connected", connection: updated });
          pushToast({ msg: "已为所选项目启用该推理服务", kind: "success" });
          onConnected?.(updated);
        } else {
          setSubmitError(failures.map((f) => `${f.name}：${f.error}`).join("；"));
        }
      } else {
        const res = await adminMlIntegrationsApi.connectService({
          address: address.trim() || connected.normalized_url,
          ...(trimmedToken ? { auth_token: trimmedToken } : {}),
          project_id: targetIds[0],
          resume_registry_id: connected.registry_id,
        });
        await applyConnectedResponse(res, targetIds);
      }
    } catch (err) {
      setSubmitError(scrubSecret(formatInferencePluginError(err), trimmedToken));
    } finally {
      setBindingProject(false);
    }
  };

  const handleDisconnect = async () => {
    if (step.kind !== "connected") return;
    const connected = step.connection;
    setDisconnecting(true);
    setSubmitError(null);
    try {
      if (connected.installation_id) {
        await adminInferencePluginsApi.removeInstallation(connected.installation_id);
      } else {
        await adminMlIntegrationsApi.disconnectRegistry(connected.registry_id);
      }
      await invalidateAll(connected.project_id);
      pushToast({ msg: `已断开「${connected.name}」并停止派发`, kind: "success" });
      onClose();
    } catch (err) {
      setSubmitError(formatInferencePluginError(err));
    } finally {
      setDisconnecting(false);
    }
  };

  const handleGoToPreannotateTrial = (connection: InferenceConnectResponse) => {
    const targetProject = connection.project_id;
    if (!targetProject) return;
    if (typeof sessionStorage !== "undefined") {
      try {
        sessionStorage.setItem(
          `${TRIAL_BACKEND_STORAGE_PREFIX}${targetProject}`,
          connection.registry_id,
        );
      } catch (storageErr) {
        void storageErr;
      }
    }
    onClose();
    navigate(
      `/projects/${encodeURIComponent(targetProject)}/preannotate?trial_backend=${encodeURIComponent(connection.registry_id)}`,
    );
  };

  const addressId = `${idPrefix}-address`;
  const tokenId = `${idPrefix}-token`;
  const nameId = `${idPrefix}-name`;
  const projectIdField = `${idPrefix}-project`;
  const descId = `${idPrefix}-desc`;
  const hpId = `${idPrefix}-hp`;
  const pubId = `${idPrefix}-pub`;
  const licId = `${idPrefix}-lic`;
  const maxCcId = `${idPrefix}-max-cc`;
  const evalId = `${idPrefix}-managed-eval`;

  const projects = projectsQ.data?.items ?? [];
  const connected = step.kind === "connected" ? step.connection : null;

  const toggleProjectSelection = (pid: string, checked: boolean) => {
    setSelectedProjectIds((prev) => {
      if (checked) return prev.includes(pid) ? prev : [...prev, pid];
      return prev.filter((id) => id !== pid);
    });
  };

  const isResumableExistingInspect =
    Boolean(inspectResult?.existing_backend_id) &&
    inspectResult?.status === "ready" &&
    inspectResult?.existing_resumable !== false;
  const isBlockedExistingInspect =
    Boolean(inspectResult?.existing_backend_id) && inspectResult?.existing_resumable === false;

  const connectDisabled =
    submitting ||
    inspecting ||
    inspectResult?.status === "incompatible" ||
    inspectResult?.status === "gpu_collision" ||
    inspectResult?.status === "auth_failed" ||
    (inspectResult?.status === "auth_required" && authToken.trim().length === 0) ||
    (Boolean(inspectResult?.strict_auth_required) && authToken.trim().length === 0) ||
    isBlockedExistingInspect;

  const submitButtonLabel = isResumableExistingInspect
    ? selectedProjectId
      ? "继续启用已有实例"
      : "复用已有实例"
    : "连接并启用";

  const hasPendingConnectedStep =
    connected !== null &&
    (Boolean(connected.bind_error) ||
      (connected.next_step !== undefined && connected.next_step !== "ready") ||
      (Boolean(selectedProjectId) && !connected.project_enabled));

  const modalTitle = connected
    ? hasPendingConnectedStep
      ? `已登记推理服务 · ${connected.name}`
      : `已连接推理服务 · ${connected.name}`
    : prefill?.displayName
      ? `连接已有服务 · ${prefill.displayName}`
      : "连接已有推理服务";

  return (
    <Modal
      open={open}
      onClose={submitting || bindingProject || disconnecting ? () => {} : onClose}
      title={modalTitle}
      width={620}
      footer={
        connected ? (
          <div className="flex flex-wrap items-center justify-between gap-2">
            <Button
              type="button"
              variant="ghost"
              onClick={() => void handleDisconnect()}
              disabled={disconnecting || bindingProject}
            >
              {disconnecting ? "正在解除连接…" : "解除连接"}
            </Button>
            <div className="flex items-center gap-2">
              {connected.project_enabled && connected.project_id ? (
                <Button
                  type="button"
                  variant="primary"
                  onClick={() => handleGoToPreannotateTrial(connected)}
                >
                  前往项目试跑
                </Button>
              ) : null}
              <Button
                type="button"
                variant={connected.project_enabled ? "ghost" : "primary"}
                onClick={onClose}
                disabled={bindingProject || disconnecting}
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
                submitButtonLabel
              )}
            </Button>
          </div>
        )
      }
    >
      {connected ? (
        <div className="flex flex-col gap-4">
          {failedProjectEnables.length === 0 && <RegisterSubmitErrorAlert message={submitError} />}
          <div className="flex flex-wrap items-center gap-2 border-b border-border pb-3">
            {connected.project_enabled ? (
              <Badge variant="success" dot>
                已在项目启用
              </Badge>
            ) : hasPendingConnectedStep ? (
              <Badge variant="warning" dot>
                已登记 · 待启用项目
              </Badge>
            ) : (
              <Badge variant="success" dot>
                已连接
              </Badge>
            )}
            {connected.reused_existing && <Badge variant="outline">复用既有实例</Badge>}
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
            {isPersonalEdition ? (
              <p className="m-0 text-xs text-muted-foreground">
                个人版模式：该推理服务启用后，所有兼容类型的项目可直接按需使用，无需逐个绑定项目。
              </p>
            ) : (
              <>
                <span className={REGISTER_LABEL_CLASS}>为可管理项目启用并试跑（可选）</span>
                {failedProjectEnables.length > 0 && (
                  <div
                    role="alert"
                    className="flex flex-wrap items-center justify-between gap-2 rounded-md bg-status-danger-soft px-(--sc-pad-box-x) py-(--sc-pad-box-y) text-xs text-status-danger"
                  >
                    <span>
                      部分项目启用失败（
                      {failedProjectEnables.map((f) => `${f.name}：${f.error}`).join("；")}
                      ），服务已保留无需重连。
                    </span>
                    <Button
                      type="button"
                      size="xs"
                      variant="primary"
                      disabled={bindingProject}
                      onClick={() =>
                        void handleEnableForProject(failedProjectEnables.map((f) => f.id))
                      }
                    >
                      {bindingProject ? "正在重试…" : "仅重试项目启用"}
                    </Button>
                  </div>
                )}
                {projects.length === 0 ? (
                  <p className={REGISTER_HINT_CLASS}>暂无可管理的项目。</p>
                ) : (
                  <div className="flex max-h-40 flex-col divide-y divide-border overflow-y-auto rounded-md border border-border">
                    {projects.map((p) => {
                      const compatible = p.compatible !== false;
                      const checked = selectedProjectIds.includes(p.id);
                      const cbId = `${projectIdField}-post-${p.id}`;
                      return (
                        <label
                          key={p.id}
                          htmlFor={cbId}
                          className={cn(
                            "flex items-center justify-between gap-2 px-(--sc-pad-box-x) py-1.5 text-xs",
                            compatible ? "cursor-pointer hover:bg-muted/40" : "opacity-60",
                          )}
                        >
                          <span className="flex min-w-0 items-center gap-2">
                            <Checkbox
                              id={cbId}
                              checked={checked}
                              disabled={!compatible || bindingProject}
                              onCheckedChange={(v) => toggleProjectSelection(p.id, v === true)}
                            />
                            <span className="truncate font-medium text-foreground">{p.name}</span>
                            <Badge variant="outline">{p.data_type}</Badge>
                          </span>
                          <span className="shrink-0 text-muted-foreground">
                            {!compatible
                              ? (p.incompatible_reason ?? "模态不兼容")
                              : p.already_enabled
                                ? "已启用"
                                : null}
                          </span>
                        </label>
                      );
                    })}
                  </div>
                )}
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <p id={`${projectIdField}-hint`} className={REGISTER_HINT_CLASS}>
                    仅为您勾选的兼容项目启用，不会批量授权全部项目。
                  </p>
                  <Button
                    type="button"
                    variant={
                      !connected.project_enabled && selectedProjectIds.length > 0
                        ? "primary"
                        : "default"
                    }
                    size="sm"
                    disabled={
                      selectedProjectIds.length === 0 ||
                      bindingProject ||
                      (connected.project_enabled &&
                        selectedProjectIds.length === 1 &&
                        connected.project_id === selectedProjectIds[0] &&
                        failedProjectEnables.length === 0)
                    }
                    onClick={() => void handleEnableForProject()}
                  >
                    {bindingProject
                      ? "正在启用…"
                      : failedProjectEnables.length > 0
                        ? "仅重试项目启用"
                        : connected.project_enabled &&
                            selectedProjectIds.length === 1 &&
                            connected.project_id === selectedProjectIds[0]
                          ? "已在所选项目启用"
                          : hasPendingConnectedStep
                            ? "继续为所选项目启用"
                            : "为所选项目启用"}
                  </Button>
                </div>
              </>
            )}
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
          {pendingConflictResume && (
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border pb-3 text-xs">
              <span className="text-muted-foreground">
                目标地址已存在可复用的登记实例
                {pendingConflictResume.existingBackendName
                  ? `「${pendingConflictResume.existingBackendName}」`
                  : ""}
                ，若确认使用该实例，可在此直接续办。
              </span>
              <Button
                type="button"
                variant="default"
                size="sm"
                disabled={submitting}
                onClick={() => void handleConfirmConflictResume(pendingConflictResume)}
              >
                {selectedProjectId
                  ? `复用已有实例${pendingConflictResume.existingBackendName ? `「${pendingConflictResume.existingBackendName}」` : ""}并启用项目`
                  : `复用已有实例${pendingConflictResume.existingBackendName ? `「${pendingConflictResume.existingBackendName}」` : ""}`}
              </Button>
            </div>
          )}

          <div>
            <label htmlFor={addressId} className={REGISTER_LABEL_CLASS}>
              服务地址
            </label>
            <div className="flex items-center gap-2">
              <Input
                id={addressId}
                ref={addressRef}
                required
                value={address}
                maxLength={512}
                placeholder="192.168.1.100:8080"
                aria-invalid={Boolean(errors.address)}
                aria-describedby={
                  errors.address ? `${addressId}-hint ${addressId}-err` : `${addressId}-hint`
                }
                onChange={(e) => {
                  const nextAddr = e.target.value;
                  const nextKey = normalizeAddressKey(nextAddr);
                  setAddress(nextAddr);
                  if (authLockedAddressKey !== null && nextKey !== authLockedAddressKey) {
                    setAuthLockedAddressKey(null);
                  }
                  setInspectResult(null);
                  setInspectError(null);
                  setPendingConflictResume(null);
                  setErrors((prev) => {
                    if (!prev.address) return prev;
                    const next = { ...prev };
                    delete next.address;
                    return next;
                  });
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
              <span className="font-mono">/setup</span> 识别模型与设备。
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
                aria-invalid={Boolean(errors.token)}
                aria-describedby={
                  errors.token ? `${tokenId}-hint ${tokenId}-err` : `${tokenId}-hint`
                }
                onChange={(e) => {
                  setAuthToken(e.target.value);
                  setInspectResult(null);
                  setInspectError(null);
                  setPendingConflictResume(null);
                  setErrors((prev) => {
                    if (!prev.token) return prev;
                    const next = { ...prev };
                    delete next.token;
                    return next;
                  });
                }}
                className="font-mono"
              />
              <p id={`${tokenId}-hint`} className={REGISTER_HINT_CLASS}>
                {generatedTokenNotice
                  ? "已生成高熵令牌，请同步配置到远端推理服务后再点击检测或连接。"
                  : "服务要求认证或当前处于严格模式时需填写令牌；服务认证错误不会退出平台，也不会退回匿名连接。"}
              </p>
              {errors.token && (
                <p id={`${tokenId}-err`} className={REGISTER_FIELD_ERROR_CLASS}>
                  {errors.token}
                </p>
              )}
            </div>
          )}

          {inspectError && <RegisterSubmitErrorAlert message={inspectError} />}

          {inspectResult && (
            <div className="flex flex-col gap-2 border-y border-border py-3 text-xs">
              <div className="flex flex-wrap items-center gap-2">
                <Badge variant={inspectStatusBadgeVariant(inspectResult)} dot>
                  {inspectStatusBadgeLabel(inspectResult)}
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
                <p
                  className={cn(
                    "m-0 text-xs",
                    inspectResult.existing_resumable === false
                      ? "text-status-danger"
                      : "text-status-caution",
                  )}
                >
                  {inspectResult.existing_resumable === false
                    ? `该地址已存在冲突服务「${inspectResult.existing_backend_name ?? "现有服务"}」，无法重复注册。`
                    : `该地址已登记为「${inspectResult.existing_backend_name ?? "现有服务"}」，不会重复注册；可直接选择项目继续启用并试跑。`}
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

          {isPersonalEdition ? (
            <p className="m-0 border-t border-border pt-3 text-xs text-muted-foreground">
              个人版模式：连接并启用后，兼容类型的项目可直接按需使用，无需逐个绑定项目。
            </p>
          ) : (
            projects.length > 0 && (
              <div className="flex flex-col gap-1.5">
                <span className={REGISTER_LABEL_CLASS}>连接后为指定项目启用（可选）</span>
                <div className="flex max-h-40 flex-col divide-y divide-border overflow-y-auto rounded-md border border-border">
                  {projects.map((p) => {
                    const compatible = p.compatible !== false;
                    const checked = selectedProjectIds.includes(p.id);
                    const cbId = `${projectIdField}-pre-${p.id}`;
                    return (
                      <label
                        key={p.id}
                        htmlFor={cbId}
                        className={cn(
                          "flex items-center justify-between gap-2 px-(--sc-pad-box-x) py-1.5 text-xs",
                          compatible ? "cursor-pointer hover:bg-muted/40" : "opacity-60",
                        )}
                      >
                        <span className="flex min-w-0 items-center gap-2">
                          <Checkbox
                            id={cbId}
                            checked={checked}
                            disabled={!compatible}
                            onCheckedChange={(v) => toggleProjectSelection(p.id, v === true)}
                          />
                          <span className="truncate font-medium text-foreground">{p.name}</span>
                          <Badge variant="outline">{p.data_type}</Badge>
                        </span>
                        <span className="shrink-0 text-muted-foreground">
                          {!compatible
                            ? (p.incompatible_reason ?? "模态不兼容")
                            : p.already_enabled
                              ? "已启用"
                              : null}
                        </span>
                      </label>
                    );
                  })}
                </div>
                <p id={`${projectIdField}-hint`} className={REGISTER_HINT_CLASS}>
                  仅为您勾选的兼容项目启用；不勾选则仅注册到平台服务列表，不会批量绑定全部项目。
                </p>
              </div>
            )
          )}

          <div className="border-t border-border pt-3">
            <button
              type="button"
              aria-expanded={advancedOpen}
              onClick={() => setAdvancedOpen((prev) => !prev)}
              className="flex w-full items-center justify-between text-left text-xs font-medium text-muted-foreground hover:text-foreground"
            >
              <span>高级选项（自定义名称、访问令牌、并发与插件说明）</span>
              <Icon name={advancedOpen ? "chevDown" : "chevRight"} size={14} />
            </button>

            {advancedOpen && (
              <div className="mt-3 flex flex-col gap-3">
                <div>
                  <label htmlFor={nameId} className={REGISTER_LABEL_CLASS}>
                    自定义名称（选填）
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
                      ref={tokenRef}
                      type="password"
                      value={authToken}
                      maxLength={512}
                      placeholder="无认证内网服务可留空"
                      aria-invalid={Boolean(errors.token)}
                      aria-describedby={
                        errors.token
                          ? `${tokenId}-adv-hint ${tokenId}-adv-err`
                          : `${tokenId}-adv-hint`
                      }
                      onChange={(e) => {
                        setAuthToken(e.target.value);
                        setErrors((prev) => {
                          if (!prev.token) return prev;
                          const next = { ...prev };
                          delete next.token;
                          return next;
                        });
                      }}
                      className="font-mono"
                    />
                    <p id={`${tokenId}-adv-hint`} className={REGISTER_HINT_CLASS}>
                      填写令牌后将严格校验服务端认证；若令牌错误会直接报错，不会降级为匿名连接。
                    </p>
                    {errors.token && (
                      <p id={`${tokenId}-adv-err`} className={REGISTER_FIELD_ERROR_CLASS}>
                        {errors.token}
                      </p>
                    )}
                  </div>
                )}

                <div>
                  <label htmlFor={maxCcId} className={REGISTER_LABEL_CLASS}>
                    最大并发请求数（1–32，选填）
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

                <div>
                  <label htmlFor={descId} className={REGISTER_LABEL_CLASS}>
                    简介（选填）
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

                {compatRows.length > 0 && (
                  <div className="flex flex-col gap-2 border-t border-border pt-2">
                    <div className="text-xs font-medium text-foreground">
                      受控模型回流兼容项（由服务探测自动识别）
                    </div>
                    {compatRows.map((row, idx) => (
                      <div key={row.rowKey} className="grid grid-cols-[1fr_1fr_92px_auto] gap-2">
                        <Input
                          aria-label={`兼容框架 #${idx + 1}`}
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
                          aria-label={`兼容格式 #${idx + 1}`}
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
                          aria-label={`运行设备 #${idx + 1}`}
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

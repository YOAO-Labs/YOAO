import { ChevronDown, ChevronRight, Hammer, Search, ShieldCheck } from "lucide-react";
import { useEffect, useId, useMemo, useRef, useState, type FormEvent, type ReactNode } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";

import { formatInferencePluginError } from "@/api/adminInferencePlugins";
import {
  adminPluginDeploymentsApi,
  resolveDeployerNodes,
  type PluginCatalogImageOut,
  type PluginDeployerStatusOut,
  type PluginDeployJobOut,
  type ResolvePluginImageOut,
  type ResolvePluginTargetIn,
  type SshFingerprintProbeOut,
  type SshManageRequest,
} from "@/api/adminPluginDeployments";
import { mlBackendsApi } from "@/api/ml-backends";
import { pluginsApi } from "@/api/plugins";
import { Checkbox } from "@/components/shadcn/ui/checkbox";
import { Input } from "@/components/shadcn/ui/input";
import { Select } from "@/components/shadcn/ui/select";
import { Spinner } from "@/components/shadcn/ui/spinner";
import { Textarea } from "@/components/shadcn/ui/textarea";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { Modal } from "@/components/ui/Modal";
import { cn } from "@/lib/utils";
import { useAuthStore } from "@/stores/authStore";

import {
  DeployerStatusBanner,
  DeployJobProgressPanel,
  type InferenceContainerDeployPrefill,
} from "./PluginDeployJobViews";
import { installsWithoutWeights, isWeightPlugin, type WeightSubmission } from "./inferenceWeights";
import type { ExternalPluginSourceTier } from "./pluginMarketTypes";
import { OCI_DIGEST_RE } from "./pluginRegisterFormHelpers";
import {
  isTargetUnsupportedError,
  selectUvPackage,
  useInferenceDeployTarget,
  type UvChoice,
} from "./useInferenceDeployTarget";

interface InferenceDeployDraft {
  deployment?: string;
  name?: string;
  image?: string;
  hostPort?: string;
  cpus?: string;
  gpuChoice?: string;
  prepareAssets?: boolean;
  runQualify?: boolean;
  installRuntimeMode?: "container" | "uv_venv";
  installLocation?: "local" | "ssh";
  sshHost?: string;
  sshPort?: string;
  sshUsername?: string;
  sshAuthMethod?: "password" | "private_key";
  sshRuntimeMode?: "container" | "uv_venv";
  sshTargetPort?: string;
  sshGpuUuid?: string;
  expectedHostKeyFingerprint?: string;
}

function parseHeartbeatMs(lastSeenAt?: string | null): number {
  if (!lastSeenAt) return Number.NEGATIVE_INFINITY;
  const parsed = Date.parse(lastSeenAt);
  return Number.isFinite(parsed) ? parsed : Number.NEGATIVE_INFINITY;
}

function extractPinnedDigest(imageRef?: string | null): string | null {
  if (!imageRef) return null;
  const trimmed = imageRef.trim();
  const atIdx = trimmed.indexOf("@sha256:");
  if (atIdx <= 0) return null;
  return trimmed.slice(atIdx + 1).toLowerCase();
}

function draftStorageKey(catalogId?: string): string {
  return `yoao:plugin-deploy-draft:v1:${catalogId || "default"}`;
}

function activeJobStorageKey(catalogId?: string): string {
  return `yoao:plugin-deploy-active-job:v1:${catalogId || "default"}`;
}

function readActiveJobId(catalogId?: string): string | null {
  try {
    const raw = window.sessionStorage.getItem(activeJobStorageKey(catalogId));
    return raw && raw.trim() ? raw.trim() : null;
  } catch {
    return null;
  }
}

function saveActiveJobId(catalogId: string | undefined, jobId: string | null): void {
  try {
    if (jobId) {
      window.sessionStorage.setItem(activeJobStorageKey(catalogId), jobId);
    } else {
      window.sessionStorage.removeItem(activeJobStorageKey(catalogId));
    }
  } catch {
    return;
  }
}

function readDeployDraft(catalogId?: string): InferenceDeployDraft | null {
  try {
    const raw = window.sessionStorage.getItem(draftStorageKey(catalogId));
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? (parsed as InferenceDeployDraft) : null;
  } catch {
    return null;
  }
}

function saveDeployDraft(catalogId: string | undefined, draft: InferenceDeployDraft): void {
  try {
    window.sessionStorage.setItem(draftStorageKey(catalogId), JSON.stringify(draft));
  } catch {
    return;
  }
}

function rewriteLoopbackRegistryForNode(imageRef: string, allowedHosts: readonly string[]): string {
  const trimmed = imageRef.trim();
  const slashIdx = trimmed.indexOf("/");
  if (slashIdx <= 0) return trimmed;
  const host = trimmed.slice(0, slashIdx).toLowerCase();
  const normalizedAllowed = allowedHosts.map((h) => h.trim().toLowerCase());
  if (normalizedAllowed.includes(host)) return trimmed;
  const loopbackMatch = host.match(/^(?:127\.0\.0\.1|localhost):(\d+)$/);
  if (!loopbackMatch) return trimmed;
  const portSuffix = `:${loopbackMatch[1]}`;
  const replacement = normalizedAllowed.find(
    (h) => h.endsWith(portSuffix) && !h.startsWith("127.0.0.1") && !h.startsWith("localhost"),
  );
  if (!replacement) return trimmed;
  return `${replacement}${trimmed.slice(slashIdx)}`;
}

function formatCatalogImageOption(item: PluginCatalogImageOut): string {
  const title = item.repo_tag ?? `${item.registry_host}/${item.repository}`;
  const parts: string[] = [title];
  if (item.device) parts.push(item.device.toUpperCase());
  if (item.gpu_memory_mb) parts.push(`${item.gpu_memory_mb}MB`);
  parts.push(item.digest.slice(0, 14));
  return parts.join(" · ");
}

export type SshManageTargetPrefill = SshManageRequest & {
  installationId: string;
  displayName: string;
  expectedRevision: number;
  deployment: string;
  sshHost: string;
  sshPort: number;
  sshUsername: string;
  expectedHostKeyFingerprint: string;
  authMethod?: "password" | "private_key";
  runtimeMode: "container" | "uv_venv";
  hostPort: number;
  runnerId?: string;
  pendingStartJobId?: string | null;
};

const SSH_MANAGE_LABELS: Record<SshManageRequest["operation"], string> = {
  prepare_weights: "远程模型权重授权",
  logs: "查看脱敏运行日志",
  restart: "启动或重启远程实例",
  recover: "恢复并启用远程实例",
  stop: "停止远程实例",
  reauth_preflight: "更新预授权核验",
  uninstall: "卸载远程实例并退役",
};

export interface InferenceContainerDeployModalProps {
  open: boolean;
  prefill: InferenceContainerDeployPrefill | null;
  sshManageTarget?: SshManageTargetPrefill | null;
  defaultProjectId?: string | null;
  edition?: "team" | "personal";
  deployerStatus: PluginDeployerStatusOut | null;
  statusLoading: boolean;
  onRefreshStatus: () => void;
  onClose: () => void;
  onWeightSubmission?: (result: WeightSubmission) => void;
  onJobCompleted: (job: PluginDeployJobOut) => void;
  onOpenInstallationDetail?: (installationId: string) => void;
  onOpenBuildImage?: (catalogId?: string, displayName?: string) => void;
}

type PostInstallEnableState =
  | { status: "idle" }
  | { status: "enabling" }
  | { status: "ready"; enabledIds: string[] }
  | {
      status: "partial_failed";
      registryId: string | null;
      poolId: string | null;
      succeededIds: string[];
      failed: Array<{ id: string; name: string; error: string }>;
    };

export function InferenceContainerDeployModal({
  open,
  prefill: initialPrefill,
  sshManageTarget = null,
  defaultProjectId = null,
  edition: editionProp,
  deployerStatus,
  statusLoading,
  onRefreshStatus,
  onClose,
  onWeightSubmission,
  onJobCompleted,
  onOpenInstallationDetail,
  onOpenBuildImage,
}: InferenceContainerDeployModalProps): ReactNode {
  const idPrefix = useId();
  const queryClient = useQueryClient();
  const userEdition = useAuthStore((s) => s.user?.edition);
  const [failedJob, setFailedJob] = useState<PluginDeployJobOut | null>(null);
  const retryJob = failedJob ?? initialPrefill?.retryJob;
  const prefill = useMemo<InferenceContainerDeployPrefill | null>(() => {
    if (!retryJob) return initialPrefill;
    const summary = retryJob.request_summary ?? {};
    const uv = retryJob.action === "deploy_inference_uv" || summary.runtime_mode === "uv_venv";
    return {
      displayName: initialPrefill?.displayName,
      deployment: retryJob.deployment,
      catalogId: typeof summary.catalog_id === "string" ? summary.catalog_id : undefined,
      name: typeof summary.name === "string" ? summary.name : undefined,
      image: typeof summary.image === "string" ? summary.image : undefined,
      sourceTier:
        summary.source_tier === "official" || summary.source_tier === "third_party"
          ? summary.source_tier
          : uv
            ? "official"
            : undefined,
      retryJob,
    };
  }, [initialPrefill, retryJob]);

  const [draftFor, setDraftFor] = useState<InferenceContainerDeployPrefill | null>();
  const [selectedDeployment, setSelectedDeployment] = useState<string>("");
  const [name, setName] = useState("");
  const [image, setImage] = useState("");
  const [hostPort, setHostPort] = useState("");
  const [cpus, setCpus] = useState("2");
  const [gpuChoice, setGpuChoice] = useState("cpu");
  const [prepareAssets, setPrepareAssets] = useState(true);
  const [runQualify, setRunQualify] = useState(false);
  const [resolvingImage, setResolvingImage] = useState(false);
  const [resolvedMeta, setResolvedMeta] = useState<ResolvePluginImageOut | null>(null);
  const [imageUnsupportedReason, setImageUnsupportedReason] = useState<string | null>(null);
  const [rewriteNotice, setRewriteNotice] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [activeJobId, setActiveJobId] = useState<string | null>(null);
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [preferredRuntimeMode, setPreferredRuntimeMode] = useState<"container" | "uv_venv">(
    "container",
  );
  const [uvChoice, setUvChoice] = useState<UvChoice>({ kind: "official" });
  const [installLocation, setInstallLocation] = useState<"local" | "ssh">("local");
  const [sshHost, setSshHost] = useState("");
  const [sshPort, setSshPort] = useState("22");
  const [sshUsername, setSshUsername] = useState("");
  const [sshAuthMethod, setSshAuthMethod] = useState<"password" | "private_key">("password");
  const [sshPassword, setSshPassword] = useState("");
  const [sshPrivateKey, setSshPrivateKey] = useState("");
  const [sshPassphrase, setSshPassphrase] = useState("");
  const [sshTargetPort, setSshTargetPort] = useState("8005");
  const [sshGpuUuid, setSshGpuUuid] = useState("");
  const [sshRuntimeMode, setSshRuntimeMode] = useState<"container" | "uv_venv">("container");
  const fingerprintProbe = useRef<symbol | null>(null);
  const [probingFingerprint, setProbingFingerprint] = useState(false);
  const [sshFingerprint, setSshFingerprint] = useState<SshFingerprintProbeOut | null>(null);
  const [sshFingerprintConfirmed, setSshFingerprintConfirmed] = useState(false);
  const sshManageOperation = sshManageTarget?.operation;
  const [sshHostKeyDriftAlert, setSshHostKeyDriftAlert] = useState<string | null>(null);
  const [completedReachabilityWarning, setCompletedReachabilityWarning] = useState<string | null>(
    null,
  );
  const [selectedProjectIds, setSelectedProjectIds] = useState<string[]>([]);
  const [postInstallEnable, setPostInstallEnable] = useState<PostInstallEnableState>({
    status: "idle",
  });
  const [portManuallyEdited, setPortManuallyEdited] = useState(false);
  const isSshManageMode = Boolean(sshManageTarget);
  const editing = open && !activeJobId && !isSshManageMode && draftFor === prefill;

  const projectsQ = useQuery({
    queryKey: ["plugins", "manageable-projects", "deploy", prefill?.catalogId ?? null],
    queryFn: () =>
      pluginsApi.listManageableProjects(prefill?.catalogId ? { plugin_id: prefill.catalogId } : {}),
    staleTime: 30_000,
    enabled: open && !isSshManageMode,
  });
  const manageableProjects = projectsQ.data?.items ?? [];
  const effectiveEdition: "team" | "personal" =
    projectsQ.data?.edition ?? editionProp ?? userEdition ?? "team";
  const isPersonalEdition = effectiveEdition === "personal";

  const nodes = useMemo(() => {
    const raw = resolveDeployerNodes(deployerStatus);
    return [...raw].sort((a, b) => {
      if (a.online !== b.online) return a.online ? -1 : 1;
      const aReady = a.online && a.available && !a.requires_inspection;
      const bReady = b.online && b.available && !b.requires_inspection;
      if (aReady !== bReady) return aReady ? -1 : 1;
      const freshnessDiff = parseHeartbeatMs(b.last_seen_at) - parseHeartbeatMs(a.last_seen_at);
      if (freshnessDiff !== 0) return freshnessDiff;
      return a.deployment.localeCompare(b.deployment);
    });
  }, [deployerStatus]);

  useEffect(() => {
    if (!open) return;
    onRefreshStatus();
  }, [open, onRefreshStatus]);

  useEffect(() => {
    if (!open) {
      setFailedJob(null);
      setDraftFor(undefined);
      return;
    }
    setDraftFor(prefill);
    setErrorMsg(null);
    setSubmitting(false);
    setResolvedMeta(null);
    setImageUnsupportedReason(null);
    setRewriteNotice(null);
    setSshPassword("");
    setSshPrivateKey("");
    setSshPassphrase("");
    setSshHostKeyDriftAlert(null);
    setCompletedReachabilityWarning(null);
    setSelectedProjectIds(defaultProjectId ? [defaultProjectId] : []);
    setPostInstallEnable({ status: "idle" });
    setPortManuallyEdited(false);
    setSshFingerprint(null);
    setSshFingerprintConfirmed(false);

    if (sshManageTarget) {
      setActiveJobId(null);
      setSelectedDeployment(sshManageTarget.deployment);
      setSshHost(sshManageTarget.sshHost);
      setSshPort(String(sshManageTarget.sshPort || 22));
      setSshUsername(sshManageTarget.sshUsername);
      setSshAuthMethod(sshManageTarget.authMethod ?? "password");
      setSshRuntimeMode(sshManageTarget.runtimeMode);
      setSshTargetPort(String(sshManageTarget.hostPort));
      setSshFingerprint({
        host: sshManageTarget.sshHost,
        port: sshManageTarget.sshPort || 22,
        key_type: "pinned-host-key",
        fingerprint: sshManageTarget.expectedHostKeyFingerprint,
      });
      setSshFingerprintConfirmed(true);
      return;
    }

    const retry = prefill?.retryJob;
    const summary = retry?.request_summary ?? {};
    const savedDraft = retry ? null : readDeployDraft(prefill?.catalogId);
    if (retry) saveActiveJobId(prefill?.catalogId, null);
    setActiveJobId(retry ? null : readActiveJobId(prefill?.catalogId));
    setSelectedDeployment(prefill?.deployment ?? savedDraft?.deployment ?? "");
    const initialImage = prefill?.image || savedDraft?.image || "";
    setName(savedDraft?.name || prefill?.name || prefill?.catalogId || "");
    setImage(initialImage);
    setCpus(typeof summary.cpus === "number" ? String(summary.cpus) : savedDraft?.cpus || "2");
    const port = typeof summary.host_port === "number" ? String(summary.host_port) : "";
    setHostPort(port || savedDraft?.hostPort || "");
    const initialGpu =
      typeof summary.gpu_resource_id === "string"
        ? summary.gpu_resource_id
        : savedDraft?.gpuChoice || "cpu";
    setGpuChoice(initialGpu);
    setPrepareAssets(
      typeof summary.prepare_assets === "boolean"
        ? summary.prepare_assets
        : (savedDraft?.prepareAssets ?? true),
    );
    setRunQualify(
      typeof summary.run_qualify === "boolean"
        ? summary.run_qualify
        : (savedDraft?.runQualify ?? initialGpu !== "cpu"),
    );
    setShowAdvanced(Boolean(retry) || (prefill?.sourceTier !== "official" && !initialImage));
    const remote = retry?.action === "deploy_inference_ssh";
    const uv = remote
      ? summary.runtime_mode === "uv_venv"
      : retry?.action === "deploy_inference_uv";
    setInstallLocation(remote ? "ssh" : "local");
    setPreferredRuntimeMode(
      !remote && (uv || savedDraft?.installRuntimeMode === "uv_venv") ? "uv_venv" : "container",
    );
    setSshRuntimeMode(remote && uv ? "uv_venv" : "container");
    setUvChoice(
      uv && typeof summary.package_path === "string" && summary.package_path.trim()
        ? { kind: "directory", path: summary.package_path }
        : { kind: "official" },
    );
    const host = typeof summary.ssh_host === "string" ? summary.ssh_host : "";
    const portNumber = typeof summary.ssh_port === "number" ? summary.ssh_port : 22;
    setSshHost(host);
    setSshPort(String(portNumber));
    setSshUsername(typeof summary.ssh_username === "string" ? summary.ssh_username : "");
    setSshAuthMethod(summary.auth_method === "private_key" ? "private_key" : "password");
    setSshGpuUuid(typeof summary.gpu_uuid === "string" ? summary.gpu_uuid : "");
    setSshTargetPort(remote && port ? port : "8005");
    if (remote && host && typeof summary.expected_host_key_fingerprint === "string") {
      setSshFingerprint({
        host,
        port: portNumber,
        key_type: "pinned-host-key",
        fingerprint: summary.expected_host_key_fingerprint,
      });
    }
  }, [open, prefill, sshManageTarget, defaultProjectId]);

  const selectedNode = useMemo(() => {
    if (sshManageTarget)
      return (
        nodes.find(
          (node) =>
            node.deployment === sshManageTarget.deployment &&
            (!sshManageTarget.runnerId || node.runner_id === sshManageTarget.runnerId),
        ) ?? null
      );
    const hasOnlineNode = nodes.some((n) => n.online);
    if (selectedDeployment) {
      const match = nodes.find((n) => n.deployment === selectedDeployment);
      if (match && (match.online || !hasOnlineNode)) return match;
    }
    if (prefill?.deployment) {
      const prefillMatch = nodes.find((n) => n.deployment === prefill.deployment);
      if (prefillMatch && (prefillMatch.online || prefill.retryJob || !hasOnlineNode)) {
        return prefillMatch;
      }
    }
    return (
      nodes.find((n) => n.online && n.available && !n.requires_inspection) ??
      nodes.find((n) => n.online) ??
      nodes[0] ??
      null
    );
  }, [nodes, selectedDeployment, prefill?.deployment, prefill?.retryJob, sshManageTarget]);

  const pendingStart = sshManageTarget?.pendingStartJobId;
  const canManageNode =
    selectedNode?.online &&
    !selectedNode.active_job_id &&
    (sshManageTarget?.operation !== "prepare_weights" ||
      selectedNode.ssh_targets?.some(
        (target) => target.installation_id === sshManageTarget.installationId,
      )) &&
    (pendingStart
      ? selectedNode.requires_inspection &&
        sshManageOperation !== "restart" &&
        selectedNode.ssh_targets?.some(
          (target) =>
            target.installation_id === sshManageTarget.installationId &&
            target.pending_start_job_id === pendingStart,
        )
      : selectedNode.available &&
        !selectedNode.requires_inspection &&
        sshManageOperation !== "recover");

  const supportsContainer = selectedNode
    ? Array.isArray(selectedNode.execution_modes)
      ? selectedNode.execution_modes.includes("container")
      : selectedNode.docker_available !== false
    : true;
  const supportsUv = Boolean(
    selectedNode?.execution_modes?.includes("uv_venv") || selectedNode?.uv_available,
  );
  const noExecutionModeReason =
    installLocation === "local" && selectedNode && !supportsContainer && !supportsUv
      ? `节点 ${selectedNode.deployment} 既未启用 Docker 也未检测到 uv，无法在本机部署推理插件。`
      : null;
  const configuredBuildRoots = selectedNode?.allowed_build_roots;
  const installRuntimeMode = !supportsUv
    ? "container"
    : !supportsContainer
      ? "uv_venv"
      : preferredRuntimeMode;
  const runtimeMode = installLocation === "local" ? installRuntimeMode : sshRuntimeMode;

  const occupiedPortSet = useMemo(
    () => new Set<number>(selectedNode?.occupied_ports ?? []),
    [selectedNode],
  );

  const freePorts = useMemo(() => {
    if (!selectedNode) return [];
    if (Array.isArray(selectedNode.free_ports)) return selectedNode.free_ports;
    return selectedNode.allowed_ports.filter((port) => !occupiedPortSet.has(port));
  }, [selectedNode, occupiedPortSet]);

  const catalogImageOptions = useMemo(() => {
    const raw = selectedNode?.catalog_images ?? [];
    const inferenceImages = raw.filter(
      (item) => !(item.plugin_id ?? "").includes("trainer") && !item.repository.includes("trainer"),
    );
    const targetKey = (prefill?.catalogId ?? "").trim().toLowerCase();
    return [...inferenceImages].sort((a, b) => {
      const aMatch =
        targetKey &&
        ((a.plugin_id ?? "").toLowerCase().includes(targetKey) ||
          a.repository.toLowerCase().includes(targetKey))
          ? 0
          : 1;
      const bMatch =
        targetKey &&
        ((b.plugin_id ?? "").toLowerCase().includes(targetKey) ||
          b.repository.toLowerCase().includes(targetKey))
          ? 0
          : 1;
      if (aMatch !== bMatch) return aMatch - bMatch;
      return (a.repo_tag ?? a.image).localeCompare(b.repo_tag ?? b.image);
    });
  }, [selectedNode, prefill?.catalogId]);

  const matchedCatalogImage = useMemo(
    () => catalogImageOptions.find((item) => item.image === image.trim()) ?? null,
    [catalogImageOptions, image],
  );

  const effectiveSourceTier = useMemo<ExternalPluginSourceTier>(() => {
    const catalogId = prefill?.catalogId?.trim();
    if (prefill?.sourceTier !== "official" || !catalogId) return "third_party";
    if (runtimeMode === "uv_venv") return "official";
    if (prefill.retryJob) {
      return prefill.image && image.trim() === prefill.image.trim() ? "official" : "third_party";
    }
    const currentImage = image.trim();
    const prefillImage = prefill.image?.trim() ?? "";
    if (prefillImage) {
      if (!currentImage) return "official";
      const rewrittenPrefill = selectedNode
        ? rewriteLoopbackRegistryForNode(prefillImage, selectedNode.allowed_image_hosts)
        : prefillImage;
      if (currentImage === prefillImage || currentImage === rewrittenPrefill) {
        return "official";
      }
      const prefillDigest = extractPinnedDigest(prefillImage);
      const currentDigest = extractPinnedDigest(currentImage);
      if (prefillDigest && currentDigest && prefillDigest === currentDigest) {
        return "official";
      }
      return "third_party";
    }
    if (!currentImage) return "official";
    if (matchedCatalogImage) {
      const lowerCat = catalogId.toLowerCase();
      const matchedId = (matchedCatalogImage.plugin_id ?? "").toLowerCase();
      if (matchedId && (matchedId === lowerCat || matchedId.endsWith(`.${lowerCat}`))) {
        return "official";
      }
    }
    return "third_party";
  }, [
    prefill?.catalogId,
    prefill?.sourceTier,
    prefill?.image,
    prefill?.retryJob,
    runtimeMode,
    image,
    selectedNode,
    matchedCatalogImage,
  ]);

  const requiredDevice = useMemo(() => {
    if (installRuntimeMode === "uv_venv") return null;
    const raw = resolvedMeta?.device ?? matchedCatalogImage?.device ?? null;
    if (raw) return raw.toLowerCase();
    const loweredImage = image.trim().toLowerCase();
    if (loweredImage.includes("cuda") || loweredImage.includes("-gpu")) return "cuda";
    return null;
  }, [installRuntimeMode, resolvedMeta?.device, matchedCatalogImage?.device, image]);

  const cudaGpuMissingReason = useMemo(() => {
    if (requiredDevice !== "cuda" || !selectedNode) return null;
    if (selectedNode.available_gpus.length === 0) {
      return `节点 ${selectedNode.deployment} 未检测到可用 NVIDIA GPU，该 CUDA 镜像不会静默改为 CPU。请切换到配备 GPU 的节点或改选 CPU 镜像。`;
    }
    return null;
  }, [requiredDevice, selectedNode]);

  useEffect(() => {
    if (!open || !selectedNode || prefill?.retryJob) return;
    if (!image.trim() && !prefill?.image && catalogImageOptions.length > 0) {
      const first = catalogImageOptions[0];
      setImage(first.image);
      setShowAdvanced(false);
    }
    if (!name.trim() && !prefill?.name && (prefill?.catalogId || prefill?.displayName)) {
      const base = (prefill.catalogId || prefill.displayName || "plugin")
        .toLowerCase()
        .replace(/[^a-z0-9_-]+/g, "-");
      setName(`${base}-${selectedNode.deployment}`);
    }
  }, [open, selectedNode, image, name, catalogImageOptions, prefill]);

  useEffect(() => {
    if (!open || !selectedNode) return;
    const ports = selectedNode.allowed_ports;
    const currentPort = Number(hostPort);
    const currentUnavailable =
      !hostPort || !ports.includes(currentPort) || occupiedPortSet.has(currentPort);
    if (currentUnavailable) {
      const nextPort = freePorts[0] ?? ports[0];
      if (nextPort !== undefined) {
        setHostPort(String(nextPort));
      }
    }
    if (requiredDevice === "cuda") {
      if (
        selectedNode.available_gpus.length > 0 &&
        !selectedNode.available_gpus.some((slot) => slot.gpu_resource_id === gpuChoice)
      ) {
        setGpuChoice(selectedNode.available_gpus[0].gpu_resource_id);
        setRunQualify(true);
      } else if (selectedNode.available_gpus.length === 0 && gpuChoice !== "") {
        setGpuChoice("");
        setRunQualify(false);
      }
      return;
    }
    if (
      gpuChoice !== "cpu" &&
      !selectedNode.available_gpus.some((slot) => slot.gpu_resource_id === gpuChoice)
    ) {
      if (selectedNode.available_gpus.length > 0) {
        setGpuChoice(selectedNode.available_gpus[0].gpu_resource_id);
        setRunQualify(true);
      } else {
        setGpuChoice("cpu");
        setRunQualify(false);
      }
    }
  }, [open, selectedNode, hostPort, gpuChoice, freePorts, occupiedPortSet, requiredDevice]);

  useEffect(() => {
    if (!open || !selectedNode || !image.trim()) return;
    const rewritten = rewriteLoopbackRegistryForNode(image, selectedNode.allowed_image_hosts);
    if (rewritten !== image.trim()) {
      setImage(rewritten);
      setRewriteNotice(
        `已自动将本机镜像地址切换为当前节点可达的私有仓库地址：${rewritten.split("/")[0]}`,
      );
    }
  }, [open, selectedNode, image]);

  useEffect(() => {
    if (!editing) return;
    saveDeployDraft(prefill?.catalogId, {
      deployment: selectedNode?.deployment ?? selectedDeployment,
      name,
      image,
      hostPort,
      cpus,
      gpuChoice,
      prepareAssets,
      runQualify,
      installRuntimeMode,
      installLocation,
      sshHost,
      sshPort,
      sshUsername,
      sshAuthMethod,
      sshRuntimeMode,
      sshTargetPort,
      sshGpuUuid,
      expectedHostKeyFingerprint: sshFingerprint?.fingerprint,
    });
  }, [
    editing,
    prefill?.catalogId,
    selectedNode?.deployment,
    selectedDeployment,
    name,
    image,
    hostPort,
    cpus,
    gpuChoice,
    prepareAssets,
    runQualify,
    installRuntimeMode,
    installLocation,
    sshHost,
    sshPort,
    sshUsername,
    sshAuthMethod,
    sshRuntimeMode,
    sshTargetPort,
    sshGpuUuid,
    sshFingerprint?.fingerprint,
  ]);

  const selectedGpuSlot = useMemo(() => {
    if (!gpuChoice || gpuChoice === "cpu") return null;
    return selectedNode?.available_gpus.find((slot) => slot.gpu_resource_id === gpuChoice) ?? null;
  }, [selectedNode, gpuChoice]);

  const handleSelectCatalogImage = (selectedDigestRef: string) => {
    const match = catalogImageOptions.find((item) => item.image === selectedDigestRef);
    setImage(selectedDigestRef);
    setErrorMsg(null);
    setRewriteNotice(null);
    if (match) {
      setResolvedMeta({
        resolved_image: match.image,
        digest: match.digest,
        registry_host: match.registry_host,
        repository: match.repository,
        tag: match.tag ?? null,
        source: "runner_cache",
        plugin_id: match.plugin_id ?? null,
        version: match.version ?? null,
        display_name: match.display_name ?? null,
        device: match.device ?? null,
        memory_mb: match.memory_mb ?? null,
        gpu_memory_mb: match.gpu_memory_mb ?? null,
        models: match.models,
        has_prepare_assets: match.has_prepare_assets,
        has_qualification: match.has_qualification,
        asset_manifest_sha256: match.asset_manifest_sha256 ?? null,
      });
      if (match.device === "cuda" && selectedNode?.available_gpus.length && gpuChoice === "cpu") {
        setGpuChoice(selectedNode.available_gpus[0].gpu_resource_id);
        setRunQualify(true);
      }
    }
  };

  const catalogId = prefill?.catalogId?.trim() ?? "";
  const officialCatalogId = effectiveSourceTier === "official" ? catalogId : "";
  const installWithoutWeights = runtimeMode === "uv_venv" && isWeightPlugin(officialCatalogId);
  const autoUv = runtimeMode === "uv_venv" && uvChoice.kind === "official";
  const remoteUv = installLocation === "ssh" && autoUv;
  const ssh = useMemo<ResolvePluginTargetIn["ssh"]>(() => {
    const port = Number(sshPort);
    if (
      !remoteUv ||
      !sshHost.trim() ||
      !sshUsername.trim() ||
      !Number.isInteger(port) ||
      port < 1 ||
      port > 65535 ||
      !sshFingerprintConfirmed ||
      !sshFingerprint
    )
      return;
    const identity = {
      host: sshHost.trim(),
      port,
      username: sshUsername.trim(),
      expected_host_key_fingerprint: sshFingerprint.fingerprint,
    };
    if (sshAuthMethod === "password") {
      if (!sshPassword) return;
      return { ...identity, auth_method: "password", password: sshPassword };
    }
    if (!sshPrivateKey.trim()) return;
    return {
      ...identity,
      auth_method: "private_key",
      private_key: sshPrivateKey,
      ...(sshPassphrase && { passphrase: sshPassphrase }),
    };
  }, [
    remoteUv,
    sshHost,
    sshPort,
    sshUsername,
    sshFingerprintConfirmed,
    sshFingerprint,
    sshAuthMethod,
    sshPassword,
    sshPrivateKey,
    sshPassphrase,
  ]);
  const deviceId =
    installLocation === "ssh" ? sshGpuUuid.trim() : gpuChoice === "cpu" ? "" : gpuChoice;
  const { resolution, resolve } = useInferenceDeployTarget({
    node: editing && selectedNode?.online ? selectedNode : null,
    catalogId: runtimeMode === "container" ? catalogId : autoUv ? officialCatalogId : "",
    mode: runtimeMode,
    location: installLocation,
    deviceId: deviceId || null,
    image: runtimeMode === "container" ? image.trim() : "",
    ssh,
    sshTargetPort: remoteUv ? sshTargetPort : undefined,
  });
  const uvSource =
    runtimeMode === "uv_venv"
      ? selectUvPackage({
          choice: uvChoice,
          catalogId: officialCatalogId,
          roots: configuredBuildRoots,
          device: deviceId ? "cuda" : "cpu",
          resolution,
        })
      : null;
  const targetUnsupportedReason =
    resolution?.status === "failed" && resolution.unsupported
      ? resolution.message
      : runtimeMode === "container"
        ? imageUnsupportedReason
        : null;
  const resolvedTargetArtifact = resolution?.status === "resolved" ? resolution.artifact : null;
  const isOfficialPlugin = effectiveSourceTier === "official" && Boolean(catalogId);
  const onlineNodes = useMemo(() => nodes.filter((node) => node.online), [nodes]);
  const hasMultipleLocalTargets = useMemo(() => {
    if (onlineNodes.length > 1) return true;
    const gpuCount = selectedNode?.available_gpus.length ?? 0;
    if (requiredDevice === "cuda") return gpuCount > 1;
    return gpuCount > 0;
  }, [onlineNodes.length, selectedNode?.available_gpus.length, requiredDevice]);
  const autoSingleLocalTarget =
    isOfficialPlugin &&
    installLocation === "local" &&
    !prefill?.retryJob &&
    (Boolean(resolvedTargetArtifact?.single_target_auto) || !hasMultipleLocalTargets);

  useEffect(() => {
    if (!open || !resolvedTargetArtifact) return;
    if (
      resolvedTargetArtifact.suggested_host_port &&
      !portManuallyEdited &&
      !occupiedPortSet.has(resolvedTargetArtifact.suggested_host_port)
    ) {
      setHostPort(String(resolvedTargetArtifact.suggested_host_port));
    }
    if (
      resolvedTargetArtifact.selected_deployment &&
      !selectedDeployment &&
      nodes.some((n) => n.deployment === resolvedTargetArtifact.selected_deployment && n.online)
    ) {
      setSelectedDeployment(resolvedTargetArtifact.selected_deployment);
    }
    if (
      isOfficialPlugin &&
      runtimeMode === "container" &&
      resolvedTargetArtifact.resolved_image &&
      !image.trim()
    ) {
      setImage(resolvedTargetArtifact.resolved_image);
    }
  }, [
    open,
    resolvedTargetArtifact,
    portManuallyEdited,
    occupiedPortSet,
    selectedDeployment,
    nodes,
    isOfficialPlugin,
    runtimeMode,
    image,
  ]);

  useEffect(() => {
    setImageUnsupportedReason(null);
  }, [image, selectedNode?.deployment, gpuChoice, installLocation]);

  const handleResolveImage = async (): Promise<string | null> => {
    const raw = image.trim();
    if (!raw) {
      setErrorMsg("请先输入镜像地址（支持 repo:tag 或 repo@sha256:...）。");
      return null;
    }
    setErrorMsg(null);
    setResolvingImage(true);
    try {
      const resolved = await adminPluginDeploymentsApi.resolveImage({
        image_ref: raw,
        deployment: selectedNode?.deployment ?? null,
        ...(selectedNode?.host_os ? { target_os: selectedNode.host_os } : {}),
        ...(selectedNode?.host_arch ? { target_arch: selectedNode.host_arch } : {}),
        ...(gpuChoice ? { target_device: gpuChoice === "cpu" ? "cpu" : "cuda" } : {}),
      });
      setImage(resolved.resolved_image);
      setResolvedMeta(resolved);
      setImageUnsupportedReason(null);
      if (
        resolved.device === "cuda" &&
        selectedNode?.available_gpus.length &&
        gpuChoice === "cpu"
      ) {
        setGpuChoice(selectedNode.available_gpus[0].gpu_resource_id);
        setRunQualify(true);
      }
      return resolved.resolved_image;
    } catch (err) {
      const msg = err instanceof Error ? err.message : "解析镜像摘要失败，请检查仓库与标签。";
      if (isTargetUnsupportedError(err)) {
        setImageUnsupportedReason(msg);
      } else {
        setImageUnsupportedReason(null);
        setErrorMsg(msg);
      }
      return null;
    } finally {
      setResolvingImage(false);
    }
  };

  const handleGpuChoiceChange = (next: string) => {
    setGpuChoice(next);
    if (next !== "cpu") {
      setRunQualify(true);
    } else {
      setRunQualify(false);
    }
  };

  useEffect(() => {
    fingerprintProbe.current = null;
    setProbingFingerprint(false);
  }, [open, sshHost, sshPort, sshManageTarget]);

  const handleProbeSshFingerprint = async () => {
    const cleanedHost = sshHost.trim();
    const parsedSshPort = Number.parseInt(sshPort, 10);
    if (!cleanedHost) {
      setErrorMsg("请先填写远程主机 IP 或主机名。");
      return;
    }
    if (!Number.isInteger(parsedSshPort) || parsedSshPort < 1 || parsedSshPort > 65535) {
      setErrorMsg("SSH 端口须为 1..65535 的整数。");
      return;
    }
    setErrorMsg(null);
    setSshHostKeyDriftAlert(null);
    const request = Symbol();
    fingerprintProbe.current = request;
    setProbingFingerprint(true);
    if (!isSshManageMode) {
      setSshFingerprint(null);
      setSshFingerprintConfirmed(false);
    }
    try {
      const probed = await adminPluginDeploymentsApi.probeSshFingerprint({
        host: cleanedHost,
        port: parsedSshPort,
      });
      if (fingerprintProbe.current !== request) return;
      if (sshManageTarget && probed.fingerprint !== sshManageTarget.expectedHostKeyFingerprint) {
        setSshFingerprint(probed);
        setSshFingerprintConfirmed(false);
        setSshHostKeyDriftAlert(
          `检测到远程主机指纹已变更（原固定指纹 ${sshManageTarget.expectedHostKeyFingerprint}，当前返回 ${probed.fingerprint}），已阻止连接以防中间人或主机替换风险。`,
        );
        return;
      }
      setSshFingerprint(probed);
      if (sshManageTarget) {
        setSshFingerprintConfirmed(true);
      }
    } catch (err) {
      if (fingerprintProbe.current === request) {
        setErrorMsg(err instanceof Error ? err.message : "获取远程 SSH 主机指纹失败。");
      }
    } finally {
      if (fingerprintProbe.current === request) setProbingFingerprint(false);
    }
  };

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    setErrorMsg(null);
    if (
      !selectedNode?.online ||
      (sshManageTarget
        ? !canManageNode
        : !selectedNode.available || selectedNode.requires_inspection)
    ) {
      setErrorMsg(
        selectedNode?.reason ?? "所选部署节点当前离线、心跳已过期或待核查，请刷新在线节点后重试。",
      );
      return;
    }
    if (sshManageTarget) {
      const cleanedUser = sshUsername.trim();
      const parsedSshPort = Number.parseInt(sshPort, 10);
      if (!cleanedUser) {
        setErrorMsg("请填写 SSH 登录账号。");
        return;
      }
      if (!Number.isInteger(parsedSshPort) || parsedSshPort < 1 || parsedSshPort > 65535) {
        setErrorMsg("SSH 端口须为 1..65535 的整数。");
        return;
      }
      if (sshHostKeyDriftAlert || !sshFingerprint || !sshFingerprintConfirmed) {
        setErrorMsg("远程主机 SSH 指纹未通过核对，请核实目标机指纹后再继续。");
        return;
      }
      if (sshAuthMethod === "password" && !sshPassword) {
        setErrorMsg("请填写本次操作用的一次性 SSH 密码（仅内存单次转发，不落盘）。");
        return;
      }
      if (sshAuthMethod === "private_key" && !sshPrivateKey.trim()) {
        setErrorMsg("请粘贴本次操作用的一次性 SSH 私钥（仅内存单次转发，不落盘）。");
        return;
      }
      setSubmitting(true);
      try {
        const created = await adminPluginDeploymentsApi.submitJob({
          action: "manage_inference_ssh",
          expected_deployment: selectedNode.deployment,
          expected_runner_id: selectedNode.runner_id,
          manage_ssh: {
            installation_id: sshManageTarget.installationId,
            expected_revision: sshManageTarget.expectedRevision,
            ...(sshManageOperation === "recover" ? { reconcile_job_id: pendingStart } : {}),
            ssh_host: sshManageTarget.sshHost,
            ssh_port: parsedSshPort,
            ssh_username: cleanedUser,
            expected_host_key_fingerprint: sshManageTarget.expectedHostKeyFingerprint,
            auth_method: sshAuthMethod,
            ssh_password: sshAuthMethod === "password" ? sshPassword : null,
            ssh_private_key: sshAuthMethod === "private_key" ? sshPrivateKey : null,
            ssh_passphrase: sshAuthMethod === "private_key" && sshPassphrase ? sshPassphrase : null,
            runtime_mode: sshManageTarget.runtimeMode,
            ...(sshManageTarget.operation === "prepare_weights"
              ? { operation: sshManageTarget.operation, weights: sshManageTarget.weights }
              : { operation: sshManageTarget.operation, tail: 120 }),
          },
        });
        setSshPassword("");
        setSshPrivateKey("");
        setSshPassphrase("");
        if (sshManageTarget.operation === "prepare_weights" && onWeightSubmission) {
          onWeightSubmission({ kind: "tracking", id: created.id });
        } else {
          setActiveJobId(created.id);
          onRefreshStatus();
        }
      } catch (err) {
        const message =
          err instanceof Error ? err.message : "提交远程 SSH 受管操作失败，请检查凭据后重试。";
        if (sshManageTarget.operation === "prepare_weights" && onWeightSubmission) {
          onWeightSubmission({ kind: "failed", message });
        } else {
          setErrorMsg(message);
        }
      } finally {
        setSubmitting(false);
      }
      return;
    }
    const trimmedName = name.trim();
    if (!trimmedName) {
      setErrorMsg("请填写推理插件实例名称。");
      return;
    }
    if (installLocation === "ssh") {
      const cleanedHost = sshHost.trim();
      const cleanedUser = sshUsername.trim();
      const parsedSshPort = Number(sshPort);
      const parsedTargetPort = Number(sshTargetPort);
      if (!cleanedHost || !cleanedUser) {
        setErrorMsg("请填写远程主机地址与 SSH 登录账号。");
        return;
      }
      if (!Number.isInteger(parsedSshPort) || parsedSshPort < 1 || parsedSshPort > 65535) {
        setErrorMsg("SSH 端口须为 1..65535 的整数。");
        return;
      }
      if (!Number.isInteger(parsedTargetPort) || parsedTargetPort < 1 || parsedTargetPort > 65535) {
        setErrorMsg("远端推理服务端口须为 1..65535 的整数。");
        return;
      }
      if (!sshFingerprint || !sshFingerprintConfirmed) {
        setErrorMsg("请先获取并勾选确认远程主机的 SSH 指纹。");
        return;
      }
      if (sshAuthMethod === "password" && !sshPassword) {
        setErrorMsg("请填写本次安装用的一次性 SSH 密码（仅内存转发，不落盘）。");
        return;
      }
      if (sshAuthMethod === "private_key" && !sshPrivateKey.trim()) {
        setErrorMsg("请粘贴本次安装用的一次性 SSH 私钥（仅内存转发，不落盘）。");
        return;
      }
      let source;
      if (uvSource) {
        if (!uvSource.payload) return;
        source = { runtime_mode: "uv_venv", source_tier: "official", ...uvSource.payload } as const;
      } else {
        let candidate = image.trim();
        if (!candidate) {
          setErrorMsg("请展开高级设置或填写要部署的容器镜像。");
          return;
        }
        if (!OCI_DIGEST_RE.test(candidate)) {
          const resolved = await handleResolveImage();
          if (!resolved) return;
          candidate = resolved;
        }
        source = {
          runtime_mode: "container",
          catalog_id: prefill?.catalogId ?? null,
          source_tier: effectiveSourceTier,
          image: candidate,
        } as const;
      }
      setSubmitting(true);
      try {
        const created = await adminPluginDeploymentsApi.submitJob({
          action: "deploy_inference_ssh",
          expected_deployment: selectedNode.deployment,
          expected_runner_id: selectedNode.runner_id,
          deploy_ssh: {
            ...source,
            name: trimmedName,
            ssh_host: cleanedHost,
            ssh_port: parsedSshPort,
            ssh_username: cleanedUser,
            expected_host_key_fingerprint: sshFingerprint.fingerprint,
            auth_method: sshAuthMethod,
            ssh_password: sshAuthMethod === "password" ? sshPassword : null,
            ssh_private_key: sshAuthMethod === "private_key" ? sshPrivateKey : null,
            ssh_passphrase: sshAuthMethod === "private_key" && sshPassphrase ? sshPassphrase : null,
            host_port: parsedTargetPort,
            gpu_uuid: sshGpuUuid.trim() || null,
          },
        });
        setSshPassword("");
        setSshPrivateKey("");
        setSshPassphrase("");
        setActiveJobId(created.id);
        saveActiveJobId(prefill?.catalogId, created.id);
        onRefreshStatus();
      } catch (err) {
        setErrorMsg(
          err instanceof Error ? err.message : "提交远程 SSH 安装任务失败，请检查参数后重试。",
        );
      } finally {
        setSubmitting(false);
      }
      return;
    }
    if (uvSource) {
      if (!uvSource.payload) return;
      const parsedPort = Number.parseInt(hostPort, 10);
      if (!Number.isInteger(parsedPort) || parsedPort < 1 || parsedPort > 65535) {
        setErrorMsg("请选择有效的宿主端口。");
        return;
      }
      if (occupiedPortSet.has(parsedPort)) {
        setErrorMsg(`端口 ${parsedPort} 已被占用，请选择标记为空闲的其他端口。`);
        return;
      }
      setSubmitting(true);
      try {
        const created = await adminPluginDeploymentsApi.submitJob({
          action: "deploy_inference_uv",
          expected_deployment: selectedNode.deployment,
          expected_runner_id: selectedNode.runner_id,
          deploy_uv: {
            ...uvSource.payload,
            name: trimmedName,
            host_port: parsedPort,
            gpu_resource_id: selectedGpuSlot?.gpu_resource_id ?? null,
            physical_gpu_uuid: selectedGpuSlot?.physical_gpu_uuid ?? null,
            source_tier: "official",
          },
        });
        setActiveJobId(created.id);
        saveActiveJobId(prefill?.catalogId, created.id);
        onRefreshStatus();
      } catch (err) {
        setErrorMsg(
          err instanceof Error ? err.message : "提交独立 uv 环境部署任务失败，请检查参数后重试。",
        );
      } finally {
        setSubmitting(false);
      }
      return;
    }

    if (cudaGpuMissingReason) {
      setErrorMsg(cudaGpuMissingReason);
      return;
    }
    if (requiredDevice === "cuda" && !selectedGpuSlot) {
      setErrorMsg("该镜像需要 CUDA GPU，请选择可用 GPU 槽位（不会静默改为 CPU）。");
      return;
    }
    let finalImage =
      image.trim() ||
      (isOfficialPlugin && resolvedTargetArtifact?.resolved_image
        ? resolvedTargetArtifact.resolved_image.trim()
        : "");
    if (!finalImage) {
      setErrorMsg("请填写或选择容器镜像。");
      return;
    }
    if (!OCI_DIGEST_RE.test(finalImage)) {
      const resolved = await handleResolveImage();
      if (!resolved) return;
      finalImage = resolved;
    }
    const parsedPort = Number.parseInt(hostPort, 10);
    const parsedCpus = Number.parseFloat(cpus);
    if (!Number.isInteger(parsedPort) || parsedPort < 1 || parsedPort > 65535) {
      setErrorMsg("请选择有效的宿主端口。");
      return;
    }
    if (occupiedPortSet.has(parsedPort)) {
      setErrorMsg(`端口 ${parsedPort} 已被占用，请选择标记为空闲的其他端口。`);
      return;
    }
    if (!Number.isFinite(parsedCpus) || parsedCpus <= 0 || parsedCpus > 256) {
      setErrorMsg("CPU 配额须为大于 0 且不超过 256 的数值。");
      return;
    }

    setSubmitting(true);
    try {
      const created = await adminPluginDeploymentsApi.submitJob({
        action: "deploy_inference_container",
        expected_deployment: selectedNode.deployment,
        expected_runner_id: selectedNode.runner_id,
        deploy_inference: {
          catalog_id: prefill?.catalogId ?? null,
          name: trimmedName,
          image: finalImage,
          host_port: parsedPort,
          cpus: parsedCpus,
          gpu_resource_id: selectedGpuSlot?.gpu_resource_id ?? null,
          physical_gpu_uuid: selectedGpuSlot?.physical_gpu_uuid ?? null,
          prepare_assets: prepareAssets,
          run_qualify: Boolean(selectedGpuSlot && runQualify),
          source_tier: effectiveSourceTier,
        },
      });
      setActiveJobId(created.id);
      saveActiveJobId(prefill?.catalogId, created.id);
      onRefreshStatus();
    } catch (err) {
      setErrorMsg(
        err instanceof Error ? err.message : "提交推理容器部署任务失败，请检查参数后重试。",
      );
    } finally {
      setSubmitting(false);
    }
  };

  const handleRetryFailedJob = (job: PluginDeployJobOut) => {
    const jobNode = nodes.find((n) => n.deployment === job.deployment);
    if (job.requires_inspection || jobNode?.requires_inspection) {
      onRefreshStatus();
      setErrorMsg(
        "该中断任务存在待核查的宿主机容器状态，请等待 Runner 自动对账或核实容器状态解除锁定后再重试。",
      );
      return;
    }
    saveActiveJobId(prefill?.catalogId, null);
    setFailedJob(job);
    onRefreshStatus();
  };

  const handleCloseModal = () => {
    setSshPassword("");
    setSshPrivateKey("");
    setSshPassphrase("");
    onClose();
  };

  const runProjectEnablement = async (
    targetProjectIds: string[],
    registryId: string | null,
    poolId: string | null,
    previouslySucceeded: string[] = [],
  ) => {
    if (targetProjectIds.length === 0 || (!poolId && !registryId)) return;
    setPostInstallEnable({ status: "enabling" });
    const succeededIds = [...previouslySucceeded];
    const failed: Array<{ id: string; name: string; error: string }> = [];
    for (const pid of targetProjectIds) {
      try {
        if (poolId) {
          await mlBackendsApi.setPoolEnablement(pid, poolId, { enabled: true });
        } else if (registryId) {
          await mlBackendsApi.setEnablement(pid, registryId, { enabled: true });
        }
        succeededIds.push(pid);
        await queryClient.invalidateQueries({ queryKey: ["ml-backends", pid] });
        await queryClient.invalidateQueries({ queryKey: ["project", pid] });
      } catch (err) {
        const projName = manageableProjects.find((p) => p.id === pid)?.name ?? pid;
        failed.push({ id: pid, name: projName, error: formatInferencePluginError(err) });
      }
    }
    if (failed.length > 0) {
      setPostInstallEnable({
        status: "partial_failed",
        registryId,
        poolId,
        succeededIds,
        failed,
      });
    } else {
      setPostInstallEnable({ status: "ready", enabledIds: succeededIds });
    }
  };

  const handleJobCompletedAndClear = (job: PluginDeployJobOut) => {
    if (!isSshManageMode) {
      saveActiveJobId(prefill?.catalogId, null);
    }
    const resultObj = job.result;
    if (
      resultObj?.trial_ready === false &&
      (!installsWithoutWeights(job) || resultObj.failed_direction)
    ) {
      const dir =
        typeof resultObj.failed_direction === "string"
          ? resultObj.failed_direction
          : "remote_to_platform";
      const reachObj =
        resultObj.reachability && typeof resultObj.reachability === "object"
          ? (resultObj.reachability as { message?: unknown })
          : null;
      setCompletedReachabilityWarning(
        typeof reachObj?.message === "string" && reachObj.message
          ? reachObj.message
          : `网络探测未完全就绪（方向：${dir}），实例已登记但当前不能直接试跑，请检查跨主机防火墙与回程地址。`,
      );
    } else {
      setCompletedReachabilityWarning(null);
    }
    if (
      !isSshManageMode &&
      job.status === "succeeded" &&
      !isPersonalEdition &&
      selectedProjectIds.length > 0
    ) {
      const registryId =
        typeof resultObj?.registry_id === "string" && resultObj.registry_id
          ? resultObj.registry_id
          : typeof resultObj?.installation_id === "string" && resultObj.installation_id
            ? resultObj.installation_id
            : null;
      const poolId =
        typeof resultObj?.pool_id === "string" && resultObj.pool_id ? resultObj.pool_id : null;
      if (poolId || registryId) {
        void runProjectEnablement(selectedProjectIds, registryId, poolId);
      }
    }
    onJobCompleted(job);
  };

  const nameId = `${idPrefix}-name`;
  const imageId = `${idPrefix}-image`;
  const imageHintId = `${idPrefix}-image-hint`;
  const cpusId = `${idPrefix}-cpus`;
  const uvSourceHintId = `${idPrefix}-uv-source-hint`;
  const uvPackageId = `${idPrefix}-uv-package`;
  const uvPackageHintId = `${idPrefix}-uv-package-hint`;
  const sshHostId = `${idPrefix}-ssh-host`;
  const sshPortId = `${idPrefix}-ssh-port`;
  const sshUserId = `${idPrefix}-ssh-user`;
  const sshSecretId = `${idPrefix}-ssh-secret`;
  const sshSecretHintId = `${idPrefix}-ssh-secret-hint`;
  const sshPassphraseId = `${idPrefix}-ssh-passphrase`;
  const sshTargetPortId = `${idPrefix}-ssh-target-port`;
  const sshGpuUuidId = `${idPrefix}-ssh-gpu-uuid`;

  const modalTitle = activeJobId
    ? isSshManageMode
      ? "SSH 远程受管实例任务进度与日志"
      : "推理服务部署进度与日志"
    : sshManageTarget
      ? `${SSH_MANAGE_LABELS[sshManageTarget.operation]} · ${sshManageTarget.displayName}`
      : prefill?.displayName
        ? `部署推理服务 · ${prefill.displayName}`
        : "部署推理服务";

  return (
    <Modal open={open} onClose={handleCloseModal} title={modalTitle} width={760}>
      <div className="flex flex-col gap-4">
        <DeployerStatusBanner
          deployerStatus={deployerStatus}
          statusLoading={statusLoading}
          showOfflineGuide={!activeJobId}
          selectedDeployment={selectedNode?.deployment ?? null}
          onSelectDeployment={
            activeJobId || isSshManageMode || (autoSingleLocalTarget && onlineNodes.length <= 1)
              ? undefined
              : (deployment) => {
                  setSelectedDeployment(deployment);
                  setUvChoice({ kind: "official" });
                  setErrorMsg(null);
                }
          }
          showRemoteGuide={!activeJobId && !isSshManageMode && !autoSingleLocalTarget}
          onRefreshStatus={onRefreshStatus}
        />

        {activeJobId ? (
          <div className="flex flex-col gap-3">
            {completedReachabilityWarning && (
              <div
                role="alert"
                className="rounded-lg bg-status-warning-soft px-(--sc-pad-box-x) py-(--sc-pad-box-y) text-xs text-status-warning"
              >
                {completedReachabilityWarning}
              </div>
            )}
            {postInstallEnable.status === "enabling" && (
              <div
                role="status"
                className="flex items-center gap-2 rounded-lg bg-status-info-soft px-(--sc-pad-box-x) py-(--sc-pad-box-y) text-xs text-status-info"
              >
                <Spinner className="size-3.5" />
                <span>安装已完成，正在为所选项目启用推理服务…</span>
              </div>
            )}
            {postInstallEnable.status === "ready" && (
              <div
                role="status"
                className="rounded-lg bg-status-positive-soft px-(--sc-pad-box-x) py-(--sc-pad-box-y) text-xs text-status-positive"
              >
                已为所选 {postInstallEnable.enabledIds.length} 个项目启用该推理服务。
              </div>
            )}
            {postInstallEnable.status === "partial_failed" && (
              <div
                role="alert"
                className="flex flex-col gap-2 rounded-lg bg-status-danger-soft px-(--sc-pad-box-x) py-(--sc-pad-box-y) text-xs text-status-danger"
              >
                <div className="font-medium">
                  推理服务已安装并保留，但以下项目启用失败（无需重新安装）：
                </div>
                <ul className="m-0 list-disc pl-4">
                  {postInstallEnable.failed.map((f) => (
                    <li key={f.id}>
                      {f.name}：{f.error}
                    </li>
                  ))}
                </ul>
                <div className="flex items-center gap-2">
                  <Button
                    type="button"
                    size="sm"
                    variant="primary"
                    onClick={() =>
                      void runProjectEnablement(
                        postInstallEnable.failed.map((f) => f.id),
                        postInstallEnable.registryId,
                        postInstallEnable.poolId,
                        postInstallEnable.succeededIds,
                      )
                    }
                  >
                    仅重试项目启用
                  </Button>
                </div>
              </div>
            )}
            {errorMsg && (
              <div
                role="alert"
                className="rounded-lg bg-status-danger-soft px-(--sc-pad-box-x) py-(--sc-pad-box-y) text-xs text-status-danger"
              >
                {errorMsg}
              </div>
            )}
            <DeployJobProgressPanel
              open={open}
              jobId={activeJobId}
              onClose={() => {
                if (!isSshManageMode) {
                  saveActiveJobId(prefill?.catalogId, null);
                }
                handleCloseModal();
              }}
              onJobCompleted={handleJobCompletedAndClear}
              onOpenInstallationDetail={onOpenInstallationDetail}
              onRetryJob={isSshManageMode ? undefined : handleRetryFailedJob}
            />
          </div>
        ) : sshManageTarget ? (
          <form onSubmit={handleSubmit} className="flex flex-col gap-3">
            <div className="flex flex-wrap items-center justify-between gap-2 border-y border-border py-2.5 text-xs">
              <div className="flex flex-wrap items-center gap-2">
                <Badge variant="outline">SSH 远程受管</Badge>
                <span className="font-mono text-foreground">
                  {sshManageTarget.sshHost}:{sshManageTarget.hostPort}
                </span>
                <span className="text-muted-foreground">实例：</span>
                <span className="font-mono text-foreground">
                  {sshManageTarget.installationId.slice(0, 8)}
                </span>
                <span className="font-sans tabular-nums text-muted-foreground">
                  修订 r{sshManageTarget.expectedRevision}
                </span>
              </div>
              <Badge variant="default">
                {sshManageTarget.runtimeMode === "uv_venv" ? "独立 uv 环境" : "Docker 容器"}
              </Badge>
            </div>

            {sshManageTarget.operation === "prepare_weights" && (
              <p className="m-0 text-sm text-foreground">
                {sshManageTarget.weights.approved.length === 0
                  ? "本次将撤销此实例的全部模型授权，保留已下载的文件。"
                  : `本次仅授权所选的 ${sshManageTarget.weights.approved.length} 个模型组合，按需下载并校验权重。`}
              </p>
            )}
            <p className="m-0 text-xs text-muted-foreground">
              {!canManageNode
                ? "节点或实例状态已变化，当前无法执行此操作。请刷新后从实例菜单重新选择。"
                : sshManageOperation === "recover"
                  ? "核对原启动作业和远端进程后启用流量，不会再启动一个实例。"
                  : sshManageOperation === "logs" || sshManageOperation === "reauth_preflight"
                    ? "只读核验，不会启用实例或解除待核查状态。"
                    : "核对启动身份后执行操作，完成后断开 SSH。"}
            </p>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="flex flex-col gap-1">
                <label htmlFor={sshPortId} className="text-xs font-medium text-foreground">
                  SSH 端口
                </label>
                <Input
                  id={sshPortId}
                  type="number"
                  min={1}
                  max={65535}
                  value={sshPort}
                  onChange={(e) => setSshPort(e.target.value)}
                  className="font-mono tabular-nums"
                  required
                />
              </div>
              <div className="flex flex-col gap-1">
                <label htmlFor={sshUserId} className="text-xs font-medium text-foreground">
                  SSH 账号
                </label>
                <Input
                  id={sshUserId}
                  value={sshUsername}
                  onChange={(e) => setSshUsername(e.target.value)}
                  className="font-mono"
                  required
                />
              </div>
            </div>

            <div className="flex flex-col gap-2 border-y border-border py-2.5 text-xs">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="font-medium text-foreground">已固定 SSH 主机指纹</span>
                <Button
                  type="button"
                  size="xs"
                  variant="default"
                  disabled={probingFingerprint}
                  onClick={() => void handleProbeSshFingerprint()}
                >
                  {probingFingerprint ? (
                    <Spinner className="size-3.5" />
                  ) : (
                    <ShieldCheck size={13} />
                  )}
                  {probingFingerprint ? "校验中…" : "重新探测当前主机指纹"}
                </Button>
              </div>
              <span className="break-all font-mono text-muted-foreground">
                {sshManageTarget.expectedHostKeyFingerprint}
              </span>
              {sshHostKeyDriftAlert && (
                <div
                  role="alert"
                  className="rounded-lg bg-status-danger-soft px-(--sc-pad-box-x) py-(--sc-pad-box-y) text-xs text-status-danger"
                >
                  {sshHostKeyDriftAlert}
                </div>
              )}
            </div>

            <div className="flex flex-col gap-1">
              <span className="text-xs font-medium text-foreground">SSH 一次性认证方式</span>
              <Select
                label="SSH 认证方式"
                className="w-full"
                value={sshAuthMethod}
                onValueChange={(next) => {
                  setSshAuthMethod(next === "private_key" ? "private_key" : "password");
                  setSshPassword("");
                  setSshPrivateKey("");
                  setSshPassphrase("");
                }}
                items={[
                  { value: "password", label: "临时密码" },
                  { value: "private_key", label: "一次性私钥" },
                ]}
              />
            </div>

            {sshAuthMethod === "password" ? (
              <div className="flex flex-col gap-1">
                <label htmlFor={sshSecretId} className="text-xs font-medium text-foreground">
                  临时 SSH 密码
                </label>
                <Input
                  id={sshSecretId}
                  type="password"
                  autoComplete="off"
                  value={sshPassword}
                  onChange={(e) => setSshPassword(e.target.value)}
                  aria-describedby={sshSecretHintId}
                  placeholder="仅本次运维单次内存使用，不落盘且不写入浏览器存储"
                  required
                />
                <span id={sshSecretHintId} className="text-xs text-muted-foreground">
                  密码仅在内存中单次消费，执行完毕后立即清除并断开 SSH 会话。
                </span>
              </div>
            ) : (
              <div className="flex flex-col gap-2">
                <div className="flex flex-col gap-1">
                  <label htmlFor={sshSecretId} className="text-xs font-medium text-foreground">
                    一次性 SSH 私钥（PEM）
                  </label>
                  <Textarea
                    id={sshSecretId}
                    rows={4}
                    value={sshPrivateKey}
                    onChange={(e) => setSshPrivateKey(e.target.value)}
                    aria-describedby={sshSecretHintId}
                    placeholder="-----BEGIN OPENSSH PRIVATE KEY-----"
                    className="font-mono text-xs"
                    required
                  />
                  <span id={sshSecretHintId} className="text-xs text-muted-foreground">
                    私钥仅内存单次消费，不写入磁盘、任务队列、日志或浏览器存储。
                  </span>
                </div>
                <div className="flex flex-col gap-1">
                  <label htmlFor={sshPassphraseId} className="text-xs font-medium text-foreground">
                    私钥口令（可选）
                  </label>
                  <Input
                    id={sshPassphraseId}
                    type="password"
                    autoComplete="off"
                    value={sshPassphrase}
                    onChange={(e) => setSshPassphrase(e.target.value)}
                  />
                </div>
              </div>
            )}

            {errorMsg && (
              <div
                role="alert"
                className="rounded-lg bg-status-danger-soft px-(--sc-pad-box-x) py-(--sc-pad-box-y) text-xs text-status-danger"
              >
                {errorMsg}
              </div>
            )}

            <div className="flex items-center justify-end gap-2 border-t border-border pt-3">
              <Button type="button" size="sm" variant="ghost" onClick={handleCloseModal}>
                取消
              </Button>
              <Button
                type="submit"
                size="sm"
                variant={sshManageOperation === "uninstall" ? "danger" : "primary"}
                disabled={
                  submitting ||
                  !canManageNode ||
                  Boolean(sshHostKeyDriftAlert) ||
                  !sshFingerprintConfirmed
                }
              >
                {submitting
                  ? "执行中…"
                  : sshManageOperation === "uninstall"
                    ? "授权并卸载远端实例"
                    : sshManageOperation === "recover"
                      ? "授权并恢复启用"
                      : sshManageOperation === "prepare_weights"
                        ? "确认并执行权重任务"
                        : "授权并执行远程动作"}
              </Button>
            </div>
          </form>
        ) : (
          <form onSubmit={handleSubmit} className="flex flex-col gap-3">
            {!autoSingleLocalTarget && (
              <div className="flex flex-col gap-1">
                <span className="text-xs font-medium text-foreground">安装位置</span>
                <Select
                  label="安装位置"
                  className="w-full"
                  value={installLocation}
                  onValueChange={(next) => {
                    setInstallLocation(next === "ssh" ? "ssh" : "local");
                    if (next === "ssh") setSshRuntimeMode(installRuntimeMode);
                    setUvChoice({ kind: "official" });
                    setErrorMsg(null);
                  }}
                  items={[
                    { value: "local", label: "本机（YOAO 所在服务器）" },
                    { value: "ssh", label: "远程主机（通过 SSH，免预装 Runner）" },
                  ]}
                />
                <span className="text-xs text-muted-foreground">
                  {installLocation === "ssh"
                    ? "由本机部署器按需 SSH 连接目标主机完成安装并立即断开，目标机无需常驻 YOAO Agent。"
                    : "直接在本机安装并运行推理插件；局域网无 SSH 主机可在详情页使用手动命令或离线包。"}
                </span>
              </div>
            )}

            {installLocation === "ssh" && (
              <div className="flex flex-col gap-3 border-y border-border py-3">
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                  <div className="flex flex-col gap-1">
                    <label htmlFor={sshHostId} className="text-xs font-medium text-foreground">
                      远程主机地址
                    </label>
                    <Input
                      id={sshHostId}
                      value={sshHost}
                      onChange={(e) => {
                        setSshHost(e.target.value);
                        if (uvChoice.kind === "directory")
                          setUvChoice({ kind: "directory", path: "" });
                        setSshFingerprint(null);
                        setSshFingerprintConfirmed(false);
                      }}
                      placeholder="192.168.1.100"
                      className="font-mono"
                      required
                    />
                  </div>
                  <div className="flex flex-col gap-1">
                    <label htmlFor={sshPortId} className="text-xs font-medium text-foreground">
                      SSH 端口
                    </label>
                    <Input
                      id={sshPortId}
                      type="number"
                      min={1}
                      max={65535}
                      value={sshPort}
                      onChange={(e) => {
                        setSshPort(e.target.value);
                        if (uvChoice.kind === "directory")
                          setUvChoice({ kind: "directory", path: "" });
                        setSshFingerprint(null);
                        setSshFingerprintConfirmed(false);
                      }}
                      className="font-mono tabular-nums"
                      required
                    />
                  </div>
                  <div className="flex flex-col gap-1">
                    <label htmlFor={sshUserId} className="text-xs font-medium text-foreground">
                      SSH 账号
                    </label>
                    <Input
                      id={sshUserId}
                      value={sshUsername}
                      onChange={(e) => setSshUsername(e.target.value)}
                      placeholder="ubuntu"
                      className="font-mono"
                      required
                    />
                  </div>
                </div>

                <div className="flex flex-col gap-2">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="text-xs font-medium text-foreground">SSH 主机指纹核验</span>
                    <Button
                      type="button"
                      size="xs"
                      variant="default"
                      disabled={probingFingerprint || !sshHost.trim()}
                      onClick={() => void handleProbeSshFingerprint()}
                    >
                      {probingFingerprint ? (
                        <Spinner className="size-3.5" />
                      ) : (
                        <ShieldCheck size={13} />
                      )}
                      {probingFingerprint ? "获取指纹中…" : "获取并核对主机指纹"}
                    </Button>
                  </div>
                  {sshFingerprint && (
                    <div className="flex flex-col gap-2 rounded-md bg-muted/40 px-(--sc-pad-box-x) py-(--sc-pad-box-y) text-xs">
                      <div className="flex flex-wrap items-center gap-2">
                        <Badge variant="outline">{sshFingerprint.key_type}</Badge>
                        <span className="break-all font-mono text-foreground">
                          {sshFingerprint.fingerprint}
                        </span>
                      </div>
                      <label className="inline-flex cursor-pointer items-center gap-2 text-foreground">
                        <Checkbox
                          checked={sshFingerprintConfirmed}
                          onCheckedChange={(v) => setSshFingerprintConfirmed(Boolean(v))}
                        />
                        <span>我已核对上述 SSH 主机指纹与目标机一致，允许连接安装</span>
                      </label>
                    </div>
                  )}
                </div>

                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <div className="flex flex-col gap-1">
                    <span className="text-xs font-medium text-foreground">SSH 一次性认证方式</span>
                    <Select
                      label="SSH 认证方式"
                      className="w-full"
                      value={sshAuthMethod}
                      onValueChange={(next) => {
                        setSshAuthMethod(next === "private_key" ? "private_key" : "password");
                        setSshPassword("");
                        setSshPrivateKey("");
                        setSshPassphrase("");
                      }}
                      items={[
                        { value: "password", label: "临时密码（不落盘）" },
                        { value: "private_key", label: "一次性私钥（不落盘）" },
                      ]}
                    />
                  </div>
                  <div className="flex flex-col gap-1">
                    <span className="text-xs font-medium text-foreground">远端运行方式</span>
                    <Select
                      label="远端运行方式"
                      className="w-full"
                      value={sshRuntimeMode}
                      onValueChange={(next) => {
                        setSshRuntimeMode(next === "uv_venv" ? "uv_venv" : "container");
                        setUvChoice({ kind: "official" });
                        setErrorMsg(null);
                      }}
                      items={[
                        { value: "container", label: "Docker 容器（复用 / 直拉 / SSH 推送）" },
                        { value: "uv_venv", label: "独立 uv 环境（无 Docker，官方包）" },
                      ]}
                    />
                  </div>
                </div>

                {sshAuthMethod === "password" ? (
                  <div className="flex flex-col gap-1">
                    <label htmlFor={sshSecretId} className="text-xs font-medium text-foreground">
                      临时 SSH 密码
                    </label>
                    <Input
                      id={sshSecretId}
                      type="password"
                      autoComplete="off"
                      value={sshPassword}
                      onChange={(e) => setSshPassword(e.target.value)}
                      aria-describedby={sshSecretHintId}
                      placeholder="仅本次安装内存使用，不写入队列、日志或浏览器存储"
                      required
                    />
                    <span id={sshSecretHintId} className="text-xs text-muted-foreground">
                      仅在你点击预检或安装时发送密码，不写入队列或浏览器存储。
                    </span>
                  </div>
                ) : (
                  <div className="flex flex-col gap-2">
                    <div className="flex flex-col gap-1">
                      <label htmlFor={sshSecretId} className="text-xs font-medium text-foreground">
                        一次性 SSH 私钥（PEM）
                      </label>
                      <Textarea
                        id={sshSecretId}
                        rows={4}
                        value={sshPrivateKey}
                        onChange={(e) => setSshPrivateKey(e.target.value)}
                        aria-describedby={sshSecretHintId}
                        placeholder="-----BEGIN OPENSSH PRIVATE KEY-----"
                        className="font-mono text-xs"
                        required
                      />
                      <span id={sshSecretHintId} className="text-xs text-muted-foreground">
                        仅在你点击预检或安装时发送私钥和口令，不写入队列或浏览器存储。
                      </span>
                    </div>
                    <div className="flex flex-col gap-1">
                      <label
                        htmlFor={sshPassphraseId}
                        className="text-xs font-medium text-foreground"
                      >
                        私钥口令（如私钥已加密，可选）
                      </label>
                      <Input
                        id={sshPassphraseId}
                        type="password"
                        autoComplete="off"
                        value={sshPassphrase}
                        onChange={(e) => setSshPassphrase(e.target.value)}
                      />
                    </div>
                  </div>
                )}

                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <div className="flex flex-col gap-1">
                    <label
                      htmlFor={sshTargetPortId}
                      className="text-xs font-medium text-foreground"
                    >
                      远端推理服务端口
                    </label>
                    <Input
                      id={sshTargetPortId}
                      type="number"
                      min={1}
                      max={65535}
                      value={sshTargetPort}
                      onChange={(e) => setSshTargetPort(e.target.value)}
                      className="font-mono tabular-nums"
                      required
                    />
                  </div>
                  <div className="flex flex-col gap-1">
                    <label htmlFor={sshGpuUuidId} className="text-xs font-medium text-foreground">
                      远端 GPU UUID（可选，留空为 CPU）
                    </label>
                    <Input
                      id={sshGpuUuidId}
                      value={sshGpuUuid}
                      onChange={(e) => setSshGpuUuid(e.target.value)}
                      placeholder="GPU-xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx"
                      className="font-mono"
                    />
                  </div>
                </div>
              </div>
            )}

            {installLocation === "local" && supportsUv && (
              <div className="flex flex-col gap-1">
                <span className="text-xs font-medium text-foreground">运行方式</span>
                <Select
                  label="运行方式"
                  className="w-full"
                  value={installRuntimeMode}
                  onValueChange={(next) => {
                    setPreferredRuntimeMode(next === "uv_venv" ? "uv_venv" : "container");
                    setUvChoice({ kind: "official" });
                    setErrorMsg(null);
                  }}
                  items={[
                    ...(supportsContainer ? [{ value: "container", label: "Docker 容器" }] : []),
                    { value: "uv_venv", label: "独立 uv 环境（无 Docker）" },
                  ]}
                />
                {!supportsContainer && (
                  <span className="text-xs text-muted-foreground">
                    当前节点未检测到 Docker，已自动切换为独立 uv
                    虚拟环境模式（仅允许受信任的官方锁文件包）。
                  </span>
                )}
              </div>
            )}

            {installWithoutWeights && (
              <div className="flex flex-col gap-1 border-l-2 border-primary pl-3">
                <span className="text-sm font-medium text-foreground">
                  带按需权重清单的插件包只安装推理服务，不下载模型权重
                </span>
                <p className="m-0 text-xs text-muted-foreground">
                  安装后打开「实例详情」中的「模型权重」，选择需要的模型和变体，确认许可后再下载。未授权的组合不能用于推理。
                </p>
              </div>
            )}

            {uvSource && (
              <div className="flex flex-col gap-1">
                <span className="text-xs font-medium text-foreground">插件包来源</span>
                <Select
                  label="插件包来源"
                  className="w-full"
                  value={uvSource.kind}
                  aria-describedby={uvSourceHintId}
                  items={[
                    { value: "official", label: "官方自动取包" },
                    { value: "directory", label: "目标机受控目录" },
                  ]}
                  onValueChange={(next) => {
                    setUvChoice(
                      next === "directory" ? { kind: "directory", path: "" } : { kind: "official" },
                    );
                    setErrorMsg(null);
                  }}
                />
                <span id={uvSourceHintId} className="text-xs text-muted-foreground">
                  {uvSource.kind === "directory"
                    ? "仅安装目标机受控目录中的官方插件。uv 隔离依赖，不隔离不可信代码。"
                    : remoteUv
                      ? "填写 SSH 凭据并核对指纹后，预检远端系统、架构和 Python 版本。安装时会再次核对。"
                      : "按本机系统、架构、设备和 Python 版本下载并校验官方插件包。"}
                </span>
                {uvSource.kind === "directory" ? (
                  <>
                    <label
                      htmlFor={uvPackageId}
                      className="mt-2 text-xs font-medium text-foreground"
                    >
                      官方插件包目录（目标机路径）
                    </label>
                    <Input
                      id={uvPackageId}
                      value={uvSource.path}
                      onChange={(e) => {
                        setUvChoice({ kind: "directory", path: e.target.value });
                        setErrorMsg(null);
                      }}
                      aria-describedby={uvPackageHintId}
                      aria-invalid={Boolean(uvSource.error)}
                      className="font-mono"
                      required
                    />
                    <span id={uvPackageHintId} className="text-xs text-muted-foreground">
                      目录须包含 manifest.json 和 uv.lock 或 requirements.lock。
                      {configuredBuildRoots?.length
                        ? `受控包根目录：${configuredBuildRoots.join("、")}`
                        : null}
                    </span>
                  </>
                ) : (
                  <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                    {remoteUv && (
                      <Button
                        type="button"
                        size="sm"
                        disabled={
                          !ssh ||
                          !officialCatalogId ||
                          !selectedNode?.online ||
                          resolution?.status === "pending" ||
                          submitting
                        }
                        onClick={() => {
                          setErrorMsg(null);
                          void resolve();
                        }}
                      >
                        预检远端并匹配插件包
                      </Button>
                    )}
                    {resolution?.status === "pending" && (
                      <span role="status">
                        {remoteUv ? "正在预检远端主机…" : "正在匹配官方插件包…"}
                      </span>
                    )}
                    {uvSource.payload && (
                      <span role="status" className="text-status-positive">
                        已匹配官方插件包
                      </span>
                    )}
                    {!remoteUv &&
                      officialCatalogId &&
                      !resolution &&
                      (!selectedNode?.host_os || !selectedNode.host_arch) && (
                        <span>尚未收到目标机系统和架构，请刷新部署节点信息。</span>
                      )}
                    {!remoteUv && uvSource.error && officialCatalogId && (
                      <Button type="button" size="sm" onClick={() => void resolve()}>
                        重新匹配插件包
                      </Button>
                    )}
                  </div>
                )}
              </div>
            )}

            {targetUnsupportedReason && (
              <div
                role="alert"
                className="rounded-lg bg-status-danger-soft px-(--sc-pad-box-x) py-(--sc-pad-box-y) text-xs text-status-danger"
              >
                <div className="font-medium">当前目标机器暂不受此插件支持</div>
                <p className="m-0 mt-1">{targetUnsupportedReason}</p>
              </div>
            )}

            {resolvedTargetArtifact && !targetUnsupportedReason && !uvSource?.error && (
              <div className="flex flex-wrap items-center gap-3 border-t border-border pt-2 text-xs text-muted-foreground">
                <span>
                  目标制品解析：
                  <span className="font-mono text-foreground">
                    {resolvedTargetArtifact.target.os}/{resolvedTargetArtifact.target.arch}/
                    {resolvedTargetArtifact.target.device}
                  </span>
                </span>
                {resolvedTargetArtifact.python_version && (
                  <span>
                    Python 要求：
                    <span className="font-mono text-foreground">
                      {resolvedTargetArtifact.python_version}
                    </span>
                  </span>
                )}
                {resolvedTargetArtifact.weights.length > 0 && (
                  <span className="font-sans tabular-nums">
                    关联权重：{resolvedTargetArtifact.weights.length} 项
                    {installWithoutWeights ? "（按需下载）" : "（已启用共享缓存复用）"}
                  </span>
                )}
              </div>
            )}

            {noExecutionModeReason && (
              <div
                role="alert"
                className="rounded-lg bg-status-danger-soft px-(--sc-pad-box-x) py-(--sc-pad-box-y) text-xs text-status-danger"
              >
                {noExecutionModeReason}
              </div>
            )}

            {uvSource?.error && !targetUnsupportedReason && (
              <div
                role="alert"
                className="rounded-lg bg-status-danger-soft px-(--sc-pad-box-x) py-(--sc-pad-box-y) text-xs text-status-danger"
              >
                {uvSource.error}
              </div>
            )}

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="flex flex-col gap-1">
                <label htmlFor={nameId} className="text-xs font-medium text-foreground">
                  实例名称
                </label>
                <Input
                  id={nameId}
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder="例如：rapidocr-local"
                  required
                />
              </div>

              {installLocation === "local" && !autoSingleLocalTarget && (
                <div className="flex flex-col gap-1">
                  <span className="text-xs font-medium text-foreground">运行设备</span>
                  <Select
                    label="运行设备"
                    className="w-full"
                    placeholder={requiredDevice === "cuda" ? "无可用 GPU" : "选择运行设备"}
                    value={gpuChoice || null}
                    onValueChange={handleGpuChoiceChange}
                    disabled={Boolean(cudaGpuMissingReason)}
                    items={[
                      ...(requiredDevice === "cuda"
                        ? []
                        : [{ value: "cpu", label: "仅 CPU（不绑定 GPU）" }]),
                      ...(selectedNode?.available_gpus ?? []).map((slot) => ({
                        value: slot.gpu_resource_id,
                        label: slot.name
                          ? `${slot.gpu_resource_id} · ${slot.name}`
                          : slot.gpu_resource_id,
                      })),
                    ]}
                  />
                </div>
              )}
            </div>

            {isPersonalEdition ? (
              <p className="m-0 border-t border-border pt-2 text-xs text-muted-foreground">
                个人版模式：安装完成后，兼容类型的项目可直接按需使用，无需逐个绑定项目。
              </p>
            ) : (
              manageableProjects.length > 0 && (
                <div className="flex flex-col gap-1.5 border-t border-border pt-2">
                  <span className="text-xs font-medium text-foreground">
                    安装完成后自动为项目启用（可选）
                  </span>
                  <div className="flex max-h-36 flex-col divide-y divide-border overflow-y-auto rounded-md border border-border">
                    {manageableProjects.map((p) => {
                      const compatible = p.compatible !== false;
                      const checked = selectedProjectIds.includes(p.id);
                      const cbId = `${idPrefix}-proj-${p.id}`;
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
                              onCheckedChange={(v) =>
                                setSelectedProjectIds((prev) =>
                                  v === true
                                    ? prev.includes(p.id)
                                      ? prev
                                      : [...prev, p.id]
                                    : prev.filter((id) => id !== p.id),
                                )
                              }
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
                </div>
              )
            )}

            {installLocation === "local" && cudaGpuMissingReason && (
              <div
                role="alert"
                className="rounded-lg bg-status-danger-soft px-(--sc-pad-box-x) py-(--sc-pad-box-y) text-xs text-status-danger"
              >
                {cudaGpuMissingReason}
              </div>
            )}

            {!uvSource && rewriteNotice && (
              <span className="text-xs text-status-info">{rewriteNotice}</span>
            )}

            <div className="flex flex-wrap items-center justify-between gap-2 border-y border-border py-2 text-xs text-muted-foreground">
              <div className="flex flex-wrap items-center gap-3">
                <span>
                  {installLocation === "ssh" ? "远端端口" : "自动端口"}：
                  <span className="font-mono text-foreground">
                    {(installLocation === "ssh" ? sshTargetPort : hostPort) || "-"}
                  </span>
                </span>
                {!uvSource && (
                  <span>
                    CPU：<span className="font-sans tabular-nums text-foreground">{cpus}</span>
                  </span>
                )}
                <span>
                  来源：
                  <span className="text-foreground">
                    {effectiveSourceTier === "official" ? "官方认证（目录校验）" : "第三方 / 自建"}
                  </span>
                </span>
                {installLocation === "local" &&
                  (selectedNode?.host_os || selectedNode?.host_arch) && (
                    <span>
                      目标平台：
                      <span className="font-mono text-foreground">
                        {selectedNode.host_os ?? "linux"}/{selectedNode.host_arch ?? "amd64"}
                      </span>
                    </span>
                  )}
              </div>
              {(!uvSource || installLocation === "local") && (
                <button
                  type="button"
                  aria-expanded={showAdvanced}
                  onClick={() => setShowAdvanced((prev) => !prev)}
                  className="inline-flex items-center gap-1 font-medium text-foreground hover:underline"
                >
                  {showAdvanced ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                  <span>{uvSource ? "端口设置" : "端口、镜像与高级设置"}</span>
                </button>
              )}
            </div>

            {showAdvanced && (!uvSource || installLocation === "local") && (
              <div className="flex flex-col gap-3">
                {!uvSource && catalogImageOptions.length > 0 && (
                  <div className="flex flex-col gap-1">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="text-xs font-medium text-foreground">
                        节点已有镜像（自动锁定摘要）
                      </span>
                      {onOpenBuildImage && (
                        <Button
                          type="button"
                          size="xs"
                          variant="ghost"
                          onClick={() => onOpenBuildImage(prefill?.catalogId, prefill?.displayName)}
                        >
                          <Hammer size={12} />
                          现场构建新镜像
                        </Button>
                      )}
                    </div>
                    <Select
                      label="快速选择节点已有镜像"
                      className="w-full"
                      placeholder="从节点私有仓库或本地缓存选择插件镜像…"
                      value={catalogImageOptions.some((o) => o.image === image) ? image : null}
                      onValueChange={handleSelectCatalogImage}
                      items={catalogImageOptions.map((item) => ({
                        value: item.image,
                        label: formatCatalogImageOption(item),
                      }))}
                    />
                  </div>
                )}

                {!uvSource && isOfficialPlugin && image.trim() && (
                  <div className="flex flex-col gap-1 text-xs text-muted-foreground">
                    <span className="font-medium text-foreground">已锁定官方容器镜像</span>
                    <span className="break-all font-mono text-foreground">{image.trim()}</span>
                  </div>
                )}

                {!uvSource && !isOfficialPlugin && (
                  <div className="flex flex-col gap-1">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <label htmlFor={imageId} className="text-xs font-medium text-foreground">
                        容器镜像
                      </label>
                      {catalogImageOptions.length === 0 && onOpenBuildImage && (
                        <Button
                          type="button"
                          size="xs"
                          variant="ghost"
                          onClick={() => onOpenBuildImage(prefill?.catalogId, prefill?.displayName)}
                        >
                          <Hammer size={12} />
                          现场构建新镜像
                        </Button>
                      )}
                    </div>
                    <div className="flex items-center gap-2">
                      <Input
                        id={imageId}
                        value={image}
                        onChange={(e) => {
                          setImage(e.target.value);
                          setResolvedMeta(null);
                          setRewriteNotice(null);
                        }}
                        placeholder="输入容器镜像地址"
                        aria-describedby={imageHintId}
                        className="min-w-0 flex-1 font-mono"
                        required
                      />
                      <Button
                        type="button"
                        size="sm"
                        variant="default"
                        disabled={resolvingImage || !image.trim()}
                        onClick={() => void handleResolveImage()}
                      >
                        {resolvingImage ? <Spinner className="size-3.5" /> : <Search size={13} />}
                        {resolvingImage ? "解析中…" : "解析 @sha256"}
                      </Button>
                    </div>
                    <span id={imageHintId} className="text-xs text-muted-foreground">
                      提交时会自动锁定不可变镜像摘要。
                    </span>
                  </div>
                )}

                {autoSingleLocalTarget && (
                  <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
                    <span>如需安装到远程 SSH 主机，可切换目标位置。</span>
                    <Button
                      type="button"
                      size="xs"
                      variant="ghost"
                      onClick={() => {
                        setInstallLocation("ssh");
                        setSshRuntimeMode(installRuntimeMode);
                      }}
                    >
                      改为远程 SSH 安装
                    </Button>
                  </div>
                )}

                {!uvSource && resolvedMeta && (
                  <div className="flex flex-wrap items-center gap-2 border-t border-border pt-2 text-xs">
                    <Badge variant="success" dot>
                      摘要已锁定
                    </Badge>
                    {resolvedMeta.plugin_id && (
                      <span className="font-mono font-medium text-foreground">
                        {resolvedMeta.plugin_id}
                        {resolvedMeta.version ? ` v${resolvedMeta.version}` : ""}
                      </span>
                    )}
                    {resolvedMeta.device && (
                      <Badge variant="outline">{resolvedMeta.device.toUpperCase()}</Badge>
                    )}
                    {resolvedMeta.gpu_memory_mb ? (
                      <span className="font-sans tabular-nums text-muted-foreground">
                        显存预算 {resolvedMeta.gpu_memory_mb} MB
                      </span>
                    ) : null}
                    {resolvedMeta.models.length > 0 && (
                      <span className="text-muted-foreground">
                        模型：<span className="font-mono">{resolvedMeta.models.join(", ")}</span>
                      </span>
                    )}
                    {resolvedMeta.has_prepare_assets && <Badge variant="outline">含资产准备</Badge>}
                    {resolvedMeta.has_qualification && (
                      <Badge variant="outline">含 CUDA 资格校验</Badge>
                    )}
                  </div>
                )}

                <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                  <div className="flex flex-col gap-1">
                    <span className="text-xs font-medium text-foreground">
                      目标机发布端口（空闲 {freePorts.length}）
                    </span>
                    <Select
                      label="目标机发布端口"
                      className="w-full"
                      placeholder="选择可用端口"
                      value={hostPort || null}
                      onValueChange={(next) => {
                        setPortManuallyEdited(true);
                        setHostPort(next);
                      }}
                      disabled={!selectedNode?.allowed_ports.length}
                      items={(selectedNode?.allowed_ports ?? []).map((port) => {
                        const busy = occupiedPortSet.has(port);
                        return {
                          value: String(port),
                          label: busy ? `${port}（已占用）` : String(port),
                          disabled: busy,
                        };
                      })}
                    />
                  </div>

                  {!uvSource && (
                    <div className="flex flex-col gap-1">
                      <label htmlFor={cpusId} className="text-xs font-medium text-foreground">
                        CPU 配额
                      </label>
                      <Input
                        id={cpusId}
                        type="number"
                        min={0.5}
                        max={256}
                        step={0.5}
                        value={cpus}
                        onChange={(e) => setCpus(e.target.value)}
                        className="tabular-nums"
                        required
                      />
                    </div>
                  )}

                  <div className="flex flex-col gap-1">
                    <span className="text-xs font-medium text-foreground">来源信任层级</span>
                    <div className="flex h-(--sc-ctrl-h-md) items-center text-xs text-foreground">
                      {effectiveSourceTier === "official"
                        ? "官方认证（目录制品校验）"
                        : "第三方 / 自建（需审批资产）"}
                    </div>
                  </div>
                </div>

                {!uvSource && (
                  <div className="flex flex-wrap items-center gap-4 pt-1 text-xs text-foreground">
                    <label className="inline-flex cursor-pointer items-center gap-2">
                      <Checkbox
                        checked={prepareAssets}
                        onCheckedChange={(v) => setPrepareAssets(Boolean(v))}
                      />
                      <span>镜像声明了权重准备命令时自动执行资产准备</span>
                    </label>
                    <label className="inline-flex cursor-pointer items-center gap-2">
                      <Checkbox
                        checked={runQualify}
                        disabled={!selectedGpuSlot}
                        onCheckedChange={(v) => setRunQualify(Boolean(v))}
                      />
                      <span className={!selectedGpuSlot ? "text-muted-foreground" : undefined}>
                        部署时自动运行 GPU 生命周期资格测试（选择 GPU 时默认开启）
                      </span>
                    </label>
                  </div>
                )}
              </div>
            )}

            {errorMsg && (
              <div
                role="alert"
                className="rounded-lg bg-status-danger-soft px-(--sc-pad-box-x) py-(--sc-pad-box-y) text-xs text-status-danger"
              >
                {errorMsg}
              </div>
            )}

            <div className="flex items-center justify-end gap-2 border-t border-border pt-3">
              <Button type="button" size="sm" variant="ghost" onClick={handleCloseModal}>
                取消
              </Button>
              <Button
                type="submit"
                size="sm"
                variant="primary"
                disabled={
                  submitting ||
                  !editing ||
                  resolvingImage ||
                  !selectedNode?.online ||
                  !selectedNode.available ||
                  selectedNode.requires_inspection ||
                  Boolean(noExecutionModeReason) ||
                  (uvSource !== null && !uvSource.payload) ||
                  Boolean(targetUnsupportedReason) ||
                  (installLocation === "local" && Boolean(cudaGpuMissingReason)) ||
                  (installLocation === "ssh" && (!sshFingerprint || !sshFingerprintConfirmed))
                }
              >
                {submitting
                  ? "安装中…"
                  : installLocation === "ssh"
                    ? "通过 SSH 远程安装"
                    : installRuntimeMode === "uv_venv"
                      ? "一键安装独立 uv 环境"
                      : "一键安装容器"}
              </Button>
            </div>
          </form>
        )}
      </div>
    </Modal>
  );
}

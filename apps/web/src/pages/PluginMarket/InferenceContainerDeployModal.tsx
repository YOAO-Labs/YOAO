import { ChevronDown, ChevronRight, Hammer, Search, ShieldCheck } from "lucide-react";
import { useEffect, useId, useMemo, useState, type FormEvent, type ReactNode } from "react";

import {
  adminPluginDeploymentsApi,
  resolveDeployerNodes,
  type PluginCatalogImageOut,
  type PluginDeployerStatusOut,
  type PluginDeployJobOut,
  type ResolvePluginImageOut,
  type ResolvePluginTargetOut,
  type SshFingerprintProbeOut,
  type SshManageOperation,
} from "@/api/adminPluginDeployments";
import { Checkbox } from "@/components/shadcn/ui/checkbox";
import { Input } from "@/components/shadcn/ui/input";
import { Select } from "@/components/shadcn/ui/select";
import { Spinner } from "@/components/shadcn/ui/spinner";
import { Textarea } from "@/components/shadcn/ui/textarea";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { Modal } from "@/components/ui/Modal";

import {
  DeployerStatusBanner,
  DeployJobProgressPanel,
  type InferenceContainerDeployPrefill,
} from "./PluginDeployJobViews";
import type { ExternalPluginSourceTier } from "./pluginMarketTypes";
import { OCI_DIGEST_RE } from "./pluginRegisterFormHelpers";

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
  uvPackagePath?: string;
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

function isTargetUnsupportedError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const rec = err as { code?: unknown; detailRaw?: unknown };
  if (rec.code === "plugin_target_unsupported") return true;
  if (
    rec.detailRaw &&
    typeof rec.detailRaw === "object" &&
    (rec.detailRaw as { error_code?: unknown }).error_code === "plugin_target_unsupported"
  ) {
    return true;
  }
  return false;
}

function formatCatalogImageOption(item: PluginCatalogImageOut): string {
  const title = item.repo_tag ?? `${item.registry_host}/${item.repository}`;
  const parts: string[] = [title];
  if (item.device) parts.push(item.device.toUpperCase());
  if (item.gpu_memory_mb) parts.push(`${item.gpu_memory_mb}MB`);
  parts.push(item.digest.slice(0, 14));
  return parts.join(" · ");
}

export interface SshManageTargetPrefill {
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
  operation: SshManageOperation;
  reconcileJobId?: string | null;
}

const SSH_MANAGE_OPERATION_ITEMS: Array<{ value: SshManageOperation; label: string }> = [
  { value: "logs", label: "查看脱敏运行日志" },
  { value: "restart", label: "安全排空并重启实例" },
  { value: "stop", label: "安全排空并停止实例" },
  { value: "reauth_preflight", label: "更新预授权核验" },
  { value: "uninstall", label: "卸载远端实例并退役" },
];

export interface InferenceContainerDeployModalProps {
  open: boolean;
  prefill: InferenceContainerDeployPrefill | null;
  sshManageTarget?: SshManageTargetPrefill | null;
  deployerStatus: PluginDeployerStatusOut | null;
  statusLoading: boolean;
  onRefreshStatus: () => void;
  onClose: () => void;
  onJobCompleted: (job: PluginDeployJobOut) => void;
  onOpenInstallationDetail?: (installationId: string) => void;
  onOpenBuildImage?: (catalogId?: string, displayName?: string) => void;
}

export function InferenceContainerDeployModal({
  open,
  prefill,
  sshManageTarget = null,
  deployerStatus,
  statusLoading,
  onRefreshStatus,
  onClose,
  onJobCompleted,
  onOpenInstallationDetail,
  onOpenBuildImage,
}: InferenceContainerDeployModalProps): ReactNode {
  const idPrefix = useId();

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
  const [resolvedTargetArtifact, setResolvedTargetArtifact] =
    useState<ResolvePluginTargetOut | null>(null);
  const [targetUnsupportedReason, setTargetUnsupportedReason] = useState<string | null>(null);
  const [rewriteNotice, setRewriteNotice] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [activeJobId, setActiveJobId] = useState<string | null>(null);
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [installRuntimeMode, setInstallRuntimeMode] = useState<"container" | "uv_venv">(
    "container",
  );
  const [uvPackagePath, setUvPackagePath] = useState("");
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
  const [probingFingerprint, setProbingFingerprint] = useState(false);
  const [sshFingerprint, setSshFingerprint] = useState<SshFingerprintProbeOut | null>(null);
  const [sshFingerprintConfirmed, setSshFingerprintConfirmed] = useState(false);
  const [sshManageOperation, setSshManageOperation] = useState<SshManageOperation>("logs");
  const [sshHostKeyDriftAlert, setSshHostKeyDriftAlert] = useState<string | null>(null);
  const [completedReachabilityWarning, setCompletedReachabilityWarning] = useState<string | null>(
    null,
  );
  const isSshManageMode = Boolean(sshManageTarget);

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
    if (!open) return;
    setErrorMsg(null);
    setSubmitting(false);
    setResolvedMeta(null);
    setResolvedTargetArtifact(null);
    setTargetUnsupportedReason(null);
    setRewriteNotice(null);
    setSshPassword("");
    setSshPrivateKey("");
    setSshPassphrase("");
    setSshHostKeyDriftAlert(null);
    setCompletedReachabilityWarning(null);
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
      setSshManageOperation(sshManageTarget.operation);
      setSshFingerprint({
        host: sshManageTarget.sshHost,
        port: sshManageTarget.sshPort || 22,
        key_type: "pinned-host-key",
        fingerprint: sshManageTarget.expectedHostKeyFingerprint,
      });
      setSshFingerprintConfirmed(true);
      return;
    }

    if (prefill?.isRetry) {
      const retryDraft = readDeployDraft(prefill.catalogId);
      setActiveJobId(null);
      saveActiveJobId(prefill.catalogId, null);
      setShowAdvanced(true);
      setName(prefill.name ?? retryDraft?.name ?? "");
      setImage(prefill.image ?? "");
      setCpus(prefill.cpus ? String(prefill.cpus) : "2");
      setHostPort(prefill.hostPort ? String(prefill.hostPort) : (retryDraft?.hostPort ?? ""));
      const retryGpu = prefill.gpuResourceId ?? retryDraft?.gpuChoice ?? "cpu";
      setGpuChoice(retryGpu);
      setPrepareAssets(prefill.prepareAssets ?? true);
      setRunQualify(prefill.runQualify ?? retryGpu !== "cpu");
      if (retryDraft?.installLocation === "ssh") {
        setInstallLocation("ssh");
        setSshHost(retryDraft.sshHost ?? "");
        setSshPort(retryDraft.sshPort ?? "22");
        setSshUsername(retryDraft.sshUsername ?? "");
        setSshAuthMethod(retryDraft.sshAuthMethod === "private_key" ? "private_key" : "password");
        setSshRuntimeMode(retryDraft.sshRuntimeMode === "uv_venv" ? "uv_venv" : "container");
        setSshTargetPort(
          retryDraft.sshTargetPort ?? (prefill.hostPort ? String(prefill.hostPort) : "8005"),
        );
        setSshGpuUuid(retryDraft.sshGpuUuid ?? "");
        setUvPackagePath(retryDraft.uvPackagePath ?? "");
        if (retryDraft.expectedHostKeyFingerprint && retryDraft.sshHost) {
          setSshFingerprint({
            host: retryDraft.sshHost,
            port: Number.parseInt(retryDraft.sshPort ?? "22", 10) || 22,
            key_type: "pinned-host-key",
            fingerprint: retryDraft.expectedHostKeyFingerprint,
          });
        }
      } else if (retryDraft?.installRuntimeMode === "uv_venv" && !prefill.image) {
        setInstallLocation("local");
        setInstallRuntimeMode("uv_venv");
        setUvPackagePath(retryDraft.uvPackagePath ?? "");
      } else {
        setInstallLocation("local");
        setInstallRuntimeMode("container");
      }
      if (prefill.deployment) setSelectedDeployment(prefill.deployment);
      return;
    }

    const resumedJobId = readActiveJobId(prefill?.catalogId);
    setActiveJobId(resumedJobId);
    const savedDraft = readDeployDraft(prefill?.catalogId);

    const initialImage = prefill?.image || savedDraft?.image || "";
    setName(savedDraft?.name || prefill?.name || prefill?.catalogId || "");
    setImage(initialImage);
    setCpus(savedDraft?.cpus || "2");
    setHostPort(savedDraft?.hostPort || "");
    const initialGpu = savedDraft?.gpuChoice || "cpu";
    setGpuChoice(initialGpu);
    setPrepareAssets(savedDraft?.prepareAssets ?? true);
    setRunQualify(savedDraft?.runQualify ?? initialGpu !== "cpu");
    if (savedDraft?.uvPackagePath) {
      setUvPackagePath(savedDraft.uvPackagePath);
    }
    setShowAdvanced(!initialImage);
    if (prefill?.deployment) {
      setSelectedDeployment(prefill.deployment);
    } else if (savedDraft?.deployment) {
      setSelectedDeployment(savedDraft.deployment);
    } else {
      setSelectedDeployment("");
    }
  }, [open, prefill, sshManageTarget]);

  const selectedNode = useMemo(() => {
    const hasOnlineNode = nodes.some((n) => n.online);
    if (selectedDeployment) {
      const match = nodes.find((n) => n.deployment === selectedDeployment);
      if (match && (match.online || !hasOnlineNode)) return match;
    }
    if (prefill?.deployment) {
      const prefillMatch = nodes.find((n) => n.deployment === prefill.deployment);
      if (prefillMatch && (prefillMatch.online || prefill.isRetry || !hasOnlineNode)) {
        return prefillMatch;
      }
    }
    return (
      nodes.find((n) => n.online && n.available && !n.requires_inspection) ??
      nodes.find((n) => n.online) ??
      nodes[0] ??
      null
    );
  }, [nodes, selectedDeployment, prefill?.deployment, prefill?.isRetry]);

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
  const uvRootsMissingReason =
    installLocation === "local" &&
    installRuntimeMode === "uv_venv" &&
    Array.isArray(configuredBuildRoots) &&
    configuredBuildRoots.length === 0
      ? `节点 ${selectedNode?.deployment ?? ""} 未初始化受控插件包根目录（PLUGIN_DEPLOYER_ALLOWED_BUILD_ROOTS），已阻止任意磁盘路径执行。`
      : null;

  useEffect(() => {
    if (!open || !selectedNode) return;
    if (!supportsContainer && supportsUv) {
      setInstallRuntimeMode("uv_venv");
    } else if (!supportsUv && installRuntimeMode === "uv_venv") {
      setInstallRuntimeMode("container");
    }
  }, [open, selectedNode, supportsContainer, supportsUv, installRuntimeMode]);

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
    if (prefill?.sourceTier !== "official" || !catalogId || prefill.isRetry) {
      if (
        prefill?.isRetry &&
        prefill.sourceTier === "official" &&
        catalogId &&
        ((installLocation === "local" ? installRuntimeMode : sshRuntimeMode) === "uv_venv" ||
          (prefill.image && image.trim() === prefill.image.trim()))
      ) {
        return "official";
      }
      return "third_party";
    }
    const activeRuntimeMode = installLocation === "ssh" ? sshRuntimeMode : installRuntimeMode;
    if (activeRuntimeMode === "uv_venv") {
      return "official";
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
    prefill?.isRetry,
    installLocation,
    sshRuntimeMode,
    installRuntimeMode,
    image,
    selectedNode,
    matchedCatalogImage,
  ]);

  const requiredDevice = useMemo(() => {
    const raw = resolvedMeta?.device ?? matchedCatalogImage?.device ?? null;
    if (raw) return raw.toLowerCase();
    const loweredImage = image.trim().toLowerCase();
    if (loweredImage.includes("cuda") || loweredImage.includes("-gpu")) return "cuda";
    return null;
  }, [resolvedMeta?.device, matchedCatalogImage?.device, image]);

  const cudaGpuMissingReason = useMemo(() => {
    if (requiredDevice !== "cuda" || !selectedNode) return null;
    if (selectedNode.available_gpus.length === 0) {
      return `节点 ${selectedNode.deployment} 未检测到可用 NVIDIA GPU，该 CUDA 镜像不会静默改为 CPU。请切换到配备 GPU 的节点或改选 CPU 镜像。`;
    }
    return null;
  }, [requiredDevice, selectedNode]);

  useEffect(() => {
    if (!open || !selectedNode || prefill?.isRetry) return;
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
    if (!open || activeJobId || isSshManageMode) return;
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
      uvPackagePath,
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
    open,
    activeJobId,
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
    uvPackagePath,
    installLocation,
    sshHost,
    sshPort,
    sshUsername,
    sshAuthMethod,
    sshRuntimeMode,
    sshTargetPort,
    sshGpuUuid,
    sshFingerprint?.fingerprint,
    isSshManageMode,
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

  useEffect(() => {
    if (
      !open ||
      isSshManageMode ||
      installLocation !== "local" ||
      !prefill?.catalogId ||
      !selectedNode ||
      (!selectedNode.host_os && !selectedNode.host_arch)
    ) {
      setResolvedTargetArtifact(null);
      setTargetUnsupportedReason(null);
      return;
    }
    let cancelled = false;
    const requestedDevice = gpuChoice === "cpu" ? "cpu" : "cuda";
    void adminPluginDeploymentsApi
      .resolveTarget({
        plugin_id: prefill.catalogId,
        deployment: selectedNode.deployment,
        execution_mode: installRuntimeMode,
        device: requestedDevice,
        target_os: selectedNode.host_os ?? "linux",
        target_arch: selectedNode.host_arch ?? "amd64",
        python_version: selectedNode.python_version ?? null,
        image_ref: installRuntimeMode === "container" ? image.trim() || null : null,
      })
      .then((res) => {
        if (cancelled) return;
        setResolvedTargetArtifact(res);
        setTargetUnsupportedReason(null);
      })
      .catch((err) => {
        if (cancelled) return;
        setResolvedTargetArtifact(null);
        if (isTargetUnsupportedError(err)) {
          setTargetUnsupportedReason(
            err instanceof Error
              ? err.message
              : `当前目标机（${selectedNode.host_os ?? "linux"}/${selectedNode.host_arch ?? "unknown"}）无匹配插件包。`,
          );
        } else {
          setTargetUnsupportedReason(null);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [
    open,
    isSshManageMode,
    installLocation,
    prefill?.catalogId,
    selectedNode,
    installRuntimeMode,
    gpuChoice,
    image,
  ]);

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
      setTargetUnsupportedReason(null);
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
        setTargetUnsupportedReason(msg);
      } else {
        setTargetUnsupportedReason(null);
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
      setErrorMsg(err instanceof Error ? err.message : "获取远程 SSH 主机指纹失败。");
    } finally {
      setProbingFingerprint(false);
    }
  };

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    setErrorMsg(null);
    const allowReconcileLockedNode = Boolean(
      isSshManageMode && sshManageTarget?.reconcileJobId && selectedNode?.online,
    );
    if (
      !selectedNode?.online ||
      (!allowReconcileLockedNode && (!selectedNode.available || selectedNode.requires_inspection))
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
            reconcile_job_id: sshManageTarget.reconcileJobId ?? null,
            ssh_host: sshManageTarget.sshHost,
            ssh_port: parsedSshPort,
            ssh_username: cleanedUser,
            expected_host_key_fingerprint: sshManageTarget.expectedHostKeyFingerprint,
            auth_method: sshAuthMethod,
            ssh_password: sshAuthMethod === "password" ? sshPassword : null,
            ssh_private_key: sshAuthMethod === "private_key" ? sshPrivateKey : null,
            ssh_passphrase: sshAuthMethod === "private_key" && sshPassphrase ? sshPassphrase : null,
            runtime_mode: sshManageTarget.runtimeMode,
            operation: sshManageOperation,
            tail: 120,
          },
        });
        setSshPassword("");
        setSshPrivateKey("");
        setSshPassphrase("");
        setActiveJobId(created.id);
        onRefreshStatus();
      } catch (err) {
        setErrorMsg(
          err instanceof Error ? err.message : "提交远程 SSH 受管操作失败，请检查凭据后重试。",
        );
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
      const parsedSshPort = Number.parseInt(sshPort, 10);
      const parsedTargetPort = Number.parseInt(sshTargetPort, 10);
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
      let finalSshImage: string | null = null;
      let finalSshPkg: string | null = null;
      let finalSshPkgUrl: string | null = null;
      let finalSshPkgSha: string | null = null;
      if (sshRuntimeMode === "container") {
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
        finalSshImage = candidate;
      } else {
        if (effectiveSourceTier !== "official") {
          setErrorMsg("远程独立 uv 环境仅允许部署受信任的官方插件包。");
          return;
        }
        const trimmedPkg = uvPackagePath.trim();
        const resolvedUvUrl = resolvedTargetArtifact?.package_url?.trim() || null;
        const resolvedUvSha = resolvedTargetArtifact?.package_sha256?.trim() || null;
        if (trimmedPkg) {
          finalSshPkg = trimmedPkg;
        } else if (resolvedUvUrl && resolvedUvSha) {
          finalSshPkgUrl = resolvedUvUrl;
          finalSshPkgSha = resolvedUvSha;
        } else {
          setErrorMsg("请填写远端主机上受信任官方插件包的绝对路径，或选择含官方下载包的目录插件。");
          return;
        }
      }
      setSubmitting(true);
      try {
        const created = await adminPluginDeploymentsApi.submitJob({
          action: "deploy_inference_ssh",
          expected_deployment: selectedNode.deployment,
          expected_runner_id: selectedNode.runner_id,
          deploy_ssh: {
            catalog_id: prefill?.catalogId ?? null,
            name: trimmedName,
            ssh_host: cleanedHost,
            ssh_port: parsedSshPort,
            ssh_username: cleanedUser,
            expected_host_key_fingerprint: sshFingerprint.fingerprint,
            auth_method: sshAuthMethod,
            ssh_password: sshAuthMethod === "password" ? sshPassword : null,
            ssh_private_key: sshAuthMethod === "private_key" ? sshPrivateKey : null,
            ssh_passphrase: sshAuthMethod === "private_key" && sshPassphrase ? sshPassphrase : null,
            runtime_mode: sshRuntimeMode,
            image: finalSshImage,
            package_path: finalSshPkg,
            package_url: finalSshPkgUrl,
            package_sha256: finalSshPkgSha,
            host_port: parsedTargetPort,
            gpu_uuid: sshGpuUuid.trim() || null,
            source_tier: effectiveSourceTier,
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
    if (installRuntimeMode === "uv_venv") {
      if (noExecutionModeReason) {
        setErrorMsg(noExecutionModeReason);
        return;
      }
      const resolvedUvUrl = resolvedTargetArtifact?.package_url?.trim() || null;
      const resolvedUvSha = resolvedTargetArtifact?.package_sha256?.trim() || null;
      const trimmedPkg = uvPackagePath.trim();
      const usingOfficialPackageUrl = !trimmedPkg && Boolean(resolvedUvUrl && resolvedUvSha);
      if (!usingOfficialPackageUrl && uvRootsMissingReason) {
        setErrorMsg(uvRootsMissingReason);
        return;
      }
      if (cudaGpuMissingReason) {
        setErrorMsg(cudaGpuMissingReason);
        return;
      }
      if (requiredDevice === "cuda" && !selectedGpuSlot) {
        setErrorMsg("该插件需要 CUDA GPU，请选择可用 GPU 槽位（不会静默改为 CPU）。");
        return;
      }
      if (!trimmedPkg && !usingOfficialPackageUrl) {
        setErrorMsg(
          "请填写受信任官方插件包在目标机上的目录路径（含 uv.lock 与 yoao-plugin.json），或选择含官方下载包的目录插件。",
        );
        return;
      }
      if (
        trimmedPkg &&
        Array.isArray(configuredBuildRoots) &&
        configuredBuildRoots.length > 0 &&
        (trimmedPkg.split("/").includes("..") ||
          !configuredBuildRoots.some((root) => {
            const cleanRoot = root.replace(/\/+$/, "");
            return trimmedPkg === cleanRoot || trimmedPkg.startsWith(`${cleanRoot}/`);
          }))
      ) {
        setErrorMsg(
          `插件包路径必须位于节点受控包根目录内（允许目录：${configuredBuildRoots.join(", ")}）。`,
        );
        return;
      }
      if (effectiveSourceTier !== "official") {
        setErrorMsg("独立 uv 环境仅隔离依赖而不隔离不可信代码，仅支持受信任官方插件包。");
        return;
      }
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
            catalog_id: prefill?.catalogId ?? null,
            name: trimmedName,
            package_path: trimmedPkg || null,
            package_url: usingOfficialPackageUrl ? resolvedUvUrl : null,
            package_sha256: usingOfficialPackageUrl ? resolvedUvSha : null,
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
    let finalImage = image.trim();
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
    const summary = job.request_summary;
    if (summary) {
      if (typeof summary.name === "string") setName(summary.name);
      if (typeof summary.image === "string") setImage(summary.image);
      if (typeof summary.host_port === "number") setHostPort(String(summary.host_port));
      if (typeof summary.cpus === "number") setCpus(String(summary.cpus));
      const gpuId = typeof summary.gpu_resource_id === "string" ? summary.gpu_resource_id : "cpu";
      setGpuChoice(gpuId);
      if (typeof summary.prepare_assets === "boolean") setPrepareAssets(summary.prepare_assets);
      if (typeof summary.run_qualify === "boolean") setRunQualify(summary.run_qualify);
      if (job.action === "deploy_inference_ssh") {
        setInstallLocation("ssh");
        if (typeof summary.ssh_host === "string") setSshHost(summary.ssh_host);
        if (typeof summary.ssh_port === "number") setSshPort(String(summary.ssh_port));
        if (typeof summary.ssh_username === "string") setSshUsername(summary.ssh_username);
        if (summary.auth_method === "private_key" || summary.auth_method === "password") {
          setSshAuthMethod(summary.auth_method);
        }
        if (summary.runtime_mode === "uv_venv" || summary.runtime_mode === "container") {
          setSshRuntimeMode(summary.runtime_mode);
        }
        if (typeof summary.host_port === "number") setSshTargetPort(String(summary.host_port));
        if (typeof summary.package_path === "string") setUvPackagePath(summary.package_path);
        setSshPassword("");
        setSshPrivateKey("");
        setSshPassphrase("");
      } else if (job.action === "deploy_inference_uv" || typeof summary.package_path === "string") {
        setInstallLocation("local");
        setInstallRuntimeMode("uv_venv");
        if (typeof summary.package_path === "string") {
          setUvPackagePath(summary.package_path);
        }
      }
    }
    setSelectedDeployment(job.deployment);
    setActiveJobId(null);
    saveActiveJobId(prefill?.catalogId, null);
    setShowAdvanced(true);
    setErrorMsg(null);
    onRefreshStatus();
  };

  const handleCloseModal = () => {
    setSshPassword("");
    setSshPrivateKey("");
    setSshPassphrase("");
    onClose();
  };

  const handleJobCompletedAndClear = (job: PluginDeployJobOut) => {
    if (!isSshManageMode) {
      saveActiveJobId(prefill?.catalogId, null);
    }
    const resultObj = job.result;
    if (resultObj && resultObj.trial_ready === false) {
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
    onJobCompleted(job);
  };

  const nameId = `${idPrefix}-name`;
  const imageId = `${idPrefix}-image`;
  const imageHintId = `${idPrefix}-image-hint`;
  const cpusId = `${idPrefix}-cpus`;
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
  const sshManageOpHintId = `${idPrefix}-ssh-manage-op-hint`;

  const modalTitle = activeJobId
    ? isSshManageMode
      ? "SSH 远程受管实例任务进度与日志"
      : "推理容器部署进度与日志"
    : sshManageTarget
      ? `SSH 远程实例重新授权 · ${sshManageTarget.displayName}`
      : prefill?.displayName
        ? `部署推理容器 · ${prefill.displayName}`
        : "部署推理容器";

  return (
    <Modal open={open} onClose={handleCloseModal} title={modalTitle} width={760}>
      <div className="flex flex-col gap-4">
        <DeployerStatusBanner
          deployerStatus={deployerStatus}
          statusLoading={statusLoading}
          showOfflineGuide={!activeJobId}
          selectedDeployment={selectedNode?.deployment ?? null}
          onSelectDeployment={activeJobId ? undefined : setSelectedDeployment}
          showRemoteGuide={!activeJobId}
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
              onOpenInstallationDetail={
                completedReachabilityWarning ? undefined : onOpenInstallationDetail
              }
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

            <div className="flex flex-col gap-1">
              <span className="text-xs font-medium text-foreground">受管运维动作</span>
              <Select
                label="受管运维动作"
                className="w-full"
                value={sshManageOperation}
                aria-describedby={sshManageOpHintId}
                onValueChange={(next) => {
                  if (
                    next === "logs" ||
                    next === "restart" ||
                    next === "stop" ||
                    next === "reauth_preflight" ||
                    next === "uninstall"
                  ) {
                    setSshManageOperation(next);
                    setErrorMsg(null);
                  }
                }}
                items={SSH_MANAGE_OPERATION_ITEMS}
              />
              <span id={sshManageOpHintId} className="text-xs text-muted-foreground">
                仅允许对已登记的受管实例执行固定生命周期动作，核对启动身份后立即断开 SSH。
              </span>
            </div>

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
                  !selectedNode?.online ||
                  (!sshManageTarget.reconcileJobId &&
                    (!selectedNode.available || selectedNode.requires_inspection)) ||
                  Boolean(sshHostKeyDriftAlert) ||
                  !sshFingerprintConfirmed
                }
              >
                {submitting
                  ? "执行中…"
                  : sshManageOperation === "uninstall"
                    ? "授权并卸载远端实例"
                    : "授权并执行远程动作"}
              </Button>
            </div>
          </form>
        ) : (
          <form onSubmit={handleSubmit} className="flex flex-col gap-3">
            <div className="flex flex-col gap-1">
              <span className="text-xs font-medium text-foreground">安装位置</span>
              <Select
                label="安装位置"
                className="w-full"
                value={installLocation}
                onValueChange={(next) => {
                  setInstallLocation(next === "ssh" ? "ssh" : "local");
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
                      onValueChange={(next) =>
                        setSshRuntimeMode(next === "uv_venv" ? "uv_venv" : "container")
                      }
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
                      凭据仅在内存中单次转发给本机部署器，安装完成后立即清除并断开 SSH。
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
                        私钥仅内存解析一次，不落盘、不写队列、不保存在浏览器存储中。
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
                  onValueChange={(next) =>
                    setInstallRuntimeMode(next === "uv_venv" ? "uv_venv" : "container")
                  }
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

            {(installLocation === "local"
              ? installRuntimeMode === "uv_venv" && !targetUnsupportedReason
              : sshRuntimeMode === "uv_venv") && (
              <div className="flex flex-col gap-1">
                <label htmlFor={uvPackageId} className="text-xs font-medium text-foreground">
                  官方插件包目录（目标机路径）
                </label>
                <Input
                  id={uvPackageId}
                  value={uvPackagePath}
                  onChange={(e) => setUvPackagePath(e.target.value)}
                  placeholder={
                    installLocation === "local" && configuredBuildRoots?.length
                      ? `${configuredBuildRoots[0].replace(/\/+$/, "")}/${prefill?.catalogId || "rapidocr"}`
                      : "/opt/yoao-plugins/rapidocr"
                  }
                  aria-describedby={uvPackageHintId}
                  className="font-mono"
                  required
                />
                <span id={uvPackageHintId} className="text-xs text-muted-foreground">
                  目录内须包含锁定依赖（<span className="font-mono">uv.lock</span> 或{" "}
                  <span className="font-mono">requirements.lock</span>）与{" "}
                  <span className="font-mono">yoao-plugin.json</span>
                  。uv 仅隔离依赖，不隔离不可信代码；进程以非 root 受限身份运行。
                  {installLocation === "local" &&
                    Array.isArray(configuredBuildRoots) &&
                    configuredBuildRoots.length > 0 && (
                      <>
                        {" "}
                        受控包根目录：
                        <span className="font-mono">{configuredBuildRoots.join(", ")}</span>
                      </>
                    )}
                </span>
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

            {resolvedTargetArtifact && !targetUnsupportedReason && (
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
                    关联权重：{resolvedTargetArtifact.weights.length} 项（已启用共享缓存复用）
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

            {uvRootsMissingReason && (
              <div
                role="alert"
                className="rounded-lg bg-status-danger-soft px-(--sc-pad-box-x) py-(--sc-pad-box-y) text-xs text-status-danger"
              >
                {uvRootsMissingReason}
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

              {installLocation === "local" && (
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

            {installLocation === "local" && cudaGpuMissingReason && (
              <div
                role="alert"
                className="rounded-lg bg-status-danger-soft px-(--sc-pad-box-x) py-(--sc-pad-box-y) text-xs text-status-danger"
              >
                {cudaGpuMissingReason}
              </div>
            )}

            {rewriteNotice && <span className="text-xs text-status-info">{rewriteNotice}</span>}

            <div className="flex flex-wrap items-center justify-between gap-2 border-y border-border py-2 text-xs text-muted-foreground">
              <div className="flex flex-wrap items-center gap-3">
                <span>
                  自动端口：<span className="font-mono text-foreground">{hostPort || "-"}</span>
                </span>
                <span>
                  CPU：<span className="font-sans tabular-nums text-foreground">{cpus}</span>
                </span>
                <span>
                  来源：
                  <span className="text-foreground">
                    {effectiveSourceTier === "official" ? "官方认证（目录校验）" : "第三方 / 自建"}
                  </span>
                </span>
                {(selectedNode?.host_os || selectedNode?.host_arch) && (
                  <span>
                    目标平台：
                    <span className="font-mono text-foreground">
                      {selectedNode.host_os ?? "linux"}/{selectedNode.host_arch ?? "amd64"}
                    </span>
                  </span>
                )}
              </div>
              <button
                type="button"
                aria-expanded={showAdvanced}
                onClick={() => setShowAdvanced((prev) => !prev)}
                className="inline-flex items-center gap-1 font-medium text-foreground hover:underline"
              >
                {showAdvanced ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                <span>端口、镜像与高级设置</span>
              </button>
            </div>

            {showAdvanced && (
              <div className="flex flex-col gap-3">
                {(installLocation === "local"
                  ? installRuntimeMode === "container"
                  : sshRuntimeMode === "container") &&
                  catalogImageOptions.length > 0 && (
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
                            onClick={() =>
                              onOpenBuildImage(prefill?.catalogId, prefill?.displayName)
                            }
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

                {(installLocation === "local"
                  ? installRuntimeMode === "container"
                  : sshRuntimeMode === "container") && (
                  <div className="flex flex-col gap-1">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <label htmlFor={imageId} className="text-xs font-medium text-foreground">
                        容器镜像（支持 <span className="font-mono">repo:tag</span> 一键解析为{" "}
                        <span className="font-mono">@sha256</span>）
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
                        placeholder="例如：ghcr.io/yoao-labs/rapidocr:cuda-v1 或 @sha256:..."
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
                      输入标签后点击「解析 @sha256」或直接提交将自动锁定不可变摘要。允许仓库：
                      {selectedNode?.allowed_image_hosts.length ? (
                        <span className="font-mono">
                          {selectedNode.allowed_image_hosts.join(", ")}
                        </span>
                      ) : (
                        <span>未检测到在线部署节点</span>
                      )}
                    </span>
                  </div>
                )}

                {(installLocation === "local"
                  ? installRuntimeMode === "container"
                  : sshRuntimeMode === "container") &&
                  resolvedMeta && (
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
                      {resolvedMeta.has_prepare_assets && (
                        <Badge variant="outline">含资产准备</Badge>
                      )}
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
                      onValueChange={(next) => setHostPort(next)}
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

                  <div className="flex flex-col gap-1">
                    <span className="text-xs font-medium text-foreground">来源信任层级</span>
                    <div className="flex h-(--sc-ctrl-h-md) items-center text-xs text-foreground">
                      {effectiveSourceTier === "official"
                        ? "官方认证（目录制品校验）"
                        : "第三方 / 自建（需审批资产）"}
                    </div>
                  </div>
                </div>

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
                  resolvingImage ||
                  !selectedNode?.online ||
                  !selectedNode.available ||
                  selectedNode.requires_inspection ||
                  Boolean(noExecutionModeReason) ||
                  Boolean(uvRootsMissingReason) ||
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

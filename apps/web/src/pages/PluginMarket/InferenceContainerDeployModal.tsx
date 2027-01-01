import { ChevronDown, ChevronRight, Hammer, Search } from "lucide-react";
import {
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type ReactNode,
} from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";

import { formatInferencePluginError } from "@/api/adminInferencePlugins";
import {
  adminPluginDeploymentsApi,
  type PluginCatalogImageOut,
  type PluginDeployerStatusOut,
  type PluginDeployJobOut,
  type ResolvePluginImageOut,
  type UvDevice,
} from "@/api/adminPluginDeployments";
import { pluginsApi } from "@/api/plugins";
import { Checkbox } from "@/components/shadcn/ui/checkbox";
import { Input } from "@/components/shadcn/ui/input";
import { Select } from "@/components/shadcn/ui/select";
import { Spinner } from "@/components/shadcn/ui/spinner";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { Modal } from "@/components/ui/Modal";
import { cn } from "@/lib/utils";
import { useAuthStore } from "@/stores/authStore";

import { DeployerTargetPicker } from "./DeployerTargetPicker";
import {
  ManagedPanelAttachment,
  panelForTarget,
  type PanelAttachment,
} from "./ManagedPanelAttachment";
import { deployerFreePorts } from "./deployerDomain";
import {
  DeployJobProgressPanel,
  type InferenceContainerDeployPrefill,
} from "./PluginDeployJobViews";
import { RemoteNodeTargetPicker } from "../RemoteNodes/RemoteNodeTargetPicker";
import { useRemoteNodeTarget } from "../RemoteNodes/useRemoteNodeTarget";
import { useDeployerInventory, useDeployerTarget, type DeployerChoice } from "./useDeployerTarget";
import { installsWithoutWeights, isWeightPlugin } from "./inferenceWeights";
import type { ExternalPluginSourceTier } from "./pluginMarketTypes";
import { OCI_DIGEST_RE } from "./pluginRegisterFormHelpers";
import { UvSourceFields } from "./UvSourceFields";
import { isTargetUnsupportedError, useInferenceDeployTarget } from "./useInferenceDeployTarget";
import { initialUvChoice, useUvSource, type UvChoice } from "./useUvSource";

interface InferenceDeployDraft {
  deployment?: string | null;
  nodeId?: string | null;
  runnerId?: string;
  name?: string;
  image?: string;
  hostPort?: string;
  cpus?: string;
  gpuChoice?: string;
  gpuUuid?: string;
  prepareAssets?: boolean;
  runQualify?: boolean;
  installRuntimeMode?: "container" | "uv_venv";
  installLocation?: "local" | "ssh";
  remoteNodeId?: string | null;
  sshRuntimeMode?: "container" | "uv_venv";
  sshTargetPort?: string;
  sshGpuUuid?: string;
  sshDevice?: UvDevice;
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

function findServerActiveJobForCatalog(
  deployerStatus: PluginDeployerStatusOut | null,
  catalogId?: string,
): PluginDeployJobOut | null {
  const recent = deployerStatus?.jobs ?? [];
  const installActions = new Set([
    "deploy_inference_container",
    "deploy_inference_uv",
    "deploy_inference_ssh",
  ]);
  for (const job of recent) {
    if (!installActions.has(job.action)) continue;
    const summaryCatalog =
      typeof job.request_summary?.catalog_id === "string"
        ? job.request_summary.catalog_id
        : undefined;
    if (catalogId && summaryCatalog !== catalogId) continue;
    if (job.status === "queued" || job.status === "running") return job;
    if (job.status === "interrupted" || job.requires_inspection) return job;
    const scopeItems = job.project_authorization_scope?.items ?? [];
    if (
      job.status === "succeeded" &&
      scopeItems.some((item) => item.status === "pending" || item.status === "failed")
    ) {
      return job;
    }
  }
  return null;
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

export interface InferenceContainerDeployModalProps {
  open: boolean;
  prefill: InferenceContainerDeployPrefill | null;
  defaultProjectId?: string | null;
  edition?: "team" | "personal";
  deployerStatus: PluginDeployerStatusOut | null;
  statusLoading: boolean;
  onRefreshStatus: () => void;
  onClose: () => void;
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
      jobId: string;
      succeededIds: string[];
      failed: Array<{ id: string; name: string; error: string }>;
    };

export function InferenceContainerDeployModal({
  open,
  prefill: initialPrefill,
  defaultProjectId = null,
  edition: editionProp,
  deployerStatus,
  statusLoading,
  onRefreshStatus,
  onClose,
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
    return {
      displayName: initialPrefill?.displayName,
      deployment: retryJob.deployment,
      catalogId: typeof summary.catalog_id === "string" ? summary.catalog_id : undefined,
      name: typeof summary.name === "string" ? summary.name : undefined,
      image: typeof summary.image === "string" ? summary.image : undefined,
      sourceTier:
        summary.source_tier === "official" || summary.source_tier === "third_party"
          ? summary.source_tier
          : undefined,
      retryJob,
    };
  }, [initialPrefill, retryJob]);

  const [draftFor, setDraftFor] = useState<InferenceContainerDeployPrefill | null>();
  const [choice, setChoice] = useState<DeployerChoice>();
  const [name, setName] = useState("");
  const [image, setImage] = useState("");
  const [hostPort, setHostPort] = useState("");
  const [cpus, setCpus] = useState("2");
  const [gpu, setGpu] = useState<{ id: string; uuid?: string }>({ id: "cpu" });
  const gpuChoice = gpu.id;
  const [prepareAssets, setPrepareAssets] = useState(true);
  const [runQualify, setRunQualify] = useState(false);
  const [resolvingImage, setResolvingImage] = useState(false);
  const [resolvedMeta, setResolvedMeta] = useState<ResolvePluginImageOut | null>(null);
  const [imageUnsupportedReason, setImageUnsupportedReason] = useState<string | null>(null);
  const [rewriteNotice, setRewriteNotice] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [selectedPanel, setSelectedPanel] = useState<PanelAttachment | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [activeJobId, setActiveJobId] = useState<string | null>(null);
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [preferredRuntimeMode, setPreferredRuntimeMode] = useState<"container" | "uv_venv">();
  const [uvChoice, setUvChoice] = useState<UvChoice>({ kind: "official" });
  const [installLocation, setInstallLocation] = useState<"local" | "ssh">("local");
  const [selectedRemoteNodeId, setSelectedRemoteNodeId] = useState<string | null>();
  const [sshTargetPort, setSshTargetPort] = useState("8005");
  const [sshGpuUuid, setSshGpuUuid] = useState("");
  const [sshDevice, setSshDevice] = useState<UvDevice>("cpu");
  const [sshRuntimeMode, setSshRuntimeMode] = useState<"container" | "uv_venv">("container");
  const [completedReachabilityWarning, setCompletedReachabilityWarning] = useState<string | null>(
    null,
  );
  const [selectedProjectIds, setSelectedProjectIds] = useState<string[]>([]);
  const [postInstallEnable, setPostInstallEnable] = useState<PostInstallEnableState>({
    status: "idle",
  });
  const [portManuallyEdited, setPortManuallyEdited] = useState(false);
  const editing = open && !activeJobId && draftFor === prefill;

  const inventory = useDeployerInventory({
    enabled: editing,
    deployerStatus,
    statusLoading,
    onRefreshStatus,
  });
  const remoteTarget = useRemoteNodeTarget({
    enabled: editing && installLocation === "ssh",
    selectedNodeId: selectedRemoteNodeId,
    setSelectedNodeId: setSelectedRemoteNodeId,
  });

  useEffect(() => {
    if (!open) {
      setFailedJob(null);
      setSelectedPanel(null);
      setDraftFor(undefined);
      return;
    }
    if (draftFor === prefill) return;
    setDraftFor(prefill);
    setSelectedPanel(null);
    setErrorMsg(null);
    setSubmitting(false);
    setResolvedMeta(null);
    setImageUnsupportedReason(null);
    setRewriteNotice(null);
    setCompletedReachabilityWarning(null);
    setPostInstallEnable({ status: "idle" });
    const retry = prefill?.retryJob;
    const summary = retry?.request_summary ?? {};
    const savedDraft = retry ? null : readDeployDraft(prefill?.catalogId);
    setActiveJobId(null);
    setSelectedProjectIds(defaultProjectId ? [defaultProjectId] : []);
    const deployment = prefill?.deployment;
    if (deployment) {
      setChoice((previous) => (previous?.deployment === deployment ? previous : { deployment }));
    } else if (savedDraft?.deployment) {
      setChoice({
        deployment: savedDraft.deployment,
        nodeId: savedDraft.nodeId,
        runnerId: savedDraft.runnerId,
      });
    } else {
      setChoice(retry || savedDraft?.deployment === null ? null : undefined);
    }
    const initialImage = prefill?.image || savedDraft?.image || "";
    setName(savedDraft?.name || prefill?.name || prefill?.catalogId || "");
    setImage(initialImage);
    setCpus(typeof summary.cpus === "number" ? String(summary.cpus) : savedDraft?.cpus || "2");
    const port = typeof summary.host_port === "number" ? String(summary.host_port) : "";
    setHostPort(port || savedDraft?.hostPort || "");
    setPortManuallyEdited(Boolean(port || savedDraft?.hostPort));
    const initialGpu =
      summary.device === "mps" || summary.device === "cpu"
        ? summary.device
        : typeof summary.gpu_resource_id === "string"
          ? summary.gpu_resource_id
          : summary.device === "cuda"
            ? "cuda"
            : savedDraft?.gpuChoice || "cpu";
    setGpu({
      id: initialGpu,
      uuid:
        typeof summary.physical_gpu_uuid === "string"
          ? summary.physical_gpu_uuid
          : savedDraft?.gpuUuid,
    });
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
    setInstallLocation(remote ? "ssh" : savedDraft?.installLocation === "ssh" ? "ssh" : "local");
    setPreferredRuntimeMode(
      retry ? (uv && !remote ? "uv_venv" : "container") : savedDraft?.installRuntimeMode,
    );
    setSshRuntimeMode(
      remote && uv ? "uv_venv" : savedDraft?.sshRuntimeMode === "uv_venv" ? "uv_venv" : "container",
    );
    setUvChoice(
      initialUvChoice(
        prefill?.sourceTier === "official" && Boolean(prefill.catalogId),
        uv ? summary : undefined,
      ),
    );
    const retryRemoteNodeId =
      typeof summary.remote_node_id === "string" && summary.remote_node_id.trim()
        ? summary.remote_node_id.trim()
        : null;
    setSelectedRemoteNodeId(remote ? retryRemoteNodeId : savedDraft?.remoteNodeId);
    const remoteGpu =
      typeof summary.gpu_uuid === "string" ? summary.gpu_uuid : savedDraft?.sshGpuUuid || "";
    setSshGpuUuid(remoteGpu);
    setSshDevice(
      remote && (summary.device === "cpu" || summary.device === "cuda" || summary.device === "mps")
        ? summary.device
        : (savedDraft?.sshDevice ?? (remoteGpu ? "cuda" : "cpu")),
    );
    setSshTargetPort(remote && port ? port : savedDraft?.sshTargetPort || "8005");
  }, [open, prefill, draftFor, defaultProjectId]);

  useEffect(() => {
    if (!open || activeJobId || prefill?.retryJob || failedJob) return;
    const serverActive = findServerActiveJobForCatalog(deployerStatus, prefill?.catalogId);
    if (!serverActive) return;
    setActiveJobId(serverActive.id);
    const frozen = serverActive.project_authorization_scope?.target_project_ids ?? [];
    if (frozen.length > 0) {
      setSelectedProjectIds(frozen);
    }
  }, [open, activeJobId, prefill?.retryJob, prefill?.catalogId, failedJob, deployerStatus]);

  const { nodes } = inventory;
  const supportsContainer = nodes.some((node) => node.canDeployContainer);
  const supportsUv = nodes.some((node) => node.canDeployUv);
  const installRuntimeMode =
    preferredRuntimeMode ??
    (supportsUv && (!supportsContainer || !image.trim()) ? "uv_venv" : "container");
  const runtimeMode = installLocation === "local" ? installRuntimeMode : sshRuntimeMode;
  useEffect(() => {
    if (inventory.ready && !preferredRuntimeMode && (supportsUv || supportsContainer)) {
      setPreferredRuntimeMode(installRuntimeMode);
    }
  }, [inventory.ready, preferredRuntimeMode, supportsUv, supportsContainer, installRuntimeMode]);

  const loweredImage = image.trim().toLowerCase();
  const deviceHint = loweredImage.includes("cuda") || loweredImage.includes("-gpu") ? "cuda" : null;
  const target = useDeployerTarget({
    inventory,
    requirement: installLocation === "ssh" ? "ssh_proxy" : installRuntimeMode,
    choice,
    setChoice,
    check: (node) => {
      if (installLocation === "ssh") return null;
      if (!node.freePortCount) return "该部署器没有可用的发布端口，请释放端口或切换部署器。";
      if (installRuntimeMode !== "container" || node.gpuCount) return null;
      const device =
        resolvedMeta?.device ??
        node.heartbeat?.catalog_images?.find((item) => item.image === image.trim())?.device ??
        deviceHint;
      if (device?.toLowerCase() === "cuda") {
        return `节点 ${node.deployment} 未检测到可用 NVIDIA GPU，该 CUDA 镜像不会静默改为 CPU。请切换到配备 GPU 的节点或改选 CPU 镜像。`;
      }
      return null;
    },
  });
  const selectedNode = target.node;

  const freePorts = useMemo(
    () => (selectedNode ? deployerFreePorts(selectedNode) : []),
    [selectedNode],
  );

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
    if (runtimeMode === "uv_venv") return uvChoice.kind === "official" ? "official" : "third_party";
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
    uvChoice.kind,
    image,
    selectedNode,
    matchedCatalogImage,
  ]);

  const requiredDevice =
    installRuntimeMode === "container"
      ? (resolvedMeta?.device ?? matchedCatalogImage?.device ?? deviceHint)?.toLowerCase()
      : null;
  const invalidPort = installLocation === "local" && !freePorts.includes(Number(hostPort));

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
    if (!editing || !target.ready || !selectedNode || installLocation !== "local") return;
    if (!hostPort && freePorts.length) setHostPort(String(freePorts[0]));
    if (
      requiredDevice === "cuda" &&
      (gpuChoice === "cpu" || !gpuChoice) &&
      selectedNode.available_gpus.length
    ) {
      const first = selectedNode.available_gpus[0];
      setGpu({ id: first.gpu_resource_id, uuid: first.physical_gpu_uuid });
      setRunQualify(true);
    }
  }, [
    editing,
    target.ready,
    selectedNode,
    installLocation,
    hostPort,
    gpuChoice,
    freePorts,
    requiredDevice,
  ]);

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
      deployment: choice === null ? null : choice?.deployment,
      nodeId: choice?.nodeId,
      runnerId: choice?.runnerId,
      name,
      image,
      hostPort,
      cpus,
      gpuChoice,
      gpuUuid: gpu.uuid,
      prepareAssets,
      runQualify,
      installRuntimeMode: preferredRuntimeMode,
      installLocation,
      remoteNodeId: selectedRemoteNodeId,
      sshRuntimeMode,
      sshTargetPort,
      sshGpuUuid,
      sshDevice,
    });
  }, [
    editing,
    prefill?.catalogId,
    choice,
    name,
    image,
    hostPort,
    cpus,
    gpuChoice,
    gpu.uuid,
    prepareAssets,
    runQualify,
    preferredRuntimeMode,
    installLocation,
    selectedRemoteNodeId,
    sshRuntimeMode,
    sshTargetPort,
    sshGpuUuid,
    sshDevice,
  ]);

  const selectedGpuSlot = useMemo(() => {
    if (!gpuChoice || gpuChoice === "cpu") return null;
    return (
      selectedNode?.available_gpus.find(
        (slot) =>
          slot.gpu_resource_id === gpuChoice && (!gpu.uuid || gpu.uuid === slot.physical_gpu_uuid),
      ) ?? null
    );
  }, [selectedNode, gpuChoice, gpu.uuid]);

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
    }
  };

  const catalogId = prefill?.catalogId?.trim() ?? "";
  const officialCatalogId = prefill?.sourceTier === "official" ? catalogId : "";
  const autoUv = runtimeMode === "uv_venv" && uvChoice.kind === "official";
  const installWithoutWeights = autoUv && isWeightPlugin(officialCatalogId);
  const remoteUv = installLocation === "ssh" && runtimeMode === "uv_venv";
  const pairedRemoteNodeId = remoteTarget.selected?.id ?? null;
  const targetReady =
    target.ready &&
    Boolean(selectedNode) &&
    (installLocation === "local" || (remoteTarget.ready && Boolean(pairedRemoteNodeId)));
  const deviceId =
    installLocation === "ssh" ? sshGpuUuid.trim() : gpuChoice === "cpu" ? "" : gpuChoice;
  const device: UvDevice = remoteUv
    ? sshDevice
    : runtimeMode === "uv_venv" && gpuChoice === "mps"
      ? "mps"
      : deviceId
        ? "cuda"
        : "cpu";
  const missingGpu =
    installLocation === "ssh"
      ? remoteUv && device === "cuda" && !sshGpuUuid.trim()
      : Boolean(selectedNode) &&
        (((device === "cuda" || requiredDevice === "cuda") && !selectedGpuSlot) ||
          (device === "mps" && selectedNode?.host_os !== "darwin"));
  const { resolution, resolve } = useInferenceDeployTarget({
    node: editing && !missingGpu ? selectedNode : null,
    catalogId: runtimeMode === "container" ? catalogId : autoUv ? officialCatalogId : "",
    mode: runtimeMode,
    location: installLocation,
    deviceId: deviceId || null,
    device,
    image: runtimeMode === "container" ? image.trim() : "",
    remoteNodeId: pairedRemoteNodeId,
    sshTargetPort: remoteUv ? sshTargetPort : undefined,
  });
  const canInspectSource =
    editing && runtimeMode === "uv_venv" && (!remoteUv || pairedRemoteNodeId) && !missingGpu;
  const selection = useUvSource({
    node: canInspectSource ? selectedNode : null,
    choice: uvChoice,
    catalogId: officialCatalogId,
    device,
    deviceId: remoteUv ? deviceId : (selectedGpuSlot?.physical_gpu_uuid ?? deviceId),
    remoteNodeId: pairedRemoteNodeId,
    resolution,
  });
  const uvSource = runtimeMode === "uv_venv" ? selection : null;
  const manualSource = uvSource !== null && !autoUv;
  const targetPluginId = manualSource ? uvSource.ready?.result.plugin_id : catalogId;
  const attachment = panelForTarget(
    selectedPanel,
    runtimeMode,
    targetPluginId,
    !manualSource && initialPrefill?.catalogId === catalogId
      ? initialPrefill?.matchPluginIds
      : undefined,
  );
  const projectsQ = useQuery({
    queryKey: ["plugins", "manageable-projects", "deploy", targetPluginId || null],
    queryFn: () =>
      pluginsApi.listManageableProjects(targetPluginId ? { plugin_id: targetPluginId } : {}),
    staleTime: 30_000,
    enabled: open && (!manualSource || Boolean(targetPluginId)),
  });
  const manageableProjects = projectsQ.data?.items ?? [];
  const effectiveEdition: "team" | "personal" =
    projectsQ.data?.edition ?? editionProp ?? userEdition ?? "team";
  const isPersonalEdition = effectiveEdition === "personal";
  const targetUnsupportedReason =
    resolution?.status === "failed" && resolution.unsupported
      ? resolution.message
      : runtimeMode === "container"
        ? imageUnsupportedReason
        : null;
  const resolvedTargetArtifact = resolution?.status === "resolved" ? resolution.artifact : null;
  const isOfficialPlugin = effectiveSourceTier === "official" && Boolean(catalogId);
  const hasMultipleLocalTargets = useMemo(() => {
    if (target.eligible.length > 1) return true;
    const gpuCount = selectedNode?.available_gpus.length ?? 0;
    if (requiredDevice === "cuda") return gpuCount > 1;
    return gpuCount > 0;
  }, [target.eligible.length, selectedNode?.available_gpus.length, requiredDevice]);
  const autoSingleLocalTarget =
    isOfficialPlugin &&
    Boolean(selectedNode) &&
    !missingGpu &&
    installLocation === "local" &&
    !prefill?.retryJob &&
    (runtimeMode !== "uv_venv" ||
      (selectedNode?.host_os !== "darwin" && !hasMultipleLocalTargets)) &&
    (Boolean(resolvedTargetArtifact?.single_target_auto) || !hasMultipleLocalTargets);

  useEffect(() => {
    if (!open || !resolvedTargetArtifact) return;
    if (
      resolvedTargetArtifact.suggested_host_port &&
      !portManuallyEdited &&
      freePorts.includes(resolvedTargetArtifact.suggested_host_port)
    ) {
      setHostPort(String(resolvedTargetArtifact.suggested_host_port));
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
    freePorts,
    isOfficialPlugin,
    runtimeMode,
    image,
  ]);

  useEffect(() => {
    setImageUnsupportedReason(null);
  }, [image, selectedNode?.deployment, gpuChoice, installLocation]);

  const imageRequest = useRef(0);
  useLayoutEffect(() => {
    setResolvingImage(false);
    return () => {
      imageRequest.current++;
    };
  }, [
    targetReady,
    selectedNode,
    installLocation,
    pairedRemoteNodeId,
    runtimeMode,
    image,
    gpuChoice,
    hostPort,
    sshTargetPort,
    sshGpuUuid,
  ]);

  const handleResolveImage = async (): Promise<ResolvePluginImageOut | null> => {
    if (!targetReady || !selectedNode) return null;
    const request = imageRequest.current + 1;
    imageRequest.current = request;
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
        deployment: selectedNode.deployment,
        ...(selectedNode.host_os ? { target_os: selectedNode.host_os } : {}),
        ...(selectedNode.host_arch ? { target_arch: selectedNode.host_arch } : {}),
        ...(gpuChoice ? { target_device: gpuChoice === "cpu" ? "cpu" : "cuda" } : {}),
      });
      if (request !== imageRequest.current) return null;
      setImage(resolved.resolved_image);
      setResolvedMeta(resolved);
      setImageUnsupportedReason(null);
      return resolved;
    } catch (err) {
      if (request !== imageRequest.current) return null;
      const msg = err instanceof Error ? err.message : "解析镜像摘要失败，请检查仓库与标签。";
      if (isTargetUnsupportedError(err)) {
        setImageUnsupportedReason(msg);
      } else {
        setImageUnsupportedReason(null);
        setErrorMsg(msg);
      }
      return null;
    } finally {
      if (request === imageRequest.current) setResolvingImage(false);
    }
  };

  const handleGpuChoiceChange = (next: string) => {
    const slot = selectedNode?.available_gpus.find((item) => item.gpu_resource_id === next);
    setGpu({ id: next, uuid: slot?.physical_gpu_uuid });
    setRunQualify(next !== "cpu");
  };

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    setErrorMsg(null);
    if (
      !targetReady ||
      !selectedNode ||
      submitting ||
      resolvingImage ||
      invalidPort ||
      missingGpu ||
      targetUnsupportedReason
    ) {
      return;
    }
    if (attachment && attachment.state !== "ready") return;
    const panel = attachment ? { panel_bundle: attachment.bundle } : {};
    const trimmedName = name.trim();
    if (!trimmedName) {
      setErrorMsg("请填写推理插件实例名称。");
      return;
    }
    if (installLocation === "ssh") {
      const parsedTargetPort = Number(sshTargetPort);
      if (!pairedRemoteNodeId) {
        setErrorMsg("请先选择或配对一个状态为「已配对」的远端节点。");
        return;
      }
      if (!Number.isInteger(parsedTargetPort) || parsedTargetPort < 1 || parsedTargetPort > 65535) {
        setErrorMsg("远端推理服务端口须为 1..65535 的整数。");
        return;
      }
      let source;
      if (uvSource) {
        if (!uvSource.payload) return;
        source = { runtime_mode: "uv_venv", ...uvSource.payload } as const;
        uvSource.approve(false);
      } else {
        let candidate =
          image.trim() ||
          (isOfficialPlugin && resolvedTargetArtifact?.resolved_image
            ? resolvedTargetArtifact.resolved_image.trim()
            : "");
        if (!candidate) {
          setErrorMsg("请展开高级设置或填写要部署的容器镜像。");
          return;
        }
        if (!OCI_DIGEST_RE.test(candidate)) {
          const resolved = await handleResolveImage();
          if (!resolved) return;
          candidate = resolved.resolved_image;
        }
        source = {
          runtime_mode: "container",
          catalog_id: prefill?.catalogId ?? null,
          source_tier: effectiveSourceTier,
          image: candidate,
          prepare_assets: prepareAssets,
        } as const;
      }
      setSubmitting(true);
      try {
        const created = await adminPluginDeploymentsApi.submitJob({
          action: "deploy_inference_ssh",
          ...panel,
          expected_deployment: selectedNode.deployment,
          expected_runner_id: selectedNode.runner_id,
          target_project_ids: isPersonalEdition ? [] : selectedProjectIds,
          deploy_ssh: {
            ...source,
            name: trimmedName,
            remote_node_id: pairedRemoteNodeId,
            host_port: parsedTargetPort,
            gpu_uuid: device === "cuda" ? sshGpuUuid.trim() || null : null,
          },
        });
        setActiveJobId(created.id);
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
      const parsedPort = Number(hostPort);
      uvSource.approve(false);
      setSubmitting(true);
      try {
        const created = await adminPluginDeploymentsApi.submitJob({
          action: "deploy_inference_uv",
          ...panel,
          expected_deployment: selectedNode.deployment,
          expected_runner_id: selectedNode.runner_id,
          target_project_ids: isPersonalEdition ? [] : selectedProjectIds,
          deploy_uv: {
            ...uvSource.payload,
            name: trimmedName,
            host_port: parsedPort,
            gpu_resource_id: selectedGpuSlot?.gpu_resource_id ?? null,
            physical_gpu_uuid: selectedGpuSlot?.physical_gpu_uuid ?? null,
          },
        });
        setActiveJobId(created.id);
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

    let finalImage =
      image.trim() ||
      (isOfficialPlugin && resolvedTargetArtifact?.resolved_image
        ? resolvedTargetArtifact.resolved_image.trim()
        : "");
    if (!finalImage) {
      setErrorMsg("请填写或选择容器镜像。");
      return;
    }
    let deployGpu = selectedGpuSlot;
    if (!OCI_DIGEST_RE.test(finalImage)) {
      const resolved = await handleResolveImage();
      if (!resolved) return;
      finalImage = resolved.resolved_image;
      if (resolved.device === "cuda" && !deployGpu) {
        deployGpu = selectedNode.available_gpus[0];
        if (!deployGpu) return;
      }
    }
    const parsedPort = Number(hostPort);
    const parsedCpus = Number.parseFloat(cpus);
    if (!Number.isFinite(parsedCpus) || parsedCpus <= 0 || parsedCpus > 256) {
      setErrorMsg("CPU 配额须为大于 0 且不超过 256 的数值。");
      return;
    }

    setSubmitting(true);
    try {
      const created = await adminPluginDeploymentsApi.submitJob({
        action: "deploy_inference_container",
        ...panel,
        expected_deployment: selectedNode.deployment,
        expected_runner_id: selectedNode.runner_id,
        target_project_ids: isPersonalEdition ? [] : selectedProjectIds,
        deploy_inference: {
          catalog_id: prefill?.catalogId ?? null,
          name: trimmedName,
          image: finalImage,
          host_port: parsedPort,
          cpus: parsedCpus,
          gpu_resource_id: deployGpu?.gpu_resource_id ?? null,
          physical_gpu_uuid: deployGpu?.physical_gpu_uuid ?? null,
          prepare_assets: prepareAssets,
          run_qualify: Boolean(deployGpu && (runQualify || !selectedGpuSlot)),
          source_tier: effectiveSourceTier,
        },
      });
      setActiveJobId(created.id);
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
    setFailedJob(job);
    onRefreshStatus();
  };

  const runServerProjectEnablement = async (jobId: string) => {
    setPostInstallEnable({ status: "enabling" });
    try {
      const updated = await adminPluginDeploymentsApi.enableJobProjects(jobId);
      const scope = updated.project_authorization_scope;
      const items = scope?.items ?? [];
      const succeededIds = items
        .filter((it) => it.status === "succeeded")
        .map((it) => it.project_id);
      const failed = items
        .filter((it) => it.status !== "succeeded")
        .map((it) => ({
          id: it.project_id,
          name: manageableProjects.find((p) => p.id === it.project_id)?.name ?? it.project_id,
          error: it.error ?? "启用失败",
        }));
      for (const pid of succeededIds) {
        await queryClient.invalidateQueries({ queryKey: ["ml-backends", pid] });
        await queryClient.invalidateQueries({ queryKey: ["project", pid] });
      }
      if (failed.length > 0) {
        setPostInstallEnable({
          status: "partial_failed",
          jobId,
          succeededIds,
          failed,
        });
      } else if (succeededIds.length > 0) {
        setPostInstallEnable({ status: "ready", enabledIds: succeededIds });
      } else {
        setPostInstallEnable({ status: "idle" });
      }
    } catch (err) {
      setPostInstallEnable({
        status: "partial_failed",
        jobId,
        succeededIds: [],
        failed: [
          {
            id: jobId,
            name: "冻结项目范围",
            error: formatInferencePluginError(err),
          },
        ],
      });
    }
  };

  const handleJobCompletedAndClear = (job: PluginDeployJobOut) => {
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
    const frozenTargets = job.project_authorization_scope?.target_project_ids ?? [];
    if (job.status === "succeeded" && !isPersonalEdition && frozenTargets.length > 0) {
      void runServerProjectEnablement(job.id);
    }
    onJobCompleted(job);
  };

  const nameId = `${idPrefix}-name`;
  const imageId = `${idPrefix}-image`;
  const imageHintId = `${idPrefix}-image-hint`;
  const cpusId = `${idPrefix}-cpus`;
  const sshTargetPortId = `${idPrefix}-ssh-target-port`;
  const sshGpuUuidId = `${idPrefix}-ssh-gpu-uuid`;

  const modalTitle = activeJobId
    ? "推理服务部署进度与日志"
    : prefill?.displayName
      ? `部署推理服务 · ${prefill.displayName}`
      : "部署推理服务";

  return (
    <Modal open={open} onClose={onClose} title={modalTitle} width={760}>
      <div className="flex flex-col gap-4">
        {!activeJobId && (
          <DeployerTargetPicker
            target={target}
            disabled={submitting || resolvingImage}
            label={installLocation === "ssh" ? "执行部署的主机（部署器）" : "目标部署节点"}
            onSelectDeployment={(next) => {
              if (!deployerFreePorts(next).includes(Number(hostPort))) {
                setHostPort("");
                setPortManuallyEdited(false);
              }
              setErrorMsg(null);
            }}
            returnLabel="返回部署"
          />
        )}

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
                    onClick={() => void runServerProjectEnablement(postInstallEnable.jobId)}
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
              onClose={onClose}
              onJobCompleted={handleJobCompletedAndClear}
              onOpenInstallationDetail={onOpenInstallationDetail}
              onRetryJob={handleRetryFailedJob}
            />
          </div>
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
                    setErrorMsg(null);
                  }}
                  items={[
                    { value: "local", label: "本机（YOAO 所在服务器）" },
                    { value: "ssh", label: "远程主机（复用已配对 SSH 节点）" },
                  ]}
                />
                <span className="text-xs text-muted-foreground">
                  {installLocation === "ssh"
                    ? "复用已配对远端节点完成部署，无需重复输入 SSH 密码或私钥，目标机无需常驻 YOAO Agent。"
                    : "直接在本机安装并运行推理插件；局域网无 SSH 主机可在详情页使用手动命令或离线包。"}
                </span>
              </div>
            )}

            {installLocation === "ssh" && (
              <div className="flex flex-col gap-3">
                <RemoteNodeTargetPicker
                  target={remoteTarget}
                  onSelectNode={(nextId) => {
                    if (nextId !== selectedRemoteNodeId) {
                      setSshGpuUuid("");
                      setSshDevice("cpu");
                    }
                  }}
                  disabled={submitting || resolvingImage}
                  returnLabel="返回部署"
                />

                <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                  <div className="flex flex-col gap-1">
                    <span className="text-xs font-medium text-foreground">远端运行方式</span>
                    <Select
                      label="远端运行方式"
                      className="w-full"
                      value={sshRuntimeMode}
                      onValueChange={(next) => {
                        setSshRuntimeMode(next === "uv_venv" ? "uv_venv" : "container");
                        setErrorMsg(null);
                      }}
                      items={[
                        { value: "container", label: "Docker 容器（复用 / 直拉 / SSH 推送）" },
                        { value: "uv_venv", label: "独立 uv 环境（无 Docker）" },
                      ]}
                    />
                  </div>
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
                  {remoteUv && (
                    <div className="flex flex-col gap-1">
                      <span className="text-xs font-medium text-foreground">远端运行设备</span>
                      <Select<UvDevice>
                        label="远端运行设备"
                        className="w-full"
                        value={sshDevice}
                        onValueChange={(next) => {
                          setSshDevice(next);
                          if (next !== "cuda") setSshGpuUuid("");
                        }}
                        items={[
                          { value: "cpu", label: "CPU" },
                          { value: "cuda", label: "CUDA GPU" },
                          { value: "mps", label: "Apple MPS" },
                        ]}
                      />
                    </div>
                  )}
                  {(!remoteUv || sshDevice !== "mps") && (
                    <div className="flex flex-col gap-1">
                      <label htmlFor={sshGpuUuidId} className="text-xs font-medium text-foreground">
                        远端 GPU UUID{remoteUv ? "（CUDA 必填）" : "（可选）"}
                      </label>
                      <Input
                        id={sshGpuUuidId}
                        value={sshGpuUuid}
                        onChange={(e) => {
                          setSshGpuUuid(e.target.value);
                          if (e.target.value.trim()) setSshDevice("cuda");
                          else if (!remoteUv) setSshDevice("cpu");
                        }}
                        required={remoteUv && sshDevice === "cuda"}
                        placeholder={remoteUv ? "GPU-…" : "留空为 CPU"}
                        className="font-mono"
                      />
                    </div>
                  )}
                </div>
              </div>
            )}

            {installLocation === "local" && (supportsUv || installRuntimeMode === "uv_venv") && (
              <div className="flex flex-col gap-1">
                <span className="text-xs font-medium text-foreground">运行方式</span>
                <Select
                  label="运行方式"
                  className="w-full"
                  value={installRuntimeMode}
                  onValueChange={(next) => {
                    setPreferredRuntimeMode(next === "uv_venv" ? "uv_venv" : "container");
                    setErrorMsg(null);
                  }}
                  items={[
                    { value: "container", label: "Docker 容器", disabled: !supportsContainer },
                    { value: "uv_venv", label: "独立 uv 环境（无 Docker）", disabled: !supportsUv },
                  ]}
                />
                {supportsUv && !supportsContainer && (
                  <span className="text-xs text-muted-foreground">
                    当前节点未检测到 Docker，将从固定源码快照创建独立 uv 环境。
                  </span>
                )}
              </div>
            )}

            {installWithoutWeights && (
              <div className="flex flex-col gap-1 border-l-2 border-primary pl-3">
                <span className="text-sm font-medium text-foreground">
                  本次只安装推理服务，不下载模型权重
                </span>
                <p className="m-0 text-xs text-muted-foreground">
                  安装后打开「实例详情」中的「模型权重」，选择需要的模型和变体，确认许可并授权。
                  {officialCatalogId === "sam3"
                    ? "请先在目标节点准备已获授权的权重文件，平台不会自动下载。"
                    : "未授权的组合不能用于推理。"}
                </p>
              </div>
            )}

            {uvSource && (
              <UvSourceFields
                choice={uvChoice}
                onChange={(next) => {
                  setUvChoice(next);
                  setSelectedProjectIds([]);
                  setErrorMsg(null);
                }}
                source={uvSource}
                node={selectedNode}
                official={Boolean(officialCatalogId)}
                remote={remoteUv}
                disabled={submitting || !targetReady}
                resolution={resolution}
                resolve={resolve}
              />
            )}

            {missingGpu && (
              <span role="alert" className="text-xs text-status-danger">
                {remoteUv
                  ? "请填写远端 GPU UUID，或切换运行设备。"
                  : "所选 GPU 不可用，请重新选择运行设备。"}
              </span>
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
                  部署目标：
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
                {uvSource && !!resolvedTargetArtifact.extras?.length && (
                  <span>可选依赖：{resolvedTargetArtifact.extras.join("、")}</span>
                )}
                {uvSource && !!resolvedTargetArtifact.system_dependencies?.length && (
                  <span>系统依赖：{resolvedTargetArtifact.system_dependencies.join("、")}</span>
                )}
                {resolvedTargetArtifact.weights.length > 0 && (
                  <span className="font-sans tabular-nums">
                    关联权重：{resolvedTargetArtifact.weights.length} 项
                    {installWithoutWeights
                      ? officialCatalogId === "sam3"
                        ? "（仅核验节点已有文件）"
                        : "（按需下载）"
                      : "（已启用共享缓存复用）"}
                  </span>
                )}
              </div>
            )}

            {selectedNode && hostPort && invalidPort && (
              <span role="alert" className="text-xs text-status-danger">
                原选端口 {hostPort} 已不可用，请在端口设置中重新选择。
              </span>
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
                    value={missingGpu ? null : gpuChoice || null}
                    onValueChange={handleGpuChoiceChange}
                    disabled={!selectedNode}
                    items={[
                      ...(requiredDevice === "cuda"
                        ? []
                        : [{ value: "cpu", label: "仅 CPU（不绑定 GPU）" }]),
                      ...(uvSource && (selectedNode?.host_os === "darwin" || gpuChoice === "mps")
                        ? [{ value: "mps", label: "Apple MPS" }]
                        : []),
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
                {uvSource ? (
                  <span>
                    运行设备：
                    <span className="font-mono text-foreground">{device.toUpperCase()}</span>
                  </span>
                ) : (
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
                        disabled={!targetReady || resolvingImage || !image.trim()}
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
                        const busy = !freePorts.includes(port);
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
                    <label
                      htmlFor={`${idPrefix}-prepare-assets`}
                      className="inline-flex cursor-pointer items-center gap-2"
                    >
                      <Checkbox
                        id={`${idPrefix}-prepare-assets`}
                        checked={prepareAssets}
                        onCheckedChange={(v) => setPrepareAssets(Boolean(v))}
                      />
                      <span>镜像声明了权重准备命令时自动执行资产准备</span>
                    </label>
                    {installLocation === "local" && (
                      <label
                        htmlFor={`${idPrefix}-run-qualify`}
                        className="inline-flex cursor-pointer items-center gap-2"
                      >
                        <Checkbox
                          id={`${idPrefix}-run-qualify`}
                          checked={runQualify}
                          disabled={!selectedGpuSlot}
                          onCheckedChange={(v) => setRunQualify(Boolean(v))}
                        />
                        <span className={!selectedGpuSlot ? "text-muted-foreground" : undefined}>
                          部署时自动运行 GPU 生命周期资格测试（选择 GPU 时默认开启）
                        </span>
                      </label>
                    )}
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

            <ManagedPanelAttachment
              value={attachment}
              onChange={setSelectedPanel}
              disabled={submitting || resolvingImage}
            />
            <div className="flex items-center justify-end gap-2 border-t border-border pt-3">
              <Button type="button" size="sm" variant="ghost" onClick={onClose}>
                取消
              </Button>
              <Button
                type="submit"
                size="sm"
                variant="primary"
                disabled={
                  submitting ||
                  !targetReady ||
                  resolvingImage ||
                  invalidPort ||
                  missingGpu ||
                  (attachment !== null && attachment.state !== "ready") ||
                  (uvSource !== null && !uvSource.payload) ||
                  Boolean(targetUnsupportedReason)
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

import { ChevronDown, ChevronRight, Hammer, Search } from "lucide-react";
import { useEffect, useId, useMemo, useState, type FormEvent, type ReactNode } from "react";

import {
  adminPluginDeploymentsApi,
  resolveDeployerNodes,
  type PluginCatalogImageOut,
  type PluginDeployerStatusOut,
  type PluginDeployJobOut,
  type ResolvePluginImageOut,
} from "@/api/adminPluginDeployments";
import { Checkbox } from "@/components/shadcn/ui/checkbox";
import { Input } from "@/components/shadcn/ui/input";
import { Select } from "@/components/shadcn/ui/select";
import { Spinner } from "@/components/shadcn/ui/spinner";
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
  sourceTier?: ExternalPluginSourceTier;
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

export interface InferenceContainerDeployModalProps {
  open: boolean;
  prefill: InferenceContainerDeployPrefill | null;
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
  const [sourceTier, setSourceTier] = useState<ExternalPluginSourceTier>("third_party");
  const [resolvingImage, setResolvingImage] = useState(false);
  const [resolvedMeta, setResolvedMeta] = useState<ResolvePluginImageOut | null>(null);
  const [rewriteNotice, setRewriteNotice] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [activeJobId, setActiveJobId] = useState<string | null>(null);
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [installRuntimeMode, setInstallRuntimeMode] = useState<"container" | "uv_venv">(
    "container",
  );
  const [uvPackagePath, setUvPackagePath] = useState("");

  const nodes = useMemo(() => resolveDeployerNodes(deployerStatus), [deployerStatus]);

  useEffect(() => {
    if (!open) return;
    setErrorMsg(null);
    setSubmitting(false);
    setResolvedMeta(null);
    setRewriteNotice(null);

    if (prefill?.isRetry) {
      setActiveJobId(null);
      saveActiveJobId(prefill.catalogId, null);
      setShowAdvanced(true);
      setName(prefill.name ?? "");
      setImage(prefill.image ?? "");
      setSourceTier(prefill.sourceTier ?? "third_party");
      setCpus(prefill.cpus ? String(prefill.cpus) : "2");
      setHostPort(prefill.hostPort ? String(prefill.hostPort) : "");
      const retryGpu = prefill.gpuResourceId ?? "cpu";
      setGpuChoice(retryGpu);
      setPrepareAssets(prefill.prepareAssets ?? true);
      setRunQualify(prefill.runQualify ?? retryGpu !== "cpu");
      if (prefill.deployment) setSelectedDeployment(prefill.deployment);
      return;
    }

    const resumedJobId = readActiveJobId(prefill?.catalogId);
    setActiveJobId(resumedJobId);
    const savedDraft = readDeployDraft(prefill?.catalogId);

    const initialImage = prefill?.image || savedDraft?.image || "";
    setName(savedDraft?.name || prefill?.name || prefill?.catalogId || "");
    setImage(initialImage);
    setSourceTier(savedDraft?.sourceTier ?? prefill?.sourceTier ?? "third_party");
    setCpus(savedDraft?.cpus || "2");
    setHostPort(savedDraft?.hostPort || "");
    const initialGpu = savedDraft?.gpuChoice || "cpu";
    setGpuChoice(initialGpu);
    setPrepareAssets(savedDraft?.prepareAssets ?? true);
    setRunQualify(savedDraft?.runQualify ?? initialGpu !== "cpu");
    setShowAdvanced(!initialImage);
    if (prefill?.deployment) {
      setSelectedDeployment(prefill.deployment);
    } else if (savedDraft?.deployment) {
      setSelectedDeployment(savedDraft.deployment);
    } else {
      setSelectedDeployment("");
    }
  }, [open, prefill]);

  const selectedNode = useMemo(() => {
    if (selectedDeployment) {
      const match = nodes.find((n) => n.deployment === selectedDeployment);
      if (match) return match;
    }
    if (prefill?.deployment) {
      const prefillMatch = nodes.find((n) => n.deployment === prefill.deployment);
      if (prefillMatch) return prefillMatch;
    }
    return nodes.find((n) => n.available) ?? nodes[0] ?? null;
  }, [nodes, selectedDeployment, prefill?.deployment]);

  const supportsContainer = selectedNode?.docker_available !== false;
  const supportsUv = Boolean(
    selectedNode?.uv_available || selectedNode?.execution_modes?.includes("uv_venv"),
  );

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
    if (!open || activeJobId) return;
    saveDeployDraft(prefill?.catalogId, {
      deployment: selectedNode?.deployment ?? selectedDeployment,
      name,
      image,
      hostPort,
      cpus,
      gpuChoice,
      prepareAssets,
      runQualify,
      sourceTier,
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
    sourceTier,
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
      });
      setImage(resolved.resolved_image);
      setResolvedMeta(resolved);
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
      setErrorMsg(err instanceof Error ? err.message : "解析镜像摘要失败，请检查仓库与标签。");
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

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    setErrorMsg(null);
    if (!selectedNode?.available) {
      setErrorMsg(
        selectedNode?.reason ?? "所选部署节点当前不可用，请切换在线节点或刷新状态后重试。",
      );
      return;
    }
    const trimmedName = name.trim();
    if (!trimmedName) {
      setErrorMsg("请填写推理插件实例名称。");
      return;
    }
    if (installRuntimeMode === "uv_venv") {
      const trimmedPkg = uvPackagePath.trim();
      if (!trimmedPkg) {
        setErrorMsg(
          "请填写受信任官方插件包在目标机上的目录路径（含 uv.lock 与 yoao-plugin.json）。",
        );
        return;
      }
      if (sourceTier !== "official") {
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
            package_path: trimmedPkg,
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
          source_tier: sourceTier,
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
      if (summary.source_tier === "official" || summary.source_tier === "third_party") {
        setSourceTier(summary.source_tier);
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
    onClose();
  };

  const handleJobCompletedAndClear = (job: PluginDeployJobOut) => {
    saveActiveJobId(prefill?.catalogId, null);
    onJobCompleted(job);
  };

  const nameId = `${idPrefix}-name`;
  const imageId = `${idPrefix}-image`;
  const imageHintId = `${idPrefix}-image-hint`;
  const cpusId = `${idPrefix}-cpus`;
  const uvPackageId = `${idPrefix}-uv-package`;
  const uvPackageHintId = `${idPrefix}-uv-package-hint`;

  const modalTitle = activeJobId
    ? "推理容器部署进度与日志"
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
          <DeployJobProgressPanel
            open={open}
            jobId={activeJobId}
            onClose={() => {
              saveActiveJobId(prefill?.catalogId, null);
              handleCloseModal();
            }}
            onJobCompleted={handleJobCompletedAndClear}
            onOpenInstallationDetail={onOpenInstallationDetail}
            onRetryJob={handleRetryFailedJob}
          />
        ) : (
          <form onSubmit={handleSubmit} className="flex flex-col gap-3">
            {supportsUv && (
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

            {installRuntimeMode === "uv_venv" && (
              <div className="flex flex-col gap-1">
                <label htmlFor={uvPackageId} className="text-xs font-medium text-foreground">
                  官方插件包目录（目标机路径）
                </label>
                <Input
                  id={uvPackageId}
                  value={uvPackagePath}
                  onChange={(e) => setUvPackagePath(e.target.value)}
                  placeholder="/opt/yoao-plugins/rapidocr"
                  aria-describedby={uvPackageHintId}
                  className="font-mono"
                  required
                />
                <span id={uvPackageHintId} className="text-xs text-muted-foreground">
                  目录内须包含锁定依赖（<span className="font-mono">uv.lock</span> 或{" "}
                  <span className="font-mono">requirements.lock</span>）与{" "}
                  <span className="font-mono">yoao-plugin.json</span>
                  。uv 仅隔离依赖，不隔离不可信代码；进程以非 root 受限身份运行。
                </span>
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
            </div>

            {cudaGpuMissingReason && (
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
                    {sourceTier === "official" ? "官方认证" : "第三方 / 自建"}
                  </span>
                </span>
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
                {installRuntimeMode === "container" && catalogImageOptions.length > 0 && (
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

                {installRuntimeMode === "container" && (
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

                {installRuntimeMode === "container" && resolvedMeta && (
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
                    <span className="text-xs font-medium text-foreground">来源层级</span>
                    <Select
                      label="来源层级"
                      className="w-full"
                      value={sourceTier}
                      onValueChange={(next) => setSourceTier(next as ExternalPluginSourceTier)}
                      items={[
                        { value: "official", label: "官方认证" },
                        { value: "third_party", label: "第三方 / 自建" },
                      ]}
                    />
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
                  !selectedNode?.available ||
                  (installRuntimeMode === "container" && Boolean(cudaGpuMissingReason))
                }
              >
                {submitting
                  ? "安装中…"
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

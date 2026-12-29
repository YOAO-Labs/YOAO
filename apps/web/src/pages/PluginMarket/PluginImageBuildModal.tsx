import { ChevronDown, ChevronRight, Hammer } from "lucide-react";
import { useId, useMemo, useState, type FormEvent, type ReactNode } from "react";

import {
  adminPluginDeploymentsApi,
  type PluginDeployerStatusOut,
  type PluginDeployJobOut,
} from "@/api/adminPluginDeployments";
import { Checkbox } from "@/components/shadcn/ui/checkbox";
import { Input } from "@/components/shadcn/ui/input";
import { Select } from "@/components/shadcn/ui/select";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { Modal } from "@/components/ui/Modal";

import { DeployerTargetPicker } from "./DeployerTargetPicker";
import { DeployJobProgressPanel, type PluginImageBuildPrefill } from "./PluginDeployJobViews";
import { useDeployerInventory, useDeployerTarget, type DeployerChoice } from "./useDeployerTarget";
import { isControlledSourcePath } from "./useUvSource";

export interface PluginImageBuildModalProps {
  open: boolean;
  prefill: PluginImageBuildPrefill | null;
  deployerStatus: PluginDeployerStatusOut | null;
  statusLoading: boolean;
  onRefreshStatus: () => void;
  onClose: () => void;
  onJobCompleted: (job: PluginDeployJobOut) => void;
  onDeployBuiltImage?: (imageRef: string, job: PluginDeployJobOut) => void;
}

export function PluginImageBuildModal({
  open,
  prefill,
  deployerStatus,
  statusLoading,
  onRefreshStatus,
  onClose,
  onJobCompleted,
  onDeployBuiltImage,
}: PluginImageBuildModalProps): ReactNode {
  const idPrefix = useId();
  const initialDefaultCatalog = (prefill?.catalogId ?? "rapidocr").trim().toLowerCase();
  const initialDefaultDevice = prefill?.device ?? "cuda";
  const [choice, setChoice] = useState<DeployerChoice>(() => {
    if (prefill?.deployment === undefined) return undefined;
    return prefill.deployment ? { deployment: prefill.deployment } : null;
  });
  const [sourceMode, setSourceMode] = useState<"official_catalog" | "local_source" | "git_url">(
    prefill?.sourceMode ?? "official_catalog",
  );
  const [catalogId, setCatalogId] = useState(initialDefaultCatalog);
  const [sourcePath, setSourcePath] = useState(prefill?.sourcePath ?? "");
  const [gitUrl, setGitUrl] = useState(prefill?.gitUrl ?? "");
  const [gitRef, setGitRef] = useState(prefill?.gitRef ?? "");
  const [subdir, setSubdir] = useState(prefill?.subdir ?? "");
  const [dockerfile, setDockerfile] = useState(prefill?.dockerfile ?? "Dockerfile");
  const [registryChoice, setRegistryChoice] = useState(prefill?.targetRegistry || undefined);
  const [imageRepo, setImageRepo] = useState(
    prefill?.imageRepo ?? `yoao/${initialDefaultCatalog.replace(/[^a-z0-9._-]/g, "-")}`,
  );
  const [imageTag, setImageTag] = useState(
    prefill?.imageTag ?? `plugin-${initialDefaultDevice}-v1`,
  );
  const [device, setDevice] = useState<"cuda" | "cpu">(initialDefaultDevice);
  const [baseImage, setBaseImage] = useState(prefill?.baseImage ?? "");
  const [push, setPush] = useState(prefill?.push ?? true);
  const [injectSdk, setInjectSdk] = useState(prefill?.injectSdk ?? true);
  const [advancedOpen, setAdvancedOpen] = useState(
    Boolean(prefill?.subdir || prefill?.baseImage || prefill?.gitRef),
  );
  const [submitting, setSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [activeJobId, setActiveJobId] = useState<string | null>(null);

  const inventory = useDeployerInventory({
    enabled: open && !activeJobId,
    deployerStatus,
    statusLoading,
    onRefreshStatus,
  });
  const gitHost = useMemo(() => {
    if (sourceMode !== "git_url" || !gitUrl.trim()) return null;
    try {
      const url = new URL(gitUrl.trim());
      return url.protocol === "https:" || url.protocol === "http:" ? url.hostname : null;
    } catch {
      return null;
    }
  }, [sourceMode, gitUrl]);
  const target = useDeployerTarget({
    inventory,
    requirement: "build",
    choice,
    setChoice,
    check: ({ heartbeat }) => {
      const roots = heartbeat?.allowed_build_roots ?? [];
      const hosts = heartbeat?.allowed_git_hosts ?? [];
      if (sourceMode === "official_catalog" && !roots.length && !hosts.length) {
        return "该部署器未配置源码根目录或 Git 白名单，请检查构建配置。";
      }
      if (
        sourceMode === "local_source" &&
        (!roots.length || (sourcePath.trim() && !isControlledSourcePath(sourcePath.trim(), roots)))
      ) {
        return "请选择允许该源码目录的部署器，或填写白名单内的绝对路径。";
      }
      if (
        sourceMode === "git_url" &&
        (!hosts.length || (gitUrl.trim() && !hosts.some((host) => host.toLowerCase() === gitHost)))
      ) {
        return "请填写白名单内的 HTTP 或 HTTPS Git 仓库地址，或更换构建节点。";
      }
      if (
        !heartbeat?.build_push_registries?.length &&
        (push || !heartbeat?.allowed_image_hosts.length)
      ) {
        return "该部署器未配置可用的目标仓库，请检查构建配置。";
      }
      return null;
    },
  });
  const selectedNode = target.node;
  const sourceNode = selectedNode ?? target.focusNode?.heartbeat;
  const registryOptions = useMemo(() => {
    if (!selectedNode) return [];
    const registries = selectedNode.build_push_registries ?? [];
    return push ? registries : [...new Set([...registries, ...selectedNode.allowed_image_hosts])];
  }, [selectedNode, push]);
  const targetRegistry = registryChoice ?? registryOptions[0] ?? "";
  const registryValid = registryOptions.includes(targetRegistry);

  const handleDeviceChange = (next: "cuda" | "cpu") => {
    setDevice(next);
    if (imageTag === "plugin-cuda-v1" && next === "cpu") {
      setImageTag("plugin-cpu-v1");
    } else if (imageTag === "plugin-cpu-v1" && next === "cuda") {
      setImageTag("plugin-cuda-v1");
    }
  };

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    setErrorMsg(null);
    if (submitting || !target.ready || !selectedNode || !registryValid) return;
    if (sourceMode === "local_source" && !sourcePath.trim()) {
      setErrorMsg("请填写白名单源码目录绝对路径。");
      return;
    }
    if (sourceMode === "git_url" && !gitUrl.trim()) {
      setErrorMsg("请填写白名单 Git 仓库地址。");
      return;
    }
    if (!targetRegistry.trim() || !imageRepo.trim() || !imageTag.trim()) {
      setErrorMsg("请完整填写目标镜像仓库、仓库路径与标签。");
      return;
    }

    setSubmitting(true);
    try {
      const created = await adminPluginDeploymentsApi.submitJob({
        action: "build_plugin_image",
        expected_deployment: selectedNode.deployment,
        expected_runner_id: selectedNode.runner_id,
        build_image: {
          catalog_id: catalogId.trim() || null,
          source_mode: sourceMode,
          source_path: sourceMode === "local_source" ? sourcePath.trim() : null,
          git_url: sourceMode === "git_url" ? gitUrl.trim() : null,
          git_ref: sourceMode === "git_url" && gitRef.trim() ? gitRef.trim() : null,
          subdir: subdir.trim() || null,
          dockerfile: dockerfile.trim() || null,
          target_registry: targetRegistry.trim(),
          image_repo: imageRepo.trim(),
          image_tag: imageTag.trim(),
          device,
          base_image: baseImage.trim() || null,
          push,
          inject_sdk: injectSdk,
        },
      });
      setActiveJobId(created.id);
      onRefreshStatus();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "提交镜像构建任务失败，请检查参数后重试。");
    } finally {
      setSubmitting(false);
    }
  };

  const handleRetryFromFailedJob = (job: PluginDeployJobOut) => {
    const summary = job.request_summary;
    if (summary) {
      if (
        summary.source_mode === "official_catalog" ||
        summary.source_mode === "local_source" ||
        summary.source_mode === "git_url"
      ) {
        setSourceMode(summary.source_mode);
      }
      if (typeof summary.catalog_id === "string") setCatalogId(summary.catalog_id);
      if (typeof summary.source_path === "string") setSourcePath(summary.source_path);
      if (typeof summary.git_url === "string") setGitUrl(summary.git_url);
      if (typeof summary.git_ref === "string") setGitRef(summary.git_ref);
      if (typeof summary.subdir === "string") setSubdir(summary.subdir);
      if (typeof summary.dockerfile === "string") setDockerfile(summary.dockerfile);
      if (typeof summary.target_registry === "string") setRegistryChoice(summary.target_registry);
      if (typeof summary.image_repo === "string") setImageRepo(summary.image_repo);
      if (typeof summary.image_tag === "string") setImageTag(summary.image_tag);
      if (summary.device === "cuda" || summary.device === "cpu") setDevice(summary.device);
      if (typeof summary.base_image === "string") setBaseImage(summary.base_image);
      if (typeof summary.push === "boolean") setPush(summary.push);
      if (typeof summary.inject_sdk === "boolean") setInjectSdk(summary.inject_sdk);
    }
    if (choice?.deployment !== job.deployment) {
      setChoice(job.deployment ? { deployment: job.deployment } : null);
    }
    setActiveJobId(null);
    setErrorMsg(null);
  };

  const catalogInputId = `${idPrefix}-catalog`;
  const sourcePathId = `${idPrefix}-source-path`;
  const gitUrlId = `${idPrefix}-git-url`;
  const gitRefId = `${idPrefix}-git-ref`;
  const repoId = `${idPrefix}-repo`;
  const tagId = `${idPrefix}-tag`;
  const subdirId = `${idPrefix}-subdir`;
  const dockerfileId = `${idPrefix}-dockerfile`;
  const baseImageId = `${idPrefix}-base-image`;

  const modalTitle = activeJobId
    ? "容器镜像构建与推送进度"
    : prefill?.displayName
      ? `构建受管插件镜像 · ${prefill.displayName}`
      : "构建受管插件镜像";

  return (
    <Modal open={open} onClose={onClose} title={modalTitle} width={760}>
      <div className="flex flex-col gap-4">
        {!activeJobId && (
          <DeployerTargetPicker
            target={target}
            disabled={submitting}
            label="执行镜像构建的主机（部署器）"
            onSelectDeployment={() => setErrorMsg(null)}
            returnLabel="返回构建"
          />
        )}

        {activeJobId ? (
          <DeployJobProgressPanel
            open={open}
            jobId={activeJobId}
            onClose={onClose}
            onJobCompleted={onJobCompleted}
            onRetryJob={handleRetryFromFailedJob}
            onDeployBuiltImage={onDeployBuiltImage}
          />
        ) : (
          <form onSubmit={handleSubmit} className="flex flex-col gap-3">
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="flex flex-col gap-1">
                <span className="text-xs font-medium text-foreground">构建源码来源</span>
                <Select<typeof sourceMode>
                  label="构建源码来源"
                  className="w-full"
                  value={sourceMode}
                  onValueChange={setSourceMode}
                  items={[
                    { value: "official_catalog", label: "官方插件目录源码（推荐）" },
                    { value: "local_source", label: "宿主机白名单本地目录" },
                    { value: "git_url", label: "白名单 Git 仓库" },
                  ]}
                />
              </div>

              <div className="flex flex-col gap-1">
                <span className="text-xs font-medium text-foreground">目标算力架构</span>
                <Select<typeof device>
                  label="目标算力架构"
                  className="w-full"
                  value={device}
                  onValueChange={handleDeviceChange}
                  items={[
                    { value: "cuda", label: "NVIDIA GPU (CUDA)" },
                    { value: "cpu", label: "通用 CPU" },
                  ]}
                />
              </div>
            </div>

            {sourceMode === "official_catalog" && (
              <div className="flex flex-col gap-1">
                <label htmlFor={catalogInputId} className="text-xs font-medium text-foreground">
                  官方插件目录 ID
                </label>
                <Input
                  id={catalogInputId}
                  value={catalogId}
                  onChange={(e) => setCatalogId(e.target.value)}
                  className="font-mono"
                  placeholder="rapidocr"
                  required
                />
                <span className="text-xs text-muted-foreground">
                  构建节点将从允许的源码目录或 Git 仓库获取插件源码。
                </span>
              </div>
            )}

            {sourceMode === "local_source" && (
              <div className="flex flex-col gap-1">
                <label htmlFor={sourcePathId} className="text-xs font-medium text-foreground">
                  宿主机源码目录绝对路径
                </label>
                <Input
                  id={sourcePathId}
                  value={sourcePath}
                  onChange={(e) => setSourcePath(e.target.value)}
                  className="font-mono"
                  placeholder={
                    sourceNode?.allowed_build_roots?.[0]
                      ? `${sourceNode.allowed_build_roots[0]}/rapidocr`
                      : "/path/to/plugin"
                  }
                  required
                />
                <span className="text-xs text-muted-foreground">
                  允许根目录：
                  {sourceNode?.allowed_build_roots?.length ? (
                    <span className="font-mono">{sourceNode.allowed_build_roots.join(", ")}</span>
                  ) : (
                    <span>未配置</span>
                  )}
                </span>
              </div>
            )}

            {sourceMode === "git_url" && (
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                <div className="flex flex-col gap-1 sm:col-span-2">
                  <label htmlFor={gitUrlId} className="text-xs font-medium text-foreground">
                    Git 仓库地址
                  </label>
                  <Input
                    id={gitUrlId}
                    value={gitUrl}
                    onChange={(e) => setGitUrl(e.target.value)}
                    className="font-mono"
                    placeholder="https://github.com/YOAO-Labs/YOAO-Plugins.git"
                    required
                  />
                </div>
                <div className="flex flex-col gap-1">
                  <label htmlFor={gitRefId} className="text-xs font-medium text-foreground">
                    分支 / Tag（可选）
                  </label>
                  <Input
                    id={gitRefId}
                    value={gitRef}
                    onChange={(e) => setGitRef(e.target.value)}
                    className="font-mono"
                    placeholder="main"
                  />
                </div>
                <span className="text-xs text-muted-foreground sm:col-span-3">
                  允许 Git 主机：
                  {sourceNode?.allowed_git_hosts?.length ? (
                    <span className="font-mono">{sourceNode.allowed_git_hosts.join(", ")}</span>
                  ) : (
                    <span>未配置</span>
                  )}
                </span>
              </div>
            )}

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
              <div className="flex flex-col gap-1">
                <span className="text-xs font-medium text-foreground">推送目标仓库</span>
                <Select
                  label="推送目标仓库"
                  className="w-full"
                  placeholder="选择目标仓库"
                  value={registryValid ? targetRegistry : null}
                  onValueChange={setRegistryChoice}
                  disabled={registryOptions.length === 0}
                  items={registryOptions.map((reg) => ({ value: reg, label: reg }))}
                />
                {selectedNode && !registryValid && (
                  <span role="alert" className="text-xs text-status-danger">
                    原选仓库不可用，请重新选择目标仓库。
                  </span>
                )}
              </div>
              <div className="flex flex-col gap-1">
                <label htmlFor={repoId} className="text-xs font-medium text-foreground">
                  镜像仓库路径
                </label>
                <Input
                  id={repoId}
                  value={imageRepo}
                  onChange={(e) => setImageRepo(e.target.value)}
                  className="font-mono"
                  placeholder="yoao/rapidocr"
                  required
                />
              </div>
              <div className="flex flex-col gap-1">
                <label htmlFor={tagId} className="text-xs font-medium text-foreground">
                  镜像标签
                </label>
                <Input
                  id={tagId}
                  value={imageTag}
                  onChange={(e) => setImageTag(e.target.value)}
                  className="font-mono"
                  placeholder="plugin-cuda-v1"
                  required
                />
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-4 pt-1 text-xs text-foreground">
              <label className="inline-flex cursor-pointer items-center gap-2">
                <Checkbox checked={push} onCheckedChange={(v) => setPush(Boolean(v))} />
                <span>构建后推送到受控仓库并生成不可变摘要（跨节点部署必需）</span>
              </label>
              <label className="inline-flex cursor-pointer items-center gap-2">
                <Checkbox checked={injectSdk} onCheckedChange={(v) => setInjectSdk(Boolean(v))} />
                <span>自动注入当前平台匹配的 SDK 协议与受管资格校验脚本</span>
              </label>
            </div>

            <div className="border-t border-border pt-2">
              <button
                type="button"
                onClick={() => setAdvancedOpen((prev) => !prev)}
                className="inline-flex items-center gap-1.5 text-xs font-medium text-muted-foreground hover:text-foreground"
                aria-expanded={advancedOpen}
              >
                {advancedOpen ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                <span>高级构建选项（子目录、自定义 Dockerfile、基础镜像）</span>
              </button>
              {advancedOpen && (
                <div className="mt-2.5 grid grid-cols-1 gap-3 sm:grid-cols-3">
                  <div className="flex flex-col gap-1">
                    <label htmlFor={subdirId} className="text-xs text-muted-foreground">
                      仓库子目录（可选）
                    </label>
                    <Input
                      id={subdirId}
                      value={subdir}
                      onChange={(e) => setSubdir(e.target.value)}
                      className="font-mono"
                      placeholder="plugins/inference/rapidocr"
                    />
                  </div>
                  <div className="flex flex-col gap-1">
                    <label htmlFor={dockerfileId} className="text-xs text-muted-foreground">
                      Dockerfile 路径
                    </label>
                    <Input
                      id={dockerfileId}
                      value={dockerfile}
                      onChange={(e) => setDockerfile(e.target.value)}
                      className="font-mono"
                      placeholder="Dockerfile"
                    />
                  </div>
                  <div className="flex flex-col gap-1">
                    <label htmlFor={baseImageId} className="text-xs text-muted-foreground">
                      覆盖基础镜像（可选）
                    </label>
                    <Input
                      id={baseImageId}
                      value={baseImage}
                      onChange={(e) => setBaseImage(e.target.value)}
                      className="font-mono"
                      placeholder="自动选择"
                    />
                  </div>
                </div>
              )}
            </div>

            {registryValid && imageRepo && imageTag && (
              <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                <Badge variant="outline">输出目标</Badge>
                <span className="font-mono text-foreground">
                  {targetRegistry}/{imageRepo}:{imageTag}
                </span>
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
              <Button type="button" size="sm" variant="ghost" onClick={onClose}>
                取消
              </Button>
              <Button
                type="submit"
                size="sm"
                variant="primary"
                disabled={submitting || !target.ready || !selectedNode || !registryValid}
              >
                <Hammer size={13} />
                {submitting ? "提交构建中…" : "开始构建并推送镜像"}
              </Button>
            </div>
          </form>
        )}
      </div>
    </Modal>
  );
}

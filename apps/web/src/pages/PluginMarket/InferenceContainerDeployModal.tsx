import { useEffect, useId, useMemo, useState, type FormEvent, type ReactNode } from "react";

import {
  adminPluginDeploymentsApi,
  resolveDeployerNodes,
  type PluginDeployerStatusOut,
  type PluginDeployJobOut,
} from "@/api/adminPluginDeployments";
import { Checkbox } from "@/components/shadcn/ui/checkbox";
import { Input } from "@/components/shadcn/ui/input";
import { Select } from "@/components/shadcn/ui/select";
import { Button } from "@/components/ui/Button";
import { Modal } from "@/components/ui/Modal";

import {
  DeployerStatusBanner,
  DeployJobProgressPanel,
  type InferenceContainerDeployPrefill,
} from "./PluginDeployJobViews";
import type { PluginSourceTier } from "./pluginMarketTypes";
import { OCI_DIGEST_RE } from "./pluginRegisterFormHelpers";

export interface InferenceContainerDeployModalProps {
  open: boolean;
  prefill: InferenceContainerDeployPrefill | null;
  deployerStatus: PluginDeployerStatusOut | null;
  statusLoading: boolean;
  onRefreshStatus: () => void;
  onClose: () => void;
  onJobCompleted: (job: PluginDeployJobOut) => void;
  onOpenInstallationDetail?: (installationId: string) => void;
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
  const [sourceTier, setSourceTier] = useState<PluginSourceTier>("third_party");
  const [submitting, setSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [activeJobId, setActiveJobId] = useState<string | null>(null);

  const nodes = useMemo(() => resolveDeployerNodes(deployerStatus), [deployerStatus]);

  useEffect(() => {
    if (!open) return;
    setErrorMsg(null);
    setSubmitting(false);
    setActiveJobId(null);
    setName(prefill?.name ?? "");
    setImage(prefill?.image ?? "");
    setSourceTier(prefill?.sourceTier ?? "third_party");
    setCpus("2");
    setGpuChoice("cpu");
    setPrepareAssets(true);
    setRunQualify(false);
  }, [open, prefill]);

  useEffect(() => {
    if (!open || nodes.length === 0) return;
    if (!selectedDeployment || !nodes.some((n) => n.deployment === selectedDeployment)) {
      const preferred = nodes.find((n) => n.available) ?? nodes[0];
      setSelectedDeployment(preferred.deployment);
    }
  }, [open, nodes, selectedDeployment]);

  const selectedNode = useMemo(() => {
    if (selectedDeployment) {
      const match = nodes.find((n) => n.deployment === selectedDeployment);
      if (match) return match;
    }
    return nodes.find((n) => n.available) ?? nodes[0] ?? null;
  }, [nodes, selectedDeployment]);

  useEffect(() => {
    if (!open || !selectedNode) return;
    const ports = selectedNode.allowed_ports;
    if (ports.length > 0 && (!hostPort || !ports.includes(Number(hostPort)))) {
      setHostPort(String(ports[0]));
    }
    if (
      gpuChoice !== "cpu" &&
      !selectedNode.available_gpus.some((slot) => slot.gpu_resource_id === gpuChoice)
    ) {
      setGpuChoice("cpu");
      setRunQualify(false);
    }
  }, [open, selectedNode, hostPort, gpuChoice]);

  const selectedGpuSlot = useMemo(() => {
    if (gpuChoice === "cpu") return null;
    return selectedNode?.available_gpus.find((slot) => slot.gpu_resource_id === gpuChoice) ?? null;
  }, [selectedNode, gpuChoice]);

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
    const trimmedImage = image.trim();
    if (!OCI_DIGEST_RE.test(trimmedImage)) {
      setErrorMsg("镜像引用必须固定为 @sha256:<64位十六进制摘要> 格式，不接受可变 tag。");
      return;
    }
    const parsedPort = Number.parseInt(hostPort, 10);
    const parsedCpus = Number.parseFloat(cpus);
    if (!Number.isInteger(parsedPort) || parsedPort < 1 || parsedPort > 65535) {
      setErrorMsg("请选择有效的宿主端口。");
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
          image: trimmedImage,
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
      onRefreshStatus();
    } catch (err) {
      setErrorMsg(
        err instanceof Error ? err.message : "提交推理容器部署任务失败，请检查参数后重试。",
      );
    } finally {
      setSubmitting(false);
    }
  };

  const nameId = `${idPrefix}-name`;
  const imageId = `${idPrefix}-image`;
  const imageHintId = `${idPrefix}-image-hint`;
  const cpusId = `${idPrefix}-cpus`;

  const modalTitle = activeJobId
    ? "推理容器部署进度与日志"
    : prefill?.displayName
      ? `部署推理容器 · ${prefill.displayName}`
      : "部署推理容器";

  return (
    <Modal open={open} onClose={onClose} title={modalTitle} width={740}>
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
            onClose={onClose}
            onJobCompleted={onJobCompleted}
            onOpenInstallationDetail={onOpenInstallationDetail}
          />
        ) : (
          <form onSubmit={handleSubmit} className="flex flex-col gap-3">
            <div className="flex flex-col gap-1">
              <label htmlFor={nameId} className="text-xs font-medium text-foreground">
                实例名称
              </label>
              <Input
                id={nameId}
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="例如：rapidocr-172-26-1-17"
                required
              />
            </div>

            <div className="flex flex-col gap-1">
              <label htmlFor={imageId} className="text-xs font-medium text-foreground">
                不可变 OCI 镜像摘要（@sha256）
              </label>
              <Input
                id={imageId}
                value={image}
                onChange={(e) => setImage(e.target.value)}
                placeholder="ghcr.io/yoao-labs/plugin@sha256:..."
                aria-describedby={imageHintId}
                className="font-mono"
                required
              />
              <span id={imageHintId} className="text-xs text-muted-foreground">
                仅接受带 64 位 sha256 摘要的镜像。当前节点允许仓库：
                {selectedNode?.allowed_image_hosts.length ? (
                  <span className="font-mono">{selectedNode.allowed_image_hosts.join(", ")}</span>
                ) : (
                  <span>未检测到在线部署节点</span>
                )}
              </span>
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
              <div className="flex flex-col gap-1">
                <span className="text-xs font-medium text-foreground">目标机发布端口</span>
                <Select
                  label="目标机发布端口"
                  className="w-full"
                  placeholder="选择可用端口"
                  value={hostPort || null}
                  onValueChange={(next) => setHostPort(next)}
                  disabled={!selectedNode?.allowed_ports.length}
                  items={(selectedNode?.allowed_ports ?? []).map((port) => ({
                    value: String(port),
                    label: String(port),
                  }))}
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
                <span className="text-xs font-medium text-foreground">加速设备槽位</span>
                <Select
                  label="加速设备槽位"
                  className="w-full"
                  value={gpuChoice}
                  onValueChange={(next) => setGpuChoice(next)}
                  items={[
                    { value: "cpu", label: "仅 CPU（不绑定 GPU）" },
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
                  部署时自动运行 GPU 生命周期资格测试（仅 CUDA）
                </span>
              </label>
            </div>

            <div className="flex flex-col gap-1">
              <span className="text-xs font-medium text-foreground">来源层级</span>
              <Select
                label="来源层级"
                className="w-full"
                value={sourceTier}
                onValueChange={(next) => setSourceTier(next as PluginSourceTier)}
                items={[
                  { value: "official", label: "官方认证" },
                  { value: "third_party", label: "第三方 / 自建" },
                ]}
              />
            </div>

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
                disabled={submitting || !selectedNode?.available}
              >
                {submitting ? "提交中…" : "提交推理容器部署"}
              </Button>
            </div>
          </form>
        )}
      </div>
    </Modal>
  );
}

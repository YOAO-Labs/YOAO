import { Search } from "lucide-react";
import { useEffect, useId, useMemo, useState, type FormEvent, type ReactNode } from "react";

import {
  adminPluginDeploymentsApi,
  resolveDeployerNodes,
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
  type TrainerContainerOnboardPrefill,
} from "./PluginDeployJobViews";
import type { ExternalPluginSourceTier } from "./pluginMarketTypes";
import { OCI_DIGEST_RE } from "./pluginRegisterFormHelpers";
import { TrainingNodeSetupPanel } from "./TrainingNodeSetupPanel";

export interface TrainerContainerOnboardModalProps {
  open: boolean;
  prefill: TrainerContainerOnboardPrefill | null;
  deployerStatus: PluginDeployerStatusOut | null;
  statusLoading: boolean;
  onRefreshStatus: () => void;
  onClose: () => void;
  onJobCompleted: (job: PluginDeployJobOut) => void;
}

export function TrainerContainerOnboardModal({
  open,
  prefill,
  deployerStatus,
  statusLoading,
  onRefreshStatus,
  onClose,
  onJobCompleted,
}: TrainerContainerOnboardModalProps): ReactNode {
  const idPrefix = useId();

  const [selectedDeployment, setSelectedDeployment] = useState<string>("");
  const [image, setImage] = useState("");
  const [sourceTier, setSourceTier] = useState<ExternalPluginSourceTier>("third_party");
  const [autoEnable, setAutoEnable] = useState(false);
  const [resolvingImage, setResolvingImage] = useState(false);
  const [resolvedMeta, setResolvedMeta] = useState<ResolvePluginImageOut | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [activeJobId, setActiveJobId] = useState<string | null>(null);

  const nodes = useMemo(() => resolveDeployerNodes(deployerStatus), [deployerStatus]);

  useEffect(() => {
    if (!open) return;
    setErrorMsg(null);
    setSubmitting(false);
    setActiveJobId(null);
    setResolvedMeta(null);
    setImage(prefill?.image ?? "");
    setSourceTier(prefill?.sourceTier ?? "third_party");
    setAutoEnable(prefill?.autoEnable ?? false);
    setSelectedDeployment(prefill?.deployment ?? "");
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

  const trainerCatalogImages = useMemo(() => {
    const raw = selectedNode?.catalog_images ?? [];
    return raw.filter(
      (item) => (item.plugin_id ?? "").includes("trainer") || item.repository.includes("trainer"),
    );
  }, [selectedNode]);

  const handleResolveImage = async (): Promise<string | null> => {
    const raw = image.trim();
    if (!raw) {
      setErrorMsg("请先输入训练器镜像地址（支持 repo:tag 或 repo@sha256:...）。");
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
      return resolved.resolved_image;
    } catch (err) {
      setErrorMsg(
        err instanceof Error ? err.message : "解析训练器镜像摘要失败，请检查仓库与标签。",
      );
      return null;
    } finally {
      setResolvingImage(false);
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
    let finalImage = image.trim();
    if (!finalImage) {
      setErrorMsg("请填写或选择训练器容器镜像。");
      return;
    }
    if (!OCI_DIGEST_RE.test(finalImage)) {
      const resolved = await handleResolveImage();
      if (!resolved) return;
      finalImage = resolved;
    }

    setSubmitting(true);
    try {
      const created = await adminPluginDeploymentsApi.submitJob({
        action: "onboard_trainer_container",
        expected_deployment: selectedNode.deployment,
        expected_runner_id: selectedNode.runner_id,
        onboard_trainer: {
          image: finalImage,
          source_tier: sourceTier,
          auto_enable: autoEnable,
        },
      });
      setActiveJobId(created.id);
      onRefreshStatus();
    } catch (err) {
      setErrorMsg(
        err instanceof Error ? err.message : "提交训练器容器接入任务失败，请检查参数后重试。",
      );
    } finally {
      setSubmitting(false);
    }
  };

  const handleRetryFailedJob = (job: PluginDeployJobOut) => {
    const summary = job.request_summary;
    if (summary) {
      if (typeof summary.image === "string") setImage(summary.image);
      if (summary.source_tier === "official" || summary.source_tier === "third_party") {
        setSourceTier(summary.source_tier);
      }
      if (typeof summary.auto_enable === "boolean") setAutoEnable(summary.auto_enable);
    }
    setSelectedDeployment(job.deployment);
    setActiveJobId(null);
    setErrorMsg(null);
  };

  const imageId = `${idPrefix}-image`;
  const imageHintId = `${idPrefix}-image-hint`;

  const modalTitle = activeJobId
    ? "训练器自动接入进度与日志"
    : prefill?.displayName
      ? `训练器容器自动接入 · ${prefill.displayName}`
      : "训练器容器自动接入";

  return (
    <Modal open={open} onClose={onClose} title={modalTitle} width={760}>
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
            onRetryJob={handleRetryFailedJob}
          />
        ) : (
          <form onSubmit={handleSubmit} className="flex flex-col gap-3">
            <TrainingNodeSetupPanel selectedDeployerNode={selectedNode} />
            {trainerCatalogImages.length > 0 && (
              <div className="flex flex-col gap-1">
                <span className="text-xs font-medium text-foreground">
                  快速选择节点已有训练器镜像
                </span>
                <Select
                  label="快速选择节点已有训练器镜像"
                  className="w-full"
                  placeholder="从私有仓库或本地缓存选择训练器镜像…"
                  value={trainerCatalogImages.some((o) => o.image === image) ? image : null}
                  onValueChange={(next) => {
                    setImage(next);
                    setErrorMsg(null);
                  }}
                  items={trainerCatalogImages.map((item) => ({
                    value: item.image,
                    label: `${item.repo_tag ?? item.repository} · ${item.digest.slice(0, 14)}`,
                  }))}
                />
              </div>
            )}

            <div className="flex flex-col gap-1">
              <label htmlFor={imageId} className="text-xs font-medium text-foreground">
                训练器镜像（支持 <span className="font-mono">repo:tag</span> 自动解析为{" "}
                <span className="font-mono">@sha256</span>）
              </label>
              <div className="flex items-center gap-2">
                <Input
                  id={imageId}
                  value={image}
                  onChange={(e) => {
                    setImage(e.target.value);
                    setResolvedMeta(null);
                  }}
                  placeholder="ghcr.io/yoao-labs/trainer-libreyolo:latest 或 @sha256:..."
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
                输入标签后点击「解析 @sha256」或直接提交将自动锁定不可变摘要。当前节点允许仓库：
                {selectedNode?.allowed_image_hosts.length ? (
                  <span className="font-mono">{selectedNode.allowed_image_hosts.join(", ")}</span>
                ) : (
                  <span>未检测到在线部署节点</span>
                )}
              </span>
            </div>

            {resolvedMeta && (
              <div className="flex flex-wrap items-center gap-2 rounded-lg border border-border bg-secondary px-(--sc-pad-box-x) py-(--sc-pad-box-y) text-xs">
                <Badge variant="success" dot>
                  摘要已锁定
                </Badge>
                {resolvedMeta.plugin_id && (
                  <span className="font-mono font-medium text-foreground">
                    {resolvedMeta.plugin_id}
                    {resolvedMeta.version ? ` v${resolvedMeta.version}` : ""}
                  </span>
                )}
                <span className="font-mono text-muted-foreground">
                  {resolvedMeta.digest.slice(0, 20)}…
                </span>
              </div>
            )}

            <div className="flex flex-col gap-2">
              <label className="inline-flex cursor-pointer items-center gap-2 text-xs text-foreground">
                <Checkbox checked={autoEnable} onCheckedChange={(v) => setAutoEnable(Boolean(v))} />
                <span>断网冒烟资格核验通过后自动启用（默认停留在已核验态待确认）</span>
              </label>
              <p className="m-0 text-xs text-muted-foreground">
                Runner 将自动拉取摘要镜像、在 <span className="font-mono">--network=none</span>{" "}
                容器中执行 <span className="font-mono">describe</span>
                、向平台登记清单并完成离线冒烟核验。
              </p>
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
                disabled={submitting || resolvingImage || !selectedNode?.available}
              >
                {submitting ? "提交中…" : "提交训练器自动接入"}
              </Button>
            </div>
          </form>
        )}
      </div>
    </Modal>
  );
}

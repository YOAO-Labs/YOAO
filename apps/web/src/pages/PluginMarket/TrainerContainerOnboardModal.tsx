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
  type TrainerContainerOnboardPrefill,
} from "./PluginDeployJobViews";
import type { PluginSourceTier } from "./pluginMarketTypes";
import { OCI_DIGEST_RE } from "./pluginRegisterFormHelpers";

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
  const [sourceTier, setSourceTier] = useState<PluginSourceTier>("third_party");
  const [autoEnable, setAutoEnable] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [activeJobId, setActiveJobId] = useState<string | null>(null);

  const nodes = useMemo(() => resolveDeployerNodes(deployerStatus), [deployerStatus]);

  useEffect(() => {
    if (!open) return;
    setErrorMsg(null);
    setSubmitting(false);
    setActiveJobId(null);
    setImage(prefill?.image ?? "");
    setSourceTier(prefill?.sourceTier ?? "third_party");
    setAutoEnable(false);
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

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    setErrorMsg(null);
    if (!selectedNode?.available) {
      setErrorMsg(
        selectedNode?.reason ?? "所选部署节点当前不可用，请切换在线节点或刷新状态后重试。",
      );
      return;
    }
    const trimmedImage = image.trim();
    if (!OCI_DIGEST_RE.test(trimmedImage)) {
      setErrorMsg("镜像引用必须固定为 @sha256:<64位十六进制摘要> 格式，不接受可变 tag。");
      return;
    }

    setSubmitting(true);
    try {
      const created = await adminPluginDeploymentsApi.submitJob({
        action: "onboard_trainer_container",
        expected_deployment: selectedNode.deployment,
        expected_runner_id: selectedNode.runner_id,
        onboard_trainer: {
          image: trimmedImage,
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

  const imageId = `${idPrefix}-image`;
  const imageHintId = `${idPrefix}-image-hint`;

  const modalTitle = activeJobId
    ? "训练器自动接入进度与日志"
    : prefill?.displayName
      ? `训练器容器自动接入 · ${prefill.displayName}`
      : "训练器容器自动接入";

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
          />
        ) : (
          <form onSubmit={handleSubmit} className="flex flex-col gap-3">
            <div className="flex flex-col gap-1">
              <label htmlFor={imageId} className="text-xs font-medium text-foreground">
                不可变 OCI 镜像摘要（@sha256）
              </label>
              <Input
                id={imageId}
                value={image}
                onChange={(e) => setImage(e.target.value)}
                placeholder="ghcr.io/yoao-labs/trainer-libreyolo@sha256:..."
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
                {submitting ? "提交中…" : "提交训练器自动接入"}
              </Button>
            </div>
          </form>
        )}
      </div>
    </Modal>
  );
}

import { useEffect, useMemo, useState, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";

import {
  adminPluginDeploymentsApi,
  type PluginDeployerStatusOut,
  type PluginDeployJobOut,
} from "@/api/adminPluginDeployments";
import { Spinner } from "@/components/shadcn/ui/spinner";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { CopyValueButton } from "@/components/ui/CopyValueButton";
import { Icon } from "@/components/ui/Icon";
import { Modal } from "@/components/ui/Modal";
import { useToastStore } from "@/components/ui/Toast";

import type { PluginSourceTier } from "./pluginMarketTypes";

export interface InferenceContainerDeployPrefill {
  catalogId?: string;
  name?: string;
  displayName?: string;
  image?: string;
  sourceTier?: PluginSourceTier;
}

export interface TrainerContainerOnboardPrefill {
  catalogId?: string;
  displayName?: string;
  image?: string;
  sourceTier?: PluginSourceTier;
}

export type PluginContainerDeployTarget =
  | ({ kind: "inference" } & InferenceContainerDeployPrefill)
  | ({ kind: "trainer" } & TrainerContainerOnboardPrefill);

export type PluginDeployModalState =
  | { kind: "closed" }
  | { kind: "inference"; prefill: InferenceContainerDeployPrefill }
  | { kind: "trainer"; prefill: TrainerContainerOnboardPrefill }
  | { kind: "job"; jobId: string; title?: string };

const PHASE_LABELS: Record<string, string> = {
  queued: "排队中",
  validating: "参数校验",
  pulling: "拉取镜像",
  preparing: "准备与登记",
  describing: "断网提取能力",
  qualifying: "隔离冒烟核验",
  activating: "启动与健康检查",
  stopping: "排空停止中",
  retiring: "退役清理中",
  complete: "已完成",
};

const RUNNER_BOOTSTRAP_CMD =
  "python3 scripts/ops/plugin-deployer-runner.py --deployment-name local-host --api-url http://127.0.0.1:8000 --token-file ~/.yoao/deployer.token --allowed-image-hosts ghcr.io --docker-network yoao-plugins --allowed-ports 18100-18120";

export function DeployerStatusBanner({
  deployerStatus,
  statusLoading,
  showOfflineGuide,
  onRefreshStatus,
}: {
  deployerStatus: PluginDeployerStatusOut | null;
  statusLoading: boolean;
  showOfflineGuide: boolean;
  onRefreshStatus: () => void;
}): ReactNode {
  const pushToast = useToastStore((s) => s.push);
  const [acknowledging, setAcknowledging] = useState(false);

  const interruptedJob = useMemo(
    () => deployerStatus?.jobs.find((job) => job.requires_inspection) ?? null,
    [deployerStatus],
  );

  const handleAcknowledge = async (jobId: string) => {
    setAcknowledging(true);
    try {
      await adminPluginDeploymentsApi.acknowledgeJob(jobId);
      pushToast({ msg: "已解除宿主机部署队列锁定。", kind: "success" });
      onRefreshStatus();
    } catch (err) {
      pushToast({
        msg: err instanceof Error ? err.message : "解除锁定失败，请重试",
        kind: "error",
      });
    } finally {
      setAcknowledging(false);
    }
  };

  return (
    <>
      <p className="m-0 text-xs text-muted-foreground">
        API 不直接挂载 Docker Socket，全部容器操作由独立部署的宿主机 plugin-deployer Runner
        按白名单执行。
      </p>

      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border pb-3">
        <div className="flex flex-wrap items-center gap-2 text-xs">
          {statusLoading ? (
            <span className="inline-flex items-center gap-1.5 text-muted-foreground">
              <Spinner className="size-3.5" />
              正在检测宿主机部署器状态…
            </span>
          ) : deployerStatus?.available ? (
            <>
              <Badge variant="success" dot>
                部署器在线
              </Badge>
              <span className="font-mono text-foreground">{deployerStatus.deployment}</span>
              {deployerStatus.docker_network && (
                <span className="text-muted-foreground">
                  网络：<span className="font-mono">{deployerStatus.docker_network}</span>
                </span>
              )}
              <span className="tabular-nums text-muted-foreground">
                可用 GPU {deployerStatus.available_gpus.length} 张 · 端口池{" "}
                {deployerStatus.allowed_ports.length} 个
              </span>
            </>
          ) : (
            <>
              <Badge variant={deployerStatus?.requires_inspection ? "danger" : "warning"} dot>
                {deployerStatus?.requires_inspection ? "队列待核查锁定" : "宿主机部署器离线"}
              </Badge>
              <span className="text-muted-foreground">
                {deployerStatus?.reason ?? "请先在目标宿主机启动 plugin-deployer-runner.py。"}
              </span>
            </>
          )}
        </div>
        <Button type="button" size="xs" variant="ghost" onClick={onRefreshStatus}>
          <Icon name="refresh" size={12} />
          刷新状态
        </Button>
      </div>

      {!deployerStatus?.available && showOfflineGuide && (
        <div className="flex flex-col gap-2 rounded-lg border border-border bg-secondary px-(--sc-pad-box-x) py-(--sc-pad-box-y) text-xs">
          {interruptedJob ? (
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-status-danger">
                任务 <span className="font-mono">{interruptedJob.id.slice(0, 8)}</span>{" "}
                曾异常中断，请核实宿主机容器状态后再解除锁定。
              </span>
              <Button
                type="button"
                size="xs"
                variant="default"
                disabled={acknowledging}
                onClick={() => void handleAcknowledge(interruptedJob.id)}
              >
                {acknowledging ? "解除中…" : "已核实状态，解除锁定"}
              </Button>
            </div>
          ) : (
            <>
              <div className="font-medium text-foreground">
                宿主机部署器启动示例（由运维在宿主机执行）
              </div>
              <div className="flex items-start justify-between gap-2">
                <code className="break-all font-mono text-xs text-muted-foreground">
                  {RUNNER_BOOTSTRAP_CMD}
                </code>
                <CopyValueButton value={RUNNER_BOOTSTRAP_CMD} label="复制部署器启动命令" />
              </div>
            </>
          )}
        </div>
      )}
    </>
  );
}

export function DeployJobProgressPanel({
  open,
  jobId,
  onClose,
  onJobCompleted,
  onOpenInstallationDetail,
}: {
  open: boolean;
  jobId: string;
  onClose: () => void;
  onJobCompleted: (job: PluginDeployJobOut) => void;
  onOpenInstallationDetail?: (installationId: string) => void;
}): ReactNode {
  const [completedNotifiedId, setCompletedNotifiedId] = useState<string | null>(null);

  useEffect(() => {
    setCompletedNotifiedId(null);
  }, [jobId, open]);

  const activeJobQ = useQuery({
    queryKey: ["admin", "plugin-deployments", "job", jobId],
    queryFn: () => adminPluginDeploymentsApi.readJob(jobId),
    enabled: open && Boolean(jobId),
    refetchInterval: (query) => {
      const status = query.state.data?.status;
      if (!status || status === "queued" || status === "running") return 1500;
      return false;
    },
  });

  const activeJob = activeJobQ.data ?? null;

  useEffect(() => {
    if (activeJob && activeJob.status === "succeeded" && completedNotifiedId !== activeJob.id) {
      setCompletedNotifiedId(activeJob.id);
      onJobCompleted(activeJob);
    }
  }, [activeJob, completedNotifiedId, onJobCompleted]);

  const resultInstallationId =
    activeJob?.result && typeof activeJob.result.installation_id === "string"
      ? activeJob.result.installation_id
      : null;
  const resultNeedsAssets = Boolean(activeJob?.result?.needs_asset_approval);

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          {(activeJob?.status === "queued" || activeJob?.status === "running" || !activeJob) && (
            <Spinner className="size-4" />
          )}
          <span className="text-sm font-medium text-foreground">
            {PHASE_LABELS[activeJob?.phase ?? "queued"] ?? activeJob?.phase ?? "排队中"}
          </span>
          <Badge
            variant={
              activeJob?.status === "succeeded"
                ? "success"
                : activeJob?.status === "failed" || activeJob?.status === "interrupted"
                  ? "danger"
                  : "accent"
            }
          >
            {activeJob?.status ?? "queued"}
          </Badge>
        </div>
        <span className="font-mono text-xs text-muted-foreground">{jobId}</span>
      </div>

      {activeJob?.error && (
        <div
          role="alert"
          className="rounded-lg bg-status-danger-soft px-(--sc-pad-box-x) py-(--sc-pad-box-y) text-xs text-status-danger"
        >
          {activeJob.error}
        </div>
      )}

      <div className="max-h-72 overflow-y-auto rounded-lg border border-border bg-secondary px-(--sc-pad-box-x) py-(--sc-pad-box-y)">
        {activeJob && activeJob.events.length > 0 ? (
          <ul className="m-0 flex list-none flex-col gap-1.5 p-0 text-xs">
            {activeJob.events.map((ev, index) => (
              <li key={`${ev.at}-${index}`} className="flex items-start gap-2">
                <span className="shrink-0 font-mono text-muted-foreground">
                  {ev.at.slice(11, 19)}
                </span>
                <span
                  className={
                    ev.kind === "error"
                      ? "text-status-danger"
                      : ev.kind === "success"
                        ? "text-status-positive"
                        : "text-foreground"
                  }
                >
                  {ev.message}
                </span>
              </li>
            ))}
          </ul>
        ) : (
          <div className="text-xs text-muted-foreground">等待宿主机部署器上报执行日志…</div>
        )}
      </div>

      <div className="flex flex-wrap items-center justify-end gap-2 border-t border-border pt-3">
        {activeJob?.status === "succeeded" &&
          resultInstallationId &&
          resultNeedsAssets &&
          onOpenInstallationDetail && (
            <Button
              type="button"
              size="sm"
              variant="primary"
              onClick={() => {
                onClose();
                onOpenInstallationDetail(resultInstallationId);
              }}
            >
              前往审批权重资产
            </Button>
          )}
        <Button type="button" size="sm" variant="default" onClick={onClose}>
          完成并关闭
        </Button>
      </div>
    </div>
  );
}

export interface PluginDeployJobProgressModalProps {
  open: boolean;
  jobId: string | null;
  title?: string;
  deployerStatus: PluginDeployerStatusOut | null;
  statusLoading: boolean;
  onRefreshStatus: () => void;
  onClose: () => void;
  onJobCompleted: (job: PluginDeployJobOut) => void;
  onOpenInstallationDetail?: (installationId: string) => void;
}

export function PluginDeployJobProgressModal({
  open,
  jobId,
  title,
  deployerStatus,
  statusLoading,
  onRefreshStatus,
  onClose,
  onJobCompleted,
  onOpenInstallationDetail,
}: PluginDeployJobProgressModalProps): ReactNode {
  return (
    <Modal open={open} onClose={onClose} title={title ?? "宿主机容器任务执行进度"} width={680}>
      <div className="flex flex-col gap-4">
        <DeployerStatusBanner
          deployerStatus={deployerStatus}
          statusLoading={statusLoading}
          showOfflineGuide={false}
          onRefreshStatus={onRefreshStatus}
        />
        {jobId && (
          <DeployJobProgressPanel
            open={open}
            jobId={jobId}
            onClose={onClose}
            onJobCompleted={onJobCompleted}
            onOpenInstallationDetail={onOpenInstallationDetail}
          />
        )}
      </div>
    </Modal>
  );
}

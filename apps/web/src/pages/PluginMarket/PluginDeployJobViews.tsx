import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";

import { adminPluginDeploymentsApi, type PluginDeployJobOut } from "@/api/adminPluginDeployments";
import { Spinner } from "@/components/shadcn/ui/spinner";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { CopyValueButton } from "@/components/ui/CopyValueButton";
import { Icon } from "@/components/ui/Icon";
import { Modal } from "@/components/ui/Modal";
import { useOptionalNavigate } from "@/lib/infraReturnFlow";
import { cn } from "@/lib/utils";

import {
  canDeleteDeployJob,
  canRetryDeployJob,
  deployJobInspection,
  deployJobKey,
  refreshDeployJobs,
  useAcknowledgeDeployJob,
  useCachedDeployerStatus,
} from "./deployJobActions";
import { DeploymentProcessDeck } from "./DeploymentProcessDeck";
import { installsWithoutWeights } from "./inferenceWeights";
import { pinnedGitSource } from "./useUvSource";
import {
  formatRecoveryBlockerLabel,
  formatRecoveryDependencyLabel,
  type ExternalPluginSourceTier,
} from "./pluginMarketTypes";

export interface InferenceContainerDeployPrefill {
  catalogId?: string;
  matchPluginIds?: readonly string[];
  name?: string;
  displayName?: string;
  image?: string;
  sourceTier?: ExternalPluginSourceTier;
  deployment?: string;
  retryJob?: Pick<PluginDeployJobOut, "action" | "deployment" | "request_summary">;
}

export interface TrainerContainerOnboardPrefill {
  catalogId?: string;
  displayName?: string;
  image?: string;
  sourceTier?: ExternalPluginSourceTier;
  deployment?: string;
  autoEnable?: boolean;
  isRetry?: boolean;
}

export interface PluginImageBuildPrefill {
  catalogId?: string;
  displayName?: string;
  deployment?: string;
  sourceMode?: "official_catalog" | "local_source" | "git_url";
  sourcePath?: string;
  gitUrl?: string;
  gitRef?: string;
  subdir?: string;
  dockerfile?: string;
  targetRegistry?: string;
  imageRepo?: string;
  imageTag?: string;
  device?: "cuda" | "cpu";
  baseImage?: string;
  push?: boolean;
  injectSdk?: boolean;
}

export type PluginContainerDeployTarget =
  | ({ kind: "inference" } & InferenceContainerDeployPrefill)
  | ({ kind: "trainer" } & TrainerContainerOnboardPrefill)
  | ({ kind: "build_image" } & PluginImageBuildPrefill);

export type PluginDeployModalState =
  | { kind: "closed" }
  | { kind: "inference"; prefill: InferenceContainerDeployPrefill }
  | { kind: "trainer"; prefill: TrainerContainerOnboardPrefill }
  | { kind: "build_image"; prefill: PluginImageBuildPrefill }
  | { kind: "job"; jobId: string; title?: string };

const PHASE_LABELS: Record<string, string> = {
  queued: "排队中",
  validating: "参数校验",
  pulling: "拉取镜像",
  preparing: "准备与登记",
  building: "构建容器镜像",
  pushing: "推送镜像并锁定摘要",
  describing: "断网提取能力",
  qualifying: "隔离冒烟核验",
  activating: "启动与健康检查",
  stopping: "排空停止中",
  retiring: "退役清理中",
  recovering: "异常恢复中",
  complete: "已完成",
};

function formatLocalClock(iso: string): string {
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return iso.slice(11, 19) || "--:--:--";
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

export function DeployJobProgressPanel({
  open,
  jobId,
  onClose,
  onJobCompleted,
  onOpenInstallationDetail,
  onRetryJob,
  onDeployBuiltImage,
  onDeleteJob,
}: {
  open: boolean;
  jobId: string;
  onClose: () => void;
  onJobCompleted: (job: PluginDeployJobOut) => void;
  onOpenInstallationDetail?: (installationId: string) => void;
  onRetryJob?: (job: PluginDeployJobOut) => void;
  onDeployBuiltImage?: (imageRef: string, job: PluginDeployJobOut) => void;
  onDeleteJob?: (job: PluginDeployJobOut) => void;
}): ReactNode {
  const queryClient = useQueryClient();
  const deployerStatus = useCachedDeployerStatus();
  const acknowledge = useAcknowledgeDeployJob();
  const navigate = useOptionalNavigate();
  const [completedNotifiedId, setCompletedNotifiedId] = useState<string | null>(null);
  const [terminalSyncedKey, setTerminalSyncedKey] = useState<string | null>(null);
  const [logFilter, setLogFilter] = useState<"all" | "events">("all");
  const [autoScroll, setAutoScroll] = useState(true);
  const logViewportRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    setCompletedNotifiedId(null);
    setTerminalSyncedKey(null);
  }, [jobId, open]);

  const activeJobQ = useQuery({
    queryKey: deployJobKey(jobId),
    queryFn: () => adminPluginDeploymentsApi.readJob(jobId),
    enabled: open && Boolean(jobId),
    refetchInterval: (query) => {
      const status = query.state.data?.status;
      if (!status || status === "queued" || status === "running") return 1000;
      return false;
    },
  });

  const activeJob = activeJobQ.data ?? null;

  useEffect(() => {
    if (!open || !activeJob) return;
    if (activeJob.status === "succeeded" && completedNotifiedId !== activeJob.id) {
      setCompletedNotifiedId(activeJob.id);
      onJobCompleted(activeJob);
    }
    if (
      activeJob.status === "succeeded" ||
      activeJob.status === "failed" ||
      activeJob.status === "interrupted"
    ) {
      const key = `${activeJob.id}:${activeJob.status}`;
      if (terminalSyncedKey !== key) {
        setTerminalSyncedKey(key);
        void refreshDeployJobs(queryClient, { cancelRefetch: activeJob.status !== "succeeded" });
      }
    }
  }, [open, activeJob, completedNotifiedId, terminalSyncedKey, onJobCompleted, queryClient]);

  const logRows = useMemo(() => {
    if (!activeJob) return [];
    if (logFilter === "events" || !activeJob.logs || activeJob.logs.length === 0) {
      return activeJob.events.map((ev, index) => ({
        key: `ev-${ev.at}-${index}`,
        at: ev.at,
        phase: ev.phase ?? activeJob.phase,
        stream: (ev.kind === "error" ? "stderr" : ev.kind === "success" ? "success" : "system") as
          | "stdout"
          | "stderr"
          | "system"
          | "success",
        text: ev.message,
      }));
    }
    return activeJob.logs.map((entry) => ({
      key: `log-${entry.seq}`,
      at: entry.at,
      phase: entry.phase,
      stream: entry.stream as "stdout" | "stderr" | "system" | "success",
      text: entry.line,
    }));
  }, [activeJob, logFilter]);

  useEffect(() => {
    if (!autoScroll || !logViewportRef.current) return;
    logViewportRef.current.scrollTop = logViewportRef.current.scrollHeight;
  }, [logRows.length, autoScroll]);

  const fullLogText = useMemo(
    () =>
      logRows
        .map((row) => `[${formatLocalClock(row.at)}] [${row.phase}] [${row.stream}] ${row.text}`)
        .join("\n"),
    [logRows],
  );

  const resultInstallationId =
    activeJob?.result && typeof activeJob.result.installation_id === "string"
      ? activeJob.result.installation_id
      : null;
  const resultPluginId =
    activeJob?.result && typeof activeJob.result.plugin_id === "string"
      ? activeJob.result.plugin_id
      : null;
  const resultVersion =
    activeJob?.result && typeof activeJob.result.version === "string"
      ? activeJob.result.version
      : null;
  const resultEndpointUrl =
    activeJob?.result && typeof activeJob.result.endpoint_url === "string"
      ? activeJob.result.endpoint_url
      : null;
  const resultModels =
    activeJob?.result && Array.isArray(activeJob.result.models)
      ? activeJob.result.models.filter((item): item is string => typeof item === "string")
      : [];
  const resultBuiltImage =
    activeJob?.action === "build_plugin_image" &&
    activeJob?.status === "succeeded" &&
    activeJob.result &&
    typeof activeJob.result.image === "string"
      ? activeJob.result.image
      : null;
  const result = activeJob?.result;
  const git = pinnedGitSource(result?.git_source);
  const local = result?.local_source;
  const sourcePath =
    local && typeof local === "object" && "path" in local && typeof local.path === "string"
      ? local.path
      : null;
  const sourceJob =
    activeJob?.action === "deploy_inference_uv" ||
    activeJob?.action === "inspect_inference_source" ||
    activeJob?.request_summary?.runtime_mode === "uv_venv" ||
    Boolean(
      activeJob?.request_summary?.candidate_git_source ||
      activeJob?.request_summary?.candidate_local_source,
    );
  const resultNeedsAssets = Boolean(activeJob?.result?.needs_asset_approval);
  const resultNeedsWeights = activeJob && installsWithoutWeights(activeJob);
  const isRunning = !activeJob || activeJob.status === "queued" || activeJob.status === "running";
  const inspection = activeJob ? deployJobInspection(activeJob, deployerStatus) : null;
  const installationUrl = inspection?.installationUrl;

  return (
    <div className="flex flex-col gap-3">
      {activeJobQ.isError && (
        <div
          role="alert"
          className="flex items-center justify-between gap-2 text-xs text-status-danger"
        >
          任务状态未刷新，请重试。
          <Button
            type="button"
            size="xs"
            variant="default"
            onClick={() => void activeJobQ.refetch()}
          >
            刷新任务
          </Button>
        </div>
      )}
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
        <div className="flex flex-wrap items-center gap-2">
          {activeJob?.deployment && (
            <a
              href={`/plugins/deployers?node=${encodeURIComponent(activeJob.deployment)}`}
              onClick={(e) => {
                if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
                e.preventDefault();
                navigate(`/plugins/deployers?node=${encodeURIComponent(activeJob.deployment)}`);
              }}
              className="inline-flex items-center gap-1 rounded-md border border-border bg-secondary px-2 py-1 font-mono leading-none text-foreground hover:underline"
            >
              <Icon name="server" size={12} className="text-muted-foreground" />
              {activeJob.deployment}
              {activeJob.endpoint_host ? ` · ${activeJob.endpoint_host}` : ""}
            </a>
          )}
          <span className="text-sm font-medium text-foreground">
            {sourceJob && activeJob?.phase === "pulling"
              ? "获取源码快照"
              : sourceJob && activeJob?.phase === "building"
                ? "构建独立 uv 环境"
                : (PHASE_LABELS[activeJob?.phase ?? "queued"] ?? activeJob?.phase ?? "排队中")}
          </span>
          <Badge
            variant={
              activeJob?.requires_inspection
                ? "warning"
                : activeJob?.status === "succeeded"
                  ? "success"
                  : activeJob?.status === "failed" || activeJob?.status === "interrupted"
                    ? "danger"
                    : "accent"
            }
          >
            {activeJob?.requires_inspection ? "待核实" : (activeJob?.status ?? "queued")}
          </Badge>
        </div>
        <div className="flex items-center gap-1">
          <span className="font-mono text-xs text-muted-foreground">{jobId.slice(0, 13)}…</span>
          <CopyValueButton value={jobId} label="复制任务 ID" />
        </div>
      </div>

      {inspection && (
        <div
          role="alert"
          className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-status-danger-soft px-(--sc-pad-box-x) py-(--sc-pad-box-y) text-xs text-status-danger"
        >
          <span>
            <strong>{inspection.label}：</strong>
            {inspection.description}
          </span>
          <div className="flex items-center gap-1.5">
            {inspection.actionType === "acknowledge" && inspection.canAcknowledge && (
              <Button
                type="button"
                size="xs"
                variant="primary"
                disabled={acknowledge.isPending || activeJobQ.isError}
                onClick={() => acknowledge.mutate(jobId)}
              >
                {acknowledge.isPending ? "提交中…" : "已核实，解除锁定"}
              </Button>
            )}
            {installationUrl && (
              <a
                href={installationUrl}
                onClick={(e) => {
                  if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
                  e.preventDefault();
                  onClose();
                  navigate(installationUrl);
                }}
                className="font-medium text-primary hover:underline"
              >
                前往实例治理
              </a>
            )}
          </div>
        </div>
      )}

      <DeploymentProcessDeck job={activeJob} />

      {activeJob?.action === "recover_inference_container" && (
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 border-y border-border py-2 text-xs">
          <span className="font-sans tabular-nums text-foreground">
            尝试次数：{activeJob.attempt_count ?? 0} / {activeJob.max_attempts ?? 5}
          </span>
          {activeJob.next_attempt_at && (
            <span className="font-sans tabular-nums text-muted-foreground">
              下次重试：{formatLocalClock(activeJob.next_attempt_at)}
            </span>
          )}
          {activeJob.waiting_for && activeJob.waiting_for.length > 0 && (
            <span className="text-muted-foreground">
              等待依赖：{activeJob.waiting_for.map(formatRecoveryDependencyLabel).join("、")}
            </span>
          )}
          {activeJob.blocker_code && (
            <span className="text-status-danger">
              阻塞原因：{formatRecoveryBlockerLabel(activeJob.blocker_code)}
            </span>
          )}
        </div>
      )}

      {activeJob?.error && (
        <div
          role="alert"
          className="rounded-lg bg-status-danger-soft px-(--sc-pad-box-x) py-(--sc-pad-box-y) text-xs text-status-danger"
        >
          {activeJob.error}
        </div>
      )}

      <div className="flex flex-col overflow-hidden rounded-xl border border-border bg-secondary">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-(--sc-pad-box-x) py-1.5 text-xs">
          <div className="inline-flex items-center gap-1.5 font-medium text-foreground">
            <Icon name="terminal" size={13} className="text-muted-foreground" />
            <span>实时部署日志</span>
            <span className="font-sans tabular-nums text-muted-foreground">
              ({logRows.length} 行)
            </span>
            {isRunning && <Spinner className="size-3" />}
          </div>
          <div className="flex items-center gap-1.5">
            <Button
              type="button"
              size="xs"
              variant={logFilter === "all" ? "default" : "ghost"}
              aria-pressed={logFilter === "all"}
              className="toggle-on:bg-selected toggle-on:text-foreground"
              onClick={() => setLogFilter("all")}
            >
              全部输出
            </Button>
            <Button
              type="button"
              size="xs"
              variant={logFilter === "events" ? "default" : "ghost"}
              aria-pressed={logFilter === "events"}
              className="toggle-on:bg-selected toggle-on:text-foreground"
              onClick={() => setLogFilter("events")}
            >
              阶段摘要
            </Button>
            <Button
              type="button"
              size="xs"
              variant={autoScroll ? "default" : "ghost"}
              aria-pressed={autoScroll}
              className="toggle-on:bg-selected toggle-on:text-foreground"
              onClick={() => setAutoScroll((prev) => !prev)}
            >
              {autoScroll ? "自动滚底：开" : "自动滚底：关"}
            </Button>
            {fullLogText && <CopyValueButton value={fullLogText} label="复制全部日志" />}
          </div>
        </div>

        <div
          ref={logViewportRef}
          className="max-h-60 overflow-y-auto overscroll-contain px-(--sc-pad-box-x) py-(--sc-pad-box-y)"
        >
          {logRows.length > 0 ? (
            <ul
              aria-label="部署实时日志列表"
              className="m-0 flex list-none flex-col gap-1 p-0 text-xs"
            >
              {logRows.map((row) => (
                <li key={row.key} className="flex items-start gap-2 leading-5">
                  <span className="shrink-0 font-mono tabular-nums text-muted-foreground">
                    {formatLocalClock(row.at)}
                  </span>
                  <span className="shrink-0 rounded bg-background px-1.5 py-0.5 font-mono leading-none text-muted-foreground">
                    {row.phase}
                  </span>
                  <span
                    className={cn(
                      "min-w-0 flex-1 break-words",
                      row.stream === "stderr"
                        ? "text-status-danger"
                        : row.stream === "success"
                          ? "text-status-positive"
                          : row.stream === "system"
                            ? "text-foreground"
                            : "font-sans text-muted-foreground",
                    )}
                  >
                    {row.text}
                  </span>
                </li>
              ))}
            </ul>
          ) : (
            <div className="text-xs text-muted-foreground">等待部署节点上报实时执行日志…</div>
          )}
        </div>
      </div>

      {activeJob?.status === "succeeded" &&
        (activeJob.action === "deploy_inference_container" ||
          activeJob.action === "deploy_inference_uv" ||
          activeJob.action === "deploy_inference_ssh") &&
        resultInstallationId && (
          <div className="flex flex-col gap-1.5 border-t border-border pt-3 text-xs">
            <div className="flex flex-wrap items-center gap-2">
              <Badge variant="success" dot>
                安装完成
              </Badge>
              {resultPluginId && (
                <span className="font-mono font-medium text-foreground">
                  {resultPluginId}
                  {resultVersion ? ` ${resultVersion}` : ""}
                </span>
              )}
              {resultEndpointUrl && (
                <span className="font-mono text-muted-foreground">{resultEndpointUrl}</span>
              )}
            </div>
            {sourceJob && result && (
              <div className="flex flex-col gap-1 break-all font-mono text-muted-foreground">
                {git && (
                  <span>
                    源码：{git.repo} · {git.ref} · {git.subdir} · {git.commit_sha}
                  </span>
                )}
                {sourcePath && <span>节点路径：{sourcePath}</span>}
                {typeof result.source_tree_sha256 === "string" && (
                  <span>源码 SHA-256：{result.source_tree_sha256}</span>
                )}
                {typeof result.lockfile_sha256 === "string" && (
                  <span>uv.lock SHA-256：{result.lockfile_sha256}</span>
                )}
                {local !== null &&
                  typeof local === "object" &&
                  "offline_bundle_sha256" in local &&
                  typeof local.offline_bundle_sha256 === "string" && (
                    <span>离线包 SHA-256：{local.offline_bundle_sha256}</span>
                  )}
                {typeof result.python_version === "string" && (
                  <span>Python {result.python_version}</span>
                )}
                {typeof result.device === "string" && (
                  <span>运行设备：{result.device.toUpperCase()}</span>
                )}
                {Array.isArray(result.selected_extras) && result.selected_extras.length > 0 && (
                  <span>可选依赖：{result.selected_extras.join("、")}</span>
                )}
              </div>
            )}
            {resultModels.length > 0 && (
              <div className="text-muted-foreground">
                {resultNeedsWeights ? "支持的模型：" : "可用模型："}
                <span className="font-mono text-foreground">{resultModels.join(", ")}</span>
              </div>
            )}
          </div>
        )}

      {resultBuiltImage && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-status-positive-soft px-(--sc-pad-box-x) py-(--sc-pad-box-y) text-xs">
          <div className="min-w-0 flex-1">
            <div className="font-medium text-status-positive">
              镜像已构建并锁定不可变摘要，可直接部署至任意在线节点
            </div>
            <div className="mt-0.5 truncate font-mono text-foreground">{resultBuiltImage}</div>
          </div>
          <CopyValueButton value={resultBuiltImage} label="复制已构建镜像摘要" />
        </div>
      )}

      <div className="flex flex-wrap items-center justify-end gap-2 border-t border-border pt-3">
        {activeJob && canDeleteDeployJob(activeJob) && onDeleteJob && (
          <Button
            type="button"
            size="sm"
            variant="ghost"
            className="mr-auto"
            disabled={activeJobQ.isError}
            onClick={() => onDeleteJob(activeJob)}
          >
            <Icon name="trash" size={13} />
            删除此记录
          </Button>
        )}
        {activeJob && onRetryJob && canRetryDeployJob(activeJob, deployerStatus) && (
          <Button
            type="button"
            size="sm"
            variant="primary"
            disabled={activeJobQ.isError}
            onClick={() => onRetryJob(activeJob)}
          >
            <Icon name="rotate-ccw" size={13} />
            修改参数并重试
          </Button>
        )}
        {resultBuiltImage && activeJob && onDeployBuiltImage && (
          <Button
            type="button"
            size="sm"
            variant="primary"
            onClick={() => onDeployBuiltImage(resultBuiltImage, activeJob)}
          >
            <Icon name="rocket" size={13} />
            立即使用此镜像部署
          </Button>
        )}
        {activeJob?.status === "succeeded" &&
          resultInstallationId &&
          (resultNeedsWeights ||
            activeJob.result?.trial_ready !== false ||
            (resultNeedsAssets && !activeJob.result?.failed_direction)) &&
          (activeJob.action === "deploy_inference_container" ||
            activeJob.action === "deploy_inference_uv" ||
            activeJob.action === "deploy_inference_ssh") &&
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
              {resultNeedsWeights
                ? "前往实例详情选择模型权重"
                : resultNeedsAssets
                  ? "前往审批权重资产"
                  : "查看实例并试跑"}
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
  onClose: () => void;
  onJobCompleted: (job: PluginDeployJobOut) => void;
  onOpenInstallationDetail?: (installationId: string) => void;
  onRetryJob?: (job: PluginDeployJobOut) => void;
  onDeployBuiltImage?: (imageRef: string, job: PluginDeployJobOut) => void;
  onDeleteJob?: (job: PluginDeployJobOut) => void;
}

export function PluginDeployJobProgressModal({
  open,
  jobId,
  title,
  onClose,
  onJobCompleted,
  onOpenInstallationDetail,
  onRetryJob,
  onDeployBuiltImage,
  onDeleteJob,
}: PluginDeployJobProgressModalProps): ReactNode {
  return (
    <Modal open={open} onClose={onClose} title={title ?? "插件部署任务进度与日志"} width={740}>
      <div className="flex flex-col gap-4">
        {jobId && (
          <DeployJobProgressPanel
            open={open}
            jobId={jobId}
            onClose={onClose}
            onJobCompleted={onJobCompleted}
            onOpenInstallationDetail={onOpenInstallationDetail}
            onRetryJob={onRetryJob}
            onDeployBuiltImage={onDeployBuiltImage}
            onDeleteJob={onDeleteJob}
          />
        )}
      </div>
    </Modal>
  );
}

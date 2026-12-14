import { ChevronDown, ChevronRight, Server, Terminal } from "lucide-react";
import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";

import {
  adminPluginDeploymentsApi,
  PLUGIN_DEPLOYER_STATUS_QUERY_KEY,
  resolveDeployerNodes,
  type PluginDeployerNodeOut,
  type PluginDeployerStatusOut,
  type PluginDeployJobOut,
} from "@/api/adminPluginDeployments";
import { Input } from "@/components/shadcn/ui/input";
import { Select } from "@/components/shadcn/ui/select";
import { Spinner } from "@/components/shadcn/ui/spinner";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { CopyValueButton } from "@/components/ui/CopyValueButton";
import { Icon } from "@/components/ui/Icon";
import { Modal } from "@/components/ui/Modal";
import { useToastStore } from "@/components/ui/Toast";
import { cn } from "@/lib/utils";

import { DeploymentProcessDeck } from "./DeploymentProcessDeck";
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

function formatLocalClock(iso: string): string {
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return iso.slice(11, 19) || "--:--:--";
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function defaultApiOriginHint(): string {
  if (typeof window !== "undefined" && window.location?.hostname) {
    const host = window.location.hostname;
    const proto = window.location.protocol === "https:" ? "https:" : "http:";
    if (host === "localhost" || host === "127.0.0.1") {
      return `${proto}//<平台宿主机局域网IP>:8000`;
    }
    return `${proto}//${host}:8000`;
  }
  return "http://<平台宿主机局域网IP>:8000";
}

function buildRemoteBootstrapCommand(params: {
  deploymentName: string;
  endpointHost: string;
  apiUrl: string;
  ports: string;
  imageHosts: string;
  withGpu: boolean;
}): string {
  const safeName = params.deploymentName.trim() || "gpu-node-17";
  const safeHost = params.endpointHost.trim() || "172.26.1.17";
  const safeApi = params.apiUrl.trim() || defaultApiOriginHint();
  const safePorts = params.ports.trim() || "8005,18100-18120";
  const safeHosts = params.imageHosts.trim() || "ghcr.io";
  const gpuFlag = params.withGpu ? ` --gpu-node-name ${safeName}` : "";
  return (
    `python3 scripts/ops/plugin-deployer-runner.py --transport http` +
    ` --deployment-name ${safeName}` +
    ` --api-url ${safeApi}` +
    ` --token-file ~/.yoao/deployer.token` +
    ` --endpoint-host ${safeHost}` +
    ` --docker-network yoao-plugins` +
    ` --allowed-image-hosts ${safeHosts}` +
    ` --allowed-ports ${safePorts}` +
    gpuFlag
  );
}

function RemoteNodeBootstrapPanel({ defaultOpen = false }: { defaultOpen?: boolean }): ReactNode {
  const idPrefix = useId();
  const [expanded, setExpanded] = useState(defaultOpen);
  const [nodeName, setNodeName] = useState("gpu-node-17");
  const [endpointHost, setEndpointHost] = useState("172.26.1.17");
  const [portsSpec, setPortsSpec] = useState("8005,18100-18120");
  const [imageHosts, setImageHosts] = useState("ghcr.io");
  const [apiUrl, setApiUrl] = useState(() => defaultApiOriginHint());

  const bootstrapCmd = useMemo(
    () =>
      buildRemoteBootstrapCommand({
        deploymentName: nodeName,
        endpointHost,
        apiUrl,
        ports: portsSpec,
        imageHosts,
        withGpu: false,
      }),
    [nodeName, endpointHost, apiUrl, portsSpec, imageHosts],
  );

  const nameId = `${idPrefix}-node-name`;
  const hostId = `${idPrefix}-endpoint-host`;
  const portsId = `${idPrefix}-ports`;
  const apiId = `${idPrefix}-api-url`;
  const hostsId = `${idPrefix}-image-hosts`;

  return (
    <div className="rounded-lg border border-border bg-secondary px-(--sc-pad-box-x) py-(--sc-pad-box-y) text-xs">
      <button
        type="button"
        onClick={() => setExpanded((prev) => !prev)}
        className="flex w-full items-center justify-between gap-2 text-left font-medium text-foreground"
        aria-expanded={expanded}
      >
        <span className="inline-flex items-center gap-1.5">
          {expanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
          <span>接入远程部署节点（如 172.26.1.17）</span>
        </span>
        <span className="font-normal text-muted-foreground">HTTP 远程模式</span>
      </button>

      {expanded && (
        <div className="mt-3 flex flex-col gap-2.5 border-t border-border pt-2.5">
          <p className="m-0 text-xs text-muted-foreground">
            在目标机器上运行独立 Runner（使用 <span className="font-mono">--transport http</span>{" "}
            通过平台 API
            上报心跳并拉取任务，无需共享目录）。启动后刷新状态即可在「目标部署节点」中选择该主机。
          </p>

          <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
            <div className="flex flex-col gap-1">
              <label htmlFor={nameId} className="text-xs text-muted-foreground">
                节点标识
              </label>
              <Input
                id={nameId}
                value={nodeName}
                onChange={(e) => setNodeName(e.target.value)}
                className="font-mono"
                placeholder="gpu-node-17"
              />
            </div>
            <div className="flex flex-col gap-1">
              <label htmlFor={hostId} className="text-xs text-muted-foreground">
                目标机 IP / 域名
              </label>
              <Input
                id={hostId}
                value={endpointHost}
                onChange={(e) => setEndpointHost(e.target.value)}
                className="font-mono"
                placeholder="172.26.1.17"
              />
            </div>
            <div className="flex flex-col gap-1">
              <label htmlFor={portsId} className="text-xs text-muted-foreground">
                允许端口池
              </label>
              <Input
                id={portsId}
                value={portsSpec}
                onChange={(e) => setPortsSpec(e.target.value)}
                className="font-mono"
                placeholder="8005,18100-18120"
              />
            </div>
          </div>

          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
            <div className="flex flex-col gap-1">
              <label htmlFor={apiId} className="text-xs text-muted-foreground">
                平台 API 地址（远程机可达）
              </label>
              <Input
                id={apiId}
                value={apiUrl}
                onChange={(e) => setApiUrl(e.target.value)}
                className="font-mono"
              />
            </div>
            <div className="flex flex-col gap-1">
              <label htmlFor={hostsId} className="text-xs text-muted-foreground">
                允许镜像仓库主机
              </label>
              <Input
                id={hostsId}
                value={imageHosts}
                onChange={(e) => setImageHosts(e.target.value)}
                className="font-mono"
                placeholder="ghcr.io,172.26.1.23:5050"
              />
            </div>
          </div>

          <div className="flex items-start justify-between gap-2 rounded-md border border-border bg-background px-2.5 py-2">
            <code className="min-w-0 flex-1 break-words font-mono text-xs text-foreground">
              {bootstrapCmd}
            </code>
            <CopyValueButton value={bootstrapCmd} label="复制远程部署节点启动命令" />
          </div>

          <p className="m-0 text-xs text-muted-foreground">
            跨主机推理时，请同时确认平台 <span className="font-mono">ML_BACKEND_STORAGE_HOST</span>{" "}
            配置为远程机可达的 MinIO 局域网地址（而非 <span className="font-mono">172.17.0.1</span>
            ）。如需在该远程机启用 GPU，可追加 <span className="font-mono">
              --gpu-node-name
            </span> 与 <span className="font-mono">--gpu-verify-keyring-file</span>。
          </p>
        </div>
      )}
    </div>
  );
}

export function formatDeployerNodeOptionLabel(node: PluginDeployerNodeOut): string {
  const hostSuffix = node.endpoint_host ? ` (${node.endpoint_host})` : "";
  const stateLabel = !node.online
    ? "离线"
    : node.requires_inspection
      ? "待核查"
      : node.active_job_id
        ? "执行中"
        : "在线";
  const modeLabel = node.transport === "http" ? "远程" : "本机";
  return `${node.deployment}${hostSuffix} · ${modeLabel} · ${stateLabel} · GPU ${node.available_gpus.length}`;
}

export function DeployerStatusBanner({
  deployerStatus,
  statusLoading,
  showOfflineGuide,
  selectedDeployment,
  onSelectDeployment,
  showRemoteGuide = false,
  onRefreshStatus,
}: {
  deployerStatus: PluginDeployerStatusOut | null;
  statusLoading: boolean;
  showOfflineGuide: boolean;
  selectedDeployment?: string | null;
  onSelectDeployment?: (deployment: string) => void;
  showRemoteGuide?: boolean;
  onRefreshStatus: () => void;
}): ReactNode {
  const pushToast = useToastStore((s) => s.push);
  const [acknowledging, setAcknowledging] = useState(false);

  const nodes = useMemo(() => resolveDeployerNodes(deployerStatus), [deployerStatus]);
  const onlineNodes = useMemo(() => nodes.filter((n) => n.online), [nodes]);
  const activeNode = useMemo(() => {
    if (selectedDeployment) {
      const hit = nodes.find((n) => n.deployment === selectedDeployment);
      if (hit) return hit;
    }
    return nodes.find((n) => n.available) ?? nodes[0] ?? null;
  }, [nodes, selectedDeployment]);

  const interruptedJob = useMemo(() => {
    const jobs = deployerStatus?.jobs ?? [];
    if (activeNode) {
      const nodeInterrupted = jobs.find(
        (job) => job.deployment === activeNode.deployment && job.requires_inspection,
      );
      if (nodeInterrupted) return nodeInterrupted;
    }
    return jobs.find((job) => job.requires_inspection) ?? null;
  }, [deployerStatus, activeNode]);

  const handleAcknowledge = async (jobId: string) => {
    setAcknowledging(true);
    try {
      await adminPluginDeploymentsApi.acknowledgeJob(jobId);
      pushToast({ msg: "已解除该部署节点的队列锁定。", kind: "success" });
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
    <div className="flex flex-col gap-3">
      <p className="m-0 text-xs text-muted-foreground">
        API 不直接挂载 Docker Socket，全部容器操作由本机或远程宿主机上的{" "}
        <span className="font-mono">plugin-deployer</span> Runner 按白名单执行。
      </p>

      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border pb-3">
        <div className="flex flex-wrap items-center gap-2 text-xs">
          {statusLoading ? (
            <span className="inline-flex items-center gap-1.5 text-muted-foreground">
              <Spinner className="size-3.5" />
              正在检测部署节点状态…
            </span>
          ) : onlineNodes.length > 0 ? (
            <>
              <Badge variant={activeNode?.requires_inspection ? "danger" : "success"} dot>
                {onlineNodes.length > 1
                  ? `${onlineNodes.length} 台部署节点在线`
                  : activeNode?.requires_inspection
                    ? "节点队列锁定"
                    : "部署器在线"}
              </Badge>
              {activeNode && (
                <>
                  <span className="inline-flex items-center gap-1 font-mono text-foreground">
                    <Server size={12} className="text-muted-foreground" />
                    {activeNode.deployment}
                    {activeNode.endpoint_host ? ` (${activeNode.endpoint_host})` : ""}
                  </span>
                  <span className="text-muted-foreground">
                    网络：<span className="font-mono">{activeNode.docker_network}</span>
                  </span>
                  <span className="tabular-nums text-muted-foreground">
                    GPU {activeNode.available_gpus.length} 张 · 端口池{" "}
                    {activeNode.allowed_ports.length} 个
                  </span>
                </>
              )}
            </>
          ) : (
            <>
              <Badge variant={deployerStatus?.requires_inspection ? "danger" : "warning"} dot>
                {deployerStatus?.requires_inspection ? "队列待核查锁定" : "部署节点离线"}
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

      {onSelectDeployment && nodes.length > 0 && (
        <div className="flex flex-col gap-1">
          <span className="text-xs font-medium text-foreground">目标部署节点</span>
          <Select
            label="目标部署节点"
            className="w-full"
            placeholder="选择在线部署节点"
            value={activeNode?.deployment ?? null}
            onValueChange={(next) => onSelectDeployment(next)}
            items={nodes.map((node) => ({
              value: node.deployment,
              label: formatDeployerNodeOptionLabel(node),
            }))}
          />
        </div>
      )}

      {interruptedJob && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-status-danger-soft px-(--sc-pad-box-x) py-(--sc-pad-box-y) text-xs">
          <span className="text-status-danger">
            节点 <span className="font-mono">{interruptedJob.deployment}</span> 的任务{" "}
            <span className="font-mono">{interruptedJob.id.slice(0, 8)}</span>{" "}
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
      )}

      {(showRemoteGuide || (!deployerStatus?.available && showOfflineGuide && !interruptedJob)) && (
        <RemoteNodeBootstrapPanel defaultOpen={!deployerStatus?.available && showOfflineGuide} />
      )}
    </div>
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
  const queryClient = useQueryClient();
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
    queryKey: ["admin", "plugin-deployments", "job", jobId],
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
    if (!activeJob) return;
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
        void queryClient.invalidateQueries({ queryKey: PLUGIN_DEPLOYER_STATUS_QUERY_KEY });
      }
    }
  }, [activeJob, completedNotifiedId, terminalSyncedKey, onJobCompleted, queryClient]);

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
  const resultNeedsAssets = Boolean(activeJob?.result?.needs_asset_approval);
  const isRunning = !activeJob || activeJob.status === "queued" || activeJob.status === "running";

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
        <div className="flex flex-wrap items-center gap-2">
          {activeJob?.deployment && (
            <span className="inline-flex items-center gap-1 rounded-md border border-border bg-secondary px-2 py-1 font-mono leading-none text-foreground">
              <Server size={12} className="text-muted-foreground" />
              {activeJob.deployment}
              {activeJob.endpoint_host ? ` · ${activeJob.endpoint_host}` : ""}
            </span>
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
        <div className="flex items-center gap-1">
          <span className="font-mono text-xs text-muted-foreground">{jobId.slice(0, 13)}…</span>
          <CopyValueButton value={jobId} label="复制任务 ID" />
        </div>
      </div>

      <DeploymentProcessDeck job={activeJob} />

      {activeJob?.error && (
        <div
          role="alert"
          className="rounded-lg bg-status-danger-soft px-(--sc-pad-box-x) py-(--sc-pad-box-y) text-xs text-status-danger"
        >
          {activeJob.error}
        </div>
      )}

      <div className="flex flex-col overflow-hidden rounded-lg border border-border bg-secondary">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-(--sc-pad-box-x) py-1.5 text-xs">
          <div className="inline-flex items-center gap-1.5 font-medium text-foreground">
            <Terminal size={13} className="text-muted-foreground" />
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
              onClick={() => setLogFilter("all")}
            >
              全部输出
            </Button>
            <Button
              type="button"
              size="xs"
              variant={logFilter === "events" ? "default" : "ghost"}
              onClick={() => setLogFilter("events")}
            >
              阶段摘要
            </Button>
            <Button
              type="button"
              size="xs"
              variant={autoScroll ? "default" : "ghost"}
              onClick={() => setAutoScroll((prev) => !prev)}
            >
              {autoScroll ? "自动滚底：开" : "自动滚底：关"}
            </Button>
            {fullLogText && <CopyValueButton value={fullLogText} label="复制全部日志" />}
          </div>
        </div>

        <div
          ref={logViewportRef}
          className="max-h-60 overflow-y-auto px-(--sc-pad-box-x) py-(--sc-pad-box-y)"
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
    <Modal open={open} onClose={onClose} title={title ?? "容器部署任务进度与日志"} width={740}>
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

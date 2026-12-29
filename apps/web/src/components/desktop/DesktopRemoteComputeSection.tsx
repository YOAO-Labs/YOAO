import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import {
  getDesktopBridge,
  type DesktopManagedRemoteTask,
  type DesktopRemoteNodeSnapshot,
  type DesktopRemoteScope,
  type DesktopRemoteTaskSnapshot,
} from "@/api/desktopBridge";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { Progress } from "@/components/shadcn/ui/progress";
import { useAuthStore } from "@/stores/authStore";

interface DesktopRemoteComputeSectionProps {
  scope: DesktopRemoteScope;
  compact?: boolean;
}

function formatBytes(bytes: number): string {
  if (bytes <= 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GiB`;
}

function pairingBadge(state: DesktopRemoteNodeSnapshot["pairingState"]): {
  label: string;
  variant: "success" | "danger" | "warning" | "default";
} {
  switch (state) {
    case "paired":
      return { label: "已配对", variant: "success" };
    case "fingerprint_changed":
      return { label: "指纹变更 · 已停用", variant: "danger" };
    case "unpaired_pending_cleanup":
      return { label: "已解绑 · 待远端清理", variant: "warning" };
    default:
      return { label: "未配对", variant: "default" };
  }
}

function taskStatusBadge(status: DesktopRemoteTaskSnapshot["status"]): {
  label: string;
  variant: "success" | "warning" | "default";
} {
  switch (status) {
    case "running":
      return { label: "运行中", variant: "success" };
    case "suspended_continuing":
      return { label: "休眠后远端续跑", variant: "success" };
    case "suspended_paused":
      return { label: "休眠暂停 · 待恢复", variant: "warning" };
    case "completed":
      return { label: "已完成", variant: "default" };
    default:
      return { label: "已取消", variant: "default" };
  }
}

function recoveryActionLabel(action: string | null): string | null {
  if (!action) return null;
  switch (action) {
    case "attach_running":
      return "唤醒对账：已重新接管原运行尝试";
    case "resume_artifact_upload":
      return "唤醒对账：继续断点续传待回传产物";
    case "already_completed":
      return "唤醒对账：远端尝试已完成，无需重跑";
    case "reauth_required":
      return "唤醒对账：远端凭据已过期，请重新认证后恢复";
    case "guide_recovery":
      return "唤醒对账：需人工确认恢复检查点（不会自动重训）";
    case "ignored_stale_response":
      return "已忽略旧代次迟到响应";
    case "ignored_cancelled":
      return "任务已取消，跳过唤醒恢复";
    default:
      return action;
  }
}

function transportLabel(mode: DesktopRemoteTaskSnapshot["transportMode"]): string {
  switch (mode) {
    case "bidirectional_lan":
      return "双向局域网";
    case "outbound_ssh_only":
      return "仅出站 SSH";
    default:
      return "回程受阻";
  }
}

const inputModeLabel = {
  direct_url: "存储直连",
  ssh_data_channel: "SSH 数据通道",
  blocked: "数据回程受阻",
};

function taskKey(task: Pick<DesktopRemoteTaskSnapshot, "kind" | "nodeId" | "taskId">) {
  return `${task.kind}:${task.nodeId}:${task.taskId}`;
}

function ManagedTask({ task }: { task: DesktopManagedRemoteTask }) {
  return (
    <li className="flex flex-wrap items-center gap-2 py-2.5 text-xs">
      <span className="font-medium">{task.kind === "training" ? "训练尝试" : "批量推理"}</span>
      <span className="break-all font-mono">{task.taskId}</span>
      <span className="break-all text-muted-foreground">
        {task.kind === "training" ? "训练节点" : "推理服务"}：{task.nodeLabel}（{task.nodeId}）
      </span>
      <Badge variant={task.status === "heartbeat_missing" ? "warning" : "default"}>
        {task.status === "running"
          ? "运行中"
          : task.status === "slot_occupied"
            ? "已占用训练槽位"
            : "执行器心跳待核实"}
      </Badge>
      <span className="text-muted-foreground">当前通道：{inputModeLabel[task.inputMode]}</span>
    </li>
  );
}

export function DesktopRemoteComputeSection({
  scope,
  compact = false,
}: DesktopRemoteComputeSectionProps) {
  const bridge = getDesktopBridge();
  const session = useAuthStore((state) => state.session);
  const owner = session.status === "authenticated" && !session.loggingOut ? session : null;
  const canManage = owner?.user.role === "super_admin";
  const enabled = Boolean(bridge?.getRemoteComputeSnapshot && owner);
  const [trigger, setTrigger] = useState<"suspend" | "quit" | null>(null);
  const key = ["desktop-remote-compute", owner?.sessionId, owner?.user.role, scope];
  const snapshotQ = useQuery({
    queryKey: key,
    queryFn: () => bridge!.getRemoteComputeSnapshot!(scope),
    enabled,
    refetchInterval: 5000,
    gcTime: 0,
    retry: false,
  });

  const { refetch } = snapshotQ;
  useEffect(() => {
    if (!enabled) return;
    return bridge?.onFocusState?.((event) => {
      if (event.reason === "resume") void refetch();
    });
  }, [bridge, enabled, refetch]);

  const scopedTasks = (snapshotQ.data?.tasks ?? []).filter(
    (task) => (scope === "all" || task.kind === scope) && (canManage || !("inputMode" in task)),
  );
  const activeScopedTasks = scopedTasks.filter(
    (task) => task.status !== "completed" && task.status !== "cancelled",
  );
  const noticesQ = useQuery({
    queryKey: [...key, trigger, snapshotQ.dataUpdatedAt],
    queryFn: () =>
      bridge!.evaluateRemoteContinuity!(
        trigger!,
        activeScopedTasks.filter((task): task is DesktopManagedRemoteTask => "inputMode" in task),
      ),
    enabled: Boolean(
      enabled &&
      trigger &&
      bridge?.evaluateRemoteContinuity &&
      activeScopedTasks.length &&
      !snapshotQ.isError,
    ),
    gcTime: 0,
    retry: false,
  });

  if (!enabled) return null;
  const unavailable = snapshotQ.data?.unavailable ?? [];
  const warning = (snapshotQ.isError || unavailable.length > 0) && (
    <div
      role="status"
      className="mb-2 flex flex-wrap items-center gap-2 text-xs text-status-caution"
    >
      {snapshotQ.isError
        ? "无法读取桌面远端任务。"
        : `无法读取远端${unavailable.map((kind) => (kind === "training" ? "训练" : "推理")).join("和")}任务。`}
      <Button
        type="button"
        size="xs"
        variant="ghost"
        disabled={snapshotQ.isFetching}
        onClick={() => void refetch()}
      >
        重试
      </Button>
    </div>
  );
  if (snapshotQ.isError || !snapshotQ.data) return warning || null;

  const { nodes } = snapshotQ.data;
  const alertedNodes = nodes.filter(
    (node) => node.pairingState === "fingerprint_changed" || node.pendingRemoteCleanup,
  );
  const checks = bridge?.evaluateRemoteContinuity && activeScopedTasks.length > 0 && (
    <>
      <Button
        type="button"
        size={compact ? "xs" : "sm"}
        variant="ghost"
        disabled={noticesQ.isFetching}
        onClick={() => setTrigger("suspend")}
      >
        {compact ? "休眠影响" : "休眠影响说明"}
      </Button>
      <Button
        type="button"
        size={compact ? "xs" : "sm"}
        variant="ghost"
        disabled={noticesQ.isFetching}
        onClick={() => setTrigger("quit")}
      >
        {compact ? "退出影响" : "退出影响说明"}
      </Button>
    </>
  );
  const activeKeys = noticesQ.data && new Set(activeScopedTasks.map(taskKey));
  const notices = noticesQ.data?.filter(
    (notice) => notice.trigger === trigger && activeKeys?.has(taskKey(notice)),
  );
  const panel = trigger && activeScopedTasks.length > 0 && (
    <div className="w-full border-t border-border pt-2 text-xs">
      <div className="mb-1 flex items-center justify-between gap-2">
        <span className="font-medium">
          {trigger === "suspend" ? "系统休眠影响评估" : "退出应用影响评估"}
        </span>
        <Button type="button" size="xs" variant="ghost" onClick={() => setTrigger(null)}>
          收起
        </Button>
      </div>
      {noticesQ.isError || notices?.length === 0 ? (
        <p role="status">暂时无法评估离线影响，请刷新远端状态后重试。</p>
      ) : (
        <ul className="m-0 list-none space-y-1 p-0 text-muted-foreground">
          {notices?.map((notice) => (
            <li key={taskKey(notice)} className="flex flex-wrap items-center gap-2">
              <span className="break-all font-mono text-foreground">{notice.taskId}</span>
              <Badge variant={notice.canContinueOffline ? "success" : "warning"}>
                {notice.canContinueOffline ? "离线可继续运行" : "无法保证离线继续"}
              </Badge>
              <span>{notice.summary}</span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
  if (compact) {
    if (activeScopedTasks.length === 0 && alertedNodes.length === 0) return warning || null;
    return (
      <section
        aria-label="桌面远端 GPU 算力提示"
        className="mb-3 flex flex-wrap items-center justify-between gap-2 border-b border-border pb-3 text-xs text-foreground"
      >
        <div className="flex flex-wrap items-center gap-2">
          <span className="font-medium">
            {scope === "training" ? "远端训练算力" : "远端推理算力"}
          </span>
          {activeScopedTasks.length > 0 && (
            <Badge variant="default" dot>
              {activeScopedTasks.length} 项远端任务
            </Badge>
          )}
          {alertedNodes.length > 0 && (
            <Badge variant="warning" dot>
              {alertedNodes.length} 个远端节点需处理
            </Badge>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          {checks}
          {canManage && (
            <Link to="/remote-nodes" className="text-primary hover:underline">
              管理远端节点
            </Link>
          )}
        </div>
        {warning}
        {panel}
      </section>
    );
  }
  if (nodes.length === 0 && scopedTasks.length === 0) return warning || null;

  const nodeLabelById = new Map(nodes.map((node) => [node.nodeId, node.label]));

  return (
    <section
      aria-label="桌面远端 GPU 计算"
      className="mb-4 border-b border-border pb-4 text-sm text-foreground"
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="text-sm font-semibold">
              {scope === "all"
                ? "桌面端远端算力与任务连续性"
                : scope === "training"
                  ? "远端训练 GPU 节点"
                  : "远端推理 GPU 节点"}
            </h2>
            <span className="font-sans text-xs tabular-nums text-muted-foreground">
              {nodes.length > 0 && `${nodes.length} 个桌面快照节点 · `}
              {scopedTasks.length} 项
              {scope === "all" ? "训练与推理" : scope === "training" ? "训练" : "推理"}
              任务
            </span>
          </div>
          <p className="mt-1 text-xs text-muted-foreground">
            任务快照仅供查看，不能用来确认 SSH 配对或数据授权。
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          {checks}
          <Button
            type="button"
            size="sm"
            variant="ghost"
            disabled={snapshotQ.isFetching}
            onClick={() => void snapshotQ.refetch()}
          >
            刷新远端状态
          </Button>
        </div>
      </div>

      {warning}
      {nodes.length > 0 && (
        <ul className="mt-3 divide-y divide-border border-t border-border">
          {nodes.map((node) => {
            const pairing = pairingBadge(node.pairingState);
            return (
              <li key={node.nodeId} className="flex flex-col gap-1.5 py-2.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex min-w-0 flex-wrap items-center gap-2">
                    <span className="font-medium text-foreground">{node.label}</span>
                    <span className="font-mono text-xs text-muted-foreground">
                      {node.host}:{node.port}
                    </span>
                    <Badge variant={pairing.variant}>{pairing.label}</Badge>
                  </div>
                  <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                    <span>管理 SSH：{node.managementSshConnected ? "已连接" : "已断开"}</span>
                    <span>·</span>
                    <span>数据授权：{node.dataGrantActive ? "有效" : "已撤销"}</span>
                  </div>
                </div>
                {node.pairingState === "fingerprint_changed" && (
                  <p role="alert" className="text-xs text-status-danger">
                    目标主机 SSH 指纹已变化，已自动停用新任务派发；请核实主机身份后重新配对确认。
                  </p>
                )}
                {node.pendingRemoteCleanup && (
                  <p className="text-xs text-muted-foreground">
                    已立即撤销本地数据授权；远端存在待清理状态，待节点重连后完成清理。
                  </p>
                )}
              </li>
            );
          })}
        </ul>
      )}

      {scopedTasks.length > 0 && (
        <ul className="mt-3 divide-y divide-border border-t border-border">
          {scopedTasks.map((task) => {
            if ("inputMode" in task) {
              return <ManagedTask key={taskKey(task)} task={task} />;
            }
            const status = taskStatusBadge(task.status);
            const pct =
              task.totalBytes > 0
                ? Math.min(100, Math.round((task.transferredBytes / task.totalBytes) * 100))
                : 0;
            const recoveryText = recoveryActionLabel(task.lastRecoveryAction);
            const targetName = nodeLabelById.get(task.nodeId) ?? task.nodeId;
            return (
              <li key={task.taskId} className="flex flex-col gap-1.5 py-2.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex min-w-0 flex-wrap items-center gap-2">
                    <span className="font-mono text-xs font-medium text-foreground">
                      {task.taskId}
                    </span>
                    <span className="text-xs text-muted-foreground">目标机：{targetName}</span>
                    <span className="text-xs text-muted-foreground">
                      {transportLabel(task.transportMode)}
                    </span>
                    <Badge variant={status.variant}>{status.label}</Badge>
                    {task.datasetCacheHit && <Badge variant="outline">数据集命中缓存</Badge>}
                  </div>
                  <span className="font-sans text-xs tabular-nums text-muted-foreground">
                    传输 {formatBytes(task.transferredBytes)} / {formatBytes(task.totalBytes)}（
                    {pct}%）
                  </span>
                </div>
                <Progress
                  value={pct}
                  max={100}
                  aria-label={`${task.taskId} 传输进度`}
                  className="h-1.5"
                />
                <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
                  {task.hasRemoteCheckpoint && <span>已保留远端检查点</span>}
                  {task.hasPendingArtifacts && <span>存在待回传产物</span>}
                  {recoveryText && <span className="text-foreground">{recoveryText}</span>}
                  {task.detail && <span>{task.detail}</span>}
                </div>
              </li>
            );
          })}
        </ul>
      )}

      {panel}
    </section>
  );
}

import { useCallback, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import {
  getDesktopBridge,
  type DesktopRemoteContinuityNotice,
  type DesktopRemoteNodeSnapshot,
  type DesktopRemoteTaskSnapshot,
} from "@/api/desktopBridge";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { Progress } from "@/components/shadcn/ui/progress";

interface DesktopRemoteComputeSectionProps {
  scope: "inference" | "training";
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

export function DesktopRemoteComputeSection({ scope }: DesktopRemoteComputeSectionProps) {
  const bridge = getDesktopBridge();
  const hasRemoteBridge = Boolean(bridge?.getRemoteComputeSnapshot);
  const [continuityTrigger, setContinuityTrigger] = useState<"suspend" | "quit" | null>(null);
  const [continuityNotices, setContinuityNotices] = useState<DesktopRemoteContinuityNotice[]>([]);
  const [checkingContinuity, setCheckingContinuity] = useState(false);

  const snapshotQ = useQuery({
    queryKey: ["desktop-remote-compute", scope],
    queryFn: () => bridge!.getRemoteComputeSnapshot!(),
    enabled: hasRemoteBridge,
    refetchInterval: 5000,
    retry: false,
  });

  const handleCheckContinuity = useCallback(
    async (trigger: "suspend" | "quit") => {
      if (!bridge?.evaluateRemoteContinuity) return;
      setCheckingContinuity(true);
      setContinuityTrigger(trigger);
      try {
        const notices = await bridge.evaluateRemoteContinuity(trigger);
        setContinuityNotices(notices);
      } finally {
        setCheckingContinuity(false);
      }
    },
    [bridge],
  );

  if (!hasRemoteBridge || !snapshotQ.data) return null;

  const { nodes, tasks } = snapshotQ.data;
  const scopedTasks = tasks.filter((task) => task.kind === scope);
  if (nodes.length === 0 && scopedTasks.length === 0) return null;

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
              {scope === "training" ? "远端训练 GPU 节点" : "远端推理 GPU 节点"}
            </h2>
            <span className="font-sans text-xs tabular-nums text-muted-foreground">
              {nodes.length} 个节点 · {scopedTasks.length} 项
              {scope === "training" ? "训练" : "推理"}
              任务
            </span>
          </div>
          <p className="mt-1 text-xs text-muted-foreground">
            仅向目标机发送本次任务所需数据；远端断开不阻塞本机标注，且不向远端开放本机管理接口。
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          {bridge?.evaluateRemoteContinuity && scopedTasks.length > 0 && (
            <>
              <Button
                type="button"
                size="sm"
                variant="ghost"
                disabled={checkingContinuity}
                onClick={() => void handleCheckContinuity("suspend")}
              >
                休眠影响说明
              </Button>
              <Button
                type="button"
                size="sm"
                variant="ghost"
                disabled={checkingContinuity}
                onClick={() => void handleCheckContinuity("quit")}
              >
                退出影响说明
              </Button>
            </>
          )}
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

      {continuityTrigger && continuityNotices.length > 0 && (
        <div className="mt-3 border-t border-border pt-2.5">
          <div className="mb-1.5 flex items-center justify-between gap-2">
            <span className="text-xs font-medium text-foreground">
              {continuityTrigger === "suspend" ? "系统休眠影响评估" : "退出应用影响评估"}
            </span>
            <Button
              type="button"
              size="xs"
              variant="ghost"
              onClick={() => {
                setContinuityTrigger(null);
                setContinuityNotices([]);
              }}
            >
              收起
            </Button>
          </div>
          <ul className="space-y-1 text-xs text-muted-foreground">
            {continuityNotices.map((notice) => (
              <li key={notice.taskId} className="flex flex-wrap items-center gap-2">
                <span className="font-mono text-foreground">{notice.taskId}</span>
                <Badge variant={notice.canContinueOffline ? "success" : "warning"}>
                  {notice.canContinueOffline ? "离线可继续运行" : "离线将暂停并保留检查点"}
                </Badge>
                <span>{notice.summary}</span>
              </li>
            ))}
          </ul>
        </div>
      )}
    </section>
  );
}

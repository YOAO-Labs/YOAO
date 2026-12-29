import { useState, type ReactNode } from "react";
import { Link } from "react-router-dom";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Check, ExternalLink, KeyRound, ShieldAlert, Unlink } from "lucide-react";

import {
  adminRemoteNodeDetailQueryKey,
  adminRemoteNodesApi,
  type RemoteComputeNodeOut,
} from "@/api/adminRemoteNodes";
import { ApiError } from "@/api/client";
import { Spinner } from "@/components/shadcn/ui/spinner";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { CopyValueButton } from "@/components/ui/CopyValueButton";
import { Modal } from "@/components/ui/Modal";
import { useToastStore } from "@/components/ui/Toast";
import {
  formatExactTimestamp,
  formatRelativeTimestamp,
} from "@/pages/PluginMarket/deployerBootstrap";

export const REMOTE_NODE_STATUS_META: Record<
  RemoteComputeNodeOut["status"],
  {
    label: string;
    variant: "default" | "success" | "warning" | "danger" | "ai";
  }
> = {
  paired: { label: "已配对", variant: "success" },
  fingerprint_mismatch: { label: "指纹变化 · 已暂停", variant: "danger" },
  pending_pair: { label: "待确认配对", variant: "ai" },
  revoked_local: { label: "远端待清理", variant: "warning" },
  cleanup_pending: { label: "远端待清理", variant: "warning" },
  unpaired: { label: "已解绑", variant: "default" },
};

export function remoteNodeNeedsCleanup(node: RemoteComputeNodeOut): boolean {
  return (
    node.status === "revoked_local" ||
    node.status === "cleanup_pending" ||
    node.remote_cleanup_status === "pending" ||
    node.remote_cleanup_status === "failed"
  );
}

interface RemoteNodeDetailModalProps {
  nodeId: string;
  onClose: () => void;
  onChanged: () => void;
  onRequestRePair: (node: RemoteComputeNodeOut) => void;
  onRequestUnpair: (node: RemoteComputeNodeOut) => void;
}

export function RemoteNodeDetailModal({
  nodeId,
  onClose,
  onChanged,
  onRequestRePair,
  onRequestUnpair,
}: RemoteNodeDetailModalProps): ReactNode {
  const pushToast = useToastStore((s) => s.push);
  const queryClient = useQueryClient();
  const [submitting, setSubmitting] = useState(false);
  const detailKey = adminRemoteNodeDetailQueryKey(nodeId);
  const detailQ = useQuery({
    queryKey: detailKey,
    queryFn: ({ signal }) => adminRemoteNodesApi.getNode(nodeId, signal),
    refetchOnMount: "always",
    retry: false,
  });

  const node = detailQ.isSuccess && detailQ.fetchStatus === "idle" ? detailQ.data : null;
  const missing = detailQ.error instanceof ApiError && [404, 422].includes(detailQ.error.status);
  const statusMeta = node ? REMOTE_NODE_STATUS_META[node.status] : null;
  const needsCleanup = Boolean(node && remoteNodeNeedsCleanup(node));
  const cleanupCmdQ = useQuery({
    queryKey: ["admin", "remote-nodes", "cleanup-command", nodeId, node?.key_generation],
    queryFn: ({ signal }) => adminRemoteNodesApi.getCleanupCommand(nodeId, signal),
    enabled: needsCleanup,
    retry: false,
  });
  const cleanupCommand =
    cleanupCmdQ.isSuccess &&
    !cleanupCmdQ.isFetching &&
    cleanupCmdQ.data.key_comment === node?.ssh_key_comment
      ? cleanupCmdQ.data.cleanup_command
      : null;

  const handleConfirm = async (action: "pair" | "cleanup") => {
    if (!node || submitting) return;
    setSubmitting(true);
    try {
      const updated =
        action === "pair"
          ? await adminRemoteNodesApi.confirmPair(nodeId)
          : await adminRemoteNodesApi.markCleaned(nodeId);
      await queryClient.cancelQueries({ queryKey: detailKey });
      queryClient.setQueryData(detailKey, updated);
      pushToast({
        msg:
          action === "pair"
            ? `远端节点 ${updated.name} 已完成免密验证。`
            : `已确认远端节点 ${updated.name} 的公钥清理完成。`,
        kind: "success",
      });
    } catch (err) {
      pushToast({
        msg: err instanceof ApiError ? err.message : "未能确认操作结果，请核对节点当前状态。",
        kind: "error",
      });
      await detailQ.refetch();
    } finally {
      onChanged();
      setSubmitting(false);
    }
  };

  return (
    <Modal
      open
      onClose={() => {
        if (!submitting) onClose();
      }}
      title={node ? `远端节点详情 · ${node.name}` : "远端节点详情"}
      width={700}
    >
      {!node && !detailQ.isError ? (
        <div
          role="status"
          className="flex items-center justify-center gap-2 py-(--sc-pad-empty-y) text-xs text-muted-foreground"
        >
          <Spinner className="size-4" />
          正在读取节点详情…
        </div>
      ) : !node ? (
        <div className="flex flex-col gap-3 text-sm">
          <p role="alert" className="m-0 text-muted-foreground">
            {missing ? "未找到该远端节点记录。" : "读取节点详情失败，请重试。"}
          </p>
          <div className="flex justify-end gap-2">
            {!missing && (
              <Button
                type="button"
                size="sm"
                variant="primary"
                onClick={() => void detailQ.refetch()}
              >
                重试
              </Button>
            )}
            <Button type="button" size="sm" variant="default" onClick={onClose}>
              返回列表
            </Button>
          </div>
        </div>
      ) : (
        <div className="flex flex-col gap-4 text-sm">
          {node.status === "fingerprint_mismatch" && (
            <div
              role="alert"
              className="flex flex-col gap-2 rounded-lg bg-status-danger-soft px-(--sc-pad-box-x) py-(--sc-pad-box-y) text-xs"
            >
              <div className="flex items-center gap-1.5 font-medium text-status-danger">
                <ShieldAlert size={14} className="shrink-0" aria-hidden="true" />
                <span>远端主机 SSH 指纹已变化，新任务派发已暂停</span>
              </div>
              <div className="flex flex-col gap-1 font-mono">
                <div>
                  <span className="font-sans text-muted-foreground">已信任指纹：</span>
                  <span className="break-all text-foreground">{node.host_key_fingerprint}</span>
                </div>
                {node.last_observed_fingerprint && (
                  <div>
                    <span className="font-sans text-status-danger">最新观测指纹：</span>
                    <span className="break-all text-status-danger">
                      {node.last_observed_fingerprint}
                    </span>
                  </div>
                )}
              </div>
              <div className="flex flex-wrap items-center gap-2 pt-1">
                <Button
                  type="button"
                  size="xs"
                  variant="primary"
                  onClick={() => {
                    onClose();
                    onRequestRePair(node);
                  }}
                >
                  核对新指纹并重新配对
                </Button>
                <Button
                  type="button"
                  size="xs"
                  variant="danger"
                  onClick={() => {
                    onClose();
                    onRequestUnpair(node);
                  }}
                >
                  放弃并解绑节点
                </Button>
              </div>
            </div>
          )}

          {node.status === "pending_pair" && (
            <section className="flex flex-col gap-2 border-b border-border pb-4 text-xs">
              <h2 className="m-0 text-sm font-semibold text-foreground">待确认单行配对命令</h2>
              {node.pairing_command ? (
                <>
                  <p className="m-0 text-muted-foreground">
                    请在目标主机以{" "}
                    <span className="font-mono text-foreground">{node.ssh_username}</span>{" "}
                    账户执行下方命令（复用当前密钥代次 g{node.key_generation}
                    ，不会换钥），完成后点击验证连接：
                  </p>
                  <div className="flex items-start justify-between gap-2 rounded-md border border-border bg-secondary px-(--sc-pad-box-x) py-(--sc-pad-box-y)">
                    <code className="min-w-0 flex-1 break-all font-mono text-foreground">
                      {node.pairing_command}
                    </code>
                    <CopyValueButton value={node.pairing_command} label="复制单行配对命令" />
                  </div>
                  <div className="flex items-center gap-2 pt-1">
                    <Button
                      type="button"
                      size="xs"
                      variant="primary"
                      disabled={submitting}
                      onClick={() => void handleConfirm("pair")}
                    >
                      <Check size={12} aria-hidden="true" />
                      {submitting ? "验证中…" : "已执行，验证连接"}
                    </Button>
                  </div>
                </>
              ) : (
                <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-status-caution-soft px-(--sc-pad-box-x) py-(--sc-pad-box-y)">
                  <span className="text-foreground">
                    {node.has_private_key
                      ? "当前密钥代次的公钥信息不完整，无法恢复配对命令。请重新配对。"
                      : "平台私钥已不可用，无法恢复配对命令。请重新配对。"}
                  </span>
                  <Button
                    type="button"
                    size="xs"
                    variant="primary"
                    onClick={() => {
                      onClose();
                      onRequestRePair(node);
                    }}
                  >
                    重新配对
                  </Button>
                </div>
              )}
            </section>
          )}

          {needsCleanup && (
            <section className="flex flex-col gap-2 border-b border-border pb-4 text-xs">
              <h2 className="m-0 text-sm font-semibold text-foreground">远端公钥待清理</h2>
              <p className="m-0 text-muted-foreground">
                本地凭据与数据通道已撤销，但远端主机{" "}
                <span className="font-mono">{node.ssh_host}</span> 的{" "}
                <span className="font-mono">authorized_keys</span> 清理尚未确认
                {node.remote_cleanup_error ? `（原因：${node.remote_cleanup_error}）` : ""}。
                请在远端执行下方命令移除平台公钥，确认完成后再点击「已完成远端清理」。
              </p>
              {cleanupCmdQ.isPending || cleanupCmdQ.isFetching ? (
                <div className="flex items-center gap-1.5 text-muted-foreground">
                  <Spinner className="size-3.5" />
                  正在获取清理命令…
                </div>
              ) : cleanupCommand ? (
                <div className="flex items-start justify-between gap-2 rounded-md border border-border bg-secondary px-(--sc-pad-box-x) py-(--sc-pad-box-y)">
                  <code className="min-w-0 flex-1 break-all font-mono text-foreground">
                    {cleanupCommand}
                  </code>
                  <CopyValueButton value={cleanupCommand} label="复制远端公钥清理命令" />
                </div>
              ) : cleanupCmdQ.isError ? (
                <Button type="button" size="xs" onClick={() => void cleanupCmdQ.refetch()}>
                  重新获取清理命令
                </Button>
              ) : (
                <Button type="button" size="xs" onClick={() => void detailQ.refetch()}>
                  密钥代次已变化，刷新节点详情
                </Button>
              )}
              <div className="flex items-center gap-2 pt-1">
                <Button
                  type="button"
                  size="xs"
                  variant="primary"
                  disabled={submitting || !cleanupCommand}
                  onClick={() => void handleConfirm("cleanup")}
                >
                  {submitting ? "提交中…" : "已完成远端清理"}
                </Button>
              </div>
            </section>
          )}

          <section className="flex flex-col gap-2 border-b border-border pb-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h2 className="m-0 text-sm font-semibold text-foreground">节点连接与信任信息</h2>
              <div className="flex items-center gap-2">
                {statusMeta && (
                  <Badge variant={statusMeta.variant} dot>
                    {statusMeta.label}
                  </Badge>
                )}
                <Link
                  to="/admin/health?tab=performance"
                  className="inline-flex items-center gap-1 text-xs text-primary hover:underline"
                >
                  <span>性能监控</span>
                  <ExternalLink size={12} aria-hidden="true" />
                </Link>
              </div>
            </div>
            <dl className="m-0 grid grid-cols-1 gap-x-4 gap-y-2 text-xs sm:grid-cols-2">
              <div className="min-w-0">
                <dt className="text-muted-foreground">SSH 目标</dt>
                <dd className="m-0 mt-0.5 break-all font-mono text-foreground">
                  {node.ssh_username}@{node.ssh_host}:{node.ssh_port}
                </dd>
              </div>
              <div className="min-w-0">
                <dt className="text-muted-foreground">密钥代次与注释</dt>
                <dd className="m-0 mt-0.5 break-all font-mono text-foreground">
                  g{node.key_generation} · {node.ssh_key_comment}
                </dd>
              </div>
              <div className="min-w-0 sm:col-span-2">
                <dt className="text-muted-foreground">
                  已信任主机指纹（{node.host_key_type || "SSH"}）
                </dt>
                <dd className="m-0 mt-0.5 break-all font-mono text-foreground">
                  {node.host_key_fingerprint}
                </dd>
              </div>
              <div className="min-w-0 sm:col-span-2">
                <dt className="text-muted-foreground">平台专用公钥指纹</dt>
                <dd className="m-0 mt-0.5 break-all font-mono text-foreground">
                  {node.ssh_key_fingerprint}
                </dd>
              </div>
              <div className="min-w-0">
                <dt className="text-muted-foreground">最近验证时间</dt>
                <dd className="m-0 mt-0.5 font-sans tabular-nums text-foreground">
                  {formatRelativeTimestamp(node.last_verified_at)}（
                  {formatExactTimestamp(node.last_verified_at)}）
                </dd>
              </div>
              <div className="min-w-0">
                <dt className="text-muted-foreground">远端清理状态</dt>
                <dd className="m-0 mt-0.5 text-foreground">
                  {node.remote_cleanup_status === "verified"
                    ? `已确认清理（${formatExactTimestamp(node.remote_cleanup_verified_at)}）`
                    : node.remote_cleanup_status === "pending"
                      ? "待远端清理"
                      : node.remote_cleanup_status === "failed"
                        ? `清理失败：${node.remote_cleanup_error ?? "远端不可达"}`
                        : "无需清理"}
                </dd>
              </div>
            </dl>
          </section>

          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2">
              {(node.status === "paired" ||
                (node.status === "pending_pair" && node.pairing_command)) && (
                <Button
                  type="button"
                  size="sm"
                  variant="default"
                  disabled={submitting}
                  onClick={() => {
                    onClose();
                    onRequestRePair(node);
                  }}
                >
                  <KeyRound size={14} aria-hidden="true" />
                  重新配对
                </Button>
              )}
              {(node.status === "paired" || node.status === "pending_pair") && (
                <Button
                  type="button"
                  size="sm"
                  variant="danger"
                  disabled={submitting}
                  onClick={() => {
                    onClose();
                    onRequestUnpair(node);
                  }}
                >
                  <Unlink size={14} aria-hidden="true" />
                  解绑节点
                </Button>
              )}
            </div>
            <Button
              type="button"
              size="sm"
              variant="default"
              disabled={submitting}
              onClick={onClose}
            >
              关闭
            </Button>
          </div>
        </div>
      )}
    </Modal>
  );
}

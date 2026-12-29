import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Link } from "react-router-dom";

import {
  adminPluginDeploymentsApi,
  type NodeReadinessCheckOut,
} from "@/api/adminPluginDeployments";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { CopyValueButton } from "@/components/ui/CopyValueButton";
import { Icon } from "@/components/ui/Icon";
import { Modal } from "@/components/ui/Modal";
import { useToastStore } from "@/components/ui/Toast";

import {
  buildNodeBootstrapCommand,
  formatExactTimestamp,
  formatRelativeTimestamp,
  invalidBootstrapMessage,
} from "./deployerBootstrap";
import { describeDeployerNodeIssue, type MergedDeployerNode } from "./deployerDomain";

export interface DeployerNodeDetailModalProps {
  node: MergedDeployerNode;
  credentialsReady: boolean;
  autoRunCheck?: boolean;
  onClose: () => void;
  onRotate: (node: MergedDeployerNode) => void;
  onRevoke: (node: MergedDeployerNode) => void;
  onViewNodeJobs: (deployment: string, onlyInspection?: boolean) => void;
}

export function DeployerNodeDetailModal({
  node,
  credentialsReady,
  autoRunCheck = false,
  onClose,
  onRotate,
  onRevoke,
  onViewNodeJobs,
}: DeployerNodeDetailModalProps): ReactNode {
  const pushToast = useToastStore((s) => s.push);
  const [checking, setChecking] = useState(false);
  const [report, setReport] = useState<NodeReadinessCheckOut | null>(null);
  const [cmdMode, setCmdMode] = useState<"script" | "runner">("script");

  const { deployment } = node;
  const canRunCheck = node.canRunCheck && !node.hasIdentityConflict;
  const handleRunCheck = useCallback(async () => {
    if (!canRunCheck || checking) return;
    setChecking(true);
    try {
      const next = await adminPluginDeploymentsApi.checkNode(deployment);
      if (next.deployment === deployment) setReport(next);
    } catch (err) {
      pushToast({
        msg: err instanceof Error ? err.message : "节点连通与就绪自检失败",
        kind: "error",
      });
    } finally {
      setChecking(false);
    }
  }, [canRunCheck, checking, deployment, pushToast]);

  const initialCheck = useRef(autoRunCheck);
  useEffect(() => {
    if (!initialCheck.current || !canRunCheck) return;
    initialCheck.current = false;
    void handleRunCheck();
  }, [canRunCheck, handleRunCheck]);

  const bootstrapCmd = useMemo(() => buildNodeBootstrapCommand(node, cmdMode), [node, cmdMode]);
  const hb = node.heartbeat;
  const issue = describeDeployerNodeIssue(node, "any_online");
  const visibleReport = report && report.deployment === node.deployment ? report : null;

  return (
    <Modal
      open
      onClose={onClose}
      title={`部署器详情 · ${node.deployment}`}
      width={740}
      footer={
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              size="sm"
              variant="default"
              onClick={() => onViewNodeJobs(node.deployment)}
            >
              查看该节点任务
            </Button>
            {credentialsReady && node.canRotateCredential && (
              <Button
                type="button"
                size="sm"
                variant="default"
                onClick={() => {
                  onClose();
                  onRotate(node);
                }}
              >
                <Icon name="keyRound" size={14} />
                轮换凭据
              </Button>
            )}
            {credentialsReady && node.canRevokeCredential && (
              <Button
                type="button"
                size="sm"
                variant="danger"
                onClick={() => {
                  onClose();
                  onRevoke(node);
                }}
              >
                <Icon name="unlink" size={14} />
                吊销凭据
              </Button>
            )}
          </div>
          <Button type="button" size="sm" variant="default" onClick={onClose}>
            关闭
          </Button>
        </div>
      }
    >
      <div className="flex flex-col gap-4 text-sm">
        {issue && (
          <div
            role="status"
            className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-status-caution-soft px-(--sc-pad-box-x) py-(--sc-pad-box-y) text-xs text-foreground"
          >
            <span>{issue}</span>
            {node.requiresInspection && (
              <Button
                type="button"
                size="xs"
                variant="default"
                onClick={() => onViewNodeJobs(node.deployment, true)}
              >
                查看待核查任务
              </Button>
            )}
          </div>
        )}

        <section className="flex flex-col gap-2 border-b border-border pb-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="m-0 text-sm font-semibold text-foreground">身份与连接</h2>
            <div className="flex flex-wrap items-center gap-1.5">
              <Badge
                variant={
                  node.credentialState === "revoked"
                    ? "danger"
                    : node.connectivity === "online"
                      ? "success"
                      : "warning"
                }
                dot
              >
                {node.credentialState === "revoked"
                  ? "凭据已吊销"
                  : node.connectivity === "online"
                    ? "在线"
                    : node.connectivity === "waiting_for_first_heartbeat"
                      ? "等待接入"
                      : "离线"}
              </Badge>
              {node.transport && (
                <Badge variant="outline">
                  {node.transport === "http" ? "远程 HTTP" : "本机队列"}
                </Badge>
              )}
              {node.credentialState === "active" && <Badge variant="outline">独立凭据有效</Badge>}
              {node.credentialState === "unpaired" && (
                <Badge variant="outline">未配对 / 遗留</Badge>
              )}
              {node.credentialState === "unknown" && <Badge variant="warning">台账状态未知</Badge>}
            </div>
          </div>

          <dl className="m-0 grid grid-cols-1 gap-x-4 gap-y-2 text-xs sm:grid-cols-2">
            <div className="min-w-0">
              <dt className="text-muted-foreground">部署器标识</dt>
              <dd className="m-0 mt-0.5 break-all font-mono text-foreground">{node.deployment}</dd>
            </div>
            <div className="min-w-0">
              <dt className="text-muted-foreground">
                {node.record ? "节点台账 ID" : "心跳上报 ID"}
              </dt>
              <dd
                className={`m-0 mt-0.5 break-all text-foreground ${node.nodeId ? "font-mono" : "font-sans text-muted-foreground"}`}
              >
                {node.nodeId ?? "未上报"}
              </dd>
            </div>
            <div className="min-w-0">
              <dt className="text-muted-foreground">目标地址 / 主机名</dt>
              <dd className="m-0 mt-0.5 break-all font-mono text-foreground">
                {node.endpointHost || "—"}
                {node.hostname ? ` (${node.hostname})` : ""}
              </dd>
            </div>
            <div className="min-w-0">
              <dt className="text-muted-foreground">最近心跳</dt>
              <dd className="m-0 mt-0.5 font-sans tabular-nums text-foreground">
                {formatRelativeTimestamp(node.lastSeenAt)}（{formatExactTimestamp(node.lastSeenAt)}
                ）
              </dd>
            </div>
            {hb && (
              <>
                <div className="min-w-0">
                  <dt className="text-muted-foreground">Runner 实例 / 会话</dt>
                  <dd className="m-0 mt-0.5 break-all font-mono text-foreground">
                    {hb.runner_id}
                    {hb.runner_session_id && hb.runner_session_id !== hb.runner_id
                      ? ` / ${hb.runner_session_id}`
                      : ""}
                  </dd>
                </div>
                <div className="min-w-0">
                  <dt className="text-muted-foreground">宿主机运行环境</dt>
                  <dd className="m-0 mt-0.5 break-all font-mono text-foreground">
                    {[
                      hb.host_os,
                      hb.host_arch,
                      hb.python_version ? `Python ${hb.python_version}` : null,
                    ]
                      .filter(Boolean)
                      .join(" · ") || "—"}
                  </dd>
                </div>
              </>
            )}
          </dl>
        </section>

        <section className="flex flex-col gap-2 border-b border-border pb-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="m-0 text-sm font-semibold text-foreground">
              运行能力与宿主机策略（只读）
            </h2>
            <Link
              to="/admin/health?tab=performance"
              className="inline-flex items-center gap-1 text-xs text-primary hover:underline"
            >
              <span>查看性能监控</span>
              <Icon name="externalLink" size={12} />
            </Link>
          </div>
          {hb ? (
            <dl className="m-0 grid grid-cols-1 gap-x-4 gap-y-2 text-xs sm:grid-cols-2">
              <div className="min-w-0">
                <dt className="text-muted-foreground">支持模式</dt>
                <dd className="m-0 mt-0.5 text-foreground">
                  {(hb.execution_modes?.length ?? 0) > 0
                    ? [
                        hb.execution_modes?.includes("container") ? "Docker 容器" : null,
                        hb.execution_modes?.includes("uv_venv") ? "uv 独立环境" : null,
                        hb.build_enabled ? "镜像构建" : null,
                      ]
                        .filter(Boolean)
                        .join(" · ")
                    : "无可用运行环境"}
                </dd>
              </div>
              <div className="min-w-0">
                <dt className="text-muted-foreground">Docker 网络</dt>
                <dd className="m-0 mt-0.5 font-mono text-foreground">{hb.docker_network}</dd>
              </div>
              <div className="min-w-0">
                <dt className="text-muted-foreground">端口池（空闲 / 总计）</dt>
                <dd className="m-0 mt-0.5 font-sans tabular-nums text-foreground">
                  {node.freePortCount ?? 0} / {node.allowedPortCount ?? 0}
                  {(hb.occupied_ports?.length ?? 0) > 0 && (
                    <span className="ml-1.5 text-muted-foreground">
                      已占用：<span className="font-mono">{hb.occupied_ports?.join(", ")}</span>
                    </span>
                  )}
                </dd>
              </div>
              <div className="min-w-0">
                <dt className="text-muted-foreground">上报 GPU 槽位</dt>
                <dd className="m-0 mt-0.5 text-foreground">
                  {hb.available_gpus.length > 0 ? (
                    <ul className="m-0 list-none space-y-0.5 p-0">
                      {hb.available_gpus.map((gpu) => (
                        <li key={gpu.gpu_resource_id} className="font-mono">
                          {gpu.gpu_resource_id}
                          {gpu.name ? ` · ${gpu.name}` : ""}
                          {gpu.memory_mb ? ` (${gpu.memory_mb} MiB)` : ""}
                        </li>
                      ))}
                    </ul>
                  ) : (
                    "无 GPU 槽位上报"
                  )}
                </dd>
              </div>
              <div className="min-w-0 sm:col-span-2">
                <dt className="text-muted-foreground">允许镜像仓库主机</dt>
                <dd className="m-0 mt-0.5 break-all font-mono text-foreground">
                  {hb.allowed_image_hosts.length > 0 ? hb.allowed_image_hosts.join(", ") : "—"}
                </dd>
              </div>
              {(hb.allowed_build_roots?.length ?? 0) > 0 && (
                <div className="min-w-0 sm:col-span-2">
                  <dt className="text-muted-foreground">允许构建源码目录</dt>
                  <dd className="m-0 mt-0.5 break-all font-mono text-foreground">
                    {hb.allowed_build_roots?.join(", ")}
                  </dd>
                </div>
              )}
              <div className="min-w-0 sm:col-span-2">
                <dt className="text-muted-foreground">归属实例与观测容器</dt>
                <dd className="m-0 mt-0.5 font-sans tabular-nums text-foreground">
                  纳管实例 {hb.owned_installations.length} 个 · 观测容器{" "}
                  {hb.observed_containers?.length ?? 0} 个
                  {hb.owned_installations.length > 0 && (
                    <Link
                      to="/plugins?tab=governance"
                      className="ml-2 text-primary hover:underline"
                      onClick={onClose}
                    >
                      查看平台实例
                    </Link>
                  )}
                </dd>
              </div>
            </dl>
          ) : (
            <p className="m-0 text-xs text-muted-foreground">
              暂无实时心跳观测，运行能力、GPU 槽位、端口与受管实例数为未知。
            </p>
          )}
        </section>

        <section className="flex flex-col gap-2 border-b border-border pb-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="m-0 text-sm font-semibold text-foreground">节点连通与就绪自检</h2>
            <Button
              type="button"
              size="xs"
              variant="default"
              disabled={!canRunCheck || checking}
              onClick={() => void handleRunCheck()}
            >
              <Icon name="shieldCheck" size={12} />
              {checking ? "自检中…" : "运行自检"}
            </Button>
          </div>
          {!canRunCheck ? (
            <p className="m-0 text-xs text-muted-foreground">
              {node.hasIdentityConflict
                ? "存在同名节点，无法确认自检目标。请核对节点身份。"
                : "节点尚未上报心跳记录，无法执行在线自检。"}
            </p>
          ) : visibleReport ? (
            <div className="flex flex-col gap-2 text-xs">
              <div className="flex items-center gap-2">
                <Badge
                  variant={
                    visibleReport.overall_status === "ready"
                      ? "success"
                      : visibleReport.overall_status === "warning"
                        ? "warning"
                        : "danger"
                  }
                  dot
                >
                  {visibleReport.overall_status === "ready"
                    ? "全部就绪"
                    : visibleReport.overall_status === "warning"
                      ? "存在建议项"
                      : "需先修复"}
                </Badge>
                <span className="font-sans tabular-nums text-muted-foreground">
                  空闲端口 {visibleReport.free_ports.length} 个 · 已占用{" "}
                  {visibleReport.occupied_ports.length} 个
                </span>
              </div>
              <ul className="m-0 flex list-none flex-col gap-1.5 p-0">
                {visibleReport.checks.map((item) => (
                  <li key={item.key} className="flex items-start gap-2">
                    {item.status === "ok" ? (
                      <Icon
                        name="checkCircle"
                        size={14}
                        className="mt-0.5 shrink-0 text-status-positive"
                      />
                    ) : (
                      <Icon
                        name="shieldAlert"
                        size={14}
                        className={`mt-0.5 shrink-0 ${
                          item.status === "warn" ? "text-status-caution" : "text-status-danger"
                        }`}
                      />
                    )}
                    <div className="min-w-0 flex-1">
                      <span className="font-medium text-foreground">{item.label}：</span>
                      <span className="text-muted-foreground">{item.message}</span>
                      {item.remediation && (
                        <p className="m-0 mt-0.5 text-muted-foreground">{item.remediation}</p>
                      )}
                    </div>
                  </li>
                ))}
              </ul>
              {visibleReport.suggested_gpu_arbiter_resources_json && (
                <div className="flex flex-col gap-1 pt-1">
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-medium text-foreground">
                      建议合并写入 <span className="font-mono">GPU_ARBITER_RESOURCES_JSON</span>
                    </span>
                    <CopyValueButton
                      value={visibleReport.suggested_gpu_arbiter_resources_json}
                      label="复制 GPU Arbiter 配置 JSON"
                    />
                  </div>
                  <code className="block max-h-24 overflow-y-auto overscroll-contain rounded-md bg-secondary px-2 py-1.5 font-mono text-xs break-all text-foreground">
                    {visibleReport.suggested_gpu_arbiter_resources_json}
                  </code>
                </div>
              )}
            </div>
          ) : (
            <p className="m-0 text-xs text-muted-foreground">
              点击「运行自检」可核验节点连通性、端口池、GPU Arbiter 显存账本与镜像仓库信任。
            </p>
          )}
        </section>

        <section className="flex flex-col gap-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="m-0 text-sm font-semibold text-foreground">接入命令（不重新发证）</h2>
            <div className="flex items-center gap-1">
              <Button
                type="button"
                size="xs"
                variant={cmdMode === "script" ? "default" : "ghost"}
                aria-pressed={cmdMode === "script"}
                className="toggle-on:bg-selected toggle-on:text-foreground"
                onClick={() => setCmdMode("script")}
              >
                一键引导脚本
              </Button>
              <Button
                type="button"
                size="xs"
                variant={cmdMode === "runner" ? "default" : "ghost"}
                aria-pressed={cmdMode === "runner"}
                className="toggle-on:bg-selected toggle-on:text-foreground"
                onClick={() => setCmdMode("runner")}
              >
                手动 Runner 命令
              </Button>
            </div>
          </div>
          <div className="flex items-start justify-between gap-2 rounded-md border border-border bg-secondary px-(--sc-pad-box-x) py-(--sc-pad-box-y)">
            <code className="min-w-0 flex-1 break-all font-mono text-xs text-foreground">
              {bootstrapCmd ?? invalidBootstrapMessage}
            </code>
            {bootstrapCmd && <CopyValueButton value={bootstrapCmd} label="复制宿主机接入命令" />}
          </div>
          <p className="m-0 text-xs text-muted-foreground">
            命令仅引用宿主机 <span className="font-mono">~/.yoao/deployer.token</span>。
            {credentialsReady &&
              node.canRotateCredential &&
              "若已遗失一次性 Token，请点击下方「轮换凭据」。"}
          </p>
        </section>
      </div>
    </Modal>
  );
}

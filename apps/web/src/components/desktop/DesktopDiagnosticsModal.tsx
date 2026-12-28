import { useCallback, useEffect, useState } from "react";
import {
  getDesktopBridge,
  type DesktopAssetTelemetrySnapshot,
  type DesktopDiagnosticsSnapshot,
  type DesktopGraphicsProfile,
  type DesktopReleaseInfo,
  type DesktopRemoteComputeSnapshot,
  type DesktopUninstallPlan,
  type DesktopUpdateCheckResult,
} from "@/api/desktopBridge";
import { Modal } from "@/components/ui/Modal";
import { Button } from "@/components/ui/Button";
import { Badge } from "@/components/ui/Badge";
import { useToastStore } from "@/components/ui/Toast";
import { copyToClipboard } from "@/lib/clipboard";

interface DesktopDiagnosticsModalProps {
  open: boolean;
  onClose: () => void;
}

const INPUT_CLASS =
  "h-(--sc-ctrl-h-md) w-full rounded-md border border-input bg-background px-(--sc-ctrl-px-md) py-0 text-sm leading-none text-foreground";

export function DesktopDiagnosticsModal({ open, onClose }: DesktopDiagnosticsModalProps) {
  const pushToast = useToastStore((s) => s.push);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [diagnostics, setDiagnostics] = useState<DesktopDiagnosticsSnapshot | null>(null);
  const [releaseInfo, setReleaseInfo] = useState<DesktopReleaseInfo | null>(null);
  const [graphics, setGraphics] = useState<DesktopGraphicsProfile | null>(null);
  const [telemetry, setTelemetry] = useState<DesktopAssetTelemetrySnapshot | null>(null);
  const [remoteSnapshot, setRemoteSnapshot] = useState<DesktopRemoteComputeSnapshot | null>(null);
  const [uninstallPlan, setUninstallPlan] = useState<DesktopUninstallPlan | null>(null);
  const [feedUrl, setFeedUrl] = useState("");
  const [updateChecking, setUpdateChecking] = useState(false);
  const [updateResult, setUpdateResult] = useState<DesktopUpdateCheckResult | null>(null);
  const [resettingGraphics, setResettingGraphics] = useState(false);

  const loadSnapshot = useCallback(async () => {
    const bridge = getDesktopBridge();
    if (!bridge) return;
    setLoading(true);
    setError(null);
    try {
      const [diag, rel, gfx, tel, remote, uninstall] = await Promise.all([
        bridge.openRedactedDiagnostics?.() ?? Promise.resolve(null),
        bridge.getReleaseInfo?.() ?? Promise.resolve(null),
        bridge.getGraphicsProfile?.() ?? Promise.resolve(null),
        bridge.getAssetTelemetry?.() ?? Promise.resolve(null),
        bridge.getRemoteComputeSnapshot?.() ?? Promise.resolve(null),
        bridge.prepareUninstall?.() ?? Promise.resolve(null),
      ]);
      setDiagnostics(diag);
      setReleaseInfo(rel);
      setGraphics(gfx);
      setTelemetry(tel);
      setRemoteSnapshot(remote);
      setUninstallPlan(uninstall);
    } catch (err) {
      setError(err instanceof Error ? err.message : "读取桌面诊断信息失败");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!open) return;
    void loadSnapshot();
  }, [open, loadSnapshot]);

  const handleCopyDiagnostics = async () => {
    if (!diagnostics) return;
    const text = [
      `generatedAt: ${diagnostics.generatedAt}`,
      `phase: ${diagnostics.startupState.phase}`,
      `detail: ${diagnostics.startupState.detail}`,
      releaseInfo
        ? `release: ${releaseInfo.version} (${releaseInfo.platform}/${releaseInfo.arch})`
        : "",
      graphics ? `graphics: ${graphics.mode} (${graphics.hardwareBackend})` : "",
      "",
      "[hostStatus]",
      diagnostics.hostStatus,
      "",
      "[recentLogs]",
      diagnostics.recentLogs,
    ]
      .filter(Boolean)
      .join("\n");
    const ok = await copyToClipboard(text);
    pushToast({
      msg: ok ? "已复制脱敏诊断报告" : "复制失败，请手动复制",
      kind: ok ? "success" : "error",
    });
  };

  const handleResetGraphics = async () => {
    const bridge = getDesktopBridge();
    if (!bridge?.resetGraphicsProfile) return;
    setResettingGraphics(true);
    try {
      const next = await bridge.resetGraphicsProfile();
      setGraphics(next);
      pushToast({
        msg: "已恢复硬件图形配置",
        sub: "下次启动将重新尝试硬件加速模式。",
        kind: "success",
      });
    } catch (err) {
      pushToast({
        msg: "重置图形配置失败",
        sub: err instanceof Error ? err.message : String(err),
        kind: "error",
      });
    } finally {
      setResettingGraphics(false);
    }
  };

  const handleCheckUpdate = async () => {
    const bridge = getDesktopBridge();
    if (!bridge?.checkForUpdates) return;
    setUpdateChecking(true);
    setUpdateResult(null);
    try {
      const result = await bridge.checkForUpdates(feedUrl.trim());
      setUpdateResult(result);
    } catch (err) {
      setUpdateResult({
        ok: false,
        updateAvailable: false,
        currentVersion: releaseInfo?.version ?? "",
        latestVersion: null,
        downloadUrl: null,
        sha256: null,
        targetSchemaVersion: null,
        error: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setUpdateChecking(false);
    }
  };

  return (
    <Modal
      open={open}
      onClose={onClose}
      title="桌面诊断与运行信息"
      width={640}
      footer={
        <>
          <Button size="sm" variant="ghost" onClick={() => void loadSnapshot()} disabled={loading}>
            刷新
          </Button>
          <Button
            size="sm"
            variant="ghost"
            onClick={() => void handleCopyDiagnostics()}
            disabled={!diagnostics}
          >
            复制脱敏报告
          </Button>
          <Button size="sm" variant="primary" onClick={onClose}>
            关闭
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-4 text-sm text-foreground">
        {error && (
          <div role="alert" className="text-sm text-status-danger">
            {error}
          </div>
        )}
        {loading && !diagnostics ? (
          <p className="text-sm text-muted-foreground">正在收集脱敏诊断信息…</p>
        ) : (
          <>
            <section className="flex flex-col gap-2">
              <div className="flex items-center justify-between gap-2">
                <h3 className="text-sm font-semibold">本机运行时状态</h3>
                {diagnostics && (
                  <Badge
                    variant={diagnostics.startupState.phase === "ready" ? "success" : "warning"}
                  >
                    <span className="font-mono">{diagnostics.startupState.phase}</span>
                  </Badge>
                )}
              </div>
              <dl className="grid grid-cols-2 gap-x-4 gap-y-1.5 text-xs">
                <dt className="text-muted-foreground">版本与平台</dt>
                <dd className="font-mono text-foreground">
                  {releaseInfo
                    ? `${releaseInfo.version} · ${releaseInfo.platform}/${releaseInfo.arch}`
                    : "—"}
                </dd>
                <dt className="text-muted-foreground">图形渲染模式</dt>
                <dd className="flex flex-wrap items-center gap-2 text-foreground">
                  <span className="font-mono">
                    {graphics ? `${graphics.mode} (${graphics.hardwareBackend})` : "—"}
                  </span>
                  {graphics?.mode === "conservative" && (
                    <Button
                      size="xs"
                      variant="ghost"
                      disabled={resettingGraphics}
                      onClick={() => void handleResetGraphics()}
                    >
                      恢复硬件模式
                    </Button>
                  )}
                </dd>
                <dt className="text-muted-foreground">资源直读统计</dt>
                <dd className="font-sans tabular-nums text-foreground">
                  {telemetry
                    ? `直读 ${telemetry.requestsServed} 次 · API 媒体转发 ${telemetry.apiMediaProxyBytes} B`
                    : "—"}
                </dd>
                <dt className="text-muted-foreground">数据结构版本</dt>
                <dd className="text-foreground">
                  {releaseInfo ? (
                    releaseInfo.persistedDataSchemaVersion !== null ? (
                      <span className="font-mono">
                        {`v${releaseInfo.persistedDataSchemaVersion} / max v${releaseInfo.supportedMaxSchema}`}
                      </span>
                    ) : (
                      <span>
                        未初始化（
                        <span className="font-mono">{`max v${releaseInfo.supportedMaxSchema}`}</span>
                        ）
                      </span>
                    )
                  ) : (
                    "—"
                  )}
                </dd>
              </dl>
              {diagnostics?.startupState.errorMessage && (
                <p className="text-xs text-status-danger">
                  启动异常：{diagnostics.startupState.errorMessage}
                </p>
              )}
            </section>

            <section className="flex flex-col gap-1.5 border-t border-border pt-3">
              <h3 className="text-sm font-semibold">脱敏宿主日志</h3>
              {diagnostics?.recentLogs || diagnostics?.hostStatus ? (
                <pre className="max-h-48 overflow-auto rounded-md border border-border bg-muted p-3 font-mono text-xs leading-relaxed text-foreground">
                  {diagnostics.recentLogs || diagnostics.hostStatus}
                </pre>
              ) : (
                <p className="text-xs text-muted-foreground">暂无日志</p>
              )}
            </section>

            <details className="border-t border-border pt-3">
              <summary className="cursor-pointer text-sm font-medium text-foreground">
                远端计算节点与任务（
                <span className="font-sans tabular-nums">
                  {remoteSnapshot?.nodes.length ?? 0} 个节点 / {remoteSnapshot?.tasks.length ?? 0}{" "}
                  项任务
                </span>
                ）
              </summary>
              <div className="mt-2 flex flex-col gap-2 text-xs text-muted-foreground">
                {!remoteSnapshot ||
                (remoteSnapshot.nodes.length === 0 && remoteSnapshot.tasks.length === 0) ? (
                  <p>当前无活跃远端节点或跨机任务。</p>
                ) : (
                  <>
                    {remoteSnapshot.nodes.map((node) => (
                      <div
                        key={node.nodeId}
                        className="flex items-center justify-between gap-2 border-b border-border pb-1.5"
                      >
                        <span className="text-foreground">
                          {node.label}（
                          <span className="font-mono">
                            {node.host}:{node.port}
                          </span>
                          ）
                        </span>
                        <span className="font-mono">{node.pairingState}</span>
                      </div>
                    ))}
                    {remoteSnapshot.tasks.map((task) => (
                      <div
                        key={task.taskId}
                        className="flex items-center justify-between gap-2 border-b border-border pb-1.5"
                      >
                        <span className="text-foreground">
                          <span className="font-mono">{task.taskId}</span> · {task.kind}
                        </span>
                        <span className="font-mono">{task.status}</span>
                      </div>
                    ))}
                  </>
                )}
              </div>
            </details>

            <details className="border-t border-border pt-3">
              <summary className="cursor-pointer text-sm font-medium text-foreground">
                检查更新与卸载数据保护
              </summary>
              <div className="mt-2 flex flex-col gap-3">
                <div className="flex items-center gap-2">
                  <input
                    aria-label="更新源 HTTPS 地址"
                    className={INPUT_CLASS}
                    value={feedUrl}
                    onChange={(e) => setFeedUrl(e.target.value)}
                    placeholder="https://example.com/yoao-desktop-feed.json"
                  />
                  <Button
                    size="sm"
                    disabled={updateChecking || !feedUrl.trim()}
                    onClick={() => void handleCheckUpdate()}
                  >
                    {updateChecking ? "检查中…" : "检查更新"}
                  </Button>
                </div>
                {updateResult && (
                  <p
                    className={
                      updateResult.ok ? "text-xs text-foreground" : "text-xs text-status-danger"
                    }
                  >
                    {updateResult.ok
                      ? updateResult.updateAvailable
                        ? `发现新版本 ${updateResult.latestVersion}（当前 ${updateResult.currentVersion}）`
                        : `当前已是最新版本（${updateResult.currentVersion}）`
                      : `检查失败：${updateResult.error ?? "未知错误"}`}
                  </p>
                )}
                {uninstallPlan && (
                  <div className="flex flex-col gap-1 text-xs text-muted-foreground">
                    <p>
                      卸载默认保留用户数据，且永不删除用户授权的原图文件夹（当前已授权{" "}
                      <span className="font-sans tabular-nums text-foreground">
                        {uninstallPlan.authorizedRootCount}
                      </span>{" "}
                      个受控根目录）。
                    </p>
                  </div>
                )}
              </div>
            </details>
          </>
        )}
      </div>
    </Modal>
  );
}

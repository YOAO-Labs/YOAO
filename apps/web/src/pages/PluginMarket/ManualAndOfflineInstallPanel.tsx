import { ChevronDown, ChevronRight, Download, Link2, X } from "lucide-react";
import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from "react";

import {
  adminPluginBundlesApi,
  type BundleExecutionMode,
  type BundleInstallDevice,
  type BundleTargetArch,
  type BundleTargetOs,
  type ManualBundlePlanOut,
  type OfflineBundleExportJobOut,
} from "@/api/adminPluginBundles";
import { Checkbox } from "@/components/shadcn/ui/checkbox";
import { Input } from "@/components/shadcn/ui/input";
import { Progress } from "@/components/shadcn/ui/progress";
import { Select } from "@/components/shadcn/ui/select";
import { Spinner } from "@/components/shadcn/ui/spinner";
import { Button } from "@/components/ui/Button";
import { CopyValueButton } from "@/components/ui/CopyValueButton";

export interface ManualAndOfflineInstallPanelProps {
  pluginId: string;
  imageRef?: string | null;
  onOpenConnectExisting?: () => void;
}

const POLL_INTERVAL_MS = 900;

function formatBytes(bytes: number | null | undefined): string {
  if (bytes === null || bytes === undefined || !Number.isFinite(bytes) || bytes < 0) {
    return "-";
  }
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function formatShortSha256(sha: string | null | undefined): string {
  if (!sha || !/^[0-9a-fA-F]{16,64}$/.test(sha)) return "-";
  return `${sha.slice(0, 12)}...${sha.slice(-6)}`;
}

function triggerBrowserBlobDownload(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  URL.revokeObjectURL(url);
}

export function ManualAndOfflineInstallPanel({
  pluginId,
  imageRef,
  onOpenConnectExisting,
}: ManualAndOfflineInstallPanelProps): ReactNode {
  const idPrefix = useId();
  const [expanded, setExpanded] = useState(false);
  const [executionMode, setExecutionMode] = useState<BundleExecutionMode>("container");
  const [device, setDevice] = useState<BundleInstallDevice>("cpu");
  const [targetOs, setTargetOs] = useState<BundleTargetOs>("linux");
  const [targetArch, setTargetArch] = useState<BundleTargetArch>("amd64");
  const [hostPort, setHostPort] = useState("8005");
  const [plan, setPlan] = useState<ManualBundlePlanOut | null>(null);
  const [loading, setLoading] = useState(false);
  const [ackRestrictedWeights, setAckRestrictedWeights] = useState(false);
  const [exportJob, setExportJob] = useState<OfflineBundleExportJobOut | null>(null);
  const [downloading, setDownloading] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [activeSnippet, setActiveSnippet] = useState<"docker" | "compose" | "uv">("docker");

  const activeExportIdRef = useRef<string | null>(null);
  const downloadAbortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    setAckRestrictedWeights(false);
    setExportJob(null);
    activeExportIdRef.current = null;
  }, [pluginId, executionMode, device, targetOs, targetArch]);

  useEffect(() => {
    if (executionMode === "uv_venv") {
      setActiveSnippet("uv");
    } else if (activeSnippet === "uv" && !plan?.uv_command) {
      setActiveSnippet("docker");
    }
  }, [executionMode, activeSnippet, plan?.uv_command]);

  useEffect(() => {
    return () => {
      downloadAbortRef.current?.abort();
    };
  }, []);

  useEffect(() => {
    if (!expanded) return;
    if (executionMode === "uv_venv" && targetOs !== "linux") {
      setLoading(false);
      setPlan(null);
      setErrorMsg("uv 离线交付只支持 Linux。请更改目标系统。");
      return;
    }
    const parsedPort = Number.parseInt(hostPort, 10);
    if (!Number.isInteger(parsedPort) || parsedPort < 1 || parsedPort > 65535) return;
    let cancelled = false;
    setLoading(true);
    setErrorMsg(null);
    void adminPluginBundlesApi
      .getManualPlan({
        plugin_id: pluginId,
        execution_mode: executionMode,
        ...(executionMode === "container" ? { image_ref: imageRef || null } : {}),
        device,
        target_os: targetOs,
        target_arch: targetArch,
        host_port: parsedPort,
      })
      .then((res) => {
        if (cancelled) return;
        setPlan(res);
        if (res.execution_mode === "uv_venv" && res.uv_command) {
          setActiveSnippet("uv");
        } else if (!res.uv_command) {
          setActiveSnippet((prev) => (prev === "uv" ? "docker" : prev));
        }
      })
      .catch((err) => {
        if (!cancelled) {
          setPlan(null);
          setErrorMsg(err instanceof Error ? err.message : "解析目标架构安装命令失败");
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [expanded, pluginId, executionMode, imageRef, device, targetOs, targetArch, hostPort]);

  const downloadFinishedBundle = useCallback(
    async (job: OfflineBundleExportJobOut) => {
      const controller = new AbortController();
      downloadAbortRef.current = controller;
      setDownloading(true);
      try {
        const blob = await adminPluginBundlesApi.downloadExport(job.id, {
          signal: controller.signal,
        });
        if (controller.signal.aborted || activeExportIdRef.current !== job.id) return;
        triggerBrowserBlobDownload(
          blob,
          job.archive_filename ||
            `yoao-offline-${pluginId}-${job.execution_mode}-${job.target_arch}.tar.gz`,
        );
      } catch (err) {
        if (controller.signal.aborted) return;
        setErrorMsg(err instanceof Error ? err.message : "流式下载离线交付包失败");
      } finally {
        if (downloadAbortRef.current === controller) {
          downloadAbortRef.current = null;
        }
        setDownloading(false);
      }
    },
    [pluginId],
  );

  useEffect(() => {
    if (!exportJob) return;
    if (exportJob.status !== "queued" && exportJob.status !== "running") return;

    const jobId = exportJob.id;
    let disposed = false;
    const timer = window.setTimeout(() => {
      void adminPluginBundlesApi
        .getExport(jobId)
        .then((latest) => {
          if (disposed || activeExportIdRef.current !== jobId) return;
          setExportJob(latest);
          if (latest.status === "succeeded") {
            void downloadFinishedBundle(latest);
          } else if (latest.status === "failed") {
            setErrorMsg(latest.error || "离线交付包组装失败");
          }
        })
        .catch((err) => {
          if (!disposed && activeExportIdRef.current === jobId) {
            setErrorMsg(err instanceof Error ? err.message : "查询离线包导出进度失败");
          }
        });
    }, POLL_INTERVAL_MS);

    return () => {
      disposed = true;
      window.clearTimeout(timer);
    };
  }, [downloadFinishedBundle, exportJob]);

  const isExportInFlight =
    exportJob?.status === "queued" || exportJob?.status === "running" || downloading;

  const hasRestrictedWeights = (plan?.restricted_weights.length ?? 0) > 0;

  const handleStartExport = async () => {
    const parsedPort = Number.parseInt(hostPort, 10);
    if (!Number.isInteger(parsedPort) || parsedPort < 1 || parsedPort > 65535) {
      setErrorMsg("请输入 1..65535 范围内的有效监听端口。");
      return;
    }
    if (hasRestrictedWeights && !ackRestrictedWeights) {
      setErrorMsg("存在受许可限制的权重文件，请先勾选下方确认项后再导出离线包。");
      return;
    }
    setErrorMsg(null);
    try {
      const created = await adminPluginBundlesApi.createExport({
        plugin_id: pluginId,
        execution_mode: executionMode,
        ...(executionMode === "container" ? { image_ref: imageRef || null } : {}),
        device,
        target_os: targetOs,
        target_arch: targetArch,
        host_port: parsedPort,
        ...(executionMode === "uv_venv" && plan?.target_python_version
          ? { target_python_version: plan.target_python_version }
          : {}),
        acknowledge_restricted_weights: ackRestrictedWeights,
      });
      activeExportIdRef.current = created.id;
      setExportJob(created);
      if (created.status === "succeeded") {
        await downloadFinishedBundle(created);
      } else if (created.status === "failed") {
        setErrorMsg(created.error || "离线交付包组装失败");
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "提交离线交付包导出任务失败");
    }
  };

  const handleCancelExport = async () => {
    const currentId = exportJob?.id ?? activeExportIdRef.current;
    downloadAbortRef.current?.abort();
    downloadAbortRef.current = null;
    setDownloading(false);
    if (!currentId) return;
    setCancelling(true);
    try {
      const cancelledJob = await adminPluginBundlesApi.cancelExport(currentId);
      activeExportIdRef.current = null;
      setExportJob(cancelledJob);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "取消离线包导出失败");
    } finally {
      setCancelling(false);
    }
  };

  const modeId = `${idPrefix}-bundle-mode`;
  const modeHintId = `${idPrefix}-bundle-mode-hint`;
  const osId = `${idPrefix}-bundle-os`;
  const osHintId = `${idPrefix}-bundle-os-hint`;
  const archId = `${idPrefix}-bundle-arch`;
  const archHintId = `${idPrefix}-bundle-arch-hint`;
  const deviceId = `${idPrefix}-bundle-device`;
  const deviceHintId = `${idPrefix}-bundle-device-hint`;
  const portId = `${idPrefix}-bundle-port`;
  const portHintId = `${idPrefix}-bundle-port-hint`;
  const restrictedAckId = `${idPrefix}-restricted-weights-ack`;

  const activeCode =
    activeSnippet === "docker"
      ? (plan?.docker_command ?? "")
      : activeSnippet === "compose"
        ? (plan?.compose_yaml ?? "")
        : (plan?.uv_command ?? "");

  const verifiedManifest = exportJob?.manifest ?? null;
  const isBundleComplete = verifiedManifest ? verifiedManifest.complete : (plan?.complete ?? true);
  const latestEventMessage =
    exportJob && exportJob.events.length > 0
      ? exportJob.events[exportJob.events.length - 1]?.message
      : null;

  const fileRows = verifiedManifest
    ? verifiedManifest.included_files.map((f) => ({
        path: f.path,
        sizeBytes: f.size_bytes,
        sha256: f.sha256,
        license: f.license,
        included: true,
        verified: true,
      }))
    : (plan?.planned_files ?? []).map((f) => ({
        path: f.path,
        sizeBytes: f.size_bytes ?? null,
        sha256: f.sha256 ?? null,
        license: f.license,
        included: f.included,
        verified: false,
      }));

  return (
    <div className="mt-3 border-t border-border pt-3 text-xs">
      <button
        type="button"
        aria-expanded={expanded}
        onClick={() => setExpanded((prev) => !prev)}
        className="flex w-full items-center justify-between gap-2 text-left text-sm font-medium text-foreground"
      >
        <span className="inline-flex items-center gap-1.5">
          {expanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
          <span>无 SSH / 断网机器：自行安装命令与离线交付包</span>
        </span>
        <span className="text-xs font-normal text-muted-foreground">
          Docker · Compose · uv · tar.gz
        </span>
      </button>

      {expanded && (
        <div className="mt-3 flex flex-col gap-3">
          <p className="m-0 text-xs text-muted-foreground">
            {executionMode === "uv_venv"
              ? "将导出的 tar.gz 离线包复制到目标节点受控目录。安装时选择「目标机离线包」，填写路径并核对摘要。权重需单独授权。"
              : "将镜像归档复制到目标机，启动后在「连接已有服务」中填写 IP:port。"}
          </p>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-5">
            <div className="flex flex-col gap-1">
              <label htmlFor={modeId} className="text-xs font-medium text-foreground">
                交付运行方式
              </label>
              <Select
                id={modeId}
                label="交付运行方式"
                aria-describedby={modeHintId}
                className="w-full"
                disabled={isExportInFlight}
                value={executionMode}
                onValueChange={(next) =>
                  setExecutionMode(next === "uv_venv" ? "uv_venv" : "container")
                }
                items={[
                  { value: "container", label: "Docker 容器" },
                  { value: "uv_venv", label: "uv 独立环境" },
                ]}
              />
              <p id={modeHintId} className="m-0 text-xs text-muted-foreground">
                由部署节点导出镜像或固定源码快照及其锁定依赖。
              </p>
            </div>

            <div className="flex flex-col gap-1">
              <label htmlFor={osId} className="text-xs font-medium text-foreground">
                目标操作系统
              </label>
              <Select
                id={osId}
                label="目标操作系统"
                aria-describedby={osHintId}
                className="w-full"
                disabled={isExportInFlight}
                value={targetOs}
                onValueChange={(next) =>
                  setTargetOs(next === "darwin" || next === "windows" ? next : "linux")
                }
                items={[
                  { value: "linux", label: "Linux" },
                  { value: "darwin", label: "macOS (Darwin)" },
                  { value: "windows", label: "Windows" },
                ]}
              />
              <p id={osHintId} className="m-0 text-xs text-muted-foreground">
                按目标机系统检查插件兼容性。
              </p>
            </div>

            <div className="flex flex-col gap-1">
              <label htmlFor={archId} className="text-xs font-medium text-foreground">
                目标架构
              </label>
              <Select
                id={archId}
                label="目标架构"
                aria-describedby={archHintId}
                className="w-full"
                disabled={isExportInFlight}
                value={targetArch}
                onValueChange={(next) => setTargetArch(next === "arm64" ? "arm64" : "amd64")}
                items={[
                  { value: "amd64", label: `${targetOs}/amd64 (x86_64)` },
                  { value: "arm64", label: `${targetOs}/arm64 (aarch64)` },
                ]}
              />
              <p id={archHintId} className="m-0 text-xs text-muted-foreground">
                须与无外网目标机 CPU 架构一致（解析结果与目标机绑定）。
              </p>
            </div>

            <div className="flex flex-col gap-1">
              <label htmlFor={deviceId} className="text-xs font-medium text-foreground">
                运行设备
              </label>
              <Select
                id={deviceId}
                label="运行设备"
                aria-describedby={deviceHintId}
                className="w-full"
                disabled={isExportInFlight}
                value={device}
                onValueChange={(next) => setDevice(next === "cuda" ? "cuda" : "cpu")}
                items={[
                  { value: "cpu", label: "CPU" },
                  { value: "cuda", label: "CUDA GPU" },
                ]}
              />
              <p id={deviceHintId} className="m-0 text-xs text-muted-foreground">
                CUDA 模式在目标机启动前核验显卡驱动。
              </p>
            </div>

            <div className="flex flex-col gap-1">
              <label htmlFor={portId} className="text-xs font-medium text-foreground">
                监听端口
              </label>
              <Input
                id={portId}
                aria-describedby={portHintId}
                type="number"
                min={1}
                max={65535}
                disabled={isExportInFlight}
                value={hostPort}
                onChange={(e) => setHostPort(e.target.value)}
                className="font-sans tabular-nums"
              />
              <p id={portHintId} className="m-0 text-xs text-muted-foreground">
                离线启动后使用该端口直连接入平台。
              </p>
            </div>
          </div>

          {errorMsg && (
            <div
              role="alert"
              className="rounded-md bg-status-danger-soft px-(--sc-pad-box-x) py-(--sc-pad-box-y) text-xs text-status-danger"
            >
              {errorMsg}
            </div>
          )}

          {loading ? (
            <div className="inline-flex items-center gap-2 text-xs text-muted-foreground">
              <Spinner className="size-3.5" />
              <span>正在按目标架构解析固定制品与启动入口…</span>
            </div>
          ) : plan ? (
            <div className="flex flex-col gap-3">
              {hasRestrictedWeights && (
                <div
                  role="alert"
                  className="flex flex-col gap-2 rounded-md bg-status-caution-soft px-(--sc-pad-box-x) py-(--sc-pad-box-y) text-xs text-status-caution"
                >
                  <div className="font-medium">
                    包含受许可协议限制不可再分发的权重（导出清单将标记为不完整包）
                  </div>
                  <ul className="m-0 flex list-disc flex-col gap-1 pl-4">
                    {plan.restricted_weights.map((w) => (
                      <li key={w.path}>
                        <span className="font-mono">{w.target_path}</span>（许可：{w.license}
                        {typeof w.size_bytes === "number" ? (
                          <span className="font-sans tabular-nums">
                            ，大小：{formatBytes(w.size_bytes)}
                          </span>
                        ) : null}
                        {w.sha256 ? (
                          <>
                            ，SHA-256：
                            <span className="font-mono">{formatShortSha256(w.sha256)}</span>
                          </>
                        ) : null}
                        ）：{w.acquisition_instructions ?? w.preparation_hint}
                      </li>
                    ))}
                  </ul>
                  <div className="flex items-start gap-2 pt-1 text-foreground">
                    <Checkbox
                      id={restrictedAckId}
                      checked={ackRestrictedWeights}
                      disabled={isExportInFlight}
                      onCheckedChange={(checked) => setAckRestrictedWeights(checked === true)}
                    />
                    <label htmlFor={restrictedAckId} className="cursor-pointer text-xs">
                      我已知晓导出包不包含上述受限权重，将在目标机按合法许可自行放置并通过启动脚本的大小与
                      SHA-256 校验
                    </label>
                  </div>
                </div>
              )}

              {(exportJob || downloading) && (
                <div
                  aria-live="polite"
                  className="flex flex-col gap-2 border-y border-border py-2.5 text-xs"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      {isExportInFlight && <Spinner className="size-3.5" />}
                      <span className="font-medium text-foreground">
                        {exportJob?.status === "cancelled"
                          ? "已取消导出并清理临时文件"
                          : exportJob?.status === "succeeded" && !downloading
                            ? "离线交付包已生成并校验通过"
                            : exportJob?.status === "failed"
                              ? "离线交付包导出失败"
                              : downloading
                                ? "正在磁盘流式传输离线包文件…"
                                : "受权 Runner 正在准备制品与流式打包…"}
                      </span>
                      {exportJob && (
                        <span className="font-sans tabular-nums text-muted-foreground">
                          {exportJob.progress_percent}%
                        </span>
                      )}
                    </div>
                    <div className="flex items-center gap-2">
                      {isExportInFlight && (
                        <Button
                          type="button"
                          size="xs"
                          variant="ghost"
                          disabled={cancelling}
                          onClick={() => void handleCancelExport()}
                        >
                          <X size={12} />
                          {cancelling ? "正在取消…" : "取消导出"}
                        </Button>
                      )}
                      {exportJob?.status === "succeeded" && !downloading && (
                        <Button
                          type="button"
                          size="xs"
                          variant="ghost"
                          onClick={() => void downloadFinishedBundle(exportJob)}
                        >
                          <Download size={12} />
                          重新下载离线包
                        </Button>
                      )}
                    </div>
                  </div>
                  {exportJob &&
                    (exportJob.status === "queued" || exportJob.status === "running") && (
                      <Progress
                        aria-label="离线交付包导出进度"
                        value={exportJob.progress_percent}
                        max={100}
                      />
                    )}
                  {latestEventMessage && (
                    <p className="m-0 text-xs text-muted-foreground">{latestEventMessage}</p>
                  )}
                </div>
              )}

              {plan.execution_mode === "uv_venv" && (
                <div className="flex flex-col gap-1 break-all text-muted-foreground">
                  {plan.source_tree_sha256 && <span>源码 SHA-256：{plan.source_tree_sha256}</span>}
                  {plan.uv_lockfile_sha256 && (
                    <span>uv.lock SHA-256：{plan.uv_lockfile_sha256}</span>
                  )}
                  {plan.python_requirement && <span>Python 要求：{plan.python_requirement}</span>}
                  {plan.target_python_version && (
                    <span>目标 Python：{plan.target_python_version}</span>
                  )}
                  {plan.selected_extras.length > 0 && (
                    <span>可选依赖：{plan.selected_extras.join("、")}</span>
                  )}
                  {plan.system_dependencies.length > 0 && (
                    <span>系统依赖：{plan.system_dependencies.join("、")}</span>
                  )}
                </div>
              )}

              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-1">
                  {plan.docker_command && (
                    <Button
                      type="button"
                      size="xs"
                      variant={activeSnippet === "docker" ? "default" : "ghost"}
                      onClick={() => setActiveSnippet("docker")}
                    >
                      Docker 命令
                    </Button>
                  )}
                  {plan.compose_yaml && (
                    <Button
                      type="button"
                      size="xs"
                      variant={activeSnippet === "compose" ? "default" : "ghost"}
                      onClick={() => setActiveSnippet("compose")}
                    >
                      Compose 配置
                    </Button>
                  )}
                  {plan.uv_command && (
                    <Button
                      type="button"
                      size="xs"
                      variant={activeSnippet === "uv" ? "default" : "ghost"}
                      onClick={() => setActiveSnippet("uv")}
                    >
                      uv 命令
                    </Button>
                  )}
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  {activeCode && <CopyValueButton value={activeCode} label="复制当前配置" />}
                  <Button
                    type="button"
                    size="xs"
                    variant="default"
                    disabled={isExportInFlight || (hasRestrictedWeights && !ackRestrictedWeights)}
                    onClick={() => void handleStartExport()}
                  >
                    {isExportInFlight ? <Spinner className="size-3" /> : <Download size={12} />}
                    {isExportInFlight ? "打包中…" : "导出离线包"}
                  </Button>
                  {onOpenConnectExisting && (
                    <Button type="button" size="xs" variant="ghost" onClick={onOpenConnectExisting}>
                      <Link2 size={12} />
                      启动后填入地址接入
                    </Button>
                  )}
                </div>
              </div>

              {activeCode && (
                <pre className="m-0 max-h-56 overflow-auto rounded-md border border-border bg-secondary px-(--sc-pad-box-x) py-(--sc-pad-box-y) font-mono text-xs text-foreground">
                  {activeCode}
                </pre>
              )}

              <div className="flex flex-col gap-2 border-t border-border pt-2.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <span className="text-xs font-medium text-foreground">
                      交付包清单与文件级摘要许可明细
                    </span>
                    <span
                      className={
                        isBundleComplete
                          ? "inline-flex items-center rounded-sm bg-status-positive-soft px-1.5 py-1 text-xs font-medium leading-none text-status-positive"
                          : "inline-flex items-center rounded-sm bg-status-caution-soft px-1.5 py-1 text-xs font-medium leading-none text-status-caution"
                      }
                    >
                      {isBundleComplete ? "完整包" : "不完整包（缺受限权重）"}
                    </span>
                  </div>
                  <span className="text-xs text-muted-foreground">
                    运行时前提命令：
                    <span className="font-mono">
                      {plan.runtime_prerequisites.required_commands.join(", ")}
                    </span>
                  </span>
                </div>

                {fileRows.length > 0 && (
                  <div className="overflow-x-auto">
                    <table className="w-full border-collapse text-left text-xs">
                      <thead>
                        <tr className="border-b border-border text-muted-foreground">
                          <th className="py-1.5 pr-3 font-medium">文件路径</th>
                          <th className="py-1.5 pr-3 font-medium">大小</th>
                          <th className="py-1.5 pr-3 font-medium">SHA-256 摘要</th>
                          <th className="py-1.5 pr-3 font-medium">许可协议</th>
                          <th className="py-1.5 font-medium">状态</th>
                        </tr>
                      </thead>
                      <tbody>
                        {fileRows.map((row) => (
                          <tr key={row.path} className="border-b border-border/60">
                            <td className="py-1.5 pr-3 font-mono text-foreground">{row.path}</td>
                            <td className="py-1.5 pr-3 font-sans tabular-nums text-muted-foreground">
                              {formatBytes(row.sizeBytes)}
                            </td>
                            <td
                              className="py-1.5 pr-3 font-mono text-muted-foreground"
                              title={row.sha256 ?? undefined}
                            >
                              {formatShortSha256(row.sha256)}
                            </td>
                            <td className="py-1.5 pr-3 font-sans text-foreground">{row.license}</td>
                            <td className="py-1.5 text-muted-foreground">
                              {!row.included
                                ? "受限需另备"
                                : row.verified
                                  ? "已校验入包"
                                  : "随包导出"}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>

              <span className="text-xs text-muted-foreground">{plan.next_step_hint}</span>
            </div>
          ) : null}
        </div>
      )}
    </div>
  );
}

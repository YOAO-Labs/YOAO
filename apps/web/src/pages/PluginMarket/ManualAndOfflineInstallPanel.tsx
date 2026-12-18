import { ChevronDown, ChevronRight, Download, Link2 } from "lucide-react";
import { useEffect, useId, useState, type ReactNode } from "react";

import { adminPluginDeploymentsApi, type ManualInstallPlanOut } from "@/api/adminPluginDeployments";
import { Input } from "@/components/shadcn/ui/input";
import { Select } from "@/components/shadcn/ui/select";
import { Spinner } from "@/components/shadcn/ui/spinner";
import { Button } from "@/components/ui/Button";
import { CopyValueButton } from "@/components/ui/CopyValueButton";

export interface ManualAndOfflineInstallPanelProps {
  pluginId: string;
  imageRef?: string | null;
  onOpenConnectExisting?: () => void;
}

export function ManualAndOfflineInstallPanel({
  pluginId,
  imageRef,
  onOpenConnectExisting,
}: ManualAndOfflineInstallPanelProps): ReactNode {
  const idPrefix = useId();
  const [expanded, setExpanded] = useState(false);
  const [device, setDevice] = useState<"cpu" | "cuda">("cpu");
  const [targetArch, setTargetArch] = useState<"amd64" | "arm64">("amd64");
  const [hostPort, setHostPort] = useState("8005");
  const [plan, setPlan] = useState<ManualInstallPlanOut | null>(null);
  const [loading, setLoading] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [activeSnippet, setActiveSnippet] = useState<"docker" | "compose" | "uv">("docker");

  useEffect(() => {
    if (!expanded) return;
    const parsedPort = Number.parseInt(hostPort, 10);
    if (!Number.isInteger(parsedPort) || parsedPort < 1 || parsedPort > 65535) return;
    let cancelled = false;
    setLoading(true);
    setErrorMsg(null);
    void adminPluginDeploymentsApi
      .getManualPlan({
        plugin_id: pluginId,
        image_ref: imageRef || null,
        device,
        target_arch: targetArch,
        host_port: parsedPort,
      })
      .then((res) => {
        if (!cancelled) setPlan(res);
      })
      .catch((err) => {
        if (!cancelled) {
          setErrorMsg(err instanceof Error ? err.message : "生成自行安装命令失败");
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [expanded, pluginId, imageRef, device, targetArch, hostPort]);

  const handleExportBundle = async () => {
    const parsedPort = Number.parseInt(hostPort, 10);
    if (!Number.isInteger(parsedPort) || parsedPort < 1 || parsedPort > 65535) {
      setErrorMsg("请输入 1..65535 范围内的有效端口。");
      return;
    }
    setExporting(true);
    setErrorMsg(null);
    try {
      const blob = await adminPluginDeploymentsApi.downloadOfflineBundle({
        plugin_id: pluginId,
        image_ref: imageRef || null,
        device,
        target_arch: targetArch,
        host_port: parsedPort,
        acknowledge_restricted_weights: true,
      });
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = `yoao-offline-${pluginId}-${targetArch}.tar.gz`;
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      URL.revokeObjectURL(url);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "导出离线交付包失败");
    } finally {
      setExporting(false);
    }
  };

  const portId = `${idPrefix}-manual-port`;
  const activeCode =
    activeSnippet === "docker"
      ? (plan?.docker_command ?? "")
      : activeSnippet === "compose"
        ? (plan?.compose_yaml ?? "")
        : (plan?.uv_command ?? "");

  return (
    <div className="mt-3 border-t border-border pt-3 text-xs">
      <button
        type="button"
        aria-expanded={expanded}
        onClick={() => setExpanded((prev) => !prev)}
        className="flex w-full items-center justify-between gap-2 text-left font-medium text-foreground"
      >
        <span className="inline-flex items-center gap-1.5">
          {expanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
          <span>无 SSH / 断网机器：自行安装命令与离线交付包</span>
        </span>
        <span className="font-normal text-muted-foreground">Docker · Compose · uv · tar.gz</span>
      </button>

      {expanded && (
        <div className="mt-3 flex flex-col gap-3">
          <p className="m-0 text-xs text-muted-foreground">
            与受管部署共用同一制品解析与启动参数，不含任何平台密钥。可通过 SCP
            或移动介质传到目标机启动，启动后回到「连接已有服务」填入{" "}
            <span className="font-mono">IP:port</span> 即可使用。
          </p>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <div className="flex flex-col gap-1">
              <span className="text-xs font-medium text-foreground">目标架构</span>
              <Select
                label="目标架构"
                className="w-full"
                value={targetArch}
                onValueChange={(next) => setTargetArch(next === "arm64" ? "arm64" : "amd64")}
                items={[
                  { value: "amd64", label: "linux/amd64 (x86_64)" },
                  { value: "arm64", label: "linux/arm64 (aarch64)" },
                ]}
              />
            </div>

            <div className="flex flex-col gap-1">
              <span className="text-xs font-medium text-foreground">运行设备</span>
              <Select
                label="运行设备"
                className="w-full"
                value={device}
                onValueChange={(next) => setDevice(next === "cuda" ? "cuda" : "cpu")}
                items={[
                  { value: "cpu", label: "CPU" },
                  { value: "cuda", label: "CUDA GPU" },
                ]}
              />
            </div>

            <div className="flex flex-col gap-1">
              <label htmlFor={portId} className="text-xs font-medium text-foreground">
                监听端口
              </label>
              <Input
                id={portId}
                type="number"
                min={1}
                max={65535}
                value={hostPort}
                onChange={(e) => setHostPort(e.target.value)}
                className="tabular-nums"
              />
            </div>
          </div>

          {errorMsg && (
            <div
              role="alert"
              className="rounded-lg bg-status-danger-soft px-(--sc-pad-box-x) py-(--sc-pad-box-y) text-xs text-status-danger"
            >
              {errorMsg}
            </div>
          )}

          {loading ? (
            <div className="inline-flex items-center gap-2 text-xs text-muted-foreground">
              <Spinner className="size-3.5" />
              <span>正在生成启动命令…</span>
            </div>
          ) : plan ? (
            <div className="flex flex-col gap-2">
              {plan.restricted_weights.length > 0 && (
                <div
                  role="alert"
                  className="rounded-lg bg-status-caution-soft px-(--sc-pad-box-x) py-(--sc-pad-box-y) text-xs text-status-caution"
                >
                  以下权重受许可限制不包含在离线包内，请在目标机另行准备：
                  {plan.restricted_weights.map((w) => w.path).join(", ")}
                </div>
              )}

              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-1">
                  <Button
                    type="button"
                    size="xs"
                    variant={activeSnippet === "docker" ? "default" : "ghost"}
                    onClick={() => setActiveSnippet("docker")}
                  >
                    Docker 命令
                  </Button>
                  <Button
                    type="button"
                    size="xs"
                    variant={activeSnippet === "compose" ? "default" : "ghost"}
                    onClick={() => setActiveSnippet("compose")}
                  >
                    Compose 配置
                  </Button>
                  <Button
                    type="button"
                    size="xs"
                    variant={activeSnippet === "uv" ? "default" : "ghost"}
                    onClick={() => setActiveSnippet("uv")}
                  >
                    uv 命令
                  </Button>
                </div>
                <div className="flex items-center gap-2">
                  <CopyValueButton value={activeCode} label="复制当前配置" />
                  <Button
                    type="button"
                    size="xs"
                    variant="default"
                    disabled={exporting}
                    onClick={() => void handleExportBundle()}
                  >
                    {exporting ? <Spinner className="size-3" /> : <Download size={12} />}
                    {exporting ? "打包中…" : "导出离线包"}
                  </Button>
                  {onOpenConnectExisting && (
                    <Button type="button" size="xs" variant="ghost" onClick={onOpenConnectExisting}>
                      <Link2 size={12} />
                      启动后填入地址接入
                    </Button>
                  )}
                </div>
              </div>

              <pre className="m-0 max-h-56 overflow-auto rounded-lg border border-border bg-secondary px-(--sc-pad-box-x) py-(--sc-pad-box-y) font-mono text-xs text-foreground">
                {activeCode}
              </pre>
              <span className="text-xs text-muted-foreground">{plan.next_step_hint}</span>
            </div>
          ) : null}
        </div>
      )}
    </div>
  );
}

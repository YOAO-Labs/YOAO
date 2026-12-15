import { Pause, Play, RotateCw, StepForward } from "lucide-react";
import { PageSection } from "@/components/layout/PageSection";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { ResourceMachines } from "./ResourceMachines";
import { BrowserDiagnostics } from "./BrowserDiagnostics";
import { useMLBackendStats } from "./useMLBackendStats";
import { WINDOW_SAMPLES } from "./statsFrame";

const clock = new Intl.DateTimeFormat("zh-CN", {
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hourCycle: "h23",
});
const labels = {
  idle: "未连接",
  connecting: "正在连接",
  waiting: "等待首帧",
  live: "实时更新",
  closed: "连接中断",
  auth_failed: "无订阅权限",
} as const;
const hints = {
  idle: "返回此标签页后连接性能流。",
  connecting: "正在建立性能连接。",
  waiting: "连接已建立，正在等待第一份推理快照。",
  live: "已收到快照，没有推理服务上报。请检查服务是否已注册并启动。",
  closed: "性能连接已中断。网络恢复后可重新连接。",
  auth_failed: "性能订阅未获授权。请重新登录或联系管理员确认权限。",
};

export function PerformanceView() {
  const stream = useMLBackendStats();
  const { frames, status, paused, reduced } = stream;
  const last = frames[frames.length - 1];
  const live = status === "live";
  const label = live && paused ? (reduced ? "手动采样" : "更新已暂停") : labels[status];
  return (
    <>
      <PageSection
        title="推理资源"
        hints={[
          {
            kind: "help",
            label: "查看推理资源统计说明",
            content: "同一张物理 GPU 仅统计一次；展开服务行可查看该容器的资源趋势。",
          },
        ]}
        badge={
          <Badge
            dot
            variant={
              status === "auth_failed"
                ? "danger"
                : status === "closed"
                  ? "warning"
                  : live && !paused
                    ? "success"
                    : "outline"
            }
          >
            {label}
          </Badge>
        }
        actions={
          status === "closed" ? (
            <Button size="sm" onClick={stream.reconnect}>
              <RotateCw aria-hidden="true" />
              重新连接
            </Button>
          ) : live ? (
            <>
              {!reduced && (
                <Button size="sm" onClick={() => stream.setPaused(!paused)}>
                  {paused ? <Play aria-hidden="true" /> : <Pause aria-hidden="true" />}
                  {paused ? "继续更新" : "暂停更新"}
                </Button>
              )}
              {paused && (
                <Button size="sm" onClick={stream.sampleOnce}>
                  <StepForward aria-hidden="true" />
                  采样一次
                </Button>
              )}
            </>
          ) : undefined
        }
      >
        {(!live || !last?.backends.length) && (
          <p role="status" className="mb-4 text-sm text-muted-foreground">
            {hints[status]}
          </p>
        )}
        {last && (
          <>
            <div className="mb-4 flex flex-wrap gap-x-3 gap-y-1 text-xs text-muted-foreground tabular-nums">
              <span>
                {live ? "最近快照" : "保留的最后快照"}{" "}
                <time dateTime={last.timestamp}>{clock.format(Date.parse(last.timestamp))}</time>
              </span>
              <span>
                趋势保留最近 {WINDOW_SAMPLES} 份快照 · 当前 {frames.length} 份
              </span>
            </div>
            {last.backends.length > 0 && <ResourceMachines frames={frames} />}
          </>
        )}
      </PageSection>
      <BrowserDiagnostics />
    </>
  );
}

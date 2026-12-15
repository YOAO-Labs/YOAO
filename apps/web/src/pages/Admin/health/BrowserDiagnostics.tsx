import { useCallback, useState, useSyncExternalStore, type ReactNode } from "react";
import { Monitor } from "lucide-react";
import { Button } from "@/components/ui/Button";
import { InfoHint } from "@/components/ui/InfoHint";
import { useMediaQuery } from "@/hooks/useMediaQuery";
import { usePageVisible } from "@/hooks/usePageVisible";
import { useAuthStore } from "@/stores/authStore";
import { getTabMetrics, type TabMetrics } from "@/stores/tabMetrics";
import { useBrowserReadout } from "./useBrowserReadout";

const sampleTime = new Intl.DateTimeFormat("zh-CN", { dateStyle: "short", timeStyle: "medium" });

function Stat({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="min-w-0">
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className="mt-1 text-sm font-medium tabular-nums">{children}</dd>
    </div>
  );
}

function measurement(value: number | null | "unsupported", unit = "") {
  if (value === null) return "暂无样本";
  if (value === "unsupported") return "浏览器不支持";
  return `${value}${unit}`;
}

function ExpandedDiagnostics({ scope }: { scope: TabMetrics }) {
  const visible = usePageVisible();
  const reducedMotion = useMediaQuery("(prefers-reduced-motion: reduce)");
  const [mode, setMode] = useState<"live" | "paused" | "once">("live");
  const live = mode === "live" && !reducedMotion;
  const onSample = useCallback(() => {
    if (mode === "once") setMode("paused");
  }, [mode]);
  const readout = useBrowserReadout(scope, visible && (live || mode === "once"), onSample);
  const task = scope.lastTask;

  return (
    <>
      <div className="mt-2 flex flex-wrap items-center justify-end gap-2">
        <InfoHint
          kind="caution"
          label="查看浏览器诊断采样说明"
          content="帧率、JS 堆和长任务仅在展开且位于前台时采集；帧率来自当前健康页，不是工作台帧率。"
        />
        <div className="flex flex-wrap gap-2">
          {!reducedMotion && (
            <Button type="button" size="sm" onClick={() => setMode(live ? "paused" : "live")}>
              {live ? "暂停诊断更新" : "继续诊断更新"}
            </Button>
          )}
          {!live && (
            <Button
              type="button"
              size="sm"
              disabled={mode === "once"}
              onClick={() => setMode("once")}
            >
              {mode === "once" ? "正在采样" : "采样一次"}
            </Button>
          )}
        </div>
      </div>
      <dl className="mt-3 grid grid-cols-2 gap-4 sm:grid-cols-4">
        <Stat label="本页 FPS">{measurement(readout.fps)}</Stat>
        <Stat label="JS 堆">{measurement(readout.heapMiB, " MiB")}</Stat>
        <Stat label="API p95 · 近 60 秒">{measurement(readout.apiP95Ms, " ms")}</Stat>
        <Stat label="长任务 · 近 60 秒">{measurement(readout.longTasks, " 次")}</Stat>
        <Stat label="已记录的 WebSocket 重连">{readout.reconnects} 次</Stat>
        <Stat label="上次工作台任务">
          {task ? (
            <>
              <span className="break-all font-mono text-sm">{task.taskId}</span>
              <span className="block">{task.annotationCount} 个标注</span>
              <span className="block text-xs font-normal text-muted-foreground">
                采样于{" "}
                <time dateTime={new Date(task.sampledAt).toISOString()}>
                  {sampleTime.format(task.sampledAt)}
                </time>
              </span>
            </>
          ) : (
            "暂无任务样本"
          )}
        </Stat>
      </dl>
    </>
  );
}

function DiagnosticsDisclosure({ scope }: { scope: TabMetrics }) {
  const [open, setOpen] = useState(false);
  return (
    <details
      className="mt-7 border-t border-border pt-4"
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary className="cursor-pointer py-1 text-sm font-medium">
        <Monitor className="mx-1 inline-block" size={14} aria-hidden="true" />
        本标签页诊断
      </summary>
      {open && <ExpandedDiagnostics scope={scope} />}
    </details>
  );
}

export function BrowserDiagnostics() {
  const scope = useSyncExternalStore(useAuthStore.subscribe, getTabMetrics, () => null);
  return scope ? <DiagnosticsDisclosure key={scope.generation} scope={scope} /> : null;
}

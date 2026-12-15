import { useId, useState } from "react";
import { ChevronRight } from "lucide-react";
import { Badge } from "@/components/ui/Badge";
import { useMediaQuery } from "@/hooks/useMediaQuery";
import { isCpuFallback } from "@/utils/mlBackendCompute";
import { type Machine, type Service, serviceKey } from "./topology";
import { gib, Trend, unit } from "./trends";
import type { Report } from "./statsFrame";

function loadedCount(pool: Report["pool"]) {
  return pool?.current_size ?? pool?.loaded_keys?.length ?? pool?.loaded_variants?.length;
}

function ServiceDetails({ service, uncertain }: { service: Service; uncertain: boolean }) {
  const { report: r, samples } = service;
  const gpu = r.gpu_info;
  const images = loadedCount(r.pool);
  const videos = loadedCount(r.video_pool);
  const loaded =
    (images ?? 0) > 0 || (videos ?? 0) > 0
      ? true
      : (r.loaded ?? (images === 0 || videos === 0 ? false : null));
  const hasHostSamples =
    r.host?.container_cpu_percent != null ||
    r.host?.container_memory_percent != null ||
    samples.some(
      (sample) => sample?.container_cpu_percent != null || sample?.container_memory_percent != null,
    );
  return (
    <div className="health-detail-body">
      {r.state === "ok" && hasHostSamples ? (
        <div className="health-trends">
          <Trend
            label="容器 CPU"
            samples={samples}
            read={(s) => s.container_cpu_percent}
            suffix="%"
            ceiling={100}
            color={1}
          />
          <Trend
            label="容器内存"
            samples={samples}
            read={(s) => s.container_memory_percent}
            suffix="%"
            ceiling={100}
            color={4}
          />
        </div>
      ) : (
        <p className="text-sm text-muted-foreground">
          {r.state === "ok"
            ? "服务运行中，但未上报容器 CPU 或内存读数。"
            : "未收到容器样本。检查此服务的连接后再查看趋势。"}
        </p>
      )}
      <dl className="health-facts text-sm">
        <div>
          <dt>端点</dt>
          <dd className={r.url_host ? "font-mono" : undefined}>{r.url_host ?? "未上报"}</dd>
        </div>
        <div>
          <dt>模型</dt>
          <dd>
            {r.model_version ?? "未上报"} ·{" "}
            {loaded == null ? "装载情况未知" : loaded ? "已装载" : "已卸载"}
          </dd>
        </div>
        {!!r.bindings?.length && (
          <div>
            <dt>注册绑定</dt>
            <dd>
              {r.bindings.map((binding) => {
                const project = binding.project_display_id ?? binding.project_name;
                return (
                  <div key={binding.backend_id}>
                    {project ? `${project} · ` : ""}
                    {binding.backend_name}
                  </div>
                );
              })}
            </dd>
          </div>
        )}
        {(r.compute?.effective_device || r.compute?.effective_provider) && (
          <div>
            <dt>实际计算设备</dt>
            <dd>
              {[r.compute.effective_device, r.compute.effective_provider]
                .filter(Boolean)
                .join(" · ")}
            </dd>
          </div>
        )}
        {r.idle_unload_seconds != null && (
          <div>
            <dt>空闲卸载阈值</dt>
            <dd>{r.idle_unload_seconds} 秒</dd>
          </div>
        )}
        {r.last_request_age_seconds != null && (
          <div>
            <dt>最近请求</dt>
            <dd>{r.last_request_age_seconds} 秒前</dd>
          </div>
        )}
        {r.cache?.hit_rate != null && (
          <div>
            <dt>缓存命中</dt>
            <dd>{unit(r.cache.hit_rate * 100, "%")}</dd>
          </div>
        )}
        {gpu?.process_memory_mb != null && (
          <div>
            <dt>进程显存</dt>
            <dd>{gib(gpu.process_memory_mb)} GiB</dd>
          </div>
        )}
        {(gpu?.device_uuid || gpu?.mig_uuid) && (
          <div>
            <dt>设备</dt>
            <dd className="font-mono">
              {[gpu.device_uuid, gpu.mig_uuid !== gpu.device_uuid ? gpu.mig_uuid : null]
                .filter(Boolean)
                .join(" · ")}
            </dd>
          </div>
        )}
      </dl>
      {uncertain && gpu && (
        <div>
          <p className="mb-2 text-xs text-status-caution">
            设备身份待核对。以下是此端点的读数，不计入硬件总量。
          </p>
          <dl className="health-facts text-sm">
            {gpu.device_name && (
              <div>
                <dt>设备型号</dt>
                <dd>{gpu.device_name}</dd>
              </div>
            )}
            <div>
              <dt>利用率</dt>
              <dd>{unit(gpu.gpu_utilization_percent, "%")}</dd>
            </div>
            <div>
              <dt>显存占用 / 容量</dt>
              <dd>
                {unit(gpu.memory_used_mb, " MiB")} /{" "}
                {unit(gpu.memory_total_mb ?? gpu.total_memory_mb, " MiB")}
              </dd>
            </div>
            <div>
              <dt>温度</dt>
              <dd>{unit(gpu.gpu_temperature_celsius, " °C")}</dd>
            </div>
            <div>
              <dt>功耗</dt>
              <dd>{unit(gpu.gpu_power_watts, " W")}</dd>
            </div>
          </dl>
        </div>
      )}
    </div>
  );
}

function ServiceRow({
  service,
  uncertain,
  reduced,
}: {
  service: Service;
  uncertain: boolean;
  reduced: boolean;
}) {
  const { report: r } = service;
  const panelId = useId();
  const [phase, setPhase] = useState<"closed" | "open" | "closing">("closed");
  const open = phase === "open";
  const name = r.backend_name ?? r.backend_id;
  const offline = r.state === "error";
  const fallback = isCpuFallback(r.compute);
  return (
    <>
      <tr className="health-service-row" data-open={open}>
        <td>
          <button
            type="button"
            className="health-disclosure"
            aria-expanded={open}
            aria-controls={panelId}
            onClick={() => setPhase(open ? (reduced ? "closed" : "closing") : "open")}
          >
            <ChevronRight aria-hidden="true" size={15} />
            <span>{name}</span>
          </button>
        </td>
        <td>
          <Badge
            variant={
              offline ? "danger" : r.state !== "ok" ? "outline" : fallback ? "warning" : "success"
            }
          >
            {offline ? "离线" : r.state !== "ok" ? "状态未知" : fallback ? "已回退 CPU" : "运行中"}
          </Badge>
        </td>
        <td className="tabular-nums">{unit(r.host?.container_cpu_percent, "%")}</td>
        <td className="tabular-nums">{unit(r.host?.container_memory_percent, "%")}</td>
      </tr>
      <tr aria-hidden={!open}>
        <td colSpan={4} className="health-detail-cell">
          <div
            id={panelId}
            className="health-detail-panel"
            data-open={open}
            inert={!open}
            onTransitionEnd={(e) => {
              if (
                phase === "closing" &&
                e.target === e.currentTarget &&
                e.propertyName === "grid-template-rows"
              )
                setPhase("closed");
            }}
          >
            <div>
              {phase !== "closed" && <ServiceDetails service={service} uncertain={uncertain} />}
            </div>
          </div>
        </td>
      </tr>
    </>
  );
}

export function ServiceTable({ machine }: { machine: Machine }) {
  const reduced = useMediaQuery("(prefers-reduced-motion: reduce)");
  return (
    <table
      className="health-services w-full table-fixed text-sm"
      aria-label={`${machine.id ?? "位置未确认"}的服务实例`}
    >
      <colgroup>
        <col className="health-name-column" />
        <col className="health-state-column" />
        <col />
        <col />
      </colgroup>
      <thead>
        <tr>
          <th scope="col">推理服务</th>
          <th scope="col">状态</th>
          <th scope="col">
            <span className="health-container-prefix">容器 </span>CPU
          </th>
          <th scope="col">
            <span className="health-container-prefix">容器</span>内存
          </th>
        </tr>
      </thead>
      <tbody>
        {machine.services.map((s) => (
          <ServiceRow
            key={serviceKey(s.report)}
            service={s}
            uncertain={s.uncertainDevice}
            reduced={reduced}
          />
        ))}
      </tbody>
    </table>
  );
}

import { useMemo, useState } from "react";
import { Cpu, Server } from "lucide-react";
import { summarize } from "./topology";
import type { Frame } from "./statsFrame";
import { ServiceTable } from "./service-table";
import { DeviceTrends } from "./trends";
import "./performance.css";

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div className="min-w-0">
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className="mt-1 text-sm font-medium tabular-nums">{value}</dd>
    </div>
  );
}

export function ResourceMachines({ frames }: { frames: readonly Frame[] }) {
  const { machines, nodes, boards, serviceCount } = useMemo(() => summarize(frames), [frames]);
  const [selected, setSelected] = useState("");
  const filter = nodes > 1 && machines.some((m) => m.id === selected) ? selected : "";
  return (
    <>
      <div className="mb-6 flex flex-wrap items-end justify-between gap-3 border-b border-border pb-4">
        <dl className="flex flex-wrap items-end gap-x-8 gap-y-2">
          <Stat label="已确认宿主机" value={`${nodes} 台`} />
          <Stat label="物理 GPU" value={`${boards.size} 张`} />
          <Stat label="推理服务" value={`${serviceCount} 个`} />
        </dl>
        {nodes > 1 && (
          <label className="grid gap-1 text-xs text-muted-foreground">
            宿主机范围
            <select
              value={filter}
              onChange={(e) => setSelected(e.target.value)}
              className="health-host-select rounded-md border border-input bg-background px-2 py-1 text-sm text-foreground"
            >
              <option value="">全部宿主机</option>
              {machines
                .filter((m) => m.id !== null)
                .map((m) => (
                  <option key={m.id} value={m.id ?? ""}>
                    {m.id}
                  </option>
                ))}
            </select>
          </label>
        )}
      </div>
      <div className="space-y-8">
        {machines
          .filter((m) => !filter || m.id === filter || m.id === null)
          .map((m) => (
            <section key={m.id ?? ""} aria-label={m.id ?? "宿主机未确认"}>
              <div className="flex flex-wrap items-center gap-2">
                <Server size={16} aria-hidden="true" />
                <h3 className="min-w-0 break-all text-sm font-semibold">
                  {m.id ?? "宿主机未确认"}
                </h3>
                <span className="text-xs text-muted-foreground">{m.services.length} 个服务</span>
              </div>
              {!m.id && (
                <p className="mt-1 text-xs text-status-caution">
                  {m.conflict ? "设备或宿主机标识冲突。" : "缺少宿主机标识。"}
                  以下端点不计入机器数，也不按地址或 GPU 型号合并。
                </p>
              )}
              {m.boards.map((board) => (
                <div key={board.uuid} className="mt-4 border-b border-border pb-4">
                  <h4 className="mb-3 flex flex-wrap items-center gap-2 text-sm font-medium">
                    <Cpu size={15} aria-hidden="true" />
                    {board.name}
                    <span className="break-all font-mono text-xs font-normal text-muted-foreground">
                      {board.uuid}
                    </span>
                  </h4>
                  {board.whole.samples.some(Boolean) ? (
                    <DeviceTrends track={board.whole} />
                  ) : (
                    <p className="text-xs text-muted-foreground">
                      未收到整卡读数，不合计分区的显存、温度或功耗。
                    </p>
                  )}
                  {[...board.slices].map(([uuid, track]) => (
                    <div key={uuid} className="mt-4">
                      <h5 className="mb-2 break-all text-sm font-medium">
                        MIG 分区 <span className="font-mono text-xs">{uuid}</span>
                      </h5>
                      <DeviceTrends track={track} slice />
                    </div>
                  ))}
                </div>
              ))}
              {[...m.unparentedSlices].map(([uuid, reading]) => (
                <div key={uuid} className="mt-4">
                  <h4 className="mb-2 break-all text-sm font-medium">
                    MIG 分区 <span className="font-mono text-xs">{uuid}</span>
                  </h4>
                  <p className="mb-2 text-xs text-muted-foreground">
                    未上报父卡 UUID，不计入物理 GPU 数量。
                  </p>
                  <DeviceTrends track={reading} slice />
                </div>
              ))}
              <h4 className="mt-4 mb-2 text-sm font-medium">服务明细</h4>
              <ServiceTable machine={m} />
            </section>
          ))}
      </div>
    </>
  );
}

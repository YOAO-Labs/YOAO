import { useMemo, useState } from "react";
import { Cpu, Server } from "lucide-react";
import { FilterCombobox, type FilterComboboxOption } from "@/components/filters/FilterCombobox";
import { summarize } from "./topology";
import type { Frame } from "./statsFrame";
import { ServiceTable } from "./service-table";
import { DeviceTrends, gib } from "./trends";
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
  const hostOptions = useMemo<FilterComboboxOption[]>(
    () =>
      machines
        .filter((m): m is typeof m & { id: string } => m.id !== null)
        .map((m) => ({ value: m.id, label: m.id })),
    [machines],
  );
  return (
    <>
      <div className="mb-6 flex flex-wrap items-center justify-between gap-3 border-b border-border pb-4">
        <dl className="flex flex-wrap items-end gap-x-8 gap-y-2">
          <Stat label="已确认宿主机" value={`${nodes} 台`} />
          <Stat label="物理 GPU" value={`${boards.size} 张`} />
          <Stat label="推理服务" value={`${serviceCount} 个`} />
        </dl>
        {nodes > 1 && (
          <FilterCombobox
            label="宿主机范围"
            placeholder="全部宿主机"
            options={hostOptions}
            value={filter || null}
            emptyValue=""
            onValueChange={(next) => setSelected(next ?? "")}
            className="w-56"
          />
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
                    {!board.whole.samples.some(Boolean) && board.capacityMb != null && (
                      <span className="text-xs font-normal text-muted-foreground tabular-nums">
                        显存容量 {gib(board.capacityMb)} GiB
                      </span>
                    )}
                  </h4>
                  {board.whole.samples.some(Boolean) ? (
                    <DeviceTrends track={board.whole} capacityMb={board.capacityMb} />
                  ) : (
                    <p className="text-xs text-muted-foreground">
                      {board.slices.size > 0
                        ? "未收到整卡读数，不合计分区的显存、温度或功耗。"
                        : "该服务未上报实时 GPU 利用率、显存、温度或功耗读数。"}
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

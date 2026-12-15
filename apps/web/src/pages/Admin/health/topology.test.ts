import { describe, expect, it } from "vitest";
import { summarize } from "./topology";
import type { Frame, Report } from "./statsFrame";

const at = "2026-12-03T06:32:18Z";
const sam: Report = {
  backend_id: "sam",
  backend_name: "分割",
  node_id: "gpu-east",
  state: "ok",
  gpu_info: {
    device_name: "A10",
    device_uuid: "GPU-one",
    memory_total_mb: 24576,
    memory_used_mb: 12000,
  },
  host: { container_cpu_percent: 12 },
};
const yolo: Report = {
  ...sam,
  backend_id: "detector",
  backend_name: "检测",
  gpu_info: { ...sam.gpu_info, device_uuid: "GPU-ONE", memory_used_mb: 14000 },
  host: { container_cpu_percent: 71 },
};
const frame = (...backends: Report[]): Frame => ({ timestamp: at, backends });

describe("按主机、物理 GPU 和服务区分采样", () => {
  it("同一卡每帧只取最新的有效读数，等时按稳定 ID；不累加容器百分比", () => {
    const summary = summarize([
      frame(
        { ...sam, timestamp: "2026-12-03T07:00:00+02:00" },
        { ...yolo, timestamp: "2026-12-03T06:00:00Z" },
      ),
      frame(yolo, sam),
    ]);
    expect(summary.nodes).toBe(1);
    expect(summary.serviceCount).toBe(2);
    expect([...summary.boards.keys()]).toEqual(["GPU-one"]);
    const track = summary.boards.get("GPU-one")!.whole;
    expect(track.samples.map((g) => g?.memory_used_mb)).toEqual([14000, 14000]);
    expect(track.latest?.memory_total_mb).toBe(24576);
    expect(track.source).toBe("检测");
    expect(summary.machines[0].services.map((s) => s.samples[0]?.container_cpu_percent)).toEqual([
      71, 12,
    ]);
  });
  it("失联服务不掩盖另一来源；缺测留空，真实零保留，迟到无效时间不覆盖", () => {
    const down = { ...sam, state: "error" };
    const board = summarize([
      frame(down, { ...yolo, state: "error" }),
      frame(down, { ...yolo, gpu_info: { ...yolo.gpu_info, memory_used_mb: 0 } }),
      frame({ ...sam, timestamp: "invalid" }, yolo),
    ]).boards.get("GPU-one")!;
    expect(board.whole.samples.map((g) => g?.memory_used_mb ?? null)).toEqual([null, 0, 14000]);
    expect(board.whole.source).toBe("检测");
  });
  it.each([
    ["gpu-east", 1],
    ["gpu-west", 2],
  ] as const)("相同型号、不同设备：%s 不混合两张卡", (node, count) => {
    const result = summarize([
      frame(sam, {
        ...yolo,
        node_id: node,
        gpu_info: { ...yolo.gpu_info, device_uuid: "GPU-two" },
      }),
    ]);
    expect(result.nodes).toBe(count);
    expect(result.boards.size).toBe(2);
  });
  it("两个 MIG 只计一张父卡；无父 UUID 的 MIG 不冒充整卡", () => {
    const result = summarize([
      frame(
        { ...sam, gpu_info: { ...sam.gpu_info, mig_uuid: "MIG-1" } },
        { ...yolo, gpu_info: { ...yolo.gpu_info, mig_uuid: "MIG-2" } },
        { ...sam, backend_id: "ocr", gpu_info: { device_uuid: "MIG-3", memory_used_mb: 109 } },
      ),
    ]);
    const board = result.machines[0].boards[0];
    expect(result.boards.size).toBe(1);
    expect(board.whole.latest).toBeNull();
    expect([...board.slices.values()].map((t) => t.latest?.memory_used_mb)).toEqual([12000, 14000]);
    expect(result.machines[0].unparentedSlices.get("MIG-3")?.latest?.memory_used_mb).toBe(109);
  });
  it("无主机 ID 的同卡去重，但不按地址推断机器；CPU 与无 UUID 的 GPU 保留各自读数", () => {
    const result = summarize([
      frame(
        { ...sam, node_id: undefined },
        { ...yolo, node_id: undefined },
        { ...sam, backend_id: "legacy", gpu_info: { device_name: "A10", memory_total_mb: 24576 } },
        { ...yolo, backend_id: "cpu", gpu_info: null },
      ),
    ]);
    expect(result.nodes).toBe(1);
    expect(result.serviceCount).toBe(4);
    expect(result.boards.size).toBe(1);
    expect(result.machines.find((m) => !m.id)?.services).toHaveLength(2);
    expect(
      result.machines.find((m) => m.id)?.services.find((s) => s.report.backend_id === "legacy")
        ?.uncertainDevice,
    ).toBe(true);
  });
  it.each([{ node_id: "gpu-west" }, { node_id: null, node_identity_conflict: true }])(
    "声明冲突不向同卡其他端点传播归属",
    (claim) => {
      const result = summarize([frame(sam, { ...yolo, ...claim })]);
      expect(result.nodes).toBe(0);
      expect(result.boards.size).toBe(0);
      expect(result.machines[0].conflict).toBe(true);
      expect(result.machines[0].services.map((s) => s.report.gpu_info?.memory_used_mb)).toEqual([
        14000, 12000,
      ]);
    },
  );
  it("仅上报显存容量时不伪造动态样本，并从同卡其他服务补全设备型号", () => {
    const capacityOnly: Report = {
      backend_id: "ocr",
      backend_name: "rapidocr",
      node_id: "gpu-node-17",
      state: "ok",
      gpu_info: {
        device_uuid: "GPU-4060",
        total_memory_mb: 8188,
        uuid_source: "observed",
      },
    };
    const namedOnSameCard: Report = {
      backend_id: "det",
      backend_name: "yolo",
      node_id: "gpu-node-17",
      state: "ok",
      gpu_info: {
        device_uuid: "GPU-4060",
        device_name: "RTX 4060",
        memory_total_mb: 8188,
        uuid_source: "observed",
      },
    };
    const single = summarize([frame(capacityOnly)]);
    const singleBoard = single.boards.get("GPU-4060")!;
    expect(singleBoard.name).toBe("GPU");
    expect(singleBoard.capacityMb).toBe(8188);
    expect(singleBoard.whole.samples).toEqual([null]);

    const combined = summarize([frame(capacityOnly, namedOnSameCard)]);
    expect(combined.boards.get("GPU-4060")!.name).toBe("RTX 4060");
  });
});

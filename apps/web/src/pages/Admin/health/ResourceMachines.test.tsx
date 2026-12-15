import { fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { ResourceMachines } from "./ResourceMachines";
import type { Report } from "./statsFrame";

const at = "2026-12-03T06:00:00Z";
const source: Report = {
  backend_id: "reg-detection",
  backend_name: "目标检测",
  url_host: "inference:8003",
  node_id: "east",
  state: "ok",
  bindings: [
    { backend_id: "a", backend_name: "检测主服务", project_display_id: "P-22" },
    { backend_id: "b", backend_name: "巡检模型", project_name: "轨道巡检" },
  ],
  gpu_info: {
    device_uuid: "GPU-a10",
    device_name: "A10",
    memory_used_mb: 12288,
    memory_total_mb: 24576,
    gpu_utilization_percent: 0,
    gpu_temperature_celsius: null,
    process_memory_mb: 1024,
  },
  host: { container_cpu_percent: 180, container_memory_percent: 12 },
  compute: { configured_device: "cuda:0", effective_device: "cpu" },
  loaded: true,
  model_version: "det-v2",
  last_request_age_seconds: 3,
  cache: { hit_rate: 0.75 },
};
const frame = (...backends: Report[]) => [{ timestamp: at, backends }];

describe("推理资源表", () => {
  it("画一套整卡趋势，保留两个服务；展开后只显示所选端点的绑定和负载", () => {
    render(
      <ResourceMachines
        frames={frame(source, {
          backend_id: "reg-sam",
          backend_name: "分割服务",
          state: "ok",
          node_id: "east",
          gpu_info: { ...source.gpu_info },
          host: { container_cpu_percent: 3 },
        })}
      />,
    );
    expect(screen.queryByRole("combobox")).not.toBeInTheDocument();
    expect(screen.getAllByRole("figure")).toHaveLength(4);
    expect(
      within(screen.getByRole("figure", { name: "GPU 利用率趋势" })).getByText("0%"),
    ).toBeInTheDocument();
    expect(
      within(screen.getByRole("figure", { name: "温度趋势" })).getByText("未上报"),
    ).toBeInTheDocument();
    expect(screen.getByText("已回退 CPU")).toBeInTheDocument();
    const detail = screen.getByRole("button", { name: "目标检测" });
    fireEvent.click(detail);
    expect(detail).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByRole("figure", { name: "容器 CPU趋势" })).toHaveTextContent("180%");
    expect(screen.getByText("P-22 · 检测主服务")).toBeInTheDocument();
    expect(screen.getByText("轨道巡检 · 巡检模型")).toBeInTheDocument();
    expect(screen.getByText("1 GiB")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "分割服务" })).toHaveAttribute(
      "aria-expanded",
      "false",
    );
  });
  it("机器消失时不保留不可见筛选；CPU 服务与未确认的设备不画整卡趋势", async () => {
    const user = userEvent.setup();
    const cpu = {
      ...source,
      gpu_info: null,
      node_id: "west",
      backend_id: "cpu",
      backend_name: "OCR",
    };
    const legacy = {
      ...source,
      node_id: undefined,
      gpu_info: { ...source.gpu_info, physical_device_token: "GPU-a10" },
    };
    const { rerender } = render(<ResourceMachines frames={frame(source, cpu)} />);
    await user.click(screen.getByRole("combobox", { name: "宿主机范围" }));
    await user.click(await screen.findByRole("option", { name: "west" }));
    expect(screen.queryByRole("button", { name: "目标检测" })).not.toBeInTheDocument();
    rerender(<ResourceMachines frames={frame(legacy)} />);
    expect(screen.getByRole("heading", { name: "宿主机未确认" })).toBeInTheDocument();
    expect(screen.queryByRole("figure")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "目标检测" }));
    expect(screen.getByText(/设备身份待核对/)).toBeInTheDocument();
    expect(screen.getByText("12,288 MiB / 24,576 MiB")).toBeInTheDocument();
  });
  it("无 MIG 分区且仅上报显存容量时显示非分区提示与显存容量，并区分运行中未上报容器指标与离线连接提示", () => {
    const rapidocr: Report = {
      backend_id: "reg-ocr",
      backend_name: "rapidocr",
      url_host: "172.26.1.17:18105",
      node_id: "gpu-node-17",
      state: "ok",
      gpu_info: {
        device_uuid: "GPU-4060",
        total_memory_mb: 8188,
        uuid_source: "observed",
      },
      host: null,
    };
    const offline: Report = {
      backend_id: "reg-offline",
      backend_name: "offline-svc",
      node_id: "gpu-node-17",
      state: "error",
      gpu_info: null,
      host: null,
    };
    render(<ResourceMachines frames={frame(rapidocr, offline)} />);
    expect(screen.getByText("显存容量 8 GiB")).toBeInTheDocument();
    expect(
      screen.getByText("该服务未上报实时 GPU 利用率、显存、温度或功耗读数。"),
    ).toBeInTheDocument();
    expect(screen.queryByText(/不合计分区/)).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "rapidocr" }));
    expect(screen.getByText("服务运行中，但未上报容器 CPU 或内存读数。")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "offline-svc" }));
    expect(screen.getByText("未收到容器样本。检查此服务的连接后再查看趋势。")).toBeInTheDocument();
  });
  it("存在 MIG 分区且无整卡读数时保留不合计分区提示", () => {
    const migSlice: Report = {
      ...source,
      backend_id: "reg-mig",
      backend_name: "mig-svc",
      gpu_info: {
        ...source.gpu_info,
        device_uuid: "GPU-a10",
        mig_uuid: "MIG-1",
      },
    };
    render(<ResourceMachines frames={frame(migSlice)} />);
    expect(screen.getByText("未收到整卡读数，不合计分区的显存、温度或功耗。")).toBeInTheDocument();
  });
});

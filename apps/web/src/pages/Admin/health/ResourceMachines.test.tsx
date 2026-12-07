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
});

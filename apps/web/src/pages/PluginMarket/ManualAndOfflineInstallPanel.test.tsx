import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  adminPluginBundlesApi,
  type ManualBundlePlanOut,
  type OfflineBundleExportJobOut,
} from "@/api/adminPluginBundles";
import { ManualAndOfflineInstallPanel } from "./ManualAndOfflineInstallPanel";

vi.mock("@/api/adminPluginBundles", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/api/adminPluginBundles")>();
  return {
    ...actual,
    adminPluginBundlesApi: {
      ...actual.adminPluginBundlesApi,
      getManualPlan: vi.fn(),
      createExport: vi.fn(),
      getExport: vi.fn(),
      cancelExport: vi.fn(),
      downloadExport: vi.fn(),
    },
  };
});

function buildMockPlan(overrides: Partial<ManualBundlePlanOut> = {}): ManualBundlePlanOut {
  const digest = "a".repeat(64);
  const weightDigest = "b".repeat(64);
  return {
    plugin_id: "rapidocr",
    plugin_version: "1.4.0",
    plugin_license: "Apache-2.0",
    execution_mode: "container",
    resolved_image: `ghcr.io/yoao-labs/rapidocr@sha256:${digest}`,
    device: "cpu",
    target_arch: "amd64",
    host_port: 8005,
    container_port: 8000,
    uv_source_dir: "plugins/rapidocr",
    selected_extras: [],
    system_dependencies: [],
    uv_entrypoint: ["python", "-m", "rapidocr_plugin.serve"],
    uv_lockfile_name: "uv.lock",
    uv_lockfile_sha256: "c".repeat(64),
    python_requirement: ">=3.11",
    runtime_prerequisites: {
      os: "linux",
      target_arch: "amd64",
      expected_uname_m: ["x86_64", "amd64"],
      execution_mode: "container",
      device: "cpu",
      required_commands: ["bash", "sha256sum", "docker"],
      container_runtime: { docker: ">=24.0", pull_policy: "never" },
      python_runtime: null,
      gpu_driver_required: false,
      network_access_required: false,
    },
    docker_command: `docker run -d -p 8005:8000 ghcr.io/yoao-labs/rapidocr@sha256:${digest}`,
    compose_yaml: `services:\n  yoao-manual-rapidocr:\n    image: ghcr.io/yoao-labs/rapidocr@sha256:${digest}`,
    uv_command:
      "cd plugins/rapidocr && UV_PROJECT_ENVIRONMENT=.venv uv sync --locked --no-dev && .venv/bin/python -m rapidocr_plugin.serve --host 0.0.0.0 --port 8005",
    redistributable_weights: [
      {
        path: "models/det.onnx",
        target_path: "data/models/det.onnx",
        sha256: weightDigest,
        size_bytes: 2048,
        license: "Apache-2.0",
        redistributable: true,
        preparation_hint: null,
        acquisition_instructions: null,
      },
    ],
    restricted_weights: [],
    planned_files: [
      {
        path: "image.tar",
        role: "container_image_archive",
        size_bytes: null,
        sha256: digest,
        license: "Apache-2.0",
        included: true,
      },
      {
        path: "data/models/det.onnx",
        role: "redistributable_weight",
        size_bytes: 2048,
        sha256: weightDigest,
        license: "Apache-2.0",
        included: true,
      },
    ],
    complete: true,
    completeness_status: "complete",
    contains_platform_secrets: false,
    next_step_hint: "启动后填写 IP:8005 即可接入",
    ...overrides,
  };
}

describe("ManualAndOfflineInstallPanel", () => {
  const originalCreateObjectURL = URL.createObjectURL;
  const originalRevokeObjectURL = URL.revokeObjectURL;

  beforeEach(() => {
    vi.clearAllMocks();
    URL.createObjectURL = vi.fn(() => "blob:mock-offline-bundle");
    URL.revokeObjectURL = vi.fn();
  });

  afterEach(() => {
    URL.createObjectURL = originalCreateObjectURL;
    URL.revokeObjectURL = originalRevokeObjectURL;
  });

  it("renders accessible controls, shared commands, file breakdown, and completes Runner-streamed export", async () => {
    const plan = buildMockPlan();
    vi.mocked(adminPluginBundlesApi.getManualPlan).mockResolvedValue(plan);

    const runningJob: OfflineBundleExportJobOut = {
      id: "11111111-2222-3333-4444-555555555555",
      status: "running",
      phase: "exporting_artifacts",
      progress_percent: 45,
      created_at: "2026-12-18T10:00:00Z",
      updated_at: "2026-12-18T10:00:01Z",
      deployment: "local",
      runner_id: "runner-1",
      plugin_id: "rapidocr",
      execution_mode: "container",
      target_arch: "amd64",
      device: "cpu",
      host_port: 8005,
      container_port: 8000,
      acknowledge_restricted_weights: false,
      complete: true,
      completeness_status: "complete",
      cancel_requested: false,
      archive_filename: "yoao-offline-rapidocr-container-amd64.tar.gz",
      events: [
        {
          at: "2026-12-18T10:00:01Z",
          phase: "exporting_artifacts",
          message: "正在流式导出 image.tar",
          kind: "info",
        },
      ],
    };

    const succeededJob: OfflineBundleExportJobOut = {
      ...runningJob,
      status: "succeeded",
      phase: "complete",
      progress_percent: 100,
      archive_size_bytes: 1048576,
      archive_sha256: "d".repeat(64),
      manifest: {
        schema_version: 1,
        selected_extras: [],
        system_dependencies: [],
        plugin_id: "rapidocr",
        plugin_version: "1.4.0",
        plugin_license: "Apache-2.0",
        execution_mode: "container",
        target_arch: "amd64",
        device: "cpu",
        resolved_image: plan.resolved_image,
        host_port: 8005,
        container_port: 8000,
        complete: true,
        completeness_status: "complete",
        contains_platform_secrets: false,
        runtime_prerequisites: plan.runtime_prerequisites,
        included_files: [
          {
            path: "image.tar",
            size_bytes: 1046528,
            sha256: "e".repeat(64),
            license: "Apache-2.0",
          },
          {
            path: "data/models/det.onnx",
            size_bytes: 2048,
            sha256: "b".repeat(64),
            license: "MIT",
          },
        ],
        redistributable_weights: plan.redistributable_weights,
        restricted_weights: [],
      },
    };

    vi.mocked(adminPluginBundlesApi.createExport).mockResolvedValue(runningJob);
    vi.mocked(adminPluginBundlesApi.getExport).mockResolvedValue(succeededJob);
    vi.mocked(adminPluginBundlesApi.downloadExport).mockResolvedValue(
      new Blob(["tar-gz-stream"], { type: "application/gzip" }),
    );
    const onConnect = vi.fn();
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});

    render(
      <ManualAndOfflineInstallPanel
        pluginId="rapidocr"
        imageRef="ghcr.io/yoao-labs/rapidocr:cpu"
        onOpenConnectExisting={onConnect}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: /自行安装命令与离线交付包/ }));

    await waitFor(() => {
      expect(adminPluginBundlesApi.getManualPlan).toHaveBeenCalledWith(
        expect.objectContaining({
          plugin_id: "rapidocr",
          execution_mode: "container",
          target_arch: "amd64",
          device: "cpu",
          host_port: 8005,
        }),
      );
    });

    const archControl = screen.getByLabelText("目标架构");
    const archHintId = archControl.getAttribute("aria-describedby");
    expect(archHintId).toBeTruthy();
    expect(document.getElementById(archHintId!)?.textContent).toContain("CPU 架构");

    expect(screen.getByText("完整包")).toBeTruthy();
    expect(screen.getByText("image.tar")).toBeTruthy();
    expect(screen.getByText("data/models/det.onnx")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "uv 命令" }));
    expect(screen.getByText(/rapidocr_plugin\.serve/)).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: /启动后填入地址接入/ }));
    expect(onConnect).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("button", { name: "导出离线包" }));
    await waitFor(() => {
      expect(adminPluginBundlesApi.createExport).toHaveBeenCalledWith(
        expect.objectContaining({
          plugin_id: "rapidocr",
          acknowledge_restricted_weights: false,
        }),
      );
    });

    expect(screen.getByRole("progressbar", { name: "离线交付包导出进度" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "取消导出" })).toBeTruthy();

    await waitFor(
      () => {
        expect(adminPluginBundlesApi.downloadExport).toHaveBeenCalledWith(
          runningJob.id,
          expect.objectContaining({ signal: expect.any(AbortSignal) }),
        );
      },
      { timeout: 2500 },
    );

    expect(screen.getByText("MIT")).toBeTruthy();
    expect(screen.getAllByText("已校验入包").length).toBeGreaterThanOrEqual(2);
    expect(clickSpy).toHaveBeenCalledTimes(1);
    clickSpy.mockRestore();
  });

  it("previews the pinned source and uses the matched Python for an offline uv export", async () => {
    vi.mocked(adminPluginBundlesApi.getManualPlan)
      .mockResolvedValueOnce(buildMockPlan())
      .mockResolvedValueOnce(
        buildMockPlan({
          execution_mode: "uv_venv",
          resolved_image: null,
          source_tree_sha256: "e".repeat(64),
          target_python_version: "3.11.9",
          selected_extras: ["cpu"],
          system_dependencies: ["libgl1"],
        }),
      );
    vi.mocked(adminPluginBundlesApi.createExport).mockRejectedValueOnce(new Error("节点不可用"));
    render(<ManualAndOfflineInstallPanel pluginId="rapidocr" imageRef="registry/rapidocr:cpu" />);
    fireEvent.click(screen.getByRole("button", { name: /自行安装命令与离线交付包/ }));
    await screen.findByText("完整包");
    fireEvent.click(screen.getByRole("combobox", { name: "交付运行方式" }));
    fireEvent.click(screen.getByRole("option", { name: "uv 独立环境" }));
    expect(await screen.findByText(`源码 SHA-256：${"e".repeat(64)}`)).toBeInTheDocument();
    expect(screen.getByText("可选依赖：cpu")).toBeInTheDocument();
    expect(screen.getByText("系统依赖：libgl1")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "导出离线包" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("节点不可用");
    expect(adminPluginBundlesApi.createExport).toHaveBeenCalledWith({
      plugin_id: "rapidocr",
      execution_mode: "uv_venv",
      device: "cpu",
      target_os: "linux",
      target_arch: "amd64",
      target_python_version: "3.11.9",
      host_port: 8005,
      acknowledge_restricted_weights: false,
    });
  });

  it("requires explicit user confirmation for restricted weights and supports cancelling an export", async () => {
    const restrictedSha = "f".repeat(64);
    vi.mocked(adminPluginBundlesApi.getManualPlan).mockResolvedValue(
      buildMockPlan({
        complete: false,
        completeness_status: "incomplete_restricted_weights",
        restricted_weights: [
          {
            path: "models/proprietary.safetensors",
            target_path: "data/models/proprietary.safetensors",
            sha256: restrictedSha,
            size_bytes: 4096,
            license: "NonCommercial-1.0",
            redistributable: false,
            preparation_hint: "请从上游授权页下载后放入 data/models/proprietary.safetensors",
            acquisition_instructions:
              "请从上游授权页下载后放入 data/models/proprietary.safetensors",
          },
        ],
      }),
    );

    const queuedJob: OfflineBundleExportJobOut = {
      id: "99999999-8888-7777-6666-555555555555",
      status: "running",
      phase: "packaging",
      progress_percent: 60,
      created_at: "2026-12-18T10:00:00Z",
      updated_at: "2026-12-18T10:00:01Z",
      deployment: "local",
      runner_id: "runner-1",
      plugin_id: "rapidocr",
      execution_mode: "container",
      target_arch: "amd64",
      device: "cpu",
      host_port: 8005,
      container_port: 8000,
      acknowledge_restricted_weights: true,
      complete: false,
      completeness_status: "incomplete_restricted_weights",
      cancel_requested: false,
      archive_filename: "yoao-offline-rapidocr-container-amd64.tar.gz",
      events: [],
    };
    vi.mocked(adminPluginBundlesApi.createExport).mockResolvedValue(queuedJob);
    vi.mocked(adminPluginBundlesApi.getExport).mockResolvedValue(queuedJob);
    vi.mocked(adminPluginBundlesApi.cancelExport).mockResolvedValue({
      ...queuedJob,
      status: "cancelled",
      phase: "cancelled",
      cancel_requested: true,
      error: "用户已取消离线包导出并回收临时文件",
    });

    render(<ManualAndOfflineInstallPanel pluginId="rapidocr" />);
    fireEvent.click(screen.getByRole("button", { name: /自行安装命令与离线交付包/ }));

    await waitFor(() => {
      expect(screen.getByText("不完整包（缺受限权重）")).toBeTruthy();
    });
    expect(screen.getByText(/NonCommercial-1\.0/)).toBeTruthy();

    const exportBtn = screen.getByRole("button", { name: "导出离线包" });
    expect((exportBtn as HTMLButtonElement).disabled).toBe(true);

    const ackCheckbox = screen.getByRole("checkbox", {
      name: /我已知晓导出包不包含上述受限权重/,
    });
    fireEvent.click(ackCheckbox);
    expect((exportBtn as HTMLButtonElement).disabled).toBe(false);

    fireEvent.click(exportBtn);
    await waitFor(() => {
      expect(adminPluginBundlesApi.createExport).toHaveBeenCalledWith(
        expect.objectContaining({
          acknowledge_restricted_weights: true,
        }),
      );
    });

    const cancelBtn = await screen.findByRole("button", { name: "取消导出" });
    await act(async () => {
      fireEvent.click(cancelBtn);
    });
    expect(adminPluginBundlesApi.cancelExport).toHaveBeenCalledWith(queuedJob.id);
    expect(screen.getByText("已取消导出并清理临时文件")).toBeTruthy();
  });

  it("renders accessible target OS selector and shows unsupported-target error without asking for source directory", async () => {
    vi.mocked(adminPluginBundlesApi.getManualPlan).mockRejectedValueOnce(
      new Error("插件 yolo 不支持目标操作系统 darwin（已发布目标：container:linux/amd64/cuda）。"),
    );

    render(<ManualAndOfflineInstallPanel pluginId="yolo" />);
    fireEvent.click(screen.getByRole("button", { name: /自行安装命令与离线交付包/ }));

    const osControl = screen.getByLabelText("目标操作系统");
    expect(osControl).toHaveAccessibleDescription(/目标.*系统/);

    await waitFor(() => {
      expect(adminPluginBundlesApi.getManualPlan).toHaveBeenCalledWith(
        expect.objectContaining({
          plugin_id: "yolo",
          target_os: "linux",
          target_arch: "amd64",
        }),
      );
    });

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("不支持目标操作系统 darwin");
    expect(screen.queryByLabelText(/源码目录/)).toBeNull();

    const archControl = screen.getByLabelText("目标架构");
    expect(archControl.textContent).toContain("linux/amd64 (x86_64)");
    vi.mocked(adminPluginBundlesApi.getManualPlan).mockRejectedValueOnce(
      new Error("插件 yolo 不支持目标操作系统 darwin（已发布目标：container:linux/amd64/cuda）。"),
    );
    fireEvent.click(osControl);
    fireEvent.click(await screen.findByRole("option", { name: "macOS (Darwin)" }));
    await waitFor(() => {
      expect(archControl.textContent).toContain("darwin/amd64 (x86_64)");
    });
  });
});

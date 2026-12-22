import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, useLocation } from "react-router-dom";
import type { FormatDescriptor } from "@/api/maskFormats";
import { useAuthStore } from "@/stores/authStore";

const { exportProject, preflightLidarExport, listFormats, preflightExport } = vi.hoisted(() => ({
  exportProject: vi.fn(),
  preflightLidarExport: vi.fn(),
  listFormats: vi.fn(),
  preflightExport: vi.fn(),
}));

vi.mock("@/api/projects", () => ({
  projectsApi: { exportProject, preflightLidarExport },
}));
vi.mock("@/api/maskFormats", () => ({
  maskFormatsApi: { list: listFormats, preflightExport },
}));

import { ExportModal } from "./ExportModal";

function descriptor(
  formatId: string,
  label: string,
  opts?: {
    description?: string | null;
    group?: string | null;
    groupLabel?: string | null;
    groupDescription?: string | null;
    exportEnabled?: boolean;
    uiVisible?: boolean;
    sourceTier?: FormatDescriptor["source_tier"];
    runtime?: FormatDescriptor["runtime"];
    mediaTypes?: FormatDescriptor["media_types"];
    exportOptions?: Record<string, unknown>;
    hostPanels?: NonNullable<FormatDescriptor["export_capability"]>["host_panels"];
  },
): FormatDescriptor {
  const exportEnabled = opts?.exportEnabled ?? true;
  return {
    format_id: formatId,
    label,
    description: opts?.description ?? null,
    group: opts?.group ?? null,
    group_label: opts?.groupLabel ?? null,
    group_description: opts?.groupDescription ?? null,
    source_tier: opts?.sourceTier ?? "official",
    runtime: opts?.runtime ?? "remote",
    adapter_version: "1.0.0",
    manifest_version: "1",
    media_types: opts?.mediaTypes ?? ["image"],
    import_capability: { targets: ["annotations"], accept: [], options: {}, host_panels: [] },
    export_capability: exportEnabled
      ? {
          options: opts?.exportOptions ?? {},
          includes_media: false,
          delivery: "async_zip",
          host_panels: opts?.hostPanels ?? [],
          supports_task_selection: true,
          ui_visible: opts?.uiVisible ?? true,
        }
      : null,
    required_by: [],
  };
}

function renderModal(projectDataType: string) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <ExportModal open onClose={() => {}} projectId="p1" projectDataType={projectDataType} />
    </QueryClientProvider>,
  );
}

describe("ExportModal descriptor-driven formats", () => {
  beforeEach(() => {
    exportProject.mockReset().mockResolvedValue({ job_id: "j1" });
    preflightLidarExport.mockReset().mockResolvedValue({
      ready: true,
      camera_roles: ["camera_front", "camera_left"],
      selected_camera_role: "camera_front",
      checked_tasks: 2,
      issue_count: 0,
      issues_truncated: false,
      issues: [],
    });
    preflightExport.mockReset().mockResolvedValue({
      plans: [],
      loss_class: "lossless",
      estimated_objects: 0,
      estimated_files: 0,
      estimated_bytes: 0,
      losses: [],
      warnings: [],
      preflight_digest: "d",
    });
    listFormats.mockReset().mockResolvedValue([
      descriptor("coco", "COCO", {
        sourceTier: "builtin",
        runtime: "in_process",
        description: "通用 COCO JSON",
        group: "coco",
        groupLabel: "COCO",
      }),
      descriptor("yolo-det", "YOLO 检测", {
        sourceTier: "builtin",
        runtime: "in_process",
        group: "yolo",
        groupLabel: "YOLO",
        groupDescription: "按标注几何选变体，可多选。",
      }),
      descriptor("yolo-seg", "YOLO 分割", {
        sourceTier: "builtin",
        runtime: "in_process",
        group: "yolo",
        groupLabel: "YOLO",
        groupDescription: "按标注几何选变体，可多选。",
      }),
      descriptor("binary-png", "Binary PNG", {
        group: "png-mask",
        groupLabel: "PNG Mask",
        sourceTier: "builtin",
        runtime: "in_process",
      }),
      descriptor("indexed-png", "Indexed PNG", {
        group: "png-mask",
        groupLabel: "PNG Mask",
        sourceTier: "builtin",
        runtime: "in_process",
        exportOptions: {
          type: "object",
          additionalProperties: false,
          properties: {
            indexed_overlap_policy: {
              type: "string",
              title: "实例重叠处理",
              enum: ["error", "z_order", "larger_area", "smaller_area"],
              default: "error",
            },
          },
        },
      }),
      descriptor("voc", "Pascal VOC", {
        sourceTier: "builtin",
        runtime: "in_process",
        uiVisible: false,
      }),
      descriptor("labelme-json", "LabelMe JSON", {
        exportOptions: {
          type: "object",
          additionalProperties: false,
          properties: {
            ignore_unsupported_shapes: {
              type: "boolean",
              title: "忽略不支持形状",
              default: false,
            },
          },
        },
      }),
      descriptor("import-only", "Import Only", { exportEnabled: false }),
      descriptor("needs-options", "Needs Options", {
        exportOptions: {
          type: "object",
          additionalProperties: false,
          properties: {
            mode: {
              type: "string",
              title: "导出模式",
              minLength: 1,
            },
          },
          required: ["mode"],
        },
      }),
    ]);
  });

  it("renders grouped formats, builtin SchemaForm options, and plugin options", async () => {
    const user = userEvent.setup();
    renderModal("image");

    const coco = await screen.findByRole("checkbox", { name: /^COCO/ });
    expect(coco).toBeChecked();
    expect(listFormats).toHaveBeenCalledWith("p1", { direction: "export" });
    expect(screen.queryByRole("checkbox", { name: /Pascal VOC/ })).toBeNull();
    expect(screen.queryByRole("checkbox", { name: /Import Only/ })).toBeNull();

    await user.click(screen.getByRole("button", { name: /YOLO/ }));
    const yoloDet = await screen.findByRole("checkbox", { name: /YOLO 检测/ });
    await user.click(yoloDet);
    await user.click(screen.getByRole("checkbox", { name: /YOLO 分割/ }));
    expect(screen.getByRole("button", { name: /YOLO/ })).toHaveTextContent("2/2");

    await user.click(screen.getByRole("button", { name: /PNG Mask/ }));
    await user.click(await screen.findByRole("checkbox", { name: /Indexed PNG/ }));
    await user.click(screen.getByRole("checkbox", { name: /Binary PNG/ }));
    const indexedSection = screen.getByTestId("export-format-options-indexed-png");
    await user.selectOptions(within(indexedSection).getByLabelText("实例重叠处理"), "z_order");

    await user.click(screen.getByRole("checkbox", { name: /LabelMe JSON/ }));
    const pluginSection = screen.getByTestId("export-format-options-labelme-json");
    await user.click(within(pluginSection).getByLabelText("忽略不支持形状"));

    await user.click(screen.getByRole("button", { name: "开始导出" }));

    await waitFor(() => expect(exportProject).toHaveBeenCalledTimes(1));
    const expectedFormatOptions = {
      "indexed-png": { indexed_overlap_policy: "z_order" },
      "labelme-json": { ignore_unsupported_shapes: true },
    };
    expect(preflightExport).toHaveBeenCalledWith(
      "p1",
      ["coco", "yolo-det", "yolo-seg", "indexed-png", "binary-png", "labelme-json"],
      expect.objectContaining({ formatOptions: expectedFormatOptions }),
    );
    expect(exportProject).toHaveBeenCalledWith(
      "p1",
      ["coco", "yolo-det", "yolo-seg", "indexed-png", "binary-png", "labelme-json"],
      expect.objectContaining({ formatOptions: expectedFormatOptions }),
    );
  });

  it("blocks submit when a selected format has missing required options", async () => {
    const user = userEvent.setup();
    renderModal("image");

    const needsOptions = await screen.findByRole("checkbox", { name: /Needs Options/ });
    await user.click(needsOptions);

    const submit = screen.getByRole("button", { name: "开始导出" });
    expect(submit).toBeDisabled();

    const section = screen.getByTestId("export-format-options-needs-options");
    await user.type(within(section).getByLabelText("导出模式"), "compact");
    expect(submit).toBeEnabled();

    await user.click(submit);
    await waitFor(() => expect(exportProject).toHaveBeenCalledTimes(1));
    expect(exportProject.mock.calls[0][2]).toEqual(
      expect.objectContaining({
        formatOptions: { "needs-options": { mode: "compact" } },
      }),
    );
  });

  it("mounts video_frame_mode and integer enum options from video descriptors", async () => {
    const user = userEvent.setup();
    listFormats.mockResolvedValueOnce([
      descriptor("video_json", "Video JSON", {
        sourceTier: "builtin",
        runtime: "in_process",
        mediaTypes: ["video"],
        hostPanels: ["video_frame_mode"],
        group: "native-json",
        groupLabel: "YOAO 原生 JSON",
      }),
      descriptor("native_json", "原生 JSON", {
        sourceTier: "builtin",
        runtime: "in_process",
        mediaTypes: ["video"],
        group: "native-json",
        groupLabel: "YOAO 原生 JSON",
      }),
      descriptor("mot", "MOT", {
        sourceTier: "builtin",
        runtime: "in_process",
        mediaTypes: ["video"],
        group: "mot",
        groupLabel: "MOTChallenge",
      }),
      descriptor("mots", "MOTS", {
        group: "mot",
        groupLabel: "MOTChallenge",
        sourceTier: "builtin",
        runtime: "in_process",
        mediaTypes: ["video"],
        exportOptions: {
          type: "object",
          additionalProperties: false,
          properties: {
            mots_frame_base: {
              type: "integer",
              title: "MOTS 导出帧号基准",
              enum: [0, 1],
              default: 0,
            },
          },
        },
      }),
    ]);

    renderModal("video");

    const videoJson = await screen.findByRole("checkbox", { name: /Video JSON/ });
    expect(videoJson).toBeChecked();
    expect(listFormats).toHaveBeenCalledWith("p1", { direction: "export" });
    expect(screen.getByText("视频轨迹 JSON 帧模式（单选）")).toBeInTheDocument();

    expect(screen.getByRole("button", { name: /YOAO 原生 JSON/ })).toHaveTextContent("1/2");
    await user.click(videoJson);
    expect(screen.queryByText("视频轨迹 JSON 帧模式（单选）")).toBeNull();
    await user.click(screen.getByRole("checkbox", { name: /原生 JSON/ }));
    expect(screen.queryByText("视频轨迹 JSON 帧模式（单选）")).toBeNull();
    await user.click(videoJson);
    await user.click(screen.getByRole("radio", { name: /所有帧/ }));
    await user.click(screen.getByRole("button", { name: /MOTChallenge/ }));
    await user.click(await screen.findByRole("checkbox", { name: /MOTS/ }));
    const motsSection = screen.getByTestId("export-format-options-mots");
    await user.selectOptions(within(motsSection).getByLabelText("MOTS 导出帧号基准"), "1");

    await user.click(screen.getByRole("button", { name: "开始导出" }));
    await waitFor(() => expect(exportProject).toHaveBeenCalledTimes(1));
    expect(exportProject).toHaveBeenCalledWith(
      "p1",
      ["native_json", "video_json", "mots"],
      expect.objectContaining({
        videoFrameMode: "all_frames",
        formatOptions: { mots: { mots_frame_base: 1 } },
      }),
    );
  });

  it("mounts lidar_preflight and lidar_camera_role host panels from lidar descriptors", async () => {
    const user = userEvent.setup();
    listFormats.mockResolvedValueOnce([
      descriptor("native_json", "原生 JSON", {
        sourceTier: "builtin",
        runtime: "in_process",
        mediaTypes: ["lidar"],
      }),
      descriptor("kitti", "KITTI 3D", {
        sourceTier: "builtin",
        runtime: "in_process",
        mediaTypes: ["lidar"],
        hostPanels: ["lidar_camera_role", "lidar_preflight"],
      }),
    ]);

    renderModal("lidar");

    await screen.findByRole("checkbox", { name: /原生 JSON/ });
    expect(screen.queryByLabelText("KITTI 投影相机")).toBeNull();
    expect(preflightLidarExport).not.toHaveBeenCalled();

    await user.click(screen.getByRole("checkbox", { name: /KITTI 3D/ }));
    const cameraSelect = await screen.findByLabelText("KITTI 投影相机");
    await waitFor(() => expect(preflightLidarExport).toHaveBeenCalled());

    const submit = screen.getByRole("button", { name: "开始导出" });
    expect(submit).toBeDisabled();

    await user.selectOptions(cameraSelect, "camera_front");
    await waitFor(() => expect(submit).toBeEnabled());

    await user.click(submit);
    await waitFor(() => expect(exportProject).toHaveBeenCalledTimes(1));
    expect(exportProject).toHaveBeenCalledWith(
      "p1",
      ["native_json", "kitti"],
      expect.objectContaining({ lidar: { kittiCameraRole: "camera_front" } }),
    );
  });

  it("invalidates existing preflight when a format option is edited", async () => {
    const user = userEvent.setup();
    preflightExport.mockResolvedValue({
      plans: [],
      loss_class: "lossy",
      estimated_objects: 2,
      estimated_files: 1,
      estimated_bytes: 256,
      losses: [{ code: "overlap_loss", message: "存在重叠区域" }],
      warnings: [],
      preflight_digest: "d-lossy",
    });

    renderModal("image");

    await screen.findByRole("checkbox", { name: /^COCO/ });
    await user.click(screen.getByRole("button", { name: /PNG Mask/ }));
    await user.click(await screen.findByRole("checkbox", { name: /Indexed PNG/ }));
    await user.click(screen.getByRole("button", { name: "开始导出" }));

    expect(await screen.findByTestId("mask-format-preflight")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "确认格式损失" })).toBeInTheDocument();
    expect(exportProject).not.toHaveBeenCalled();

    const indexedSection = screen.getByTestId("export-format-options-indexed-png");
    await user.selectOptions(within(indexedSection).getByLabelText("实例重叠处理"), "z_order");

    expect(screen.queryByTestId("mask-format-preflight")).toBeNull();
    const restartBtn = screen.getByRole("button", { name: "开始导出" });
    expect(restartBtn).toBeEnabled();

    await user.click(restartBtn);
    await waitFor(() => expect(preflightExport).toHaveBeenCalledTimes(2));
    expect(preflightExport.mock.calls[1][2]).toEqual(
      expect.objectContaining({
        formatOptions: { "indexed-png": { indexed_overlap_policy: "z_order" } },
      }),
    );
  });

  it("groups a v2 plugin under its group label and submits only export options", async () => {
    const user = userEvent.setup();
    listFormats.mockResolvedValueOnce([
      {
        format_id: "labelme-json",
        label: "LabelMe JSON",
        description: "LabelMe v2 格式适配器。",
        group: "labelme",
        group_label: "LabelMe",
        group_description: "LabelMe JSON 格式族",
        source_tier: "official",
        runtime: "remote",
        adapter_version: "2.0.0",
        manifest_version: "1",
        media_types: ["image"],
        import_capability: {
          targets: ["annotations"],
          accept: [".json"],
          options: {
            type: "object",
            additionalProperties: false,
            properties: {
              ignore_unsupported_shapes: {
                type: "boolean",
                title: "忽略不支持形状",
                default: false,
              },
            },
          },
          host_panels: [],
        },
        export_capability: {
          options: {
            type: "object",
            additionalProperties: false,
            properties: {
              include_images: {
                type: "boolean",
                title: "包含原始图像",
                default: false,
              },
            },
          },
          includes_media: true,
          delivery: "async_zip",
          host_panels: [],
          supports_task_selection: true,
          ui_visible: true,
        },
        required_by: [],
      },
    ]);

    renderModal("image");

    const groupTrigger = await screen.findByRole("button", { name: /LabelMe/ });
    await user.click(groupTrigger);

    const checkbox = await screen.findByRole("checkbox", { name: /LabelMe JSON/ });
    expect(checkbox).toBeChecked();

    const pluginSection = screen.getByTestId("export-format-options-labelme-json");
    const includeImagesToggle = within(pluginSection).getByLabelText("包含原始图像");
    expect(includeImagesToggle).not.toBeChecked();
    expect(within(pluginSection).queryByLabelText("忽略不支持形状")).toBeNull();

    await user.click(includeImagesToggle);
    await user.click(screen.getByRole("button", { name: "开始导出" }));

    await waitFor(() => expect(exportProject).toHaveBeenCalledTimes(1));
    expect(preflightExport).toHaveBeenCalledWith(
      "p1",
      ["labelme-json"],
      expect.objectContaining({
        formatOptions: { "labelme-json": { include_images: true } },
      }),
    );
    expect(exportProject).toHaveBeenCalledWith(
      "p1",
      ["labelme-json"],
      expect.objectContaining({
        formatOptions: { "labelme-json": { include_images: true } },
      }),
    );
  });

  afterEach(() => {
    useAuthStore.getState().logout();
  });

  it("renders role-aware format plugin market links and closes ExportModal before navigating", async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();

    useAuthStore.getState().setAuth("t", {
      id: "u1",
      name: "Admin",
      email: "admin@test.local",
      role: "super_admin",
      group_name: null,
      status: "active",
      created_at: "2026-01-01T00:00:00Z",
    });

    function LocationEcho() {
      const loc = useLocation();
      return <output data-testid="export-loc">{`${loc.pathname}${loc.search}`}</output>;
    }

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const { unmount } = render(
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={["/projects/p1"]}>
          <LocationEcho />
          <ExportModal open onClose={onClose} projectId="p1" projectDataType="image" />
        </MemoryRouter>
      </QueryClientProvider>,
    );

    const adminLink = await screen.findByRole("link", { name: "接入自定义格式插件" });
    expect(adminLink).toHaveAttribute("href", "/plugins?cat=format_adapter");
    await user.click(adminLink);
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId("export-loc")).toHaveTextContent("/plugins?cat=format_adapter");
    unmount();

    useAuthStore.getState().setAuth("t", {
      id: "u2",
      name: "PM",
      email: "pm@test.local",
      role: "project_admin",
      group_name: null,
      status: "active",
      created_at: "2026-01-01T00:00:00Z",
    });
    const { unmount: unmountPm } = renderModal("image");
    expect(await screen.findByRole("link", { name: "查看可用格式插件" })).toHaveAttribute(
      "href",
      "/plugins?cat=format_adapter",
    );
    unmountPm();

    useAuthStore.getState().setAuth("t", {
      id: "u3",
      name: "Viewer",
      email: "viewer@test.local",
      role: "viewer",
      group_name: null,
      status: "active",
      created_at: "2026-01-01T00:00:00Z",
    });
    renderModal("image");
    await screen.findByRole("checkbox", { name: /COCO/ });
    expect(screen.queryByRole("link", { name: /格式插件/ })).toBeNull();
  });
});

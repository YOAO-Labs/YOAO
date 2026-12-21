import { describe, expect, it, vi, beforeEach } from "vitest";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { FormatDescriptor } from "@/api/maskFormats";

const { listFormats, exportTasks } = vi.hoisted(() => ({
  listFormats: vi.fn(),
  exportTasks: vi.fn(),
}));

vi.mock("@/api/maskFormats", () => ({
  maskFormatsApi: { list: listFormats },
}));
vi.mock("@/api/dataManagerActions", async () => {
  const actual = await vi.importActual<typeof import("@/api/dataManagerActions")>(
    "@/api/dataManagerActions",
  );
  return {
    ...actual,
    dataManagerTaskActionsApi: {
      ...actual.dataManagerTaskActionsApi,
      exportTasks,
    },
  };
});
vi.mock("@/hooks/useProjects", () => ({
  useProject: () => ({ data: { data_type: "image", ml_backend_id: null } }),
  useProjectMembers: () => ({ data: [], isLoading: false }),
}));
vi.mock("@/hooks/useMLBackends", () => ({
  useMLBackends: () => ({ data: [] }),
}));
vi.mock("@/hooks/useAsyncJob", () => ({
  useAsyncJob: () => ({ data: null, isError: false, refetch: vi.fn() }),
}));

import { DataManagerTaskActions } from "./DataManagerTaskActions";

function makeExportFormat(
  formatId: string,
  label: string,
  opts: {
    uiVisible?: boolean;
    supportsTaskSelection?: boolean;
    options?: Record<string, unknown>;
  } = {},
): FormatDescriptor {
  return {
    format_id: formatId,
    label,
    description: `${label} 导出格式`,
    source_tier: "builtin",
    runtime: "in_process",
    adapter_version: "1.0.0",
    manifest_version: "1",
    media_types: ["image"],
    import_capability: null,
    export_capability: {
      options: opts.options ?? {},
      includes_media: false,
      delivery: "async_zip",
      host_panels: [],
      supports_task_selection: opts.supportsTaskSelection ?? true,
      ui_visible: opts.uiVisible ?? true,
    },
    required_by: [],
  };
}

describe("DataManagerTaskActions descriptor-driven export", () => {
  beforeEach(() => {
    exportTasks.mockReset().mockResolvedValue({ job_id: "job-1", status: "queued" });
    listFormats.mockReset().mockResolvedValue([
      makeExportFormat("coco", "COCO"),
      makeExportFormat("voc", "Pascal VOC", { uiVisible: false, supportsTaskSelection: false }),
      makeExportFormat("kitti", "KITTI 3D", { supportsTaskSelection: false }),
      makeExportFormat("labelme-json", "LabelMe JSON", {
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
      }),
      makeExportFormat("strict-plugin", "Strict Plugin", {
        options: {
          type: "object",
          additionalProperties: false,
          properties: {
            profile: {
              type: "string",
              title: "导出配置名",
              minLength: 1,
            },
          },
          required: ["profile"],
        },
      }),
    ]);
  });

  it("filters task-selectable formats, renders SchemaForm options, and sends format_options", async () => {
    const user = userEvent.setup();
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={client}>
        <DataManagerTaskActions projectId="p1" taskIds={["t1", "t2"]} />
      </QueryClientProvider>,
    );

    await user.click(screen.getByTestId("data-manager-export"));

    const coco = await screen.findByRole("checkbox", { name: /COCO/ });
    expect(coco).toBeChecked();
    expect(listFormats).toHaveBeenCalledWith("p1", { direction: "export" });
    expect(screen.queryByRole("checkbox", { name: /Pascal VOC/ })).toBeNull();
    expect(screen.queryByRole("checkbox", { name: /KITTI 3D/ })).toBeNull();

    await user.click(screen.getByRole("checkbox", { name: /LabelMe JSON/ }));
    const labelmeSection = screen.getByTestId("dm-export-format-options-labelme-json");
    await user.click(within(labelmeSection).getByLabelText("忽略不支持形状"));

    await user.click(screen.getByRole("checkbox", { name: /Strict Plugin/ }));
    const submit = screen.getByRole("button", { name: "创建导出作业" });
    expect(submit).toBeDisabled();

    const strictSection = screen.getByTestId("dm-export-format-options-strict-plugin");
    await user.type(within(strictSection).getByLabelText("导出配置名"), "fast");
    expect(submit).toBeEnabled();

    await user.click(submit);
    await waitFor(() => expect(exportTasks).toHaveBeenCalledTimes(1));
    expect(exportTasks.mock.calls[0][0]).toBe("p1");
    expect(exportTasks.mock.calls[0][1]).toEqual({
      task_ids: ["t1", "t2"],
      targets: ["coco", "labelme-json", "strict-plugin"],
      format_options: {
        "labelme-json": { ignore_unsupported_shapes: true },
        "strict-plugin": { profile: "fast" },
      },
    });
  });

  it("resets selected targets to the first available format when switching projects", async () => {
    const user = userEvent.setup();
    const tracks = makeExportFormat("video_json", "视频轨迹 JSON");
    const native = makeExportFormat("native_json", "原生 JSON");
    const videoFormats = [tracks, native].map((format) => ({
      ...format,
      group: "native-json",
      group_label: "YOAO 原生 JSON",
      media_types: ["video"],
      export_capability: {
        ...format.export_capability,
        host_panels: format === tracks ? ["video_frame_mode"] : [],
      },
    }));
    listFormats.mockImplementation((projectId: string) =>
      Promise.resolve(projectId === "p2" ? videoFormats : [makeExportFormat("coco", "COCO")]),
    );
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const { rerender } = render(
      <QueryClientProvider client={client}>
        <DataManagerTaskActions projectId="p1" taskIds={["t1"]} />
      </QueryClientProvider>,
    );

    await user.click(screen.getByTestId("data-manager-export"));
    expect(await screen.findByRole("checkbox", { name: /COCO/ })).toBeChecked();

    rerender(
      <QueryClientProvider client={client}>
        <DataManagerTaskActions projectId="p2" taskIds={["t2"]} />
      </QueryClientProvider>,
    );

    await user.click(screen.getByTestId("data-manager-export"));
    const videoJson = await screen.findByRole("checkbox", { name: /视频轨迹 JSON/ });
    expect(videoJson).toBeChecked();
    expect(screen.queryByRole("checkbox", { name: /COCO/ })).toBeNull();
    expect(screen.getByRole("button", { name: /YOAO 原生 JSON/ })).toHaveTextContent("1/2");
    await user.click(screen.getByRole("radio", { name: /所有帧/ }));
    await user.click(screen.getByRole("button", { name: "创建导出作业" }));
    await waitFor(() => expect(exportTasks).toHaveBeenCalledTimes(1));
    expect(exportTasks.mock.calls[0][1]).toEqual({
      task_ids: ["t2"],
      targets: ["video_json"],
      video_frame_mode: "all_frames",
    });
  });

  it("does not leak stale exportOptions.formatOptions when switching to an optionless target", async () => {
    const user = userEvent.setup();
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={client}>
        <DataManagerTaskActions
          projectId="p1"
          taskIds={["t1"]}
          exportOptions={{
            targets: ["labelme-json"],
            formatOptions: {
              "labelme-json": { ignore_unsupported_shapes: true },
            },
          }}
        />
      </QueryClientProvider>,
    );

    await user.click(screen.getByTestId("data-manager-export"));

    const labelme = await screen.findByRole("checkbox", { name: /LabelMe JSON/ });
    expect(labelme).toBeChecked();
    await user.click(labelme);
    await user.click(screen.getByRole("checkbox", { name: /COCO/ }));

    await user.click(screen.getByRole("button", { name: "创建导出作业" }));
    await waitFor(() => expect(exportTasks).toHaveBeenCalledTimes(1));
    expect(exportTasks.mock.calls[0][1]).toEqual({
      task_ids: ["t1"],
      targets: ["coco"],
    });
    expect(exportTasks.mock.calls[0][1]).not.toHaveProperty("format_options");
  });
});

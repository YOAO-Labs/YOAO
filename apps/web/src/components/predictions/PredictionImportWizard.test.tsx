import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, useLocation } from "react-router-dom";
import type { FormatDescriptor } from "@/api/maskFormats";
import { useAuthStore } from "@/stores/authStore";

const { listFormats, importPredictions, importAnnotations } = vi.hoisted(() => ({
  listFormats: vi.fn(),
  importPredictions: vi.fn(),
  importAnnotations: vi.fn(),
}));

vi.mock("@/api/maskFormats", () => ({
  maskFormatsApi: { list: listFormats },
}));
vi.mock("@/api/predictions", () => ({
  predictionsApi: {
    import: importPredictions,
    importAnnotations,
  },
}));

import { PredictionImportWizard, type ImportTarget } from "./PredictionImportWizard";

function makePredFormat(
  formatId: string,
  label: string,
  opts: {
    description?: string;
    accept?: string[];
    options?: Record<string, unknown>;
    hostPanels?: NonNullable<FormatDescriptor["import_capability"]>["host_panels"];
  } = {},
): FormatDescriptor {
  return {
    format_id: formatId,
    label,
    description: opts.description ?? null,
    source_tier: "builtin",
    runtime: "in_process",
    adapter_version: "1.0.0",
    manifest_version: "1",
    media_types: ["image"],
    import_capability: {
      targets: ["predictions"],
      accept: opts.accept ?? [],
      options: opts.options ?? {},
      host_panels: opts.hostPanels ?? [],
    },
    export_capability: null,
    required_by: [],
  };
}

function renderWizard(
  props: {
    open?: boolean;
    projectId?: string;
    initialTarget?: ImportTarget;
    client?: QueryClient;
  } = {},
) {
  const client = props.client ?? new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const open = props.open ?? true;
  const projectId = props.projectId ?? "p1";
  const initialTarget = props.initialTarget ?? "predictions";
  return {
    client,
    ...render(
      <QueryClientProvider client={client}>
        <PredictionImportWizard
          open={open}
          projectId={projectId}
          initialTarget={initialTarget}
          onClose={() => {}}
        />
      </QueryClientProvider>,
    ),
  };
}

describe("PredictionImportWizard descriptor-driven UI", () => {
  beforeEach(() => {
    listFormats.mockReset().mockResolvedValue([
      makePredFormat("coco", "COCO", {
        description: "通用检测 / 分割 / 关键点，单 annotations.json。",
        accept: [".json"],
        hostPanels: ["prediction_default_image_size"],
      }),
      makePredFormat("native_json", "原生 JSON", {
        description: "YOAO 原生交换格式。",
        accept: [".json"],
      }),
      makePredFormat("yolo", "YOLO", {
        description: "YOLO 预测导入压缩包。",
        accept: [".zip"],
        options: {
          type: "object",
          additionalProperties: false,
          properties: {
            yolo_variant: {
              type: "string",
              title: "YOLO 变体",
              description: "选择 YOLO 预测几何类型。",
              enum: ["det", "obb", "seg"],
              default: "det",
            },
          },
        },
      }),
    ]);
    importPredictions.mockReset().mockResolvedValue({
      imported: 3,
      skipped: 0,
      errors: [],
      dry_run: true,
    });
    importAnnotations.mockReset();
  });

  it("loads prediction formats dynamically, mounts host_panels for COCO, and renders SchemaForm for YOLO", async () => {
    const user = userEvent.setup();
    renderWizard();

    const formatSelect = await screen.findByLabelText("格式");
    await waitFor(() => expect(formatSelect).toHaveValue("coco"));
    expect(listFormats).toHaveBeenCalledWith("p1", {
      direction: "import",
      target: "predictions",
    });
    expect(screen.getByText("通用检测 / 分割 / 关键点，单 annotations.json。")).toBeInTheDocument();
    expect(screen.getByTestId("prediction-default-image-size")).toBeInTheDocument();
    expect(screen.queryByTestId("prediction-import-format-options")).toBeNull();

    const fileInput = document.querySelector<HTMLInputElement>('input[type="file"]');
    expect(fileInput).not.toBeNull();
    expect(fileInput).toHaveAttribute("accept", ".json");
    expect(fileInput).toHaveAttribute("multiple");

    await user.type(screen.getByPlaceholderText("宽度"), "640");
    await user.type(screen.getByPlaceholderText("高度"), "480");
    const jsonFile = new File(["{}"], "preds.json", { type: "application/json" });
    fireEvent.change(fileInput!, { target: { files: [jsonFile] } });

    await user.click(screen.getByRole("button", { name: "预览" }));
    await waitFor(() => expect(importPredictions).toHaveBeenCalledTimes(1));
    expect(importPredictions).toHaveBeenCalledWith(
      "p1",
      "coco",
      jsonFile,
      expect.objectContaining({ imageWidth: 640, imageHeight: 480 }),
      true,
    );

    await user.click(screen.getByRole("button", { name: "返回修改" }));
    await user.selectOptions(screen.getByLabelText("格式"), "yolo");

    expect(screen.queryByTestId("prediction-default-image-size")).toBeNull();
    const optionsSection = screen.getByTestId("prediction-import-format-options");
    const variantSelect = within(optionsSection).getByLabelText("YOLO 变体");
    expect(variantSelect).toHaveValue("det");
    await user.selectOptions(variantSelect, "obb");

    const yoloInput = document.querySelector<HTMLInputElement>('input[type="file"]');
    expect(yoloInput).toHaveAttribute("accept", ".zip");
    expect(yoloInput).not.toHaveAttribute("multiple");

    const zipFile = new File(["zip"], "preds.zip", { type: "application/zip" });
    fireEvent.change(yoloInput!, { target: { files: [zipFile] } });

    await user.click(screen.getByRole("button", { name: "预览" }));
    await waitFor(() => expect(importPredictions).toHaveBeenCalledTimes(2));
    expect(importPredictions).toHaveBeenLastCalledWith(
      "p1",
      "yolo",
      zipFile,
      expect.objectContaining({ formatOptions: { yolo_variant: "obb" } }),
      true,
    );
  });

  it("hides the YOLO alias and submits the canonical variant", async () => {
    const user = userEvent.setup();
    listFormats.mockResolvedValueOnce([
      makePredFormat("yolo", "旧版 YOLO"),
      ...["yolo-det", "yolo-obb", "yolo-seg"].map((id) => ({
        ...makePredFormat(id, id, { accept: [".zip"] }),
        group: "yolo",
        group_label: "YOLO",
      })),
    ]);
    renderWizard();
    const variant = await screen.findByLabelText("格式变体");
    expect(screen.queryByText("旧版 YOLO")).toBeNull();
    expect(screen.getByLabelText("格式")).toHaveDisplayValue("YOLO");
    await user.selectOptions(variant, "yolo-obb");
    const zip = new File(["zip"], "preds.zip", { type: "application/zip" });
    fireEvent.change(document.querySelector('input[type="file"]')!, { target: { files: [zip] } });
    await user.click(screen.getByRole("button", { name: "预览" }));
    await waitFor(() =>
      expect(importPredictions).toHaveBeenCalledWith(
        "p1",
        "yolo-obb",
        zip,
        expect.anything(),
        true,
      ),
    );
  });

  it("supports initialTarget='annotations' without fetching prediction formats", async () => {
    const user = userEvent.setup();
    importAnnotations.mockResolvedValueOnce({
      imported: 2,
      skipped: 0,
      errors: [],
      dry_run: true,
    });

    renderWizard({ initialTarget: "annotations" });

    expect(screen.getByText("导入外部标注")).toBeInTheDocument();
    expect(screen.queryByLabelText("格式")).toBeNull();
    expect(listFormats).not.toHaveBeenCalled();

    const overwriteCheckbox = screen.getByRole("checkbox", { name: "替换已有导入标注" });
    expect(overwriteCheckbox).not.toBeChecked();

    const fileInput = document.querySelector<HTMLInputElement>('input[type="file"]');
    expect(fileInput).toHaveAttribute("accept", ".json");

    const jsonFile = new File(["{}"], "ann.json", { type: "application/json" });
    fireEvent.change(fileInput!, { target: { files: [jsonFile] } });

    await user.click(screen.getByRole("button", { name: "预览" }));
    await waitFor(() => expect(importAnnotations).toHaveBeenCalledTimes(1));
    expect(importAnnotations).toHaveBeenCalledWith("p1", jsonFile, { overwrite: false }, true);
    expect(await screen.findByRole("button", { name: "确认导入 2 条" })).toBeInTheDocument();
  });

  it("gates preview until required prediction format options are filled", async () => {
    const user = userEvent.setup();
    listFormats.mockResolvedValueOnce([
      makePredFormat("strict-pred", "Strict Pred", {
        accept: [".json"],
        options: {
          type: "object",
          additionalProperties: false,
          properties: {
            profile: {
              type: "string",
              title: "导入配置",
              minLength: 1,
            },
          },
          required: ["profile"],
        },
      }),
    ]);

    renderWizard();

    const formatSelect = await screen.findByLabelText("格式");
    await waitFor(() => expect(formatSelect).toHaveValue("strict-pred"));

    const fileInput = document.querySelector<HTMLInputElement>('input[type="file"]');
    const jsonFile = new File(["{}"], "preds.json", { type: "application/json" });
    fireEvent.change(fileInput!, { target: { files: [jsonFile] } });

    const previewBtn = screen.getByRole("button", { name: "预览" });
    expect(previewBtn).toBeDisabled();

    const optionsSection = screen.getByTestId("prediction-import-format-options");
    await user.type(within(optionsSection).getByLabelText("导入配置"), "v2");
    expect(previewBtn).toBeEnabled();

    await user.click(previewBtn);
    await waitFor(() => expect(importPredictions).toHaveBeenCalledTimes(1));
    expect(importPredictions).toHaveBeenCalledWith(
      "p1",
      "strict-pred",
      jsonFile,
      expect.objectContaining({ formatOptions: { profile: "v2" } }),
      true,
    );
  });

  it("resets wizard state and clears format when projectId changes", async () => {
    const user = userEvent.setup();
    let resolveP2!: (rows: FormatDescriptor[]) => void;
    const p2Promise = new Promise<FormatDescriptor[]>((resolve) => {
      resolveP2 = resolve;
    });

    listFormats.mockImplementation((projectId: string) => {
      if (projectId === "p2") return p2Promise;
      if (projectId === "p3") return Promise.resolve([]);
      return Promise.resolve([
        makePredFormat("coco", "COCO", {
          accept: [".json"],
          hostPanels: ["prediction_default_image_size"],
        }),
        makePredFormat("yolo", "YOLO", {
          accept: [".zip"],
          options: {
            type: "object",
            additionalProperties: false,
            properties: {
              yolo_variant: {
                type: "string",
                title: "YOLO 变体",
                enum: ["det", "obb", "seg"],
                default: "det",
              },
            },
          },
        }),
      ]);
    });

    const { rerender, client } = renderWizard({ projectId: "p1" });

    const formatSelect = await screen.findByLabelText("格式");
    await waitFor(() => expect(formatSelect).toHaveValue("coco"));
    await user.selectOptions(formatSelect, "yolo");
    await user.selectOptions(
      within(screen.getByTestId("prediction-import-format-options")).getByLabelText("YOLO 变体"),
      "obb",
    );
    await user.type(screen.getByLabelText("默认模型版本（可选）"), "ext-v1");

    const zipFile = new File(["zip"], "preds.zip", { type: "application/zip" });
    fireEvent.change(document.querySelector<HTMLInputElement>('input[type="file"]')!, {
      target: { files: [zipFile] },
    });
    await user.click(screen.getByRole("button", { name: "预览" }));
    expect(await screen.findByRole("button", { name: "确认导入 3 条" })).toBeInTheDocument();

    rerender(
      <QueryClientProvider client={client}>
        <PredictionImportWizard
          open
          projectId="p2"
          initialTarget="predictions"
          onClose={() => {}}
        />
      </QueryClientProvider>,
    );

    await waitFor(() => {
      expect(screen.queryByRole("button", { name: "确认导入 3 条" })).toBeNull();
    });
    const loadingSelect = screen.getByLabelText("格式");
    expect(loadingSelect).toHaveValue("");
    expect(loadingSelect).toBeDisabled();
    expect(screen.getByLabelText("默认模型版本（可选）")).toHaveValue("");
    expect(screen.getByRole("button", { name: "预览" })).toBeDisabled();

    const jsonFile = new File(["{}"], "p2.json", { type: "application/json" });
    fireEvent.change(document.querySelector<HTMLInputElement>('input[type="file"]')!, {
      target: { files: [jsonFile] },
    });
    expect(screen.getByRole("button", { name: "预览" })).toBeDisabled();

    resolveP2([makePredFormat("native_json", "原生 JSON", { accept: [".json"] })]);
    await waitFor(() => expect(screen.getByLabelText("格式")).toHaveValue("native_json"));
    expect(screen.getByRole("button", { name: "预览" })).toBeEnabled();

    await user.click(screen.getByRole("button", { name: "预览" }));
    await waitFor(() => expect(importPredictions).toHaveBeenCalledTimes(2));
    expect(importPredictions.mock.calls[1][0]).toBe("p2");
    expect(importPredictions.mock.calls[1][1]).toBe("native_json");
    expect(importPredictions.mock.calls[1][3]).not.toHaveProperty("formatOptions");
    expect(importPredictions.mock.calls[1][3].modelVersion).toBeUndefined();

    rerender(
      <QueryClientProvider client={client}>
        <PredictionImportWizard
          open
          projectId="p3"
          initialTarget="predictions"
          onClose={() => {}}
        />
      </QueryClientProvider>,
    );
    await waitFor(() =>
      expect(listFormats).toHaveBeenCalledWith("p3", {
        direction: "import",
        target: "predictions",
      }),
    );
    expect(screen.getByLabelText("格式")).toHaveValue("");
    expect(screen.getByLabelText("格式")).toBeDisabled();
    fireEvent.change(document.querySelector<HTMLInputElement>('input[type="file"]')!, {
      target: { files: [jsonFile] },
    });
    expect(screen.getByRole("button", { name: "预览" })).toBeDisabled();
  });

  afterEach(() => {
    useAuthStore.getState().logout();
  });

  it("shows non-misleading role-aware format plugin links, closes on click, and hides for non-managers", async () => {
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
      return <output data-testid="pred-loc">{`${loc.pathname}${loc.search}`}</output>;
    }

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const { unmount } = render(
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={["/projects/p1"]}>
          <LocationEcho />
          <PredictionImportWizard
            open
            projectId="p1"
            initialTarget="predictions"
            onClose={onClose}
          />
        </MemoryRouter>
      </QueryClientProvider>,
    );

    const link = await screen.findByRole("link", { name: "接入自定义格式插件" });
    expect(link).toHaveAttribute("href", "/plugins?cat=format_adapter");
    expect(screen.getByText(/预测导入仅支持内置格式/)).toBeInTheDocument();
    await user.click(link);
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId("pred-loc")).toHaveTextContent("/plugins?cat=format_adapter");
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
    const { unmount: unmountPm } = renderWizard();
    expect(await screen.findByRole("link", { name: "查看可用格式插件" })).toHaveAttribute(
      "href",
      "/plugins?cat=format_adapter",
    );
    unmountPm();

    useAuthStore.getState().setAuth("t", {
      id: "u3",
      name: "Emp",
      email: "emp@test.local",
      role: "employee",
      group_name: null,
      status: "active",
      created_at: "2026-01-01T00:00:00Z",
    });
    renderWizard();
    await screen.findByLabelText("格式");
    expect(screen.queryByRole("link", { name: /格式插件/ })).toBeNull();
  });
});

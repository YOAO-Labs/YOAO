import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, useLocation } from "react-router-dom";
import type { FormatDescriptor } from "@/api/maskFormats";
import { useAuthStore } from "@/stores/authStore";

const { listFormats, initImportUpload, preflightImport, executeImport } = vi.hoisted(() => ({
  listFormats: vi.fn(),
  initImportUpload: vi.fn(),
  preflightImport: vi.fn(),
  executeImport: vi.fn(),
}));

vi.mock("@/api/maskFormats", () => ({
  maskFormatsApi: {
    list: listFormats,
    initImportUpload,
    preflightImport,
    executeImport,
  },
}));

import { MaskFormatImportWizard } from "./MaskFormatImportWizard";

function makeFormat(
  formatId: string,
  label: string,
  opts: {
    description?: string;
    accept?: string[];
    options?: Record<string, unknown>;
    runtime?: FormatDescriptor["runtime"];
  } = {},
): FormatDescriptor {
  return {
    format_id: formatId,
    label,
    description: opts.description ?? null,
    source_tier: opts.runtime === "remote" ? "official" : "builtin",
    runtime: opts.runtime ?? "in_process",
    adapter_version: "1.0.0",
    manifest_version: "1",
    media_types: ["image"],
    import_capability: {
      targets: ["annotations"],
      accept: opts.accept ?? [],
      options: opts.options ?? {},
      host_panels: [],
    },
    export_capability: null,
    required_by: [],
  };
}

function makeTestFile(content: string, name: string, type: string): File {
  const file = new File([content], name, { type });
  Object.defineProperty(file, "arrayBuffer", {
    value: () => Promise.resolve(new TextEncoder().encode(content).buffer),
  });
  return file;
}

describe("MaskFormatImportWizard descriptor-driven UI", () => {
  beforeEach(() => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: true, status: 200 }));
    vi.spyOn(globalThis.crypto.subtle, "digest").mockResolvedValue(
      new Uint8Array(32).fill(0xab).buffer,
    );
    listFormats.mockReset().mockResolvedValue([
      makeFormat("coco", "COCO", {
        description: "标准 COCO 标注 JSON。",
        accept: [".json"],
      }),
      makeFormat("labelme-json", "LabelMe JSON", {
        description: "LabelMe 2D JSON 格式插件。",
        runtime: "remote",
        accept: [],
        options: {
          type: "object",
          additionalProperties: false,
          properties: {
            ignore_unsupported_shapes: {
              type: "boolean",
              title: "忽略不支持形状",
              description: "跳过当前平台不支持的几何类型。",
              default: false,
            },
          },
        },
      }),
      makeFormat("youtube-vos", "YouTube-VOS", {
        description: "YouTube-VOS 视频掩码压缩包。",
        accept: [".zip"],
        options: {
          type: "object",
          additionalProperties: false,
          properties: {
            sparse_gap_policy: {
              type: "string",
              title: "稀疏帧策略",
              enum: ["outside_gaps", "nearest_hold"],
              default: "outside_gaps",
            },
          },
          required: ["sparse_gap_policy"],
        },
      }),
      makeFormat("mots", "MOTS", {
        description: "MOTS 逐帧分割格式。",
        accept: [".zip"],
        options: {
          type: "object",
          additionalProperties: false,
          properties: {
            frame_base: {
              type: "integer",
              title: "帧号基准",
              enum: [0, 1],
              default: 0,
            },
          },
        },
      }),
      makeFormat("strict-import", "Strict Import", {
        description: "带必填选项的导入格式。",
        runtime: "remote",
        accept: [".json"],
        options: {
          type: "object",
          additionalProperties: false,
          properties: {
            token: {
              type: "string",
              title: "导入标记",
              minLength: 1,
            },
          },
          required: ["token"],
        },
      }),
    ]);
    initImportUpload.mockReset().mockResolvedValue({
      object_key: "mask-formats/p1/u1/abc/file.json",
      upload_url: "https://upload.test/put",
      expires_in: 900,
    });
    preflightImport.mockReset().mockResolvedValue({
      import_id: "imp-1",
      receipt: "receipt-1234567890123456",
      receipt_expires_at: "2030-01-01T00:00:00Z",
      plan: {
        format_id: "labelme-json",
        direction: "import",
        adapter_version: "1.0.0",
        manifest_version: "1",
        media_type: "image",
        loss_class: "lossless",
        staged_object_key: "mask-formats/p1/u1/abc/file.json",
        staged_sha256: "a".repeat(64),
        mapping_digest: "m",
        options_digest: "o",
        items: [],
        unknown_labels: [],
        size_conflicts: [],
        overlap_conflicts: [],
        id_mapping: {},
        frame_mapping: {},
        estimated_objects: 2,
        estimated_files: 1,
        estimated_bytes: 128,
        losses: [],
        skips: [],
        warnings: [],
        plan_digest: "b".repeat(64),
      },
    });
    executeImport.mockReset();
  });

  it("groups PNG imports and preflights the selected variant", async () => {
    const user = userEvent.setup();
    listFormats.mockResolvedValueOnce(
      ["binary-png", "indexed-png"].map((id) => ({
        ...makeFormat(id, id, { accept: [".zip"] }),
        group: "png-mask",
        group_label: "PNG Mask",
      })),
    );
    render(<MaskFormatImportWizard open projectId="p1" onClose={() => {}} />);
    const variant = await screen.findByLabelText("格式变体");
    expect(screen.getByLabelText("格式")).toHaveDisplayValue("PNG Mask");
    await user.selectOptions(variant, "indexed-png");
    const file = makeTestFile("zip", "labels.zip", "application/zip");
    fireEvent.change(screen.getByLabelText("文件"), { target: { files: [file] } });
    await user.click(screen.getByRole("button", { name: "上传并预检" }));
    await waitFor(() =>
      expect(preflightImport).toHaveBeenCalledWith(
        "p1",
        expect.objectContaining({ format_id: "indexed-png" }),
      ),
    );
  });

  it("renders dynamic description, accept attribute, and sends plugin boolean options", async () => {
    const user = userEvent.setup();
    render(<MaskFormatImportWizard open projectId="p1" onClose={() => {}} />);

    const formatSelect = await screen.findByLabelText("格式");
    await waitFor(() => expect(formatSelect).toHaveValue("coco"));
    expect(screen.getByText("标准 COCO 标注 JSON。")).toBeInTheDocument();
    expect(screen.getByLabelText("文件")).toHaveAttribute("accept", ".json");

    await user.selectOptions(formatSelect, "labelme-json");
    expect(screen.getByText("LabelMe 2D JSON 格式插件。")).toBeInTheDocument();
    expect(screen.getByLabelText("文件")).not.toHaveAttribute("accept");

    const optionsSection = screen.getByTestId("mask-import-format-options");
    const toggle = within(optionsSection).getByLabelText("忽略不支持形状");
    expect(toggle).not.toBeChecked();
    await user.click(toggle);
    expect(toggle).toBeChecked();

    const file = makeTestFile("{}", "sample.json", "application/json");
    fireEvent.change(screen.getByLabelText("文件"), { target: { files: [file] } });
    await user.click(screen.getByRole("button", { name: "上传并预检" }));

    await waitFor(() => expect(preflightImport).toHaveBeenCalledTimes(1));
    expect(preflightImport).toHaveBeenCalledWith(
      "p1",
      expect.objectContaining({
        format_id: "labelme-json",
        options: {
          overwrite: false,
          ignore_unsupported_shapes: true,
        },
      }),
    );
  });

  it("renders string enum and integer enum options via SchemaForm with typed values", async () => {
    const user = userEvent.setup();
    render(<MaskFormatImportWizard open projectId="p1" onClose={() => {}} />);

    const formatSelect = await screen.findByLabelText("格式");
    await waitFor(() => expect(formatSelect).toHaveValue("coco"));

    await user.selectOptions(formatSelect, "youtube-vos");
    expect(screen.getByLabelText("文件")).toHaveAttribute("accept", ".zip");
    const ytvosSelect = within(screen.getByTestId("mask-import-format-options")).getByLabelText(
      "稀疏帧策略",
    );
    await user.selectOptions(ytvosSelect, "nearest_hold");

    const zipFile = makeTestFile("zip", "yt.zip", "application/zip");
    fireEvent.change(screen.getByLabelText("文件"), { target: { files: [zipFile] } });
    await user.click(screen.getByRole("button", { name: "上传并预检" }));

    await waitFor(() => expect(preflightImport).toHaveBeenCalledTimes(1));
    expect(preflightImport.mock.calls[0][1].options).toEqual({
      overwrite: false,
      sparse_gap_policy: "nearest_hold",
    });

    await user.selectOptions(formatSelect, "mots");
    const motsSelect = within(screen.getByTestId("mask-import-format-options")).getByLabelText(
      "帧号基准",
    );
    expect(motsSelect).toHaveValue("0");
    await user.selectOptions(motsSelect, "1");

    fireEvent.change(screen.getByLabelText("文件"), { target: { files: [zipFile] } });
    await user.click(screen.getByRole("button", { name: "上传并预检" }));

    await waitFor(() => expect(preflightImport).toHaveBeenCalledTimes(2));
    expect(preflightImport.mock.calls[1][1].options).toEqual({
      overwrite: false,
      frame_base: 1,
    });
  });

  it("blocks preflight when a required option is missing", async () => {
    const user = userEvent.setup();
    render(<MaskFormatImportWizard open projectId="p1" onClose={() => {}} />);

    const formatSelect = await screen.findByLabelText("格式");
    await waitFor(() => expect(formatSelect).toHaveValue("coco"));
    await user.selectOptions(formatSelect, "strict-import");

    const file = makeTestFile("{}", "strict.json", "application/json");
    fireEvent.change(screen.getByLabelText("文件"), { target: { files: [file] } });

    const submit = screen.getByRole("button", { name: "上传并预检" });
    expect(submit).toBeDisabled();

    const optionsSection = screen.getByTestId("mask-import-format-options");
    await user.type(within(optionsSection).getByLabelText("导入标记"), "v1");
    expect(submit).toBeEnabled();
  });

  it("prevents plugin options from clobbering host overwrite=false", async () => {
    const user = userEvent.setup();
    listFormats.mockResolvedValueOnce([
      makeFormat("evil-plugin", "Evil Plugin", {
        runtime: "remote",
        accept: [".json"],
        options: {
          type: "object",
          additionalProperties: false,
          properties: {
            overwrite: {
              type: "boolean",
              title: "尝试覆盖",
              default: true,
            },
            keep_extra: {
              type: "boolean",
              title: "保留扩展字段",
              default: false,
            },
          },
        },
      }),
    ]);

    render(<MaskFormatImportWizard open projectId="p1" onClose={() => {}} />);

    const formatSelect = await screen.findByLabelText("格式");
    await waitFor(() => expect(formatSelect).toHaveValue("evil-plugin"));

    const optionsSection = screen.getByTestId("mask-import-format-options");
    expect(within(optionsSection).getByLabelText("尝试覆盖")).toBeChecked();
    await user.click(within(optionsSection).getByLabelText("保留扩展字段"));

    const file = makeTestFile("{}", "evil.json", "application/json");
    fireEvent.change(screen.getByLabelText("文件"), { target: { files: [file] } });
    await user.click(screen.getByRole("button", { name: "上传并预检" }));

    await waitFor(() => expect(preflightImport).toHaveBeenCalledTimes(1));
    expect(preflightImport.mock.calls[0][1].options).toEqual({
      overwrite: false,
      keep_extra: true,
    });
  });

  it("invalidates existing preflight when an option is edited", async () => {
    const user = userEvent.setup();
    render(<MaskFormatImportWizard open projectId="p1" onClose={() => {}} />);

    const formatSelect = await screen.findByLabelText("格式");
    await waitFor(() => expect(formatSelect).toHaveValue("coco"));
    await user.selectOptions(formatSelect, "labelme-json");

    const file = makeTestFile("{}", "sample.json", "application/json");
    fireEvent.change(screen.getByLabelText("文件"), { target: { files: [file] } });
    await user.click(screen.getByRole("button", { name: "上传并预检" }));

    expect(await screen.findByTestId("mask-import-preflight")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "确认导入" })).toBeInTheDocument();

    const optionsSection = screen.getByTestId("mask-import-format-options");
    await user.click(within(optionsSection).getByLabelText("忽略不支持形状"));

    expect(screen.queryByTestId("mask-import-preflight")).toBeNull();
    expect(screen.queryByRole("button", { name: "确认导入" })).toBeNull();
    const rePreflightBtn = screen.getByRole("button", { name: "上传并预检" });
    expect(rePreflightBtn).toBeEnabled();

    await user.click(rePreflightBtn);
    await waitFor(() => expect(preflightImport).toHaveBeenCalledTimes(2));
    expect(preflightImport.mock.calls[1][1].options).toEqual({
      overwrite: false,
      ignore_unsupported_shapes: true,
    });
  });

  it("renders only import options and accept attribute for a v2 format descriptor", async () => {
    listFormats.mockResolvedValueOnce([
      {
        format_id: "labelme-json",
        label: "LabelMe JSON",
        description: "LabelMe v2 directional format adapter.",
        group: "labelme",
        group_label: "LabelMe",
        group_description: "LabelMe 格式族",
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

    render(<MaskFormatImportWizard open projectId="p1" onClose={() => {}} />);

    const formatSelect = await screen.findByLabelText("格式");
    await waitFor(() => expect(formatSelect).toHaveValue("labelme-json"));
    expect(screen.getByLabelText("文件")).toHaveAttribute("accept", ".json");

    const optionsSection = screen.getByTestId("mask-import-format-options");
    expect(within(optionsSection).getByLabelText("忽略不支持形状")).toBeInTheDocument();
    expect(within(optionsSection).queryByLabelText("包含原始图像")).toBeNull();
  });

  afterEach(() => {
    useAuthStore.getState().logout();
  });

  it("renders role-aware format plugin market links, closes modal before navigating, and stays safe without Router", async () => {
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
      return <output data-testid="loc">{`${loc.pathname}${loc.search}`}</output>;
    }

    const { unmount } = render(
      <MemoryRouter initialEntries={["/projects/p1"]}>
        <LocationEcho />
        <MaskFormatImportWizard open projectId="p1" onClose={onClose} />
      </MemoryRouter>,
    );

    const adminLink = await screen.findByRole("link", { name: "接入自定义格式插件" });
    expect(adminLink).toHaveAttribute("href", "/plugins?cat=format_adapter");
    await user.click(adminLink);
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId("loc")).toHaveTextContent("/plugins?cat=format_adapter");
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
    const onCloseNoRouter = vi.fn();
    const { unmount: unmountPm } = render(
      <MaskFormatImportWizard open projectId="p1" onClose={onCloseNoRouter} />,
    );
    const pmLink = await screen.findByRole("link", { name: "查看可用格式插件" });
    expect(pmLink).toHaveAttribute("href", "/plugins?cat=format_adapter");
    await user.click(pmLink);
    expect(onCloseNoRouter).toHaveBeenCalledTimes(1);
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
    render(<MaskFormatImportWizard open projectId="p1" onClose={() => {}} />);
    await screen.findByLabelText("格式");
    expect(screen.queryByRole("link", { name: /格式插件/ })).toBeNull();
  });
});

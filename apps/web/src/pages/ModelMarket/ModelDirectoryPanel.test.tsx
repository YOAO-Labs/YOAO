import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { modelCatalogApi, type CatalogEntry, type ModelCatalogResponse } from "@/api/modelCatalog";
import { ModelDirectoryPanel } from "./ModelDirectoryPanel";
import { groupModelDirectory } from "./modelDirectoryGroups";

vi.mock("@/stores/authStore", () => ({
  useAuthStore: (select: (state: unknown) => unknown) => select({ user: { id: "owner" } }),
}));
vi.mock("@/api/mlCapabilities", () => ({
  useProtocolCapabilities: () => ({ data: { tasks: [{ id: "detect", label: "目标检测" }] } }),
}));

function entry(id: string, size = "n", overrides: Partial<CatalogEntry> = {}): CatalogEntry {
  return {
    id,
    name: "YOLO 目标检测",
    source: "builtin",
    model_id: "detect",
    task: "detect",
    media_type: "image",
    framework: "pytorch",
    model_variants: { series: "yolo11", size },
    publication: "builtin",
    capabilities: {
      id: "detect",
      supported_geometric_outputs: ["bbox"],
      classes: [{ index: 0, name: `${size}-class` }],
    },
    class_metadata: { class_source: "builtin_manifest", verification_status: "uninspected" },
    placements: [{ pool_id: "pool", registry_id: "registry", name: "YOLO 服务", ready: true }],
    operations: { preannotate: { allowed: true } },
    ...overrides,
  };
}
function response(
  items: CatalogEntry[],
  total = items.length,
  cursor?: { next_cursor?: string | null; has_more?: boolean },
): ModelCatalogResponse {
  return {
    items,
    total,
    next_cursor: cursor?.next_cursor ?? null,
    has_more: cursor?.has_more ?? false,
    projects: [{ id: "project", name: "测试项目" }],
  };
}
const clients: QueryClient[] = [];
function renderPanel(url = "/model-market?model_project=project") {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  clients.push(client);
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[url]}>
        <ModelDirectoryPanel />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  vi.spyOn(modelCatalogApi, "list").mockResolvedValue(
    response([entry("nano"), entry("small", "s")]),
  );
});
afterEach(() => {
  cleanup();
  clients.splice(0).forEach((client) => client.clear());
  vi.restoreAllMocks();
});

describe("模型目录分组与详情", () => {
  it("同系列同任务合并，服务池、系列、任务与训练版本仍独立", () => {
    const entries = [
      entry("n"),
      entry("s", "s"),
      entry("v8", "n", { model_variants: { series: "yolov8", size: "n" } }),
      entry("other-pool", "n", {
        placements: [{ pool_id: "other", registry_id: "r2", name: "第二服务池", ready: true }],
      }),
      entry("segment", "n", { task: "segment" }),
      entry("trained-a", "n", { source: "project_trained" }),
      entry("trained-b", "n", { source: "project_trained" }),
    ];
    const groups = groupModelDirectory(entries);
    expect(groups).toHaveLength(6);
    expect(
      groups.find((group) => group.entries.length === 2)?.entries.map((item) => item.id),
    ).toEqual(["n", "s"]);
    expect(
      groupModelDirectory([
        entry("a", "n", { placements: undefined }),
        entry("b", "s", { placements: undefined }),
      ]),
    ).toHaveLength(2);
  });

  it("列表规格只读，详情中切换型号更新类别与精确模型链接，关闭后返回焦点", async () => {
    const user = userEvent.setup();
    renderPanel();
    const table = await screen.findByRole("table");
    expect(within(table).getAllByRole("row")).toHaveLength(2);
    expect(screen.getByText("1 组模型")).toBeInTheDocument();
    const variants = within(table).getByRole("list", { name: "YOLO 目标检测 yolo11 型号规格" });
    expect(
      within(variants)
        .getAllByRole("listitem")
        .map((item) => item.textContent),
    ).toEqual(["n", "s"]);
    expect(within(variants).queryByRole("button")).not.toBeInTheDocument();
    expect(
      within(table).queryByRole("link", { name: "用于预标注 / 管线" }),
    ).not.toBeInTheDocument();
    const trigger = within(table).getByRole("button", { name: "查看详情" });
    await user.click(trigger);
    const dialog = screen.getByRole("dialog", { name: "YOLO 目标检测" });
    await user.click(within(dialog).getByRole("radio", { name: "s" }));
    expect(within(dialog).getByRole("radio", { name: "s" })).toBeChecked();
    expect(within(dialog).getByText("0 · s-class")).toBeInTheDocument();
    expect(within(dialog).getByRole("link", { name: "用于预标注 / 管线" })).toHaveAttribute(
      "href",
      "/ai-pre?project=project&catalog_model=small",
    );
    await user.click(within(dialog).getByRole("radio", { name: "n" }));
    expect(within(dialog).getByText("0 · n-class")).toBeInTheDocument();
    expect(within(dialog).getByRole("link", { name: "用于预标注 / 管线" })).toHaveAttribute(
      "href",
      "/ai-pre?project=project&catalog_model=nano",
    );
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(trigger).toHaveFocus();
  });

  it("首屏仅发起单次游标请求，并可通过游标加载更多规格合并到同组", async () => {
    const user = userEvent.setup();
    const first = Array.from({ length: 50 }, (_, i) => entry(`variant-${i}`, String(i)));
    vi.mocked(modelCatalogApi.list).mockImplementation(async (filters = {}) => {
      if (filters.cursor === "cur-2") {
        return response([entry("last-variant", "last")], 51, {
          next_cursor: null,
          has_more: false,
        });
      }
      return response(first, 51, { next_cursor: "cur-2", has_more: true });
    });
    renderPanel("/model-market");
    await screen.findByText("1 组模型");
    expect(modelCatalogApi.list).toHaveBeenCalledTimes(1);
    expect(modelCatalogApi.list).toHaveBeenCalledWith(
      expect.objectContaining({ limit: 50 }),
      undefined,
      expect.any(AbortSignal),
    );
    await user.click(screen.getByRole("button", { name: "加载更多模型" }));
    expect(await within(screen.getByRole("table")).findByText("last")).toBeInTheDocument();
    expect(screen.getByText(/51 个规格/)).toBeInTheDocument();
    expect(modelCatalogApi.list).toHaveBeenCalledWith(
      expect.objectContaining({ cursor: "cur-2", limit: 50 }),
      undefined,
      expect.any(AbortSignal),
    );
  });

  it("不同规格的类别与状态在列表中提示差异，详情显示所选型号的原因", async () => {
    vi.mocked(modelCatalogApi.list).mockResolvedValue(
      response([
        entry("nano"),
        entry("small", "s", {
          capabilities: {
            ...entry("small").capabilities,
            classes: [
              { index: 0, name: "class-a" },
              { index: 1, name: "class-b" },
            ],
          },
          operations: { preannotate: { allowed: false, reason: "实例离线" } },
        }),
      ]),
    );
    const user = userEvent.setup();
    renderPanel();
    const table = await screen.findByRole("table");
    expect(within(table).getByText("类别因规格而异")).toBeInTheDocument();
    expect(within(table).getByText("使用状态因规格而异")).toBeInTheDocument();
    await user.click(within(table).getByRole("button", { name: "查看详情" }));
    const dialog = screen.getByRole("dialog");
    expect(within(dialog).getByRole("link", { name: "用于预标注 / 管线" })).toBeInTheDocument();
    await user.click(within(dialog).getByRole("radio", { name: "s" }));
    expect(within(dialog).getByText("实例离线")).toBeInTheDocument();
    expect(within(dialog).getByText("原生类别（2）")).toBeInTheDocument();
    expect(
      within(dialog).queryByRole("link", { name: "用于预标注 / 管线" }),
    ).not.toBeInTheDocument();
  });

  it("单一规格在列表与详情中均为静态标签，保留明确的直接使用入口", async () => {
    vi.mocked(modelCatalogApi.list).mockResolvedValue(
      response([entry("only", "n", { model_variants: {} })]),
    );
    const user = userEvent.setup();
    renderPanel();
    const table = await screen.findByRole("table");
    expect(within(table).getByText("默认")).toBeInTheDocument();
    expect(within(table).queryByRole("button", { name: "默认" })).not.toBeInTheDocument();
    expect(within(table).getByRole("link", { name: "用于预标注 / 管线" })).toHaveAttribute(
      "href",
      "/ai-pre?project=project&catalog_model=only",
    );
    await user.click(within(table).getByRole("button", { name: "查看详情" }));
    const dialog = screen.getByRole("dialog");
    expect(within(dialog).getByText("默认")).toBeInTheDocument();
    expect(within(dialog).queryByRole("button", { name: "默认" })).not.toBeInTheDocument();
    expect(within(dialog).getByRole("link", { name: "用于预标注 / 管线" })).toHaveAttribute(
      "href",
      "/ai-pre?project=project&catalog_model=only",
    );
  });

  it("逐字输入模型名时保留词间空格，并按该名称查询所选项目", async () => {
    const user = userEvent.setup();
    renderPanel();
    const search = screen.getByRole("textbox", { name: "搜索模型" });
    await user.type(search, "SAM ");
    expect(search).toHaveValue("SAM ");
    await user.type(search, "2");
    await waitFor(() =>
      expect(modelCatalogApi.list).toHaveBeenCalledWith(
        expect.objectContaining({ q: "SAM 2", project_id: "project" }),
        undefined,
        expect.any(AbortSignal),
      ),
    );
  });

  it("空结果与失败状态保持可见", async () => {
    vi.mocked(modelCatalogApi.list).mockResolvedValue(response([]));
    renderPanel();
    expect(await screen.findByText(/没有匹配的模型/)).toBeInTheDocument();
    cleanup();
    vi.mocked(modelCatalogApi.list).mockRejectedValue(new Error("unavailable"));
    renderPanel();
    expect(await screen.findByRole("alert")).toHaveTextContent("模型目录读取失败");
    expect(screen.getByRole("button", { name: "重试" })).toBeInTheDocument();
  });
  it("展示虚拟列表并合并同组规格，不渲染旧分页控件", async () => {
    const entries = Array.from({ length: 21 }, (_, index) =>
      entry(`model-${index}`, "n", {
        name: `模型 ${index}`,
        model_variants: { series: `series-${index}`, size: "n" },
      }),
    );
    vi.mocked(modelCatalogApi.list).mockResolvedValue(
      response([
        ...entries,
        entry("small", "s", { name: "模型 0", model_variants: { series: "series-0", size: "s" } }),
      ]),
    );
    renderPanel();
    await screen.findByText("21 组模型");
    expect(screen.queryByRole("button", { name: "下一页" })).not.toBeInTheDocument();
    expect(screen.queryByRole("combobox", { name: "每页模型目录数" })).not.toBeInTheDocument();
    expect(
      within(screen.getByRole("list", { name: "模型 0 series-0 型号规格" })).getByText("s"),
    ).toBeInTheDocument();
  });
});

import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClientProvider } from "@tanstack/react-query";
import { createTestQueryClient } from "@/test/queryClient";
import { DatasetSceneFilter } from "./DatasetSceneFilter";
import { ApiError } from "@/api/client";

const api = vi.hoisted(() => ({ sceneOptions: vi.fn() }));
const auth = vi.hoisted(() => ({ revision: 1, session: "one", user: "user" }));
vi.mock("@/api/datasets", () => ({ datasetsApi: api }));
vi.mock("@/hooks/useSessionGuard", () => ({ useSessionRevision: () => auth.revision }));
vi.mock("@/stores/authStore", () => ({
  useAuthStore: (select: (state: unknown) => unknown) =>
    select({ user: { id: auth.user }, sessionId: auth.session }),
}));
const clients: ReturnType<typeof createTestQueryClient>[] = [];
afterEach(() => clients.splice(0).forEach((client) => client.clear()));
const selected = { id: "outside", display_id: "S-99", name: "已选街道" };

function mount(sceneId?: string) {
  const change = vi.fn();
  const client = createTestQueryClient();
  clients.push(client);
  const tree = () => (
    <QueryClientProvider client={client}>
      <DatasetSceneFilter datasetId="dataset" sceneId={sceneId} onChange={change} />
    </QueryClientProvider>
  );
  const view = render(tree());
  return { change, client, refresh: () => view.rerender(tree()) };
}

beforeEach(() => {
  vi.clearAllMocks();
  auth.revision = 1;
  auth.session = "one";
  api.sceneOptions.mockImplementation((_id, params) =>
    Promise.resolve({
      items: params.cursor
        ? [{ id: "last", display_id: "S-21", name: "最后街道" }]
        : [{ id: "first", display_id: "S-01", name: "首条街道" }],
      next_cursor: params.cursor ? null : "cur-2",
      has_more: !params.cursor,
      total: params.cursor ? null : 21,
      selected: params.selected_id ? selected : null,
    }),
  );
});

it("keeps off-page Scene selection while loading more cursor options", async () => {
  const user = userEvent.setup();
  const view = mount("outside");
  await waitFor(() =>
    expect(screen.getByRole("combobox", { name: "Scene 筛选" })).toHaveValue("已选街道"),
  );
  await user.click(screen.getByRole("button", { name: "展开Scene 筛选" }));
  expect(await screen.findByRole("option", { name: "已选街道" })).toBeInTheDocument();
  await user.click(screen.getByRole("button", { name: "加载更多 Scene" }));
  expect(await screen.findByRole("option", { name: "最后街道" })).toBeInTheDocument();
  expect(api.sceneOptions).toHaveBeenLastCalledWith(
    "dataset",
    { limit: 20, cursor: "cur-2", search: undefined, selected_id: "outside" },
    { signal: expect.any(AbortSignal) },
  );
  expect(view.change).not.toHaveBeenCalled();
});

it("searches choices without changing the sample scope and applies only explicit selection", async () => {
  const user = userEvent.setup();
  const view = mount("outside");
  const input = screen.getByRole("combobox", { name: "Scene 筛选" });
  await waitFor(() => expect(input).toHaveValue("已选街道"));
  await user.clear(input);
  await user.type(input, "首条");
  await waitFor(
    () =>
      expect(api.sceneOptions).toHaveBeenLastCalledWith(
        "dataset",
        expect.objectContaining({ search: "首条", cursor: undefined, selected_id: "outside" }),
        { signal: expect.any(AbortSignal) },
      ),
    { timeout: 1000 },
  );
  expect(view.change).not.toHaveBeenCalled();
  await user.click(await screen.findByRole("option", { name: "首条街道" }));
  expect(view.change).toHaveBeenCalledWith("first");
  await user.click(screen.getByRole("button", { name: "清除 Scene 筛选" }));
  expect(view.change).toHaveBeenLastCalledWith(undefined);
});

it("retains an invalid or deleted Scene ID on failure until the user clears it", async () => {
  const user = userEvent.setup();
  api.sceneOptions.mockRejectedValue(new ApiError(404, "Scene missing"));
  const view = mount("dead");
  await screen.findByRole("alert");
  expect(screen.getByRole("combobox", { name: "Scene 筛选" })).toHaveValue("指定 Scene");
  await user.click(screen.getByRole("button", { name: "展开Scene 筛选" }));
  expect(await screen.findByRole("option", { name: "指定 Scene" })).toBeInTheDocument();
  expect(view.change).not.toHaveBeenCalled();
});

it("hides retained names after read access is revoked", async () => {
  const user = userEvent.setup();
  const view = mount("outside");
  await waitFor(() =>
    expect(screen.getByRole("combobox", { name: "Scene 筛选" })).toHaveValue("已选街道"),
  );
  api.sceneOptions.mockRejectedValue(new ApiError(403, "Access revoked"));
  await act(async () => {
    await view.client.invalidateQueries({ queryKey: ["dataset-scene-options"] });
  });
  await screen.findByRole("alert");
  await user.click(screen.getByRole("button", { name: "展开Scene 筛选" }));
  expect(screen.queryByRole("option", { name: "已选街道" })).not.toBeInTheDocument();
  expect(screen.getByRole("option", { name: "指定 Scene" })).toBeInTheDocument();
});

it("retires late option responses when the authenticated session changes", async () => {
  let resolve!: (value: unknown) => void;
  api.sceneOptions.mockImplementationOnce(
    () =>
      new Promise((done) => {
        resolve = done;
      }),
  );
  const view = mount("outside");
  auth.revision++;
  auth.session = "two";
  api.sceneOptions.mockResolvedValue({
    items: [],
    next_cursor: null,
    has_more: false,
    total: 0,
    selected: null,
  });
  view.refresh();
  await screen.findByText("暂无 Scene 选项。");
  await act(async () =>
    resolve({ items: [selected], next_cursor: null, has_more: false, total: 1, selected }),
  );
  expect(screen.queryByRole("option", { name: "已选街道" })).not.toBeInTheDocument();
  expect(view.change).not.toHaveBeenCalled();
});

import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { activeLearningApi } from "@/api/activeLearning";
import { useAuthStore } from "@/stores/authStore";
import { ActiveLearningPage } from "./ActiveLearningPage";
import * as activeLearningScope from "./useActiveLearning";
vi.mock("@/api/activeLearning", () => ({ activeLearningApi: { list: vi.fn() } }));
const clients: QueryClient[] = [];
function mount(query = "") {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  clients.push(client);
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[`/projects/p1/learning/active-learning${query}`]}>
        <Routes>
          <Route path="/projects/:id/learning/active-learning" element={<ActiveLearningPage />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}
beforeEach(() => {
  vi.resetAllMocks();
  useAuthStore.getState().setAuth("list-token", { id: "u1" } as never);
});
afterEach(() => {
  cleanup();
  clients.splice(0).forEach((client) => client.clear());
  vi.restoreAllMocks();
});
it("offers a new round when the list is empty", async () => {
  vi.mocked(activeLearningApi.list).mockResolvedValue({ total: 0, items: [] });
  mount();
  await screen.findByText(/还没有选样轮次/);
  expect(screen.getByRole("link", { name: "新建选样轮次" })).toHaveAttribute(
    "href",
    "/projects/p1/learning/active-learning/new",
  );
});
it("does not render a response for another project", async () => {
  vi.mocked(activeLearningApi.list).mockResolvedValue({
    total: 1,
    items: [{ id: "r1", project_id: "other", name: "foreign round", spec: { round_id: "r1" } }],
  } as never);
  mount();
  await screen.findByText(/轮次列表所属项目或身份不符/);
  expect(screen.queryByText("foreign round")).not.toBeInTheDocument();
});
it("resets round cursor within the same owner and ignores a late response from the prior filter", async () => {
  vi.spyOn(activeLearningScope, "useActiveLearningScope").mockReturnValue("round-list-owner");
  let resolve: ((value: never) => void) | undefined;
  vi.mocked(activeLearningApi.list).mockImplementation(async (_project, cursor, _options, task) => {
    if (cursor === "cur-2")
      return new Promise((done) => {
        resolve = done;
      });
    return {
      total: task === "segment" ? 1 : 21,
      next_cursor: task === "segment" ? null : "cur-2",
      has_more: task !== "segment",
      items:
        task === "segment"
          ? [
              {
                id: "segment",
                project_id: "p1",
                name: "分割轮次",
                status: "succeeded",
                spec: {
                  round_id: "segment",
                  schema: 2,
                  task: "segment",
                  model_ref: { task: "segmentation" },
                  candidate_count: 4,
                  batch_size: 1,
                },
              },
            ]
          : [
              {
                id: "detect-1",
                project_id: "p1",
                name: "检测轮次 1",
                status: "succeeded",
                spec: {
                  round_id: "detect-1",
                  task: "detect",
                  model_ref: { task: "detection" },
                  candidate_count: 4,
                  batch_size: 1,
                },
              },
            ],
    } as never;
  });
  mount();
  await waitFor(() =>
    expect(screen.getByRole("button", { name: "加载更多选样轮次" })).toBeEnabled(),
  );
  fireEvent.click(screen.getByRole("button", { name: "加载更多选样轮次" }));
  await waitFor(() =>
    expect(activeLearningApi.list).toHaveBeenCalledWith(
      "p1",
      "cur-2",
      expect.any(Object),
      undefined,
      20,
    ),
  );
  fireEvent.click(screen.getByRole("radio", { name: "图片实例分割" }));
  expect(await screen.findByText("分割轮次")).toBeVisible();
  expect(activeLearningApi.list).toHaveBeenLastCalledWith(
    "p1",
    undefined,
    expect.any(Object),
    "segment",
    20,
  );
  await act(async () =>
    resolve?.({
      total: 21,
      next_cursor: null,
      has_more: false,
      items: [{ id: "old", project_id: "p1", name: "迟到旧轮次", spec: { round_id: "old" } }],
    } as never),
  );
  expect(screen.queryByText("迟到旧轮次")).not.toBeInTheDocument();
  expect(screen.getByRole("radio", { name: "图片实例分割" })).toBeChecked();
});
it("withholds a mismatched task response from a segmentation filter", async () => {
  vi.mocked(activeLearningApi.list).mockResolvedValue({
    total: 1,
    items: [
      {
        id: "r1",
        project_id: "p1",
        name: "检测轮次",
        spec: { round_id: "r1", model_ref: { task: "detection" } },
      },
    ],
  } as never);
  mount("?task=segment");
  expect(await screen.findByText("轮次列表任务与当前筛选不一致")).toBeVisible();
  expect(screen.queryByText("检测轮次")).not.toBeInTheDocument();
});

import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { http, HttpResponse } from "msw";
import type { ReactNode } from "react";
import { Link, Route, Routes, useLocation, useNavigate } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { DEFAULT_WORKBENCH_PREFERENCES } from "@/api/auth";
import type { ProjectTaskQueryPayload } from "@/api/taskViews";
import { server } from "@/mocks/server";
import { createTestUser, resetAuthUser, seedAuthUser } from "@/test/auth";
import {
  accessResponse,
  createDataManagerTask,
  createTaskView,
  installDataManagerApi,
  READ_CAPABILITIES,
  SCHEMA,
  SUMMARY,
} from "@/test/dataManagerApi";
import { renderWithProviders } from "@/test/renderWithProviders";

import { ProjectDataManagerMembersPage } from "./ProjectDataManagerMembersPage";
import { ProjectDataManagerOverviewPage } from "./ProjectDataManagerOverviewPage";
import { ProjectDataManagerPage } from "./ProjectDataManagerPage";
import { ProjectDataManagerRoute } from "./ProjectDataManagerRoute";
import { updateDataManagerUrl } from "./data-manager/dataManagerUrlState";
import { datasetDataManagerPath, datasetTaskFilter } from "./data-manager/datasetScope";

function LocationProbe() {
  const location = useLocation();
  return (
    <>
      <output data-testid="location">{location.search}</output>
      <output data-testid="pathname">{location.pathname}</output>
    </>
  );
}

function HistoryProbe() {
  const navigate = useNavigate();
  return (
    <>
      <button type="button" onClick={() => navigate(-1)}>
        back
      </button>
      <button type="button" onClick={() => navigate(1)}>
        forward
      </button>
    </>
  );
}

function ExternalViewProbe() {
  const navigate = useNavigate();
  return (
    <button
      type="button"
      data-testid="external-view"
      onClick={() => navigate("/projects/p1/data-manager?lens=tasks&view=saved:v1")}
    >
      external
    </button>
  );
}

function renderDataManager(initialEntry: string, probes?: ReactNode) {
  return renderWithProviders(
    <Routes>
      <Route path="/projects/:id/data-manager" element={<ProjectDataManagerRoute />} />
      <Route
        path="/projects/:id/data-manager/overview"
        element={<ProjectDataManagerOverviewPage />}
      />
      <Route path="/projects/:id/data-manager/data" element={<ProjectDataManagerPage />} />
      <Route
        path="/projects/:id/data-manager/members"
        element={<ProjectDataManagerMembersPage />}
      />
      <Route path="/unauthorized" element={<div>unauthorized</div>} />
    </Routes>,
    { initialEntries: [initialEntry], children: probes },
  );
}

function currentSearch(): URLSearchParams {
  return new URLSearchParams(screen.getByTestId("location").textContent ?? "");
}

function currentView(): string | null {
  return currentSearch().get("view");
}

function lastTaskQuery(queries: ProjectTaskQueryPayload[]): ProjectTaskQueryPayload | undefined {
  return queries[queries.length - 1];
}

beforeEach(() => {
  seedAuthUser(createTestUser());
});

afterEach(() => {
  resetAuthUser();
});

describe("ProjectDataManagerPage task data", () => {
  it("loads tasks at the API boundary and queries the resolved builtin view", async () => {
    const captured = installDataManagerApi();

    renderDataManager("/projects/p1/data-manager?lens=tasks&view=builtin:all");

    expect(await screen.findByText("T-1")).toBeInTheDocument();
    await waitFor(() => expect(captured.taskQueries).toHaveLength(1));
    expect(captured.taskQueries[0]).toMatchObject({
      filter_json: {},
      sort_json: [{ field: "task.created_at", direction: "asc" }],
      columns_json: ["display_id"],
      limit: 50,
    });
    expect(captured.taskQueries[0]).not.toHaveProperty("offset");
  });

  it("never queries a newly selected project with the previous project's filter", async () => {
    const original = installDataManagerApi();
    const targetQueries: ProjectTaskQueryPayload[] = [];
    server.use(
      http.get("*/api/v1/projects/p2", () =>
        HttpResponse.json({ id: "p2", name: "目标项目", display_id: "P-2" }),
      ),
      http.get("*/api/v1/projects/p2/access", () =>
        HttpResponse.json({ ...accessResponse(READ_CAPABILITIES), project_id: "p2" }),
      ),
      http.get("*/api/v1/projects/p2/data-manager/schema", () => HttpResponse.json(SCHEMA)),
      http.get("*/api/v1/projects/p2/task-views", () =>
        HttpResponse.json({
          items: [
            createTaskView({
              project_id: "p2",
              key: "all",
              owner_id: null,
              name: "全部任务",
              visibility: "project",
              builtin: true,
            }),
          ],
        }),
      ),
      http.post("*/api/v1/projects/p2/data-manager/summary", () => HttpResponse.json(SUMMARY)),
      http.post("*/api/v1/projects/p2/tasks/query", async ({ request }) => {
        targetQueries.push((await request.json()) as ProjectTaskQueryPayload);
        return HttpResponse.json({
          items: [createDataManagerTask({ id: "task-2", project_id: "p2", display_id: "T-2" })],
          total: 1,
          next_cursor: null,
          has_more: false,
        });
      }),
    );

    const actor = userEvent.setup();
    renderDataManager(
      "/projects/p2/data-manager",
      <>
        <Link to={"/projects/p1/data-manager?lens=tasks&view=builtin:all&q=source-only"}>
          原项目
        </Link>
        <Link to="/projects/p2/data-manager">目标项目</Link>
      </>,
    );
    await screen.findByText("T-2");
    await actor.click(screen.getByRole("link", { name: "原项目" }));
    const sourceFilter = { field: "task.keyword", op: "contains", value: "source-only" };
    await waitFor(() =>
      expect(lastTaskQuery(original.taskQueries)?.filter_json).toEqual(sourceFilter),
    );

    await actor.click(screen.getByRole("link", { name: "目标项目" }));
    await screen.findByText("T-2");
    expect(screen.getByRole("textbox", { name: "搜索任务编号或文件名" })).toHaveValue("");
    expect(targetQueries.map((query) => query.filter_json)).not.toContainEqual(sourceFilter);
  });

  it("filters the first task and summary requests from a dataset and class deep link", async () => {
    const datasetId = "5c806f2e-1c40-48cb-a809-0a5e013bd276";
    const classFilter = { field: "annotation.class_name", op: "eq", value: "car" };
    const expectedFilter = { op: "and", rules: [datasetTaskFilter(datasetId), classFilter] };
    const captured = installDataManagerApi();
    const summaryRequests: unknown[] = [];
    const datasetField = {
      key: "dataset.dataset_id",
      label: "数据集 ID",
      group: "数据集",
      value_type: "text",
      operators: ["eq", "ne", "in"],
      options: [],
      expensive: false,
      tool_unit_id: null,
      attribute_key: null,
    };
    server.use(
      http.get("*/api/v1/projects/p1/data-manager/schema", () =>
        HttpResponse.json({
          ...SCHEMA,
          filter_fields: [
            ...SCHEMA.filter_fields,
            datasetField,
            { ...datasetField, key: "annotation.class_name", label: "标注类别", group: "标注" },
          ],
        }),
      ),
      http.post("*/api/v1/projects/p1/data-manager/summary", async ({ request }) => {
        summaryRequests.push(await request.json());
        return HttpResponse.json(SUMMARY);
      }),
    );

    renderDataManager(datasetDataManagerPath("p1", datasetId, classFilter));

    expect(await screen.findByText("T-1")).toBeInTheDocument();
    await waitFor(() => {
      expect(captured.taskQueries).toHaveLength(1);
      expect(summaryRequests).toHaveLength(1);
    });
    expect(captured.taskQueries[0].filter_json).toEqual(expectedFilter);
    expect(summaryRequests[0]).toEqual({ filter_json: expectedFilter });
  });

  it("loads the next cursor page on demand and preserves previously loaded tasks", async () => {
    const captured = installDataManagerApi();
    server.use(
      http.post("*/api/v1/projects/p1/tasks/query", async ({ request }) => {
        const payload = (await request.json()) as ProjectTaskQueryPayload;
        captured.taskQueries.push(payload);
        if (payload.cursor === "cursor-page-2") {
          return HttpResponse.json({
            items: [
              createDataManagerTask({ id: "task-2", display_id: "T-2", file_name: "two.png" }),
            ],
            total: 2,
            next_cursor: null,
            has_more: false,
          });
        }
        return HttpResponse.json({
          items: [createDataManagerTask({ id: "task-1", display_id: "T-1", file_name: "one.png" })],
          total: 2,
          next_cursor: "cursor-page-2",
          has_more: true,
        });
      }),
    );

    renderDataManager("/projects/p1/data-manager?lens=tasks&view=builtin:all");
    expect(await screen.findByText("T-1")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "加载更多" }));

    expect(await screen.findByText("T-2")).toBeInTheDocument();
    expect(screen.getByText("T-1")).toBeInTheDocument();
    expect(lastTaskQuery(captured.taskQueries)).toMatchObject({
      limit: 50,
      cursor: "cursor-page-2",
    });
  });

  it("restores the URL filter for a saved view without issuing a premature query", async () => {
    const filter = {
      op: "or" as const,
      rules: [
        { field: "task.status", op: "eq" as const, value: "pending" },
        { field: "task.status", op: "eq" as const, value: "review" },
      ],
    };
    const search = updateDataManagerUrl("layout=compact", {
      lens: "tasks",
      view: "saved:v1",
      query: "",
      filter,
      sort: [{ field: "task.created_at", direction: "asc" }],
      columns: ["display_id"],
      selected: null,
    }).toString();
    const captured = installDataManagerApi();

    renderDataManager(`/projects/p1/data-manager?${search}`);

    await waitFor(() => expect(captured.taskQueries).toHaveLength(1));
    expect(captured.taskQueries[0].filter_json).toEqual(filter);
  });

  it("re-queries with the selected saved view's filter", async () => {
    const captured = installDataManagerApi();
    const user = userEvent.setup();

    renderDataManager("/projects/p1/data-manager?lens=tasks&view=builtin:all", <LocationProbe />);
    expect(await screen.findByText("T-1")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: /^第二视图/ }));

    await waitFor(() => expect(currentView()).toBe("saved:v2"));
    await waitFor(() =>
      expect(lastTaskQuery(captured.taskQueries)?.filter_json).toEqual({
        field: "task.status",
        op: "eq",
        value: "pending",
      }),
    );
  });

  it("restores each view filter through browser history", async () => {
    const captured = installDataManagerApi();
    const user = userEvent.setup();

    renderDataManager(
      "/projects/p1/data-manager?lens=tasks&view=saved:v1",
      <>
        <LocationProbe />
        <HistoryProbe />
      </>,
    );

    await waitFor(() => expect(lastTaskQuery(captured.taskQueries)?.filter_json).toEqual({}));

    await user.click(screen.getByRole("button", { name: /^第二视图/ }));
    await waitFor(() => expect(currentView()).toBe("saved:v2"));
    await waitFor(() =>
      expect(lastTaskQuery(captured.taskQueries)?.filter_json).toEqual({
        field: "task.status",
        op: "eq",
        value: "pending",
      }),
    );

    await user.click(screen.getByRole("button", { name: "back" }));
    await waitFor(() => expect(currentView()).toBe("saved:v1"));
    await waitFor(() => expect(lastTaskQuery(captured.taskQueries)?.filter_json).toEqual({}));

    await user.click(screen.getByRole("button", { name: "forward" }));
    await waitFor(() => expect(currentView()).toBe("saved:v2"));
    await waitFor(() =>
      expect(lastTaskQuery(captured.taskQueries)?.filter_json).toEqual({
        field: "task.status",
        op: "eq",
        value: "pending",
      }),
    );
  });

  it("hydrates a selected task outside the first page through the task API", async () => {
    installDataManagerApi({ tasks: [] });
    const search = updateDataManagerUrl("", {
      lens: "tasks",
      view: "builtin:all",
      query: "",
      filter: null,
      sort: null,
      columns: null,
      selected: "task-deep",
    }).toString();

    renderDataManager(`/projects/p1/data-manager?${search}`);

    expect(await screen.findByRole("heading", { name: "T-deep" })).toBeInTheDocument();
  });

  it("normalizes a legacy feedback column at the API boundary", async () => {
    const captured = installDataManagerApi({
      tasks: [
        createDataManagerTask({
          id: "task-cols",
          display_id: "T-cols",
          file_name: "cols.png",
          unresolved_issue_count: 1,
          unresolved_feedback_count: 1,
          comment_count: 4,
        }),
      ],
    });
    const search = updateDataManagerUrl("", {
      lens: "tasks",
      view: "builtin:all",
      query: "",
      filter: null,
      sort: null,
      columns: ["display_id", "unresolved_feedback_count", "comment_count"],
      selected: null,
    }).toString();

    renderDataManager(`/projects/p1/data-manager?${search}`);

    await waitFor(() =>
      expect(lastTaskQuery(captured.taskQueries)?.columns_json).toEqual([
        "display_id",
        "unresolved_issue_count",
        "comment_count",
      ]),
    );
    expect(screen.getAllByRole("columnheader", { name: "未解决问题" })).toHaveLength(1);
    expect(screen.queryByRole("columnheader", { name: "反馈" })).not.toBeInTheDocument();
    const row = await screen.findByRole("row", { name: /T-cols/ });
    expect(within(row).getByText("4")).toBeInTheDocument();
  });

  it("renders empty filter state with reset button when active filter returns no tasks", async () => {
    installDataManagerApi({ tasks: [] });
    const filter = { field: "task.status", op: "eq" as const, value: "completed" };
    const search = updateDataManagerUrl("", {
      lens: "tasks",
      view: "builtin:all",
      query: "",
      filter,
      sort: null,
      columns: ["display_id"],
      selected: null,
    }).toString();

    renderDataManager(`/projects/p1/data-manager?${search}`);

    expect(await screen.findByText("未找到匹配任务")).toBeInTheDocument();
    const resetBtn = screen.getByRole("button", { name: "重置所有筛选" });
    expect(resetBtn).toBeInTheDocument();

    fireEvent.click(resetBtn);
    await waitFor(() => {
      expect(screen.queryByText("未找到匹配任务")).toBeNull();
    });
  });

  it("does not open task detail from the gallery selection checkbox", async () => {
    const captured = installDataManagerApi({
      tasks: [
        createDataManagerTask({
          id: "task-gallery",
          display_id: "T-gallery",
          file_name: "gallery.bin",
          file_type: "point_cloud",
        }),
      ],
    });
    const search = updateDataManagerUrl("", {
      lens: "tasks",
      view: "builtin:all",
      query: "",
      filter: null,
      sort: null,
      columns: ["display_id"],
      selected: null,
      layout: "gallery",
    }).toString();

    renderDataManager(`/projects/p1/data-manager?${search}`);

    const checkbox = await screen.findByRole("checkbox", { name: "选择任务 T-gallery" });
    await waitFor(() =>
      expect(lastTaskQuery(captured.taskQueries)?.columns_json).toEqual([
        "display_id",
        "annotation_count",
        "unresolved_issue_count",
        "comment_count",
      ]),
    );
    expect(screen.getByLabelText("任务画廊").parentElement).toHaveClass("min-h-[280px]");

    fireEvent.click(checkbox.parentElement!);
    fireEvent.keyDown(checkbox, { key: " " });
    fireEvent.keyDown(checkbox, { key: "Enter" });

    expect(screen.queryByRole("heading", { name: "T-gallery" })).not.toBeInTheDocument();
    expect(screen.getByRole("img", { name: "点云数据" })).toHaveTextContent("点云");
  });

  it("does not query while a newly added condition has no value", async () => {
    const captured = installDataManagerApi();
    const user = userEvent.setup();

    renderDataManager("/projects/p1/data-manager?lens=tasks&view=builtin:all");
    expect(await screen.findByText("T-1")).toBeInTheDocument();
    await waitFor(() => expect(captured.taskQueries).toHaveLength(1));

    await user.click(screen.getByRole("button", { name: "筛选" }));
    await user.click(screen.getByRole("option", { name: /标注员 task\.assignee/ }));

    expect(captured.taskQueries).toHaveLength(1);
    expect(screen.getByRole("button", { name: "刷新" })).toBeDisabled();
  });

  it("rejects a deeply nested URL filter before querying", async () => {
    const captured = installDataManagerApi();
    let filter: Record<string, unknown> = {
      field: "task.status",
      op: "eq",
      value: "pending",
    };
    for (let index = 0; index < 1000; index += 1) {
      filter = { op: "and", rules: [filter] };
    }
    const raw = JSON.stringify({ v: 1, value: filter });
    const search = new URLSearchParams({ filter: raw, keep: "external-link" });

    renderDataManager(`/projects/p1/data-manager?${search}`, <LocationProbe />);

    expect(
      await screen.findByText(/筛选条件嵌套超过 32 层/, { selector: '[role="alert"]' }),
    ).toBeVisible();
    expect(currentSearch().get("filter")).toBe(raw);
    expect(currentSearch().get("keep")).toBe("external-link");
    expect(captured.taskQueries).toHaveLength(0);
    expect(screen.getByRole("button", { name: "刷新" })).toBeDisabled();
  });
});

describe("ProjectDataManagerPage project permissions", () => {
  it("renders independent overview, data, and members pages without the top segmented switcher", async () => {
    installDataManagerApi({
      capabilities: [...READ_CAPABILITIES, "performance.read"],
    });
    server.use(
      http.get("*/api/v1/projects/p1/performance/members", () =>
        HttpResponse.json({
          scope: {
            project_id: "p1",
            from: "2026-12-09",
            to: "2026-12-15",
            timezone: "UTC",
            work_type: "annotation",
            account_status: "all",
            include_historical: false,
          },
          coverage: {
            events_ready: true,
            active_time_ready: true,
            history_complete: true,
            notes: [],
          },
          project_totals: {
            submitted_tasks: { value: 2, status: "ok" },
            approved_task_outcomes: { value: 1, status: "ok" },
            current_backlog: { value: 1, status: "ok" },
            review_backlog: { value: 0, status: "ok" },
            annotated_images: { value: 2, status: "ok" },
            retained_objects: { value: 4, status: "ok" },
          },
          items: [],
          next_cursor: null,
          has_more: false,
          total: 0,
        }),
      ),
    );

    const first = renderDataManager(
      "/projects/p1/data-manager?lens=tasks&view=builtin:all",
      <LocationProbe />,
    );

    expect(await screen.findByText("T-1")).toBeInTheDocument();
    expect(screen.getByTestId("pathname")).toHaveTextContent("/projects/p1/data-manager/data");
    expect(screen.getByRole("heading", { level: 1, name: "数据浏览" })).toBeVisible();
    expect(screen.queryByRole("navigation", { name: "Data Manager 项目区域" })).toBeNull();
    first.unmount();

    const second = renderDataManager(
      "/projects/p1/data-manager?section=overview",
      <LocationProbe />,
    );
    expect(await screen.findByRole("heading", { level: 1, name: "项目概览" })).toBeVisible();
    expect(screen.getByTestId("pathname")).toHaveTextContent("/projects/p1/data-manager/overview");
    expect(screen.queryByRole("navigation", { name: "Data Manager 项目区域" })).toBeNull();
    second.unmount();

    renderDataManager("/projects/p1/data-manager/members", <LocationProbe />);
    expect(await screen.findByRole("heading", { level: 1, name: "成员绩效" })).toBeVisible();
    expect(screen.getByTestId("pathname")).toHaveTextContent("/projects/p1/data-manager/members");
    expect(screen.queryByRole("navigation", { name: "Data Manager 项目区域" })).toBeNull();
  });

  it("drops an unauthorized members section back to /data-manager/data", async () => {
    installDataManagerApi({ capabilities: READ_CAPABILITIES });

    renderDataManager("/projects/p1/data-manager?lens=tasks&section=members", <LocationProbe />);

    await waitFor(() =>
      expect(screen.getByTestId("pathname")).toHaveTextContent("/projects/p1/data-manager/data"),
    );
    expect(currentSearch().get("section")).toBeNull();
    expect(screen.queryByRole("navigation", { name: "Data Manager 项目区域" })).toBeNull();
    expect(await screen.findByText("T-1")).toBeInTheDocument();
  });
});

describe("ProjectDataManagerPage failure and asynchronous state", () => {
  it("offers a retry action when the schema request fails", async () => {
    const captured = installDataManagerApi({ schemaStatus: 500 });
    const user = userEvent.setup();

    renderDataManager("/projects/p1/data-manager?lens=tasks");

    expect(await screen.findByRole("alert")).toHaveTextContent("无法加载 Data Manager 筛选字段");
    await user.click(screen.getByRole("button", { name: "重试" }));
    await waitFor(() => expect(captured.schemaRequests).toBe(2));
  });

  it("does not navigate after a create completes once the selected view changed", async () => {
    let releaseCreate!: () => void;
    const createdViewGate = new Promise<void>((resolve) => {
      releaseCreate = resolve;
    });
    const captured = installDataManagerApi({
      createdViewGate,
      createdView: createTaskView({ id: "v-created", name: "异步视图" }),
    });
    const user = userEvent.setup();

    renderDataManager(
      "/projects/p1/data-manager?lens=tasks",
      <>
        <LocationProbe />
        <ExternalViewProbe />
      </>,
    );
    expect(await screen.findByText("T-1")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "保存视图" }));
    const dialog = await screen.findByRole("dialog", { name: "保存任务视图" });
    const nameInput = within(dialog).getByRole("textbox", { name: "视图名称" });
    await user.clear(nameInput);
    await user.type(nameInput, "异步视图");
    await user.click(within(dialog).getByRole("button", { name: "保存" }));
    await waitFor(() => expect(captured.createdViewPayloads).toHaveLength(1));

    fireEvent.click(screen.getByTestId("external-view"));
    await waitFor(() => expect(currentView()).toBe("saved:v1"));

    await act(async () => {
      releaseCreate();
      await new Promise((resolve) => setTimeout(resolve, 25));
    });
    expect(currentView()).toBe("saved:v1");
  });

  it("keeps selection and permitted actions together as tasks are selected and cleared", async () => {
    installDataManagerApi({
      capabilities: [...READ_CAPABILITIES, "export.annotations"],
      tasks: [
        createDataManagerTask({
          id: "task-bubble-1",
          display_id: "T-bubble-1",
        }),
      ],
    });
    server.use(
      http.get("*/api/v1/projects/p1/ml-backends", () => HttpResponse.json([])),
      http.get("*/api/v1/projects/p1/members", () => HttpResponse.json([])),
      http.get("*/api/v1/projects/p1/model-catalog", () =>
        HttpResponse.json({ items: [], total: 0, page: 1, page_size: 200 }),
      ),
      http.get("*/api/v1/auth/me/preferences", () =>
        HttpResponse.json({ ai: {}, ui: {}, workbench: DEFAULT_WORKBENCH_PREFERENCES }),
      ),
    );

    renderDataManager("/projects/p1/data-manager?lens=tasks&view=builtin:all");
    expect(await screen.findByText("T-bubble-1")).toBeInTheDocument();

    expect(screen.queryByRole("group", { name: "任务批量操作" })).toBeNull();

    const checkbox = screen.getByRole("checkbox", { name: "选择任务 T-bubble-1" });
    fireEvent.click(checkbox);

    const actions = within(screen.getByRole("group", { name: "任务批量操作" }));
    const clear = actions.getByRole("button", { name: "清除任务选择" });
    const exportTasks = await actions.findByRole("button", { name: "导出" });
    expect(actions.getByText("已选择 1 / 200 个任务")).toBeVisible();
    expect(actions.getAllByText(/已选(?:择)? 1(?: \/ 200)? 个任务/)).toHaveLength(1);
    expect(clear).toBeEnabled();
    expect(exportTasks).toBeEnabled();
    expect(actions.getByRole("button", { name: "分派" })).toBeDisabled();
    expect(actions.getByRole("button", { name: "运行预标" })).toBeDisabled();

    fireEvent.click(clear);
    expect(checkbox).not.toBeChecked();
    expect(screen.queryByRole("group", { name: "任务批量操作" })).toBeNull();
  });
});

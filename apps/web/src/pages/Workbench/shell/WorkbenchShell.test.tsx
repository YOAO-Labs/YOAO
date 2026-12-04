import { QueryClientProvider, onlineManager, type QueryClient } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { http, HttpResponse } from "msw";
import { createMemoryRouter, RouterProvider } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { server } from "@/mocks/server";
import { createTestQueryClient } from "@/test/queryClient";
import { renderWithProviders } from "@/test/renderWithProviders";
import type * as ShellModel from "../state/useWorkbenchShellModel";

const mockUseWorkbenchShellModel = vi.fn();
const readyModel = {
  kind: "ready",
  layout: {},
  maskCorrectionDialog: { open: false },
  conversionDialog: { open: false },
};

vi.mock("../state/useWorkbenchShellModel", () => ({
  useWorkbenchShellModel: (...args: unknown[]) => mockUseWorkbenchShellModel(...args),
}));
vi.mock("./WorkbenchLayout", () => ({
  WorkbenchLayout: ({
    stageOverlay,
    topbar,
  }: {
    stageOverlay?: React.ReactNode;
    topbar?: { task: { file_name: string } };
  }) => (
    <div data-testid="layout">
      {topbar?.task.file_name}
      {stageOverlay}
    </div>
  ),
}));

import { WorkbenchShell } from "./WorkbenchShell";

describe("WorkbenchShell", () => {
  it("does not offer issue or navigation actions until the model is loaded", () => {
    mockUseWorkbenchShellModel.mockReturnValue({ kind: "loading" });
    render(<WorkbenchShell />);
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("renders empty state and delegates back action", () => {
    const onBack = vi.fn();
    mockUseWorkbenchShellModel.mockReturnValue({
      kind: "empty",
      icon: "warning",
      message: "项目不存在或无访问权限",
      onBack,
    });

    render(<WorkbenchShell />);

    expect(screen.getByText("项目不存在或无访问权限")).toBeTruthy();
    fireEvent.click(screen.getByRole("button"));
    expect(onBack).toHaveBeenCalledOnce();
  });

  it("can leave a failed task list without retrying it", () => {
    const onBack = vi.fn();
    const onRetry = vi.fn();
    mockUseWorkbenchShellModel.mockReturnValue({
      kind: "task-list-error",
      error: new Error("unavailable"),
      onBack,
      onRetry,
    });
    render(<WorkbenchShell />);
    fireEvent.click(screen.getByRole("button", { name: "返回" }));
    expect(onBack).toHaveBeenCalledOnce();
    expect(onRetry).not.toHaveBeenCalled();
  });

  it("renders issue controls when ready", () => {
    const onOpenList = vi.fn();
    const onToggleIssuePinDrop = vi.fn();
    mockUseWorkbenchShellModel.mockReturnValue({
      ...readyModel,
      issueSection: {
        openIssueCount: 2,
        issuePinsComplete: true,
        stageKind: "image",
        issuePinDropArmed: true,
        onOpenList,
        onToggleIssuePinDrop,
        createModal: { open: false },
      },
    });

    render(<WorkbenchShell />);

    expect(screen.getByTestId("issue-fab")).toHaveAccessibleName("查看问题（2 个未解决）");

    fireEvent.click(screen.getByTestId("issue-fab"));
    fireEvent.click(screen.getByTestId("issue-pin-fab"));

    expect(onOpenList).toHaveBeenCalledOnce();
    expect(onToggleIssuePinDrop).toHaveBeenCalledOnce();
  });

  it("preserves a rejected pixel issue and closes only after its retry succeeds", async () => {
    const onClose = vi.fn();
    const requests: unknown[] = [];
    server.use(
      http.post("*/api/v1/feedbacks", async ({ request }) => {
        requests.push(await request.json());
        if (requests.length === 1)
          return HttpResponse.json({ detail: "服务暂时不可用" }, { status: 503 });
        return HttpResponse.json(
          { id: "issue-1", project_id: "P1", task_id: "T2" },
          { status: 201 },
        );
      }),
    );
    mockUseWorkbenchShellModel.mockReturnValue({
      ...readyModel,
      issueSection: {
        stageKind: "image",
        openIssueCount: 0,
        issuePinsComplete: true,
        createModal: {
          open: true,
          projectId: "P1",
          taskId: "T2",
          listParams: { project_id: "P1", task_id: "T2", kind: "issue" },
          prefilledAnchor: { x: 0.2, y: 0.6 },
          onClose,
        },
      },
    });
    renderWithProviders(<WorkbenchShell />);
    const dialog = within(await screen.findByRole("dialog", { name: "标记问题" }));
    const submit = dialog.getByRole("button", { name: "提交" });
    expect(submit).toBeDisabled();
    fireEvent.change(dialog.getByPlaceholderText("描述问题位置 / 现象 / 期望行为"), {
      target: { value: " 边界偏移 " },
    });
    fireEvent.click(submit);
    expect(await dialog.findByText("服务暂时不可用")).toBeVisible();
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.click(submit);
    await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
    const expected = {
      kind: "issue",
      anchor_type: "pixel",
      project_id: "P1",
      task_id: "T2",
      anchor_position: { x: 0.2, y: 0.6 },
      severity: "warn",
      title: null,
      body: "边界偏移",
    };
    expect(requests).toEqual([expected, expected]);
  });

  it.each(["preparing", "ready", "cancelled", "timeout", "unavailable"] as const)(
    "video issues expose %s without claiming failed navigation is ready",
    (status) => {
      const onRetryIssueNavigation = vi.fn(async () => {});
      const onToggleIssuePinDrop = vi.fn();
      mockUseWorkbenchShellModel.mockReturnValue({
        ...readyModel,
        issueSection: {
          openIssueCount: 0,
          issuePinsComplete: true,
          stageKind: "video",
          issuePinDropArmed: false,
          onOpenList: vi.fn(),
          onToggleIssuePinDrop,
          issueNavigation: { status, frameIndex: 0 },
          onRetryIssueNavigation,
          createModal: { open: false },
        },
      });
      render(<WorkbenchShell />);
      fireEvent.click(screen.getByTestId("issue-pin-fab"));
      expect(onToggleIssuePinDrop).toHaveBeenCalledOnce();
      const progress = screen.getByTestId("issue-frame-navigation");
      expect(screen.getByTestId("layout")).toContainElement(progress);
      expect(progress).toHaveAttribute("data-status", status);
      expect(progress).toHaveAttribute("data-frame-index", "0");
      expect(progress.textContent?.includes("已定位")).toBe(status === "ready");
      const retry = screen.queryByRole("button", { name: "重试" });
      if (status === "preparing" || status === "ready") expect(retry).toBeNull();
      else {
        expect(retry).not.toBeNull();
        fireEvent.click(retry!);
        expect(onRetryIssueNavigation).toHaveBeenCalledOnce();
      }
    },
  );

  it("shows unknown counts and incomplete pins with a scoped retry", () => {
    const onRetryIssuePins = vi.fn(async () => {});
    const issueSection = {
      openIssueCount: null,
      openIssueCountLoading: true,
      openIssueCountError: false,
      issuePinsComplete: false,
      issuePinsLoadedCount: 200,
      issuePinsError: false,
      stageKind: "image",
      onRetryIssuePins,
      createModal: { open: false },
    };
    mockUseWorkbenchShellModel.mockReturnValue({ ...readyModel, issueSection });
    const view = render(<WorkbenchShell />);
    expect(screen.getByTestId("issue-fab")).toHaveAccessibleName("查看问题（数量加载中）");
    expect(screen.getByTestId("issue-pin-coverage")).toHaveTextContent("已显示 200 个");
    mockUseWorkbenchShellModel.mockReturnValue({
      ...readyModel,
      issueSection: {
        ...issueSection,
        openIssueCountLoading: false,
        openIssueCountError: true,
        issuePinsError: true,
      },
    });
    view.rerender(<WorkbenchShell />);
    expect(screen.getByTestId("issue-fab")).toHaveAccessibleName("查看问题（数量暂不可用）");
    expect(screen.getByTestId("issue-pin-coverage")).toHaveAttribute("data-status", "error");
    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    expect(onRetryIssuePins).toHaveBeenCalledOnce();
  });
});

describe("WorkbenchShell task list", () => {
  const task = { id: "t1", project_id: "p1", file_name: "街景.png", file_type: "image" };
  const emptyPage = { items: [], total: 0, limit: 100, offset: 0, next_cursor: null };
  const unavailable = () => HttpResponse.json({ detail: "服务暂时不可用" }, { status: 503 });
  let client: QueryClient;
  let previousOnline: boolean;

  beforeEach(async () => {
    client = createTestQueryClient();
    client.setQueryData(["project", "p1"], { id: "p1", name: "街景标注", type_key: "image" });
    previousOnline = onlineManager.isOnline();
    onlineManager.setOnline(false);
    client.setQueryDefaults(["tasks"], { networkMode: "always" });
    client.setQueryDefaults(["task"], { networkMode: "always" });
    const actual = await vi.importActual<typeof ShellModel>("../state/useWorkbenchShellModel");
    mockUseWorkbenchShellModel.mockImplementation(actual.useWorkbenchShellModel);
  });

  afterEach(() => {
    cleanup();
    client.clear();
    onlineManager.setOnline(previousOnline);
  });

  function open(path: string) {
    const router = createMemoryRouter(
      [
        { path: "/projects/:id/annotate", element: <WorkbenchShell /> },
        { path: "/projects/:id/review", element: <WorkbenchShell mode="review" /> },
      ],
      { initialEntries: [path] },
    );
    render(
      <QueryClientProvider client={client}>
        <RouterProvider router={router} />
      </QueryClientProvider>,
    );
    return router;
  }

  it.each(["annotate", "review"] as const)(
    "%s retries the failed batch list and opens the returned task",
    async (mode) => {
      const scopes: (string | null)[][] = [];
      server.use(
        http.get("*/api/v1/tasks", ({ request }) => {
          const params = new URL(request.url).searchParams;
          scopes.push([params.get("project_id"), params.get("batch_id"), params.get("status")]);
          return scopes.length === 1
            ? unavailable()
            : HttpResponse.json({
                ...emptyPage,
                items: [{ ...task, status: mode === "review" ? "review" : "pending" }],
                total: 1,
              });
        }),
      );
      open(`/projects/p1/${mode}?batch=b1`);
      const error = await screen.findByRole("alert");
      expect(error).toHaveTextContent("无法加载任务列表");
      expect(screen.queryByText("该项目暂无任务")).not.toBeInTheDocument();
      expect(screen.getByRole("button", { name: "返回" })).toBeVisible();
      fireEvent.click(within(error).getByRole("button", { name: "重新加载" }));
      expect(await screen.findByText(task.file_name)).toBeVisible();
      const scope = ["p1", "b1", mode === "review" ? "review" : null];
      expect(scopes).toEqual([scope, scope]);
    },
  );

  it.each(["annotate", "review"] as const)(
    "%s shows an empty queue only after the current batch returns zero tasks",
    async (mode) => {
      server.use(
        http.get("*/api/v1/tasks", ({ request }) =>
          new URL(request.url).searchParams.get("batch_id") === "empty"
            ? HttpResponse.json(emptyPage)
            : unavailable(),
        ),
      );
      const router = open(`/projects/p1/${mode}?batch=failed`);
      expect(await screen.findByRole("alert")).toHaveTextContent("无法加载任务列表");
      await act(() => router.navigate(`/projects/p1/${mode}?batch=empty`));
      expect(await screen.findByText("该项目暂无任务")).toBeVisible();
      expect(screen.queryByRole("button", { name: "重新加载" })).not.toBeInTheDocument();
    },
  );

  it("keeps the cached task open when refreshing its list fails", async () => {
    const key = ["tasks", "p1", {}];
    client.setQueryData(key, {
      pageParams: [undefined],
      pages: [{ ...emptyPage, items: [task], total: 1 }],
    });
    server.use(http.get("*/api/v1/tasks", unavailable));
    open("/projects/p1/annotate");
    await waitFor(() => expect(client.getQueryState(key)?.status).toBe("error"));
    expect(screen.getByText(task.file_name)).toBeVisible();
    expect(screen.queryByText("无法加载任务列表")).not.toBeInTheDocument();
  });

  it.each([
    ["?task=t1", "p1", task.file_name],
    ["?task=t1", "other-project", "任务不属于当前项目"],
    ["?task=t1&discussion=bogus", "p1", "讨论链接不完整或格式无效"],
    [
      "?task=11111111-1111-1111-1111-111111111111&discussion=issues&issue=22222222-2222-2222-2222-222222222222",
      "other-project",
      "讨论目标不属于当前项目",
    ],
  ])("preserves the direct target or its warning for %s in %s", async (search, projectId, text) => {
    server.use(
      http.get("*/api/v1/tasks", unavailable),
      http.get("*/api/v1/tasks/:id", ({ params }) =>
        HttpResponse.json({ ...task, id: params.id, project_id: projectId }),
      ),
    );
    open(`/projects/p1/annotate${search}`);
    await waitFor(() => expect(client.getQueryState(["tasks", "p1", {}])?.status).toBe("error"));
    expect(await screen.findByText(text)).toBeVisible();
    expect(screen.queryByText("无法加载任务列表")).not.toBeInTheDocument();
  });

  it.each([
    ["/projects/offline/annotate", "项目信息"],
    ["/projects/p1/annotate?task=t1", "目标任务"],
    ["/projects/p1/annotate", "任务列表"],
  ])("waits for %s while its initial query is offline", (path, resource) => {
    client.setQueryDefaults(["tasks"], { networkMode: "online" });
    client.setQueryDefaults(["task"], { networkMode: "online" });
    open(path);
    expect(screen.getByRole("status")).toHaveTextContent(`${resource}会在恢复后自动继续`);
    expect(screen.queryByText("该项目暂无任务")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "重新加载" })).not.toBeInTheDocument();
  });
});

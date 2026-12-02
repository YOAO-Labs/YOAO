import { fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AnnotationHistoryResponse } from "@/api/annotationHistory";

interface MockHistoryQuery {
  data: AnnotationHistoryResponse | undefined;
  isLoading: boolean;
  error: unknown;
  refetch: ReturnType<typeof vi.fn>;
}

const mocks = vi.hoisted(() => ({
  annotationQuery: {
    data: undefined as AnnotationHistoryResponse | undefined,
    isLoading: false as boolean,
    error: null as unknown,
    refetch: vi.fn(),
  } satisfies MockHistoryQuery,
  taskQuery: {
    data: undefined as AnnotationHistoryResponse | undefined,
    isLoading: false as boolean,
    error: null as unknown,
    refetch: vi.fn(),
  } satisfies MockHistoryQuery,
  useAnnotationAuditHistory: vi.fn(),
  useTaskAuditHistory: vi.fn(),
}));

vi.mock("@/hooks/useAnnotationAuditHistory", () => ({
  useAnnotationAuditHistory: (annotationId: string | null) => {
    mocks.useAnnotationAuditHistory(annotationId);
    return mocks.annotationQuery;
  },
  useTaskAuditHistory: (taskId: string | null, enabled?: boolean) => {
    mocks.useTaskAuditHistory(taskId, enabled);
    return mocks.taskQuery;
  },
}));

import { HistoryPanel } from "./HistoryPanel";

const sampleAnnotationHistory: AnnotationHistoryResponse = {
  annotation_id: "ann-1",
  task_id: "task-1",
  entries: [
    {
      kind: "audit",
      timestamp: new Date().toISOString(),
      actor: {
        id: "u1",
        name: "张三",
        email: "zhangsan@example.com",
        role: "annotator",
        avatar_initial: "张",
      },
      action: "annotation.create",
      detail: { class_name: "car" },
      comment_id: null,
      body: null,
    },
  ],
};

const sampleTaskHistory: AnnotationHistoryResponse = {
  annotation_id: null,
  task_id: "task-1",
  entries: [
    {
      kind: "audit",
      timestamp: new Date().toISOString(),
      actor: {
        id: "u2",
        name: "李四",
        email: "lisi@example.com",
        role: "reviewer",
        avatar_initial: "李",
      },
      action: "task.submit",
      detail: null,
      comment_id: null,
      body: null,
    },
  ],
};

beforeEach(() => {
  mocks.annotationQuery.data = undefined;
  mocks.annotationQuery.isLoading = false;
  mocks.annotationQuery.error = null;
  mocks.annotationQuery.refetch.mockReset();

  mocks.taskQuery.data = undefined;
  mocks.taskQuery.isLoading = false;
  mocks.taskQuery.error = null;
  mocks.taskQuery.refetch.mockReset();

  mocks.useAnnotationAuditHistory.mockReset();
  mocks.useTaskAuditHistory.mockReset();
});

describe("HistoryPanel", () => {
  it("shows empty status fallback without querying when both taskId and annotationId are null", () => {
    render(<HistoryPanel annotationId={null} taskId={null} projectId={null} />);

    expect(screen.getByRole("status")).toHaveTextContent("暂无历史记录");
    expect(screen.queryByRole("region", { name: "历史" })).toBeNull();
    expect(mocks.useAnnotationAuditHistory).toHaveBeenCalledWith(null);
    expect(mocks.useTaskAuditHistory).toHaveBeenCalledWith(null, true);
  });

  it("queries task-level history when no annotation is selected", () => {
    mocks.taskQuery.data = sampleTaskHistory;
    render(<HistoryPanel annotationId={null} taskId="task-1" projectId="proj-1" />);

    expect(mocks.useAnnotationAuditHistory).toHaveBeenCalledWith(null);
    expect(mocks.useTaskAuditHistory).toHaveBeenCalledWith("task-1", true);
    const region = screen.getByRole("region", { name: "历史" });
    expect(region).toHaveTextContent("本任务历史");
    expect(region).toHaveTextContent("李四");
    expect(region).toHaveTextContent("提交质检");
    expect(region.querySelector("[data-presentation]")).toHaveAttribute(
      "data-presentation",
      "fill",
    );
  });

  it("falls back to task-level history for unpersisted prediction and unknown annotation IDs", () => {
    mocks.taskQuery.data = sampleTaskHistory;
    const view = render(
      <HistoryPanel
        annotationId="pred:1"
        taskId="task-1"
        projectId="proj-1"
        annotationClassById={{ "ann-1": "car" }}
      />,
    );

    expect(mocks.useAnnotationAuditHistory).toHaveBeenCalledWith(null);
    expect(mocks.useTaskAuditHistory).toHaveBeenCalledWith("task-1", true);
    expect(screen.getByRole("region", { name: "历史" })).toHaveTextContent("本任务历史");

    mocks.useAnnotationAuditHistory.mockClear();
    mocks.useTaskAuditHistory.mockClear();
    view.rerender(
      <HistoryPanel
        annotationId="ann-missing"
        taskId="task-1"
        projectId="proj-1"
        annotationClassById={{ "ann-1": "car" }}
      />,
    );
    expect(mocks.useAnnotationAuditHistory).toHaveBeenCalledWith(null);
    expect(mocks.useTaskAuditHistory).toHaveBeenCalledWith("task-1", true);
    expect(screen.getByRole("region", { name: "历史" })).toHaveTextContent("本任务历史");

    mocks.useAnnotationAuditHistory.mockClear();
    mocks.useTaskAuditHistory.mockClear();
    view.rerender(
      <HistoryPanel
        annotationId="ann-1"
        taskId="task-1"
        projectId="proj-1"
        annotationClassById={{ "ann-1": "car" }}
        annotationAvailable={false}
      />,
    );
    expect(mocks.useAnnotationAuditHistory).toHaveBeenCalledWith(null);
    expect(mocks.useTaskAuditHistory).toHaveBeenCalledWith("task-1", true);
  });

  it("queries annotation-level history for a persisted known annotation", () => {
    mocks.annotationQuery.data = sampleAnnotationHistory;
    render(
      <HistoryPanel
        annotationId="ann-1"
        taskId="task-1"
        projectId="proj-1"
        annotationClassById={{ "ann-1": "car" }}
      />,
    );

    expect(mocks.useAnnotationAuditHistory).toHaveBeenCalledWith("ann-1");
    expect(mocks.useTaskAuditHistory).toHaveBeenCalledWith(null, false);
    const region = screen.getByRole("region", { name: "历史" });
    expect(region).toHaveTextContent("当前标注历史");
    expect(region).toHaveTextContent("张三");
    expect(region).toHaveTextContent("类别：car");
  });

  it("uses bounded presentation when projectId is absent", () => {
    mocks.annotationQuery.data = sampleAnnotationHistory;
    render(<HistoryPanel annotationId="ann-1" taskId={null} projectId={null} />);

    expect(mocks.useAnnotationAuditHistory).toHaveBeenCalledWith("ann-1");
    const region = screen.getByRole("region", { name: "历史" });
    expect(region.querySelector("[data-presentation]")).toHaveAttribute(
      "data-presentation",
      "bounded",
    );
  });

  it("renders loading, error, and retry states for the active history scope", () => {
    mocks.taskQuery.isLoading = true;
    const view = render(<HistoryPanel annotationId={null} taskId="task-1" projectId="proj-1" />);
    expect(screen.getByRole("status")).toHaveTextContent("加载历史…");

    mocks.taskQuery.isLoading = false;
    mocks.taskQuery.error = new Error("network");
    view.rerender(<HistoryPanel annotationId={null} taskId="task-1" projectId="proj-1" />);
    expect(screen.getByRole("alert")).toHaveTextContent("无法加载历史记录");
    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    expect(mocks.taskQuery.refetch).toHaveBeenCalledOnce();

    mocks.annotationQuery.error = new Error("boom");
    view.rerender(
      <HistoryPanel
        annotationId="ann-1"
        taskId="task-1"
        projectId="proj-1"
        annotationClassById={{ "ann-1": "car" }}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    expect(mocks.annotationQuery.refetch).toHaveBeenCalledOnce();
  });
});

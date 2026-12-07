import { fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { describe, expect, it, vi } from "vitest";

const useMatches = vi.hoisted(() => vi.fn());
vi.mock("@/hooks/useTaskViews", () => ({
  useDataManagerMatches: (...args: unknown[]) => useMatches(...args),
}));
vi.mock("./DataManagerAnnotationPreview", () => ({ default: () => null }));
import { TaskMatchesSheet } from "./TaskMatchesSheet";

const items = Array.from({ length: 45 }, (_, index) => ({
  id: `match-${index}`,
  entity_kind: "annotation",
  class_name: `匹配对象 ${index}`,
  attributes: {},
}));

describe("matching entity pages", () => {
  it("loads pages with cursor infinite scroll and resets when switching tasks", () => {
    const fetchNextPage = vi.fn();
    useMatches.mockImplementation((_project, taskId) => ({
      data: {
        pages:
          taskId === "task-a"
            ? [
                {
                  task_id: "task-a",
                  items: items.slice(0, 20),
                  total: 45,
                  next_cursor: "cur-2",
                  has_more: true,
                },
              ]
            : [
                {
                  task_id: "task-b",
                  items: items.slice(20, 25),
                  total: 5,
                  next_cursor: null,
                  has_more: false,
                },
              ],
      },
      isLoading: false,
      isFetching: false,
      isFetchingNextPage: false,
      isFetchNextPageError: false,
      hasNextPage: taskId === "task-a",
      fetchNextPage,
    }));
    const props = {
      projectId: "p1",
      task: { id: "task-a", display_id: "T-A", file_name: "a.jpg" },
      filterJson: {},
      open: true,
      onOpenChange: vi.fn(),
    };
    const view = render(
      <MemoryRouter>
        <TaskMatchesSheet {...props} />
      </MemoryRouter>,
    );
    expect(screen.getByText("匹配对象 0")).toBeInTheDocument();
    expect(screen.queryByText("匹配对象 20")).not.toBeInTheDocument();
    expect(useMatches).toHaveBeenLastCalledWith("p1", "task-a", {}, true, 100);
    fireEvent.click(screen.getByRole("button", { name: "加载更多匹配对象" }));
    expect(fetchNextPage).toHaveBeenCalledTimes(1);
    view.rerender(
      <MemoryRouter>
        <TaskMatchesSheet {...props} task={{ ...props.task, id: "task-b" }} />
      </MemoryRouter>,
    );
    expect(useMatches).toHaveBeenLastCalledWith("p1", "task-b", {}, true, 100);
    expect(screen.getByText("匹配对象 20")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "加载更多匹配对象" })).not.toBeInTheDocument();
  });
});

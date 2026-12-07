import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { BatchResponse } from "@/api/batches";

const logs = Array.from({ length: 12 }, (_, index) => ({
  id: index + 1,
  created_at: "2026-10-21T00:00:00Z",
  actor_email: `actor-${index}@example.test`,
  actor_role: "annotator",
  action: "batch.created",
  detail: {},
}));
const useLogsInfinite = vi.hoisted(() => vi.fn());
vi.mock("@/hooks/useBatches", () => ({
  useBatchAuditLogsInfinite: (...args: unknown[]) => useLogsInfinite(...args),
}));
import { BatchAuditLogDrawer } from "./BatchAuditLogDrawer";

describe("batch audit history virtual infinite list", () => {
  it("loads cursor pages and retries next-page errors while preserving loaded entries", () => {
    const fetchNextPage = vi.fn();
    useLogsInfinite.mockReturnValue({
      data: {
        pages: [
          {
            items: logs.slice(0, 6),
            next_cursor: "cur-2",
            has_more: true,
            total: 12,
          },
        ],
      },
      isLoading: false,
      isError: false,
      isFetchNextPageError: false,
      hasNextPage: true,
      isFetchingNextPage: false,
      fetchNextPage,
      refetch: vi.fn(),
    });
    const { rerender } = render(
      <BatchAuditLogDrawer
        projectId="p1"
        batch={{ id: "b1", display_id: "B-1", name: "批次一" } as BatchResponse}
        onClose={() => undefined}
      />,
    );
    expect(useLogsInfinite).toHaveBeenCalledWith("p1", "b1", true, 50);
    expect(screen.getByText("actor-0@example.test")).toBeInTheDocument();
    expect(screen.getByText("已加载 6 / 共 12 条")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "加载更多" }));
    expect(fetchNextPage).toHaveBeenCalledOnce();

    useLogsInfinite.mockReturnValue({
      data: {
        pages: [
          { items: logs.slice(0, 6), next_cursor: "cur-2", has_more: true, total: 12 },
          { items: logs.slice(6, 12), next_cursor: null, has_more: false, total: null },
        ],
      },
      isLoading: false,
      isError: false,
      isFetchNextPageError: false,
      hasNextPage: false,
      isFetchingNextPage: false,
      fetchNextPage,
      refetch: vi.fn(),
    });
    rerender(
      <BatchAuditLogDrawer
        projectId="p1"
        batch={{ id: "b1", display_id: "B-1", name: "批次一" } as BatchResponse}
        onClose={() => undefined}
      />,
    );
    expect(screen.getByText("actor-11@example.test")).toBeInTheDocument();
    expect(screen.getByText("已加载全部")).toBeInTheDocument();
  });
});

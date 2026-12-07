import { render, screen, fireEvent } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { VirtualListViewport } from "./VirtualListViewport";
import { VirtualTableViewport } from "./VirtualTableViewport";
import { VirtualGridViewport } from "./VirtualGridViewport";
import { VirtualListFooter } from "./VirtualListFooter";

interface Row {
  id: string;
  label: string;
}

describe("VirtualListViewport & VirtualListFooter", () => {
  it("renders sequentially below the virtualization threshold with accessible positions", () => {
    const items: Row[] = Array.from({ length: 5 }, (_, i) => ({
      id: `item-${i}`,
      label: `条目 ${i + 1}`,
    }));
    render(
      <VirtualListViewport items={items} getItemKey={(item) => item.id} ariaLabel="测试列表">
        {(item) => <span>{item.label}</span>}
      </VirtualListViewport>,
    );
    const listItems = screen.getAllByRole("listitem");
    expect(listItems).toHaveLength(5);
    expect(listItems[0]).toHaveAttribute("aria-posinset", "1");
    expect(listItems[0]).toHaveAttribute("aria-setsize", "5");
  });

  it("caps mounted DOM nodes for 10,000 items while keeping first and last anchors", () => {
    const items: Row[] = Array.from({ length: 10_000 }, (_, i) => ({
      id: `row-${i}`,
      label: `记录 ${i}`,
    }));
    const start = performance.now();
    render(
      <VirtualListViewport
        items={items}
        getItemKey={(item) => item.id}
        estimateSize={48}
        ariaLabel="万条列表"
      >
        {(item) => <div>{item.label}</div>}
      </VirtualListViewport>,
    );
    const elapsed = performance.now() - start;
    const listItems = screen.getAllByRole("listitem");
    expect(listItems.length).toBeLessThanOrEqual(40);
    expect(screen.getByText("记录 0")).toBeInTheDocument();
    expect(screen.getByText("记录 9999")).toBeInTheDocument();
    expect(elapsed).toBeLessThan(500);
  });

  it("reports the visible viewport end index instead of the pinned last tab-stop", () => {
    const items: Row[] = Array.from({ length: 1_000 }, (_, i) => ({
      id: `row-${i}`,
      label: `记录 ${i}`,
    }));
    const onVisibleRangeChange = vi.fn();
    render(
      <VirtualListViewport
        items={items}
        getItemKey={(item) => item.id}
        estimateSize={48}
        ariaLabel="千条列表"
        onVisibleRangeChange={onVisibleRangeChange}
      >
        {(item) => <div>{item.label}</div>}
      </VirtualListViewport>,
    );
    expect(onVisibleRangeChange).toHaveBeenCalled();
    const calls = onVisibleRangeChange.mock.calls;
    const [lastVisibleIndex] = calls[calls.length - 1]!;
    expect(lastVisibleIndex).toBeLessThan(40);
  });

  it("renders footer count, loading skeletons, retry button on error, and end marker", () => {
    const onRetry = vi.fn();
    const { rerender } = render(
      <VirtualListFooter loadedCount={20} total={100} hasNextPage isFetchingNextPage={false} />,
    );
    expect(screen.getByText("已加载 20 / 共 100 条")).toBeInTheDocument();

    rerender(<VirtualListFooter loadedCount={20} total={100} hasNextPage isFetchingNextPage />);
    expect(screen.getByRole("status", { name: "正在加载更多" })).toBeInTheDocument();

    rerender(
      <VirtualListFooter
        loadedCount={20}
        total={100}
        hasNextPage
        isFetchingNextPage={false}
        isFetchNextPageError
        onRetryNextPage={onRetry}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "重试加载" }));
    expect(onRetry).toHaveBeenCalledOnce();

    rerender(
      <VirtualListFooter
        loadedCount={20}
        total={20}
        hasNextPage={false}
        isFetchingNextPage={false}
      />,
    );
    expect(screen.getByText("已加载全部")).toBeInTheDocument();
  });

  it("virtualizes table and grid viewports for large datasets", () => {
    const rows: Row[] = Array.from({ length: 1_000 }, (_, i) => ({
      id: `item-${i}`,
      label: `条目 ${i}`,
    }));
    const { unmount } = render(
      <VirtualTableViewport
        items={rows}
        getItemKey={(row) => row.id}
        columnCount={1}
        header={
          <tr>
            <th>名称</th>
          </tr>
        }
        renderRow={(row) => (
          <tr key={row.id}>
            <td>{row.label}</td>
          </tr>
        )}
      />,
    );
    expect(screen.getByText("条目 0")).toBeInTheDocument();
    expect(screen.queryByText("条目 999")).not.toBeInTheDocument();
    unmount();

    render(
      <VirtualGridViewport
        items={rows}
        getItemKey={(row) => row.id}
        renderItem={(row) => <span>{row.label}</span>}
      />,
    );
    expect(screen.getByText("条目 0")).toBeInTheDocument();
    expect(screen.queryByText("条目 999")).not.toBeInTheDocument();
  });
});

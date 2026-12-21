import { StrictMode, useLayoutEffect, useRef } from "react";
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

  it("applies virtualized list height synchronously on mount before parent useLayoutEffect runs", () => {
    const items: Row[] = Array.from({ length: 50 }, (_, i) => ({
      id: `issue-${i}`,
      label: `问题 ${i + 1}`,
    }));
    let observedHeight = "";

    function Host() {
      const scrollRef = useRef<HTMLDivElement | null>(null);
      useLayoutEffect(() => {
        const list = scrollRef.current?.querySelector<HTMLOListElement>("ol");
        observedHeight = list?.style.height ?? "";
      }, []);
      return (
        <VirtualListViewport
          items={items}
          getItemKey={(item) => item.id}
          estimateSize={96}
          ariaLabel="问题列表"
          scrollElementRef={scrollRef}
        >
          {(item) => <div>{item.label}</div>}
        </VirtualListViewport>
      );
    }

    render(<Host />);
    expect(parseFloat(observedHeight)).toBeGreaterThanOrEqual(50 * 96);
    expect(screen.getByRole("list", { name: "问题列表" })).toHaveClass("shrink-0");
  });

  it("restores initialScrollTop on mount without resetting to 0 in StrictMode", () => {
    const items: Row[] = Array.from({ length: 50 }, (_, i) => ({
      id: `issue-${i}`,
      label: `问题 ${i + 1}`,
    }));
    const scrollTo = vi.fn();
    const originalScrollTo = Element.prototype.scrollTo;
    Element.prototype.scrollTo = scrollTo;
    try {
      render(
        <StrictMode>
          <VirtualListViewport
            items={items}
            getItemKey={(item) => item.id}
            estimateSize={96}
            initialScrollTop={3200}
            ariaLabel="恢复滚动列表"
          >
            {(item) => <div>{item.label}</div>}
          </VirtualListViewport>
        </StrictMode>,
      );
      expect(scrollTo).toHaveBeenCalled();
      for (const call of scrollTo.mock.calls) {
        const arg = call[0] as ScrollToOptions;
        expect(arg.top).toBe(3200);
      }
    } finally {
      Element.prototype.scrollTo = originalScrollTo;
    }
  });

  it("clears managed transform styles when rows shrink below the virtualization threshold", () => {
    const fullItems: Row[] = Array.from({ length: 24 }, (_, i) => ({
      id: `row-${i}`,
      label: `条目 ${i}`,
    }));
    const { rerender } = render(
      <VirtualListViewport
        items={fullItems}
        getItemKey={(item) => item.id}
        estimateSize={48}
        ariaLabel="收缩列表"
      >
        {(item) => <div>{item.label}</div>}
      </VirtualListViewport>,
    );
    const secondBefore = screen
      .getAllByRole("listitem")
      .find((item) => item.textContent === "条目 1");
    expect(secondBefore?.style.transform).toContain("translateY");

    rerender(
      <VirtualListViewport
        items={fullItems.slice(0, 4)}
        getItemKey={(item) => item.id}
        estimateSize={48}
        ariaLabel="收缩列表"
      >
        {(item) => <div>{item.label}</div>}
      </VirtualListViewport>,
    );
    const secondAfter = screen
      .getAllByRole("listitem")
      .find((item) => item.textContent === "条目 1");
    expect(secondAfter?.style.transform).toBe("");
  });
});

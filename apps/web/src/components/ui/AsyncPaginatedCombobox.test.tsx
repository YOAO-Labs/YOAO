import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AsyncPaginatedCombobox } from "./AsyncPaginatedCombobox";

afterEach(cleanup);

describe("AsyncPaginatedCombobox", () => {
  it("supports keyboard selection, clear, and off-page fallback label", async () => {
    const user = userEvent.setup();
    const onValueChange = vi.fn();

    render(
      <AsyncPaginatedCombobox
        label="目标版本"
        value="off-page-id"
        selectedFallbackLabel="历史版本 v0"
        onValueChange={onValueChange}
        clearable
        options={[
          { value: "v1", label: "版本 v1", description: "2026-01" },
          { value: "v2", label: "版本 v2", description: "2026-02" },
        ]}
      />,
    );

    const input = screen.getByRole("combobox", { name: "目标版本" });
    expect(input).toHaveValue("历史版本 v0");

    await user.click(screen.getByRole("button", { name: "展开目标版本" }));
    expect(await screen.findByRole("option", { name: /版本 v1/ })).toBeInTheDocument();
    await user.click(screen.getByRole("option", { name: /版本 v2/ }));
    expect(onValueChange).toHaveBeenCalledWith("v2");

    await user.click(screen.getByRole("button", { name: "清空选择" }));
    expect(onValueChange).toHaveBeenCalledWith(null);
  });

  it("supports server search, load-more, and page footer controls inside the popup", async () => {
    const user = userEvent.setup();
    const onSearchChange = vi.fn();
    const onLoadMore = vi.fn();
    const onPageChange = vi.fn();

    render(
      <AsyncPaginatedCombobox
        label="站点筛选"
        value={null}
        onValueChange={vi.fn()}
        search=""
        onSearchChange={onSearchChange}
        hasMore
        onLoadMore={onLoadMore}
        loadMoreLabel="加载更多站点"
        page={0}
        pageCount={3}
        total={45}
        onPageChange={onPageChange}
        options={[{ value: "s1", label: "北京站点" }]}
      />,
    );

    const input = screen.getByRole("combobox", { name: "站点筛选" });
    await user.type(input, "京");
    expect(onSearchChange).toHaveBeenCalledWith("京");

    await user.click(screen.getByRole("button", { name: "加载更多站点" }));
    expect(onLoadMore).toHaveBeenCalledOnce();

    await user.click(screen.getByRole("button", { name: "下一页" }));
    expect(onPageChange).toHaveBeenCalledWith(1);
  });
});

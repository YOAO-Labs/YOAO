import { afterEach, describe, expect, it } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { AppMotionProvider } from "@/components/motion/AppMotionProvider";
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "./empty";

describe("Empty", () => {
  afterEach(() => {
    cleanup();
  });

  it("falls back to CSS reveal outside AppMotionProvider and respects animated=false", () => {
    const { rerender } = render(
      <Empty>
        <EmptyHeader>
          <EmptyTitle>暂无服务池</EmptyTitle>
          <EmptyDescription>新建后将显示在这里</EmptyDescription>
        </EmptyHeader>
      </Empty>,
    );

    const slot = document.querySelector('[data-slot="empty"]');
    expect(slot).toHaveClass("sc-empty-enter");
    expect(screen.getByText("暂无服务池")).toBeInTheDocument();

    rerender(
      <Empty animated={false}>
        <EmptyHeader>
          <EmptyTitle>暂无服务池</EmptyTitle>
        </EmptyHeader>
      </Empty>,
    );

    expect(document.querySelector('[data-slot="empty"]')).not.toHaveClass("sc-empty-enter");
  });

  it("wraps empty surface with EmptyEntranceMotion inside AppMotionProvider", () => {
    render(
      <AppMotionProvider>
        <Empty>
          <EmptyHeader>
            <EmptyTitle>暂无匹配项</EmptyTitle>
          </EmptyHeader>
        </Empty>
      </AppMotionProvider>,
    );

    expect(document.querySelector('[data-slot="empty-motion"]')).not.toBeNull();
    expect(document.querySelector('[data-slot="empty"]')).not.toHaveClass("sc-empty-enter");
    expect(screen.getByText("暂无匹配项")).toBeInTheDocument();
  });
});

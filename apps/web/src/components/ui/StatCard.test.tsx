import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { AppMotionProvider } from "@/components/motion/AppMotionProvider";
import { StatCard, StatStrip } from "./StatCard";

function mockReducedMotion(matches: boolean) {
  const original = window.matchMedia;
  window.matchMedia = vi.fn().mockImplementation((query: string) => ({
    matches: query === "(prefers-reduced-motion: reduce)" ? matches : false,
    media: query,
    onchange: null,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    addListener: vi.fn(),
    removeListener: vi.fn(),
    dispatchEvent: vi.fn(),
  }));
  return () => {
    window.matchMedia = original;
  };
}

describe("StatCard", () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("renders static formatted value when animateValue is false or outside AppMotionProvider", () => {
    render(
      <StatStrip>
        <StatCard label="任务总量" value={1234} />
        <StatCard label="标注总量" value={5678} animateValue />
      </StatStrip>,
    );

    expect(screen.getByText("1,234")).toBeInTheDocument();
    expect(screen.getByText("5,678")).toBeInTheDocument();
    expect(document.querySelector('[data-slot="stat-counting-value"]')).toBeNull();
  });

  it("uses CountingValueMotion under AppMotionProvider for numeric formats and skips placeholders", () => {
    render(
      <AppMotionProvider>
        <StatStrip>
          <StatCard label="标注总量" value={12846} animateValue />
          <StatCard label="AI 接管率" value="94.6%" animateValue />
          <StatCard label="总成本" value="$1.2345" animateValue />
          <StatCard label="平均耗时" value="145 ms" animateValue />
          <StatCard label="加载态" value="…" animateValue />
          <StatCard label="空值态" value="—" animateValue />
        </StatStrip>
      </AppMotionProvider>,
    );

    const countingNodes = document.querySelectorAll('[data-slot="stat-counting-value"]');
    expect(countingNodes).toHaveLength(4);
    expect(countingNodes[0]?.querySelector(".sr-only")).toHaveTextContent("12,846");
    expect(countingNodes[1]?.querySelector(":scope > .sr-only")).toHaveTextContent("94.6%");
    expect(countingNodes[2]?.querySelector(":scope > .sr-only")).toHaveTextContent("$1.2345");
    expect(countingNodes[3]?.querySelector(":scope > .sr-only")).toHaveTextContent("145 ms");
    expect(screen.getByText("…")).toBeInTheDocument();
    expect(screen.getByText("—")).toBeInTheDocument();
  });

  it("shows exact final value immediately under prefers-reduced-motion: reduce", () => {
    const restore = mockReducedMotion(true);
    try {
      render(
        <AppMotionProvider>
          <StatCard label="任务总量" value={3428} animateValue />
        </AppMotionProvider>,
      );

      const counting = document.querySelector('[data-slot="stat-counting-value"]');
      expect(counting).not.toBeNull();
      expect(
        counting?.querySelector('[data-slot="counting-number"]')?.firstElementChild,
      ).toHaveTextContent("3,428");
      expect(counting?.querySelector(".sr-only")).toHaveTextContent("3,428");
    } finally {
      restore();
    }
  });
});

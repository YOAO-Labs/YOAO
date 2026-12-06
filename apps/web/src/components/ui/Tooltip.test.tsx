import { act, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it, vi } from "vitest";
import { Tooltip } from "./Tooltip";

function createPendingAnimation(duration = 160) {
  let resolve!: () => void;
  const finished = new Promise<void>((res) => {
    resolve = res;
  });
  const animation = {
    finished,
    timeline: null,
    effect: { getComputedTiming: () => ({ endTime: duration, localTime: 0 }) },
    cancel: vi.fn(),
    finish: vi.fn(),
  } as unknown as Animation;
  return { animation, resolve };
}

it("describes the first focused trigger without replacing it or losing its first activation", async () => {
  const user = userEvent.setup();
  const select = vi.fn();
  render(
    <>
      <span id="status">可编辑</span>
      <Tooltip name="选择" desc="选择当前目标" hotkey="V">
        <button aria-describedby="status" onClick={select}>
          选择工具
        </button>
      </Tooltip>
    </>,
  );
  const trigger = screen.getByRole("button", { name: "选择工具" });
  expect(screen.queryByRole("tooltip")).toBeNull();
  await user.tab();
  expect(trigger).toHaveAccessibleDescription("可编辑 选择 选择当前目标 V");
  await user.keyboard("{Enter}");
  expect(select).toHaveBeenCalledOnce();
  expect(await screen.findByRole("tooltip")).toHaveTextContent("选择当前目标");
  expect(trigger).toHaveFocus();
  await user.keyboard("{Escape}");
  expect(screen.queryByRole("tooltip")).toBeNull();
  expect(trigger).toHaveFocus();
});

it("warms up across sibling tooltips within 300ms and resets after cool-down", async () => {
  vi.useFakeTimers();
  try {
    render(
      <>
        <Tooltip name="平移" delay={200}>
          <button type="button">平移</button>
        </Tooltip>
        <Tooltip name="框选" delay={200}>
          <button type="button">框选</button>
        </Tooltip>
        <Tooltip name="多边形" delay={200}>
          <button type="button">多边形</button>
        </Tooltip>
      </>,
    );

    const pan = screen.getByRole("button", { name: "平移" });
    const box = screen.getByRole("button", { name: "框选" });
    const poly = screen.getByRole("button", { name: "多边形" });

    fireEvent.pointerEnter(pan, { pointerType: "mouse" });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(199);
    });
    expect(screen.queryByRole("tooltip")).toBeNull();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    const firstTooltip = screen.getByRole("tooltip");
    expect(firstTooltip).toHaveTextContent("平移");
    expect(firstTooltip).not.toHaveAttribute("data-tooltip-instant");

    fireEvent.pointerLeave(pan, { pointerType: "mouse" });
    fireEvent.pointerEnter(box, { pointerType: "mouse" });
    const secondTooltip = screen.getByRole("tooltip");
    expect(secondTooltip).toHaveTextContent("框选");
    expect(secondTooltip).toHaveAttribute("data-tooltip-instant", "");

    fireEvent.pointerLeave(box, { pointerType: "mouse" });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(250);
    });
    expect(screen.queryByRole("tooltip")).toBeNull();

    fireEvent.pointerEnter(poly, { pointerType: "mouse" });
    const warmTooltip = screen.getByRole("tooltip");
    expect(warmTooltip).toHaveTextContent("多边形");
    expect(warmTooltip).toHaveAttribute("data-tooltip-instant", "");

    fireEvent.pointerLeave(poly, { pointerType: "mouse" });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(450);
    });
    expect(screen.queryByRole("tooltip")).toBeNull();

    fireEvent.pointerEnter(pan, { pointerType: "mouse" });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(199);
    });
    expect(screen.queryByRole("tooltip")).toBeNull();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    const cooledTooltip = screen.getByRole("tooltip");
    expect(cooledTooltip).toHaveTextContent("平移");
    expect(cooledTooltip).not.toHaveAttribute("data-tooltip-instant");
  } finally {
    vi.useRealTimers();
  }
});

it("waits for exit animation completion before unmounting the lazy tooltip panel", async () => {
  const user = userEvent.setup();
  render(
    <Tooltip name="放大" delay={0}>
      <button type="button">放大</button>
    </Tooltip>,
  );

  const trigger = screen.getByRole("button", { name: "放大" });
  await user.tab();
  const panel = await screen.findByRole("tooltip");
  const pending = createPendingAnimation(250);
  const originalGetAnimations = panel.getAnimations;
  panel.getAnimations = () => [pending.animation];

  try {
    await user.keyboard("{Escape}");
    expect(panel).toBeInTheDocument();
    expect(panel).toHaveAttribute("data-ending-style", "");
    expect(trigger).toHaveFocus();

    await act(async () => {
      pending.resolve();
      await pending.animation.finished;
    });
    expect(screen.queryByRole("tooltip")).toBeNull();
    expect(trigger).toHaveFocus();
  } finally {
    panel.getAnimations = originalGetAnimations;
  }
});

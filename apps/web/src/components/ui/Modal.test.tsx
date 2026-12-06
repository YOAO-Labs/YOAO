import { describe, expect, it, vi } from "vitest";
import { act, render, screen, fireEvent, waitFor, within } from "@testing-library/react";
import { Modal } from "./Modal";
import { useRef, useState } from "react";
import userEvent from "@testing-library/user-event";

describe("<Modal />", () => {
  it("focuses a requested field and restores the controlled trigger after Escape", async () => {
    function Form() {
      const [open, setOpen] = useState(false);
      const field = useRef<HTMLInputElement>(null);
      const trigger = useRef<HTMLButtonElement>(null);
      return (
        <>
          <button ref={trigger} onClick={() => setOpen(true)}>
            新版本
          </button>
          <Modal
            open={open}
            onClose={() => setOpen(false)}
            title="创建版本"
            initialFocusRef={field}
            returnFocusRef={trigger}
          >
            <input aria-label="版本名称" ref={field} />
          </Modal>
        </>
      );
    }
    const user = userEvent.setup();
    render(<Form />);
    await user.click(screen.getByRole("button", { name: "新版本" }));
    expect(screen.getByLabelText("版本名称")).toHaveFocus();
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "新版本" })).toHaveFocus();
  });
  it("open=false 不渲染", () => {
    render(
      <Modal open={false} onClose={() => {}}>
        <p>hidden</p>
      </Modal>,
    );
    expect(screen.queryByText("hidden")).toBeNull();
  });

  it("open=true 渲染 children + title", () => {
    render(
      <Modal open onClose={() => {}} title="测试 modal">
        <p>visible</p>
      </Modal>,
    );
    expect(screen.getByText("visible")).toBeInTheDocument();
    expect(screen.getByText("测试 modal")).toBeInTheDocument();
    const dialog = screen.getByRole("dialog");
    expect(dialog).toHaveAccessibleName("测试 modal");
    expect(dialog).toHaveAttribute("aria-labelledby");
  });

  it.each([true, false])("backdropBlur=%s 时 Escape 触发 onClose", (backdropBlur) => {
    const onClose = vi.fn();
    render(
      <Modal open onClose={onClose} backdropBlur={backdropBlur}>
        <p>x</p>
      </Modal>,
    );
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("默认保留背景模糊，关闭模糊后仍保留模态遮罩", () => {
    const { rerender } = render(
      <Modal open onClose={() => {}}>
        <p>canvas dialog</p>
      </Modal>,
    );
    expect(screen.getByTestId("modal-overlay")).toHaveClass("backdrop-blur-overlay");
    rerender(
      <Modal open onClose={() => {}} backdropBlur={false}>
        <p>canvas dialog</p>
      </Modal>,
    );
    expect(screen.getByTestId("modal-overlay")).not.toHaveClass("backdrop-blur-overlay");
    expect(screen.getByTestId("modal-overlay")).toHaveClass("bg-black/40");
    expect(screen.getByRole("dialog")).toBeInTheDocument();
  });

  it("propagates surfaceRole to both dialog and backdrop and invokes onOpenChangeComplete on close", async () => {
    const onComplete = vi.fn();
    const { rerender } = render(
      <Modal
        open
        surfaceRole="palette"
        onClose={() => {}}
        onOpenChangeComplete={onComplete}
        title="快捷搜索"
      >
        <p>palette</p>
      </Modal>,
    );
    expect(screen.getByRole("dialog", { name: "快捷搜索" })).toHaveAttribute(
      "data-surface-role",
      "palette",
    );
    expect(screen.getByTestId("modal-overlay")).toHaveAttribute("data-surface-role", "palette");

    await act(async () => {
      rerender(
        <Modal
          open={false}
          surfaceRole="palette"
          onClose={() => {}}
          onOpenChangeComplete={onComplete}
          title="快捷搜索"
        >
          <p>palette</p>
        </Modal>,
      );
    });
    expect(onComplete).toHaveBeenCalledWith(false);
  });

  it("点击内容不触发 onClose", () => {
    const onClose = vi.fn();
    render(
      <Modal open onClose={onClose}>
        <button>inside</button>
      </Modal>,
    );
    fireEvent.pointerDown(screen.getByText("inside"));
    fireEvent.click(screen.getByText("inside"));
    expect(onClose).not.toHaveBeenCalled();
  });

  it.each([true, false])("backdropBlur=%s 时点击 overlay 触发 onClose", async (backdropBlur) => {
    const onClose = vi.fn();
    render(
      <Modal open onClose={onClose} backdropBlur={backdropBlur}>
        <p>x</p>
      </Modal>,
    );
    await userEvent.setup().click(screen.getByTestId("modal-overlay"));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("点击右上角关闭按钮触发 onClose", () => {
    const onClose = vi.fn();
    render(
      <Modal open onClose={onClose} title="t">
        <p>x</p>
      </Modal>,
    );
    fireEvent.click(screen.getByLabelText("关闭"));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("does not treat another dialog's action as a backdrop click", async () => {
    const onClose = vi.fn();
    render(
      <>
        <Modal open onClose={onClose} title="任务详情">
          <p>Keep the detail available after cancellation.</p>
        </Modal>
        <div role="alertdialog" aria-label="离开确认">
          <button>继续绘制</button>
        </div>
      </>,
    );
    const cancel = screen.getByRole("button", { name: "继续绘制", hidden: true });
    await userEvent.setup().click(cancel);
    expect(onClose).not.toHaveBeenCalled();
  });

  it.each(["container", "containerRef"] as const)(
    "mounts nested content in its %s and dismisses only the top dialog",
    async (mount) => {
      function Nested() {
        const [inner, setInner] = useState(false);
        const [outer, setOuter] = useState(false);
        const container = useRef<HTMLDivElement>(null);
        const opener = useRef<HTMLButtonElement>(null);
        return (
          <>
            <button onClick={() => setOuter(true)}>查看详情</button>
            {outer && (
              <Modal open title="详情" onClose={() => setOuter(false)}>
                <button ref={opener} onClick={() => setInner(true)}>
                  预览
                </button>
                <div ref={container} data-testid="fullscreen-container" />
                <Modal
                  open={inner}
                  {...(mount === "container"
                    ? { container: container.current }
                    : { containerRef: container })}
                  title="预览图片"
                  returnFocusRef={opener}
                  onClose={() => setInner(false)}
                  stopEscapePropagation
                >
                  <button>全尺寸</button>
                </Modal>
              </Modal>
            )}
          </>
        );
      }
      const user = userEvent.setup();
      render(<Nested />);
      const outerOpener = screen.getByRole("button", { name: "查看详情" });
      await user.click(outerOpener);
      const opener = screen.getByRole("button", { name: "预览" });
      await user.click(opener);
      const host = within(screen.getByTestId("fullscreen-container"));
      expect(host.getByRole("dialog", { name: "预览图片" })).toBeVisible();
      await user.click(host.getByRole("button", { name: "全尺寸" }));
      await user.keyboard("{Escape}");
      await waitFor(() => expect(host.queryByRole("dialog")).toBeNull());
      expect(screen.getByRole("dialog", { name: "详情" })).toBeVisible();
      expect(opener).toHaveFocus();
      await user.click(opener);
      await user.click(host.getByTestId("modal-overlay"));
      await waitFor(() => expect(host.queryByRole("dialog")).toBeNull());
      expect(opener).toHaveFocus();
      await user.keyboard("{Escape}");
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
      await waitFor(() => expect(outerOpener).toHaveFocus());
    },
  );
});

import { describe, it, expect, vi } from "vitest";
import { render, fireEvent } from "@testing-library/react";
import { SkipTaskModal } from "./SkipTaskModal";

describe("SkipTaskModal", () => {
  it("默认 image_corrupt 可直接提交", async () => {
    const onConfirm = vi.fn();
    const { findByTestId } = render(
      <SkipTaskModal open onClose={() => {}} onConfirm={onConfirm} />,
    );
    const confirm = await findByTestId("skip-confirm");
    expect(confirm).toBeEnabled();
    fireEvent.click(confirm);
    expect(onConfirm).toHaveBeenCalledWith("image_corrupt", undefined);
  });

  it("选 other 不填 note 时提交禁用", async () => {
    const onConfirm = vi.fn();
    const { findByTestId, getByTestId } = render(
      <SkipTaskModal open onClose={() => {}} onConfirm={onConfirm} />,
    );
    const otherInput = (await findByTestId("skip-reason-other")).querySelector("input")!;
    fireEvent.click(otherInput);
    const confirm = getByTestId("skip-confirm") as HTMLButtonElement;
    expect(confirm.disabled).toBe(true);
  });

  it("选 other 填 note 后提交透传 (other, note)", async () => {
    const onConfirm = vi.fn();
    const { findByTestId, getByTestId } = render(
      <SkipTaskModal open onClose={() => {}} onConfirm={onConfirm} />,
    );
    const otherInput = (await findByTestId("skip-reason-other")).querySelector("input")!;
    fireEvent.click(otherInput);
    const note = getByTestId("skip-reason-note") as HTMLTextAreaElement;
    fireEvent.change(note, { target: { value: "颜色异常" } });
    const confirm = getByTestId("skip-confirm") as HTMLButtonElement;
    expect(confirm.disabled).toBe(false);
    fireEvent.click(confirm);
    expect(onConfirm).toHaveBeenCalledWith("other", "颜色异常");
  });

  it("isSubmitting 时禁用确认按钮", async () => {
    const { findByTestId } = render(
      <SkipTaskModal open isSubmitting onClose={() => {}} onConfirm={() => {}} />,
    );
    const confirm = await findByTestId("skip-confirm");
    expect(confirm).toBeDisabled();
    expect(confirm.textContent).toMatch(/提交中/);
  });
});

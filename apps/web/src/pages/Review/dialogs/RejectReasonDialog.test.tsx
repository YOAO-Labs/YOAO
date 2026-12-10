import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createAgent } from "@ui-sdk/react/agent";
import { afterEach, expect, it, vi } from "vitest";
import { DecisionDialogHost } from "@/components/ui/DecisionDialogHost";
import { useDecisionDialogStore } from "@/components/ui/decisionDialog";
import { promptRejectReason } from "../rejectReasonDialog";
import type { RejectPayload, RejectReasonOptions } from "../rejectReasonTypes";

function ask(options: RejectReasonOptions) {
  let result!: Promise<RejectPayload | null>;
  act(() => {
    result = promptRejectReason(options);
  });
  return result;
}

afterEach(() => {
  act(() => useDecisionDialogStore.getState().cancelAll());
});

it("要求明确选择原因，四个数字键只在当前弹窗内选择，Ctrl+Enter 可不填说明直接确认", async () => {
  const user = userEvent.setup();
  render(<DecisionDialogHost />);
  const result = ask({ count: 2 });
  const second = ask({ count: 1 });
  const dialog = within(await screen.findByRole("alertdialog", { name: "退回原因（2 个任务）" }));
  await user.click(dialog.getByRole("button", { name: "确认退回" }));
  expect(dialog.getByRole("alert")).toHaveTextContent("请选择退回原因");
  expect(dialog.getByRole("radio", { name: "漏标" })).toHaveFocus();

  for (const [digit, label] of [
    ["1", "漏标"],
    ["2", "多标"],
    ["3", "类别错误"],
    ["4", "位置或尺寸不准"],
  ]) {
    await user.keyboard(digit);
    expect(dialog.getByRole("radio", { name: label })).toBeChecked();
  }
  expect(dialog.queryByRole("alert")).not.toBeInTheDocument();
  fireEvent.keyDown(document.body, { key: "1" });
  fireEvent.keyDown(document.body, { key: "Enter", ctrlKey: true });
  expect(dialog.getByRole("radio", { name: "位置或尺寸不准" })).toBeChecked();
  await user.keyboard("{Control>}{Enter}{/Control}");
  await expect(result).resolves.toEqual({ reason_type: "wrong_geometry" });

  const next = within(await screen.findByRole("alertdialog", { name: "退回原因（1 个任务）" }));
  expect(next.getByRole("radio", { name: "位置或尺寸不准" })).not.toBeChecked();
  await user.click(next.getByRole("button", { name: "取消" }));
  await expect(second).resolves.toBeNull();
});

it("可编辑跳过说明、追加不重复的预设；输入帧号和中文组词不切换原因或提交", async () => {
  const user = userEvent.setup();
  render(<DecisionDialogHost />);
  const result = ask({ count: 1, skipReasonHint: "画面模糊" });
  const dialog = within(await screen.findByRole("alertdialog"));
  expect(dialog.getByText(/如果确实没有可标注目标/)).toHaveTextContent("画面模糊");
  const type = dialog.getByRole("radio", { name: "类别错误" });
  await user.click(type);
  const note = dialog.getByRole("textbox", { name: "补充说明（可选）" });
  expect(note).toHaveValue("标注员跳过：画面模糊");
  await user.clear(note);
  await user.type(note, "  第 1234 帧  ");
  expect(type).toBeChecked();
  const preset = dialog.getByRole("button", { name: "+ 边缘漏标" });
  await user.click(preset);
  await user.click(preset);
  expect(note).toHaveValue("第 1234 帧；边缘漏标");

  await user.click(note);
  fireEvent.compositionStart(note);
  fireEvent.keyDown(note, { key: "Enter", metaKey: true });
  fireEvent.keyDown(note, { key: "Escape", isComposing: true });
  fireEvent.compositionEnd(note);
  fireEvent.keyDown(note, { key: "Enter", metaKey: true, keyCode: 229 });
  expect(type).toBeChecked();
  await user.keyboard("{Meta>}{Enter}{/Meta}");
  await expect(result).resolves.toEqual({
    reason_type: "wrong_label",
    reason: "第 1234 帧；边缘漏标",
  });
});

it.each(["Escape", "取消", "遮罩"])("%s 取消退回，不发送已选原因", async (cancel) => {
  const user = userEvent.setup();
  const received = vi.fn();
  render(
    <>
      <button onClick={() => void promptRejectReason({ count: 1 }).then(received)}>退回此项</button>
      <DecisionDialogHost />
    </>,
  );
  const trigger = screen.getByRole("button", { name: "退回此项" });
  await user.click(trigger);
  const dialog = within(await screen.findByRole("alertdialog"));
  await user.click(dialog.getByRole("radio", { name: "多标" }));
  if (cancel === "Escape") await user.keyboard("{Escape}");
  else if (cancel === "取消") await user.click(dialog.getByRole("button", { name: "取消" }));
  else await user.click(document.querySelector('[data-slot="alert-dialog-backdrop"]')!);
  await waitFor(() => expect(received).toHaveBeenCalledWith(null));
  await waitFor(() => expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument());
  expect(trigger).toHaveFocus();
});

it("认证归属变更取消当前及排队的退回，不把上个账号的选择带入下一次退回", async () => {
  const user = userEvent.setup();
  render(<DecisionDialogHost />);
  const first = ask({ count: 1 });
  const queued = ask({ count: 2 });
  const dialog = within(await screen.findByRole("alertdialog", { name: "退回原因（1 个任务）" }));
  expect(screen.queryByRole("alertdialog", { name: "退回原因（2 个任务）" })).toBeNull();
  await user.click(dialog.getByRole("radio", { name: "漏标" }));
  await user.type(dialog.getByRole("textbox"), "上一个账号的批注");
  act(() => useDecisionDialogStore.getState().cancelAll());
  await expect(Promise.all([first, queued])).resolves.toEqual([null, null]);

  const next = ask({ count: 3 });
  const fresh = within(await screen.findByRole("alertdialog", { name: "退回原因（3 个任务）" }));
  expect(fresh.getByRole("radio", { name: "漏标" })).not.toBeChecked();
  expect(fresh.getByRole("textbox")).toHaveValue("");
  await user.click(fresh.getByRole("radio", { name: "多标" }));
  await user.click(fresh.getByRole("button", { name: "确认退回" }));
  await expect(next).resolves.toEqual({ reason_type: "extra" });
});

it("自动化操作必须获准才能确认已选的退回原因", async () => {
  let approved = false;
  const agent = createAgent({ allow: (step) => !step.confirm || approved });
  render(<DecisionDialogHost />);
  const result = ask({ count: 1 });
  const dialog = await screen.findByRole("alertdialog", { name: "退回原因（1 个任务）" });
  await userEvent.setup().click(within(dialog).getByRole("radio", { name: "多标" }));
  const confirm = { steps: [{ ref: "退回原因（1 个任务）", action: "press", args: ["确认退回"] }] };
  expect((await agent.act(confirm)).ok).toBe(false);
  expect(dialog).toBeVisible();
  approved = true;
  await act(async () => {
    const action = await agent.act(confirm);
    expect(action.ok, action.error?.message).toBe(true);
  });
  await expect(result).resolves.toEqual({ reason_type: "extra" });
});

import { fireEvent, render, screen, within } from "@testing-library/react";
import { useState, type ComponentProps } from "react";
import { expect, it } from "vitest";
import { discussionTargetKey } from "../state/discussionTypes";
import { DiscussionSendTargetPicker } from "./DiscussionSendTargetPicker";

type PickerProps = ComponentProps<typeof DiscussionSendTargetPicker>;
const task = { projectId: "project", taskId: "task", kind: "task" } as const;
const target = (annotationId: string) => ({ ...task, kind: "annotation" as const, annotationId });
const idAt = (index: number) => `shape-${String(index).padStart(5, "0")}-full-id`;

function setup(
  annotationClassById: PickerProps["annotationClassById"],
  initialTarget: PickerProps["value"] = task,
) {
  function ControlledPicker() {
    const [value, setValue] = useState(initialTarget);
    return (
      <DiscussionSendTargetPicker
        taskTarget={task}
        currentAnnotationTarget={target(idAt(0))}
        annotationClassById={annotationClassById}
        value={value}
        onChange={setValue}
      />
    );
  }
  render(<ControlledPicker />);
  return screen.getByRole<HTMLSelectElement>("combobox", { name: "发送目标" });
}

it("searches the entire task by full ID or class without mounting every option", () => {
  const lastId = idAt(24_999);
  const classes = Object.fromEntries(
    Array.from({ length: 25_000 }, (_, i) => [idAt(i), i === 24_999 ? "叉车" : "Car"]),
  );
  const picker = setup({ ...classes, "temp-not-saved": "叉车" });
  const search = screen.getByRole("searchbox", { name: "搜索发送目标" });
  const lastValue = discussionTargetKey(target(lastId));

  expect(picker.options.length).toBeLessThan(100);
  expect(Array.from(picker.options).some((option) => option.value === lastValue)).toBe(false);
  fireEvent.change(search, { target: { value: lastId } });
  fireEvent.change(picker, { target: { value: lastValue } });
  expect(picker).toHaveValue(lastValue);

  fireEvent.change(picker, { target: { value: discussionTargetKey(task) } });
  fireEvent.change(search, { target: { value: " 叉车 " } });
  expect(within(picker).getByRole("option", { name: /叉车/ })).toHaveValue(lastValue);
  fireEvent.change(picker, { target: { value: lastValue } });
  fireEvent.change(search, { target: { value: "not found" } });
  expect(picker).toHaveValue(lastValue);
  expect(within(picker).getByRole("option", { name: "当前任务" })).toBeInTheDocument();
});

it("browses beyond the first page without requiring an ID or class", () => {
  const annotations = Object.fromEntries(Array.from({ length: 60 }, (_, i) => [idAt(i), "Car"]));
  const picker = setup(annotations, target("deleted-id"));
  expect(picker).toHaveValue(discussionTargetKey(target("deleted-id")));
  fireEvent.click(screen.getByRole("button", { name: "下一页发送目标" }));
  const lastValue = discussionTargetKey(target(idAt(59)));
  fireEvent.change(picker, { target: { value: lastValue } });
  expect(picker).toHaveValue(lastValue);
});

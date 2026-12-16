import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useState } from "react";
import { describe, expect, it } from "vitest";
import { DeferredFilterCombobox } from "./DeferredFilterCombobox";

function Harness() {
  const [value, setValue] = useState<string | null>("all");
  return (
    <DeferredFilterCombobox
      testId="discussion-read-scope"
      label="评论阅读范围"
      clearable={false}
      options={[
        { value: "all", label: "本任务全部讨论" },
        { value: "task", label: "仅任务留言" },
        { value: "annotation", label: "当前标注" },
      ]}
      value={value}
      onValueChange={setValue}
    />
  );
}

describe("DeferredFilterCombobox semantic data-value", () => {
  it("exposes current value before and after activating the lazy combobox", async () => {
    render(<Harness />);

    const root = screen.getByTestId("discussion-read-scope");
    expect(root).toHaveAttribute("data-value", "all");

    fireEvent.click(screen.getByRole("button", { name: "评论阅读范围：本任务全部讨论" }));

    await waitFor(() => {
      expect(screen.getByRole("combobox", { name: "评论阅读范围" })).toBeInTheDocument();
    });
    expect(screen.getByTestId("discussion-read-scope")).toHaveAttribute("data-value", "all");

    fireEvent.click(screen.getByRole("option", { name: "当前标注" }));
    await waitFor(() => {
      expect(screen.getByTestId("discussion-read-scope")).toHaveAttribute(
        "data-value",
        "annotation",
      );
    });
  });
});

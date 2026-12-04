import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createAgent } from "@ui-sdk/react/agent";
import { expect, it, vi } from "vitest";
import { Checkbox } from "./checkbox";
import { Switch } from "./switch";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "./tabs";
import { Toggle } from "./toggle";

it("submits named choices but not mixed, off, or disabled controls", async () => {
  const user = userEvent.setup();
  const onSubmit = vi.fn();
  const onCheckedChange = vi.fn();
  render(
    <>
      <form
        id="choices"
        onSubmit={(event) => {
          event.preventDefault();
          onSubmit(Object.fromEntries(new FormData(event.currentTarget)));
        }}
      >
        <label htmlFor="all">全部类别</label>
        <Checkbox id="all" name="classes" value="all" defaultChecked="indeterminate" />
        <label>
          <Checkbox disabled defaultChecked name="locked" /> 固定类别
        </label>
        <Toggle aria-label="预览">预览</Toggle>
        <button type="submit">保存</button>
      </form>
      <label htmlFor="review">人工审核</label>
      <Switch
        id="review"
        form="choices"
        name="review"
        value="manual"
        onCheckedChange={onCheckedChange}
      />
    </>,
  );
  const checkbox = screen.getByRole("checkbox", { name: "全部类别" });
  const review = screen.getByRole("switch", { name: "人工审核" });
  expect(checkbox).toBePartiallyChecked();
  await user.click(screen.getByRole("button", { name: "预览" }));
  expect(screen.getByRole("button", { name: "预览", pressed: true })).toBeVisible();
  expect(onSubmit).not.toHaveBeenCalled();
  await user.click(screen.getByRole("button", { name: "保存" }));
  expect(onSubmit).toHaveBeenLastCalledWith({});
  checkbox.focus();
  await user.keyboard(" ");
  await user.click(screen.getByText("人工审核"));
  expect(checkbox).toBeChecked();
  expect(review).toBeChecked();
  expect(onCheckedChange).toHaveBeenCalledTimes(1);
  await user.click(screen.getByRole("button", { name: "保存" }));
  expect(onSubmit).toHaveBeenLastCalledWith({ classes: "all", review: "manual" });
});

it("keeps a draft hidden, not reset, and rejects disabled tab activation", async () => {
  const user = userEvent.setup();
  render(
    <Tabs defaultValue="draft" activation="manual">
      <TabsList aria-label="编辑视图">
        <TabsTrigger value="draft">草稿</TabsTrigger>
        <TabsTrigger value="preview">预览</TabsTrigger>
        <TabsTrigger value="publish" disabled>
          发布
        </TabsTrigger>
      </TabsList>
      <TabsContent value="draft" keepMounted>
        <input aria-label="标题" />
      </TabsContent>
      <TabsContent value="preview">实时预览</TabsContent>
    </Tabs>,
  );
  await user.type(screen.getByRole("textbox", { name: "标题" }), "未保存");
  await user.click(screen.getByRole("tab", { name: "预览" }));
  expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
  await user.keyboard("{ArrowRight}{Enter}");
  expect(screen.getByRole("tab", { name: "预览", selected: true })).toBeVisible();
  await user.click(screen.getByRole("tab", { name: "草稿" }));
  expect(screen.getByRole("textbox", { name: "标题" })).toHaveValue("未保存");
});

it("exposes the named controls to agent actions through the same change callbacks", async () => {
  const agent = createAgent();
  const changes: string[] = [];
  render(
    <>
      <Checkbox aria-label="全部类别" onCheckedChange={(v) => changes.push(`all:${v}`)} />
      <Switch aria-label="人工审核" onCheckedChange={(v) => changes.push(`review:${v}`)} />
      <Toggle aria-label="颜色预览" onPressedChange={(v) => changes.push(`color:${v}`)} />
    </>,
  );
  await act(async () => {
    const result = await agent.act({
      steps: [
        { ref: "全部类别", action: "setChecked", args: [true] },
        { ref: "人工审核", action: "setChecked", args: [true] },
        { ref: "颜色预览", action: "setPressed", args: [true] },
      ],
    });
    expect(result.ok, result.error?.message).toBe(true);
  });
  expect(changes).toEqual(["all:true", "review:true", "color:true"]);
  expect(screen.getByRole("checkbox", { name: "全部类别" })).toBeChecked();
  expect(screen.getByRole("switch", { name: "人工审核" })).toBeChecked();
  expect(screen.getByRole("button", { name: "颜色预览", pressed: true })).toBeVisible();
});

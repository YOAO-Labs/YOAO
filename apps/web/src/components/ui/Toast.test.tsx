import { fireEvent, render, screen, waitForElementToBeRemoved } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { Toaster } from "@/components/shadcn/ui/sonner";
import { copyToClipboard } from "@/lib/clipboard";
import { useToastStore } from "./Toast";

vi.mock("@/lib/clipboard", () => ({ copyToClipboard: vi.fn() }));

beforeEach(() => {
  vi.clearAllMocks();
  render(<Toaster />);
});

describe("diagnostic toast copy", () => {
  it.each(["error", "warning"] as const)(
    "copies the complete %s title and details",
    async (kind) => {
      vi.mocked(copyToClipboard).mockResolvedValue(true);
      const sub = `Traceback\n${"details ".repeat(100)}\nlast line`;
      useToastStore.getState().push({ msg: "任务失败", sub, kind });
      fireEvent.click(await screen.findByRole("button", { name: "复制详情" }));
      expect(copyToClipboard).toHaveBeenCalledWith(`任务失败\n${sub}`);
      expect(await screen.findByText("已复制完整错误信息")).toBeVisible();
      expect(screen.getByText(/Traceback/).textContent).toBe(sub);
    },
  );

  it("copies error titles without details and reports clipboard failure", async () => {
    vi.mocked(copyToClipboard).mockResolvedValue(false);
    useToastStore.getState().push({ msg: "网络失败", kind: "error" });
    fireEvent.click(await screen.findByRole("button", { name: "复制详情" }));
    expect(copyToClipboard).toHaveBeenCalledWith("网络失败");
    expect(await screen.findByText("复制失败，请检查浏览器剪贴板权限")).toBeVisible();
  });

  it("keeps ordinary success notifications free of error actions", async () => {
    useToastStore.getState().push({ msg: "已保存", sub: "配置生效", kind: "success" });
    expect(await screen.findByText("配置生效")).toBeVisible();
    expect(screen.queryByRole("button", { name: "复制详情" })).not.toBeInTheDocument();
  });

  it("copies diagnostic details from legacy notifications without an explicit kind", async () => {
    vi.mocked(copyToClipboard).mockResolvedValue(true);
    useToastStore.getState().push({ msg: "操作失败", sub: "完整服务错误" });
    fireEvent.click(await screen.findByRole("button", { name: "复制详情" }));
    expect(copyToClipboard).toHaveBeenCalledWith("操作失败\n完整服务错误");
  });
});

it("keeps a retry available until the submission is accepted", async () => {
  const retry = vi.fn().mockReturnValueOnce(false).mockReturnValueOnce(true);
  useToastStore.getState().push({ msg: "修改尚未保存", kind: "error", retry });
  const action = await screen.findByRole("button", { name: "重试" });
  expect(screen.getByRole("button", { name: "关闭通知" })).toBeVisible();
  fireEvent.click(action);
  expect(retry).toHaveBeenCalledTimes(1);
  expect(screen.getByText("修改尚未保存")).toBeVisible();
  fireEvent.click(action);
  await waitForElementToBeRemoved(action);
  expect(retry).toHaveBeenCalledTimes(2);
});

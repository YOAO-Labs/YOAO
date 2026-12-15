import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it } from "vitest";

import { PageHeader } from "@/components/layout/Page";
import { PageSection } from "@/components/layout/PageSection";
import { InfoHint } from "./InfoHint";

afterEach(cleanup);

describe("InfoHint", () => {
  it("opens short single-sentence hints as a toggleable tooltip via keyboard focus and press", async () => {
    const user = userEvent.setup();
    render(<InfoHint kind="help" label="查看操作提示" content="点击卡片可查看个人趋势与明细。" />);

    const trigger = screen.getByRole("button", { name: "查看操作提示" });
    expect(trigger).toHaveAttribute("data-hint-kind", "help");

    await user.tab();
    expect(trigger).toHaveFocus();
    expect(await screen.findByRole("tooltip")).toHaveTextContent("点击卡片可查看个人趋势与明细。");

    await user.keyboard("{Escape}");
    await waitFor(() => {
      expect(screen.queryByRole("tooltip")).toBeNull();
    });
    expect(trigger).toHaveFocus();

    await user.click(trigger);
    expect(await screen.findByRole("tooltip")).toHaveTextContent("点击卡片可查看个人趋势与明细。");
  });

  it("opens multi-item or long caution hints in a popover and restores focus on Escape", async () => {
    const user = userEvent.setup();
    render(
      <InfoHint
        kind="caution"
        label="查看归档与恢复规则"
        title="归档与恢复规则"
        items={["样本与历史标注均保留。", "恢复仅解除归档，不自动恢复已撤销权限。"]}
      />,
    );

    const trigger = screen.getByRole("button", { name: "查看归档与恢复规则" });
    expect(trigger).toHaveAttribute("data-hint-kind", "caution");

    await user.tab();
    expect(trigger).toHaveFocus();
    await user.keyboard("{Enter}");

    const dialog = await screen.findByRole("dialog", { name: "归档与恢复规则" });
    expect(dialog).toHaveTextContent("样本与历史标注均保留。");
    expect(dialog).toHaveTextContent("恢复仅解除归档，不自动恢复已撤销权限。");

    await user.keyboard("{Escape}");
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });
    expect(trigger).toHaveFocus();
  });

  it("auto-selects popover for long single strings", async () => {
    const user = userEvent.setup();
    const longCopy =
      "这是一段超过四十二个字的较长补充说明，用于验证组件会自动切换到 Popover 避免悬停误关闭。";
    render(<InfoHint kind="help" label="查看详细说明" content={longCopy} />);

    await user.click(screen.getByRole("button", { name: "查看详细说明" }));
    expect(await screen.findByRole("dialog")).toHaveTextContent(longCopy);
  });
});

describe("PageHeader and PageSection hints integration", () => {
  it("omits page description paragraph when description is undefined and renders help/caution triggers", () => {
    const { container } = render(
      <PageHeader
        title="模型市场"
        hints={[
          { kind: "help", label: "查看协议说明", content: "按任务查看输入与输出。" },
          { kind: "caution", label: "查看部署边界", content: "协议支持不代表已部署模型。" },
        ]}
      />,
    );

    expect(screen.getByRole("heading", { level: 1, name: "模型市场" })).toBeVisible();
    expect(container.querySelector('[data-slot="page-description"]')).toBeNull();
    expect(screen.getByRole("button", { name: "查看协议说明" })).toHaveAttribute(
      "data-hint-kind",
      "help",
    );
    expect(screen.getByRole("button", { name: "查看部署边界" })).toHaveAttribute(
      "data-hint-kind",
      "caution",
    );
  });

  it("renders PageSection hints beside the section heading", () => {
    render(
      <PageSection
        title="已上传图片资源"
        hints={[
          { kind: "caution", label: "查看删除图片注意事项", content: "删除前请确认不再引用。" },
        ]}
      >
        <div>内容</div>
      </PageSection>,
    );

    expect(screen.getByRole("heading", { level: 2, name: "已上传图片资源" })).toBeVisible();
    expect(screen.getByRole("button", { name: "查看删除图片注意事项" })).toBeVisible();
  });
});

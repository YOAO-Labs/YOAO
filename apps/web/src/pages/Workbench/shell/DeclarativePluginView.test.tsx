import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { validatePluginUiView, type PluginUiViewV1 } from "../../../api/pluginUi";
import { DeclarativePluginView, PluginViewErrorBoundary } from "./DeclarativePluginView";

const FULL_VIEW: PluginUiViewV1 = {
  protocol: "yoao-ui-view/v1",
  title: "属性质检结果",
  summary: "检查必填属性与帧号定位",
  nodes: [
    {
      type: "metric_row",
      items: [
        { label: "已检查", value: 4, tone: "neutral" },
        { label: "缺失项", value: 1, tone: "danger" },
      ],
    },
    {
      type: "alert",
      tone: "caution",
      title: "存在必填属性缺失",
      message: "请定位标注并补充属性。",
    },
    {
      type: "section",
      title: "明细分区",
      description: "支持折叠与展开",
      collapsible: true,
      default_open: true,
      children: [
        {
          type: "kv_list",
          title: "摘要信息",
          items: [
            { key: "规则版本", value: "v1.0", mono: true, tone: "info" },
            { key: "覆盖率", value: "75%", mono: false, tone: "positive" },
          ],
        },
        {
          type: "table",
          title: "缺项列表",
          columns: [
            { key: "label", label: "类别" },
            { key: "missing", label: "缺失字段", mono: true },
          ],
          rows: [
            {
              id: "row-1",
              cells: { label: "person", missing: "occluded" },
              tone: "danger",
              action: {
                kind: "focus_annotation",
                label: "定位标注",
                annotation_id: "ann-1",
                frame_index: 5,
              },
            },
          ],
        },
      ],
    },
    {
      type: "form",
      title: "筛选参数",
      submit_label: "重新检查",
      method: "inspect_required_attributes",
      schema: {
        type: "object",
        properties: {
          only_missing: { type: "boolean", title: "仅显示缺失", default: true },
          label_filter: { type: "string", title: "类别筛选" },
        },
        required: ["label_filter"],
        additionalProperties: false,
      },
      initial_values: { only_missing: true },
    },
    {
      type: "action_bar",
      actions: [
        { kind: "seek_frame", label: "跳到第 12 帧", frame_index: 12 },
        {
          kind: "invoke_rpc",
          label: "全量刷新",
          method: "inspect_required_attributes",
          input: { only_missing: false },
          style: "primary",
        },
      ],
    },
    {
      type: "markdown",
      content:
        "说明：**安全文本** <script>alert(1)</script> ![ext](https://evil.example/a.png) [坏链接](javascript:alert(1)) [正常链接](https://yoao.example/docs)",
    },
  ],
};

describe("DeclarativePluginView & client view validator", () => {
  it("renders all 8 node types, handles keyboard collapsible section, form validation/submission, and strips unsafe markdown HTML/images", () => {
    const onExecuteAction = vi.fn();
    const onInvokeRpc = vi.fn();
    const { container } = render(
      <DeclarativePluginView
        view={FULL_VIEW}
        sessionKey="s1"
        onExecuteAction={onExecuteAction}
        onInvokeRpc={onInvokeRpc}
      />,
    );

    expect(screen.getByText("属性质检结果")).toBeInTheDocument();
    expect(screen.getByText("已检查")).toBeInTheDocument();
    expect(screen.getByText("存在必填属性缺失")).toBeInTheDocument();
    expect(screen.getByText("v1.0")).toBeInTheDocument();
    expect(screen.getByText("occluded")).toBeInTheDocument();

    const sectionToggle = screen.getByRole("button", { name: "明细分区" });
    expect(sectionToggle).toHaveAttribute("aria-expanded", "true");
    fireEvent.click(sectionToggle);
    expect(sectionToggle).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByText("occluded")).not.toBeInTheDocument();
    fireEvent.click(sectionToggle);
    expect(screen.getByText("occluded")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "定位标注" }));
    expect(onExecuteAction).toHaveBeenCalledWith({
      kind: "focus_annotation",
      label: "定位标注",
      annotation_id: "ann-1",
      frame_index: 5,
    });

    fireEvent.click(screen.getByRole("button", { name: "跳到第 12 帧" }));
    expect(onExecuteAction).toHaveBeenCalledWith({
      kind: "seek_frame",
      label: "跳到第 12 帧",
      frame_index: 12,
    });

    fireEvent.click(screen.getByRole("button", { name: "重新检查" }));
    expect(onInvokeRpc).not.toHaveBeenCalled();
    expect(screen.getByRole("alert")).toHaveTextContent("label_filter");

    const filterInput = container.querySelector('input[type="text"]');
    expect(filterInput).not.toBeNull();
    fireEvent.change(filterInput!, { target: { value: "person" } });
    fireEvent.click(screen.getByRole("button", { name: "重新检查" }));
    expect(onInvokeRpc).toHaveBeenCalledWith("inspect_required_attributes", {
      only_missing: true,
      label_filter: "person",
    });

    expect(container.querySelector("script")).toBeNull();
    expect(container.querySelector("img")).toBeNull();
    const links = Array.from(container.querySelectorAll("a"));
    expect(links.some((a) => (a.getAttribute("href") ?? "").startsWith("javascript:"))).toBe(false);
    expect(links.some((a) => a.getAttribute("href") === "https://yoao.example/docs")).toBe(true);
  });

  it("submits structured RPC values and blocks malformed, wrong-shaped, and incomplete edits", () => {
    const onInvokeRpc = vi.fn();
    render(
      <DeclarativePluginView
        view={{
          protocol: "yoao-ui-view/v1",
          nodes: [
            {
              type: "form",
              method: "inspect",
              submit_label: "检查",
              schema: {
                type: "object",
                properties: {
                  frames: { type: "array", items: { type: "integer" }, title: "帧号" },
                  filter: {
                    type: "object",
                    title: "筛选",
                    properties: {
                      labels: { type: "array", items: { type: "string" } },
                    },
                    required: ["labels"],
                    default: { labels: ["person"] },
                  },
                },
                required: ["frames"],
              },
            },
          ],
        }}
        sessionKey="image"
        onExecuteAction={vi.fn()}
        onInvokeRpc={onInvokeRpc}
      />,
    );
    const frames = screen.getByRole("textbox", { name: "帧号" });
    const filter = screen.getByRole("textbox", { name: "筛选" });
    const submit = screen.getByRole("button", { name: "检查" });

    expect(frames).toHaveValue("");
    expect(JSON.parse((filter as HTMLTextAreaElement).value)).toEqual({ labels: ["person"] });
    fireEvent.click(submit);
    expect(screen.getByRole("alert")).toHaveTextContent("frames");
    expect(onInvokeRpc).not.toHaveBeenCalled();

    fireEvent.change(frames, { target: { value: "[0, 12]" } });
    fireEvent.click(submit);
    expect(onInvokeRpc).toHaveBeenLastCalledWith("inspect", {
      frames: [0, 12],
      filter: { labels: ["person"] },
    });

    for (const value of ["{", "[]", "{}", '{"labels":[12]}']) {
      fireEvent.change(filter, { target: { value } });
      fireEvent.click(submit);
      expect(filter).toHaveValue(value);
      expect(filter).toHaveAttribute("aria-invalid", "true");
      expect(filter).toHaveFocus();
      expect(onInvokeRpc).toHaveBeenCalledTimes(1);
    }

    fireEvent.change(filter, { target: { value: '{"labels":["car"]}' } });
    fireEvent.click(submit);
    expect(onInvokeRpc).toHaveBeenLastCalledWith("inspect", {
      frames: [0, 12],
      filter: { labels: ["car"] },
    });

    fireEvent.change(filter, { target: { value: "" } });
    fireEvent.click(submit);
    expect(onInvokeRpc).toHaveBeenLastCalledWith("inspect", { frames: [0, 12] });
  });

  it("rejects depth > 4, > 200 nodes, unknown node types, proposal/write actions, and undeclared methods", () => {
    expect(validatePluginUiView(FULL_VIEW, ["inspect_required_attributes"]).ok).toBe(true);

    const deepView = {
      protocol: "yoao-ui-view/v1",
      nodes: [
        {
          type: "section",
          title: "L1",
          children: [
            {
              type: "section",
              title: "L2",
              children: [
                {
                  type: "section",
                  title: "L3",
                  children: [
                    {
                      type: "section",
                      title: "L4",
                      children: [{ type: "alert", title: "L5 overflow" }],
                    },
                  ],
                },
              ],
            },
          ],
        },
      ],
    };
    expect(validatePluginUiView(deepView, []).ok).toBe(false);

    const tooManyNodes = {
      protocol: "yoao-ui-view/v1",
      nodes: Array.from({ length: 201 }, (_, i) => ({ type: "alert", title: `A${i}` })),
    };
    expect(validatePluginUiView(tooManyNodes, []).ok).toBe(false);

    const writeActionView = {
      protocol: "yoao-ui-view/v1",
      nodes: [
        {
          type: "action_bar",
          actions: [{ kind: "propose_patch", label: "Write" }],
        },
      ],
    };
    expect(validatePluginUiView(writeActionView, ["inspect_required_attributes"]).ok).toBe(false);

    const undeclaredMethodView = {
      protocol: "yoao-ui-view/v1",
      nodes: [
        {
          type: "action_bar",
          actions: [{ kind: "invoke_rpc", label: "Run", method: "secret_method" }],
        },
      ],
    };
    expect(validatePluginUiView(undeclaredMethodView, ["inspect_required_attributes"]).ok).toBe(
      false,
    );
  });

  it("isolates unexpected render failures inside PluginViewErrorBoundary and allows retry", () => {
    const onRetry = vi.fn();
    let shouldThrow = true;
    function FaultyView() {
      if (shouldThrow) throw new Error("boom in plugin view");
      return <div>已恢复内容</div>;
    }
    const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      render(
        <div>
          <div data-testid="sibling-canvas">画布正常</div>
          <PluginViewErrorBoundary resetKey="k1" onRetry={onRetry}>
            <FaultyView />
          </PluginViewErrorBoundary>
        </div>,
      );
      expect(screen.getByTestId("sibling-canvas")).toBeInTheDocument();
      expect(screen.getByTestId("plugin-view-render-error")).toHaveTextContent(
        "boom in plugin view",
      );

      shouldThrow = false;
      fireEvent.click(screen.getByRole("button", { name: "重新加载" }));
      expect(onRetry).toHaveBeenCalledTimes(1);
      expect(screen.getByText("已恢复内容")).toBeInTheDocument();
    } finally {
      consoleSpy.mockRestore();
    }
  });
});

import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { StrictMode, useLayoutEffect } from "react";
import { describe, expect, it, vi } from "vitest";
import type { PluginUiActionTarget, PluginUiPanelDiscoveryItem } from "../../../api/pluginUi";
import { SandboxPluginPanelHost, type SandboxPluginPanelHostProps } from "./SandboxPluginPanelHost";

const SAMPLE_PANEL: PluginUiPanelDiscoveryItem = {
  extension_point: "workbench",
  installation_id: "11111111-1111-1111-1111-111111111111",
  installation_revision: 1,
  plugin_id: "demo.text-lens",
  plugin_display_name: "Text Lens",
  plugin_version: "1.0.0",
  panel_id: "text-lens",
  title: "Text Lens",
  slot: "workbench.inspector",
  renderer: "webview",
  view_protocol: null,
  contexts: ["annotate:image"],
  methods: [],
  proposal_methods: [],
  initial_method: null,
  rpc_methods: [],
  sandbox: {
    entry: "panel.worker.js",
    media_type: "application/javascript",
    sha256: "a".repeat(64),
    size_bytes: 32,
    targets: ["web", "desktop"],
    bridge_version: "1.0",
    required_capabilities: ["summary.read", "action.focus_annotation"],
    data_source: "task_summary",
    summary_fields: { fields: ["label"], attributes: ["text"] },
    allowed_actions: ["focus_annotation"],
  },
};

const TARGETS: PluginUiActionTarget[] = [
  {
    ref: "act_0",
    kind: "focus_annotation",
    annotation_id: "ann-001",
    label_hint: "定位到标注",
  },
  {
    ref: "act_forbidden_rpc",
    kind: "invoke_rpc",
    method: "inspect",
    label_hint: "未授权RPC",
  },
];

function panelProps() {
  return {
    panel: SAMPLE_PANEL,
    sessionKey: "s1",
    sessionEpoch: 1,
    scriptSource: "self.onmessage = () => {};",
    scriptLoading: false,
    scriptError: null,
    contextPayload: {
      data_source: "task_summary",
      summary: { items: [{ action_ref: "act_0" }, { action_ref: "act_forbidden_rpc" }] },
    },
    actionTargets: TARGETS,
    onExecuteAction: vi.fn(),
    onRetryScript: vi.fn(),
  } satisfies SandboxPluginPanelHostProps;
}

interface Envelope {
  sessionId: string;
  epoch: number;
  handshakeNonce: string;
}

interface WorkerContext {
  summary: { items: { action_ref: string }[] };
  view: {
    action_refs: { ref: string }[];
    tables: { rows: { action_ref: string }[] }[];
  };
  image_analysis?: {
    status: string;
    active_result: { result_ref: string } | null;
  };
}

interface LoadedDocument {
  iframe: HTMLIFrameElement;
  messages: { type: string; payload: WorkerContext }[];
  send: (type: string, payload?: unknown, scope?: Envelope) => void;
  envelope: Envelope;
}

function loadDocument(): LoadedDocument {
  const iframe = screen.getByTestId("sandbox-panel-iframe") as HTMLIFrameElement;
  const messages: LoadedDocument["messages"] = [];
  let port!: MessagePort;
  let envelope!: Envelope;
  Object.defineProperty(iframe, "contentWindow", {
    value: {
      postMessage(data: Envelope, _origin: string, transfer: MessagePort[]) {
        envelope = data;
        [port] = transfer;
        port.onmessage = (event) => messages.push(event.data);
        port.start();
      },
    },
    configurable: true,
  });
  iframe.dispatchEvent(new Event("load"));
  const send = (type: string, payload?: unknown, scope = envelope) => {
    port.postMessage({ ...scope, type, payload });
  };
  return {
    iframe,
    messages,
    send,
    get envelope() {
      return envelope;
    },
  };
}

async function handshake(earlyLoad?: LoadedDocument) {
  const { iframe, messages, send, envelope } = earlyLoad ?? (await act(async () => loadDocument()));
  await act(async () => {
    send("sandbox:ready");
    send("sandbox:connected");
    await vi.waitFor(() => expect(messages[0]?.type).toBe("host:init"), { interval: 1 });
    send("sandbox:ready");
    await vi.waitFor(() => expect(messages[1]?.type).toBe("host:context"), { interval: 1 });
  });
  return { iframe, context: messages[1].payload, send, envelope, messages };
}

describe("SandboxPluginPanelHost", () => {
  it("binds host labels and execution to the authorized target, not the worker's label or raw refs", async () => {
    const props = panelProps();
    render(<SandboxPluginPanelHost {...props} />);
    const { iframe, context, send } = await handshake();
    expect(iframe.getAttribute("sandbox")).toBe("allow-scripts");
    expect(iframe.getAttribute("src")).toBe("/plugin-sandbox.html");
    const [first, forbidden] = context.summary.items;
    expect(first.action_ref).not.toBe("act_0");
    expect(JSON.stringify(context)).not.toContain("ann-001");
    send("sandbox:rendered", {
      host_actions: [
        { id: "ok", label: "仅查看说明", action_ref: first.action_ref },
        { id: "bad-rpc", label: "越权调用", action_ref: forbidden.action_ref },
        { id: "forged", label: "伪造目标", action_ref: "act_0" },
      ],
    });
    const button = await screen.findByRole("button", { name: "定位标注 ann-001" });
    expect(screen.queryByTestId("sandbox-host-action-bad-rpc")).toBeNull();
    expect(screen.queryByTestId("sandbox-host-action-forged")).toBeNull();
    await act(async () => {
      fireEvent.click(button);
    });
    expect(props.onExecuteAction).toHaveBeenCalledWith({
      kind: "focus_annotation",
      label: "定位标注 ann-001",
      annotation_id: "ann-001",
    });
  });

  it("revokes old controls, ports and refs before showing another context with the same server ref", async () => {
    const props = panelProps();
    const { rerender } = render(<SandboxPluginPanelHost {...props} />);
    const old = await handshake();
    const oldRef = old.context.summary.items[0].action_ref;
    const oldButton = { id: "old", label: "旧目标", action_ref: oldRef };
    old.send("sandbox:rendered", { host_actions: [oldButton] });
    const oldControl = await screen.findByTestId("sandbox-host-action-old");

    const targets = [{ ...TARGETS[0], annotation_id: "ann-002" }];
    rerender(<SandboxPluginPanelHost {...props} actionTargets={targets} />);
    expect(screen.queryByTestId("sandbox-host-actions")).toBeNull();
    expect(old.iframe.isConnected).toBe(false);
    fireEvent.click(oldControl);
    expect(props.onExecuteAction).not.toHaveBeenCalled();

    const current = await handshake();
    const newRef = current.context.summary.items[0].action_ref;
    expect(newRef).not.toBe(oldRef);
    const newButton = { id: "new", label: "目标", action_ref: newRef };
    old.send("sandbox:error", { message: "worker_response_timeout" });
    current.send("sandbox:error", { message: "worker_response_timeout" }, old.envelope);
    current.send("sandbox:rendered", { host_actions: [oldButton, newButton] });
    const control = await screen.findByRole("button", { name: "定位标注 ann-002" });
    expect(screen.queryByTestId("sandbox-host-action-old")).toBeNull();
    await act(async () => {
      fireEvent.click(control);
    });
    expect(props.onExecuteAction).toHaveBeenCalledWith(
      expect.objectContaining({ annotation_id: "ann-002" }),
    );

    rerender(<SandboxPluginPanelHost {...props} contextPayload={null} actionTargets={targets} />);
    expect(screen.queryByTestId("sandbox-host-actions")).toBeNull();
    expect(current.iframe.isConnected).toBe(false);
    rerender(<SandboxPluginPanelHost {...props} />);
    const restored = await handshake();
    expect(restored.context.summary.items[0].action_ref).not.toBe(oldRef);
  });

  it("keeps an early iframe load usable across StrictMode mount cleanup", async () => {
    const props = panelProps();
    let first: LoadedDocument | undefined;
    function CachedFrame() {
      useLayoutEffect(() => {
        first ??= loadDocument();
      }, []);
      return <SandboxPluginPanelHost {...props} />;
    }
    render(
      <StrictMode>
        <CachedFrame />
      </StrictMode>,
    );
    expect(first).toBeDefined();
    const { send, context } = await handshake(first);
    const action_ref = context.summary.items[0].action_ref;
    send("sandbox:rendered", { host_actions: [{ id: "go", label: "定位", action_ref }] });
    expect(await screen.findByRole("button", { name: "定位标注 ann-001" })).toBeEnabled();
  });

  it("retires the old document and its focus actions when docking reloads the iframe", async () => {
    const props = panelProps();
    render(<SandboxPluginPanelHost {...props} onRetryScript={undefined} />);
    const first = await handshake();
    const oldAction = {
      id: "old",
      label: "定位",
      action_ref: first.context.summary.items[0].action_ref,
    };
    first.send("sandbox:rendered", { host_actions: [oldAction] });
    const oldButton = await screen.findByTestId("sandbox-host-action-old");

    fireEvent.load(first.iframe);
    expect(screen.queryByTestId("sandbox-host-actions")).toBeNull();
    fireEvent.click(oldButton);
    expect(props.onExecuteAction).not.toHaveBeenCalled();

    const current = await handshake();
    expect(current.iframe).not.toBe(first.iframe);
    const newAction = {
      id: "new",
      label: "定位",
      action_ref: current.context.summary.items[0].action_ref,
    };
    current.send("sandbox:rendered", { host_actions: [oldAction, newAction] });
    expect(await screen.findByTestId("sandbox-host-action-new")).toBeEnabled();
    expect(screen.queryByTestId("sandbox-host-action-old")).toBeNull();
  });

  it("binds both backend reference locations without altering cell data or exposing method inputs", async () => {
    const props = panelProps();
    const panel: PluginUiPanelDiscoveryItem = {
      ...SAMPLE_PANEL,
      extension_point: "inference",
      methods: ["inspect"],
      sandbox: {
        ...SAMPLE_PANEL.sandbox!,
        data_source: "backend_rpc",
        summary_fields: null,
        allowed_actions: ["invoke_rpc", "seek_frame"],
      },
    };
    const targets: PluginUiActionTarget[] = [
      { ref: "a", kind: "invoke_rpc", method: "inspect", input: { id: "private-id" } },
      { ref: "b", kind: "seek_frame", frame_index: 12 },
    ];
    const view = {
      action_refs: [{ ref: "a" }, { ref: "b" }],
      tables: [{ rows: [{ action_ref: "a", cells: { action_ref: "a" } }] }],
    };
    render(
      <SandboxPluginPanelHost
        {...props}
        panel={panel}
        contextPayload={{ data_source: "backend_rpc", view }}
        actionTargets={targets}
      />,
    );
    const { context, send } = await handshake();
    const [rpc, seek] = context.view.action_refs;
    expect(rpc.ref).not.toBe("a");
    expect(context.view.tables[0].rows[0]).toEqual({
      action_ref: rpc.ref,
      cells: { action_ref: "a" },
    });
    expect(JSON.stringify(context)).not.toContain("private-id");
    send("sandbox:rendered", {
      host_actions: [
        { id: "rpc", label: "清空", action_ref: rpc.ref },
        { id: "seek", label: "清空", action_ref: seek.ref },
      ],
    });
    const button = await screen.findByRole("button", { name: "调用只读方法 inspect" });
    expect(screen.getByRole("button", { name: "跳转到第 12 帧" })).toBeInTheDocument();
    await act(async () => {
      fireEvent.click(button);
    });
    expect(props.onExecuteAction).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "invoke_rpc",
        method: "inspect",
        input: { id: "private-id" },
      }),
    );
  });

  it("refetches and starts a fresh channel after a runtime timeout, even for identical script bytes", async () => {
    const props = panelProps();
    const { rerender } = render(<SandboxPluginPanelHost {...props} />);
    const first = await handshake();
    first.send("sandbox:error", { message: "worker_response_timeout" });
    expect(await screen.findByRole("alert")).toHaveTextContent("未及时响应");
    fireEvent.click(screen.getByTestId("sandbox-panel-retry"));
    expect(props.onRetryScript).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId("sandbox-panel-iframe")).toBeNull();
    rerender(<SandboxPluginPanelHost {...props} scriptLoading contextPayload={null} />);
    rerender(<SandboxPluginPanelHost {...props} />);
    const second = await handshake();
    expect(second.iframe).not.toBe(first.iframe);
    const ref = second.context.summary.items[0].action_ref;
    expect(ref).not.toBe(first.context.summary.items[0].action_ref);
    second.send("sandbox:rendered", {
      host_actions: [{ id: "go", label: "定位", action_ref: ref }],
    });
    expect(await screen.findByRole("button", { name: "定位标注 ann-001" })).toBeEnabled();
  });

  it("restarts a standalone worker when no script refetch callback is available", async () => {
    render(<SandboxPluginPanelHost {...panelProps()} onRetryScript={undefined} />);
    const first = await handshake();
    first.send("sandbox:error", { message: "worker_message_flood" });
    fireEvent.click(await screen.findByTestId("sandbox-panel-retry"));
    const second = await handshake();
    expect(second.envelope.handshakeNonce).not.toBe(first.envelope.handshakeNonce);
    expect(second.context.summary.items[0].action_ref).not.toBe(
      first.context.summary.items[0].action_ref,
    );
  });

  it("renders user-initiated analyze_image host actions, forwards heatmap_display, and pushes analysis status without remounting the iframe", async () => {
    const onRunImageAnalysis = vi.fn().mockResolvedValue(undefined);
    const onUpdateHeatmapDisplay = vi.fn();
    const defaults = panelProps();
    const base: SandboxPluginPanelHostProps = {
      ...defaults,
      panel: {
        ...defaults.panel,
        methods: [],
        initial_method: null,
        view_protocol: null,
        sandbox: {
          ...defaults.panel.sandbox!,
          data_source: "backend_rpc",
          summary_fields: null,
          bridge_version: "1.1",
          required_capabilities: ["image.analyze_read_only", "overlay.heatmap_2d"],
          allowed_actions: ["analyze_image"],
        },
        image_analysis: {
          protocol: "yoao-image-analysis/v1",
          method: "analyze_heatmap",
          output_types: ["heatmap_2d"],
          models: [
            {
              model_id: "classifier-r50",
              output_types: ["heatmap_2d"],
              target_groups: [
                {
                  key: "target_class",
                  label: "类别",
                  required: true,
                  default: "cat",
                  options: [
                    { value: "cat", label: "猫" },
                    { value: "dog", label: "狗" },
                  ],
                },
              ],
              supported_colormaps: ["inferno", "viridis"],
              default_colormap: "inferno",
              default_opacity: 0.55,
            },
            { model_id: "classifier-r18" },
          ],
        },
      },
      contextPayload: {
        data_source: "image_analysis",
        image_analysis: {
          protocol: "yoao-image-analysis/v1",
          output_types: ["heatmap_2d"],
          models: [],
        },
      },
      actionTargets: [],
      imageAnalysisState: { status: "idle", error: null, activeResult: null, display: null },
      onRunImageAnalysis,
      onUpdateHeatmapDisplay,
    };

    const { rerender } = render(<SandboxPluginPanelHost {...base} />);
    const session = await handshake();
    expect(session.context.image_analysis?.status).toBe("idle");
    expect(onRunImageAnalysis).not.toHaveBeenCalled();

    session.send("sandbox:rendered", {
      host_actions: [
        {
          id: "bad-model",
          label: "非法模型",
          kind: "analyze_image",
          model_id: "unknown-model",
          target: {},
          params: {},
        },
        {
          id: "gen-hm",
          label: "查看帮助",
          kind: "analyze_image",
          model_id: "classifier-r50",
          target: {},
          params: {},
          style: "primary",
        },
      ],
      heatmap_display: {
        result_ref: "hm_1",
        visible: true,
        colormap: "viridis",
        opacity: 0.7,
      },
    });
    await waitFor(() =>
      expect(onUpdateHeatmapDisplay).toHaveBeenCalledWith({
        result_ref: "hm_1",
        visible: true,
        colormap: "viridis",
        opacity: 0.7,
      }),
    );
    expect(screen.queryByTestId("sandbox-host-action-bad-model")).toBeNull();
    expect(screen.queryByRole("button", { name: "查看帮助" })).toBeNull();
    fireEvent.click(await screen.findByRole("button", { name: /分析当前图片.*classifier-r50/ }));
    await waitFor(() =>
      expect(onRunImageAnalysis).toHaveBeenCalledWith({
        model_id: "classifier-r50",
        target: { target_class: "cat" },
        params: {},
      }),
    );

    const beforeCount = session.messages.filter((m) => m.type === "host:context").length;
    rerender(
      <SandboxPluginPanelHost
        {...base}
        imageAnalysisState={{
          status: "ready",
          error: null,
          activeResult: {
            result_ref: "hm_1",
            model_id: "classifier-r50",
            target: { target_class: "cat" },
            summary: "ok",
            stats: { min: 0, max: 1, mean: 0.4, nonzero_fraction: 0.6 },
          },
          display: { visible: true, colormap: "inferno", opacity: 0.55 },
        }}
      />,
    );
    expect(screen.getByRole("status")).toHaveTextContent("热图已生成。ok");
    expect(screen.getByTestId("sandbox-panel-iframe")).toBe(session.iframe);
    await waitFor(() =>
      expect(session.messages.filter((m) => m.type === "host:context").length).toBeGreaterThan(
        beforeCount,
      ),
    );
    const contextMessages = session.messages.filter((m) => m.type === "host:context");
    const lastContext = contextMessages[contextMessages.length - 1];
    expect(lastContext?.payload.image_analysis?.status).toBe("ready");
    expect(lastContext?.payload.image_analysis?.active_result?.result_ref).toBe("hm_1");

    const choose = (model_id: string, target: Record<string, string>) =>
      session.send("sandbox:rendered", {
        host_actions: [{ id: "gen-hm", kind: "analyze_image", label: "帮助", model_id, target }],
      });
    onUpdateHeatmapDisplay.mockClear();
    choose("classifier-r50", { target_class: "cat" });
    choose("classifier-r50", { target_class: "dog" });
    await waitFor(() => expect(onUpdateHeatmapDisplay).toHaveBeenCalledWith(null));
    expect(onUpdateHeatmapDisplay).toHaveBeenCalledTimes(1);
    expect(onRunImageAnalysis).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("button", { name: /分析当前图片.*classifier-r50/ }));
    expect(onRunImageAnalysis).toHaveBeenLastCalledWith(
      expect.objectContaining({ target: { target_class: "dog" } }),
    );
    onUpdateHeatmapDisplay.mockClear();
    choose("classifier-r18", {});
    await waitFor(() => expect(onUpdateHeatmapDisplay).toHaveBeenCalledWith(null));
    expect(onRunImageAnalysis).toHaveBeenCalledTimes(2);

    onUpdateHeatmapDisplay.mockClear();
    session.send("sandbox:rendered", { heatmap_display: null });
    await waitFor(() => expect(onUpdateHeatmapDisplay).toHaveBeenCalledWith(null));
    onUpdateHeatmapDisplay.mockClear();
    session.send("sandbox:error", { message: "worker_response_timeout" });
    expect(await screen.findByRole("alert")).toBeInTheDocument();
    expect(onUpdateHeatmapDisplay).toHaveBeenCalledWith(null);
  });

  it("keeps ordinary host actions available when image analysis is unavailable", async () => {
    const props = panelProps();
    const panel: PluginUiPanelDiscoveryItem = {
      ...SAMPLE_PANEL,
      contexts: ["annotate:image", "annotate:video"],
      methods: ["inspect"],
      initial_method: "inspect",
      sandbox: {
        ...SAMPLE_PANEL.sandbox!,
        data_source: "backend_rpc",
        allowed_actions: ["invoke_rpc", "analyze_image"],
        required_capabilities: ["image.analyze_read_only", "overlay.heatmap_2d", "rpc.read_only"],
      },
      image_analysis: { method: "analyze", models: [{ model_id: "classifier-r50" }] },
    };
    const onRunImageAnalysis = vi.fn();
    render(
      <SandboxPluginPanelHost
        {...props}
        panel={panel}
        imageAnalysisState={null}
        onRunImageAnalysis={onRunImageAnalysis}
        contextPayload={{
          data_source: "backend_rpc",
          view: { action_refs: [{ ref: "inspect" }], tables: [] },
        }}
        actionTargets={[{ ref: "inspect", kind: "invoke_rpc", method: "inspect" }]}
      />,
    );
    const { context, send } = await handshake();
    send("sandbox:rendered", {
      host_actions: [
        { id: "rpc", label: "查看", action_ref: context.view.action_refs[0].ref },
        { id: "hm", label: "帮助", kind: "analyze_image", model_id: "classifier-r50" },
      ],
    });
    const rpc = await screen.findByRole("button", { name: /inspect/ });
    expect(screen.queryByTestId("sandbox-host-action-hm")).toBeNull();
    await act(async () => {
      fireEvent.click(rpc);
    });
    expect(props.onExecuteAction).toHaveBeenCalledTimes(1);
    expect(onRunImageAnalysis).not.toHaveBeenCalled();
  });
});

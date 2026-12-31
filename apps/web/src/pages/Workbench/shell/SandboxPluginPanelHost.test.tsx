import { act, fireEvent, render, screen } from "@testing-library/react";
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
  return { iframe, context: messages[1].payload, send, envelope };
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
});

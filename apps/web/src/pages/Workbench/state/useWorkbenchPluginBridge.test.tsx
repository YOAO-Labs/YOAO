import {
  act,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "../../../api/client";
import {
  pluginUiApi,
  type PluginUiPanelDiscoveryItem,
  type PluginUiPanelDiscoveryOut,
  type PluginUiProposalCommitResponse,
  type PluginUiTaskSummaryResponse,
  type PluginUiViewV1,
} from "../../../api/pluginUi";
import { useAuthStore } from "../../../stores/authStore";
import { WorkbenchPanelVisibleContext } from "../layout/workbenchPanelRegistry";
import { DetachedPluginPanelHost } from "../shell/DetachedPluginPanelHost";
import { PluginInspectorHostPanel } from "../shell/PluginInspectorHostPanel";
import {
  useWorkbenchPluginBridge,
  type WorkbenchPluginBridgeParams,
} from "./useWorkbenchPluginBridge";

const mockedApi = vi.mocked(pluginUiApi);

function makePanel(overrides: Partial<PluginUiPanelDiscoveryOut> = {}): PluginUiPanelDiscoveryOut {
  return {
    installation_id: "inst-a",
    installation_revision: 1,
    plugin_id: "yoao.sample.attribute-qc",
    plugin_display_name: "属性质检 A",
    plugin_version: "1.0.0",
    panel_id: "inspect",
    title: "必填属性质检",
    description: "只读规则检查",
    icon_url: null,
    slot: "workbench.inspector",
    renderer: "declarative",
    view_protocol: "yoao-ui-view/v1",
    contexts: ["annotate:image", "annotate:video", "review:image"],
    initial_method: "inspect_required_attributes",
    methods: ["inspect_required_attributes"],
    rpc_methods: [
      {
        name: "inspect_required_attributes",
        read_only: true,
        output_kind: "ui_view",
        view_protocol: "yoao-ui-view/v1",
        timeout_ms: 5000,
        input_schema: { type: "object", properties: {}, additionalProperties: false },
      },
    ],
    ...overrides,
  };
}

function makeView(title: string): PluginUiViewV1 {
  return {
    protocol: "yoao-ui-view/v1",
    title,
    nodes: [{ type: "alert", tone: "info", title }],
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeProps(): WorkbenchPluginBridgeParams {
  return {
    userId: "user",
    projectId: "project",
    taskId: "task",
    workspaceContext: "annotate:image",
    panelVisible: true,
    selectedAnnotationIds: [],
    canEdit: true,
    onFocusAnnotation: vi.fn().mockResolvedValue(true),
    onSeekFrame: vi.fn().mockResolvedValue(true),
    onProposalReconcile: vi.fn(),
    onProposalCommitted: vi.fn(),
  };
}

const hostCapabilities = {
  sandbox_web_enabled: true,
  sandbox_desktop_enabled: false,
  bridge_version: "1.0",
  capabilities: ["summary.read", "action.focus_annotation", "rpc.read_only", "action.invoke_rpc"],
};

function makeSandbox(): PluginUiPanelDiscoveryItem {
  return {
    ...makePanel(),
    renderer: "webview",
    extension_point: "workbench",
    view_protocol: null,
    initial_method: null,
    methods: [],
    rpc_methods: [],
    sandbox: {
      entry: "panel.worker.js",
      media_type: "application/javascript",
      sha256: "a".repeat(64),
      size_bytes: 16,
      targets: ["web"],
      bridge_version: "1.0",
      required_capabilities: ["summary.read"],
      allowed_actions: ["focus_annotation"],
      data_source: "task_summary",
    },
  };
}

function makeSummary(annotation: string): PluginUiTaskSummaryResponse {
  return {
    installation_id: "inst-a",
    installation_revision: 1,
    panel_id: "inspect",
    context: "annotate:image",
    summary: {
      protocol: "yoao-task-summary/v1",
      context: "annotate:image",
      mode: "annotate",
      task_file_type: "image",
      approved_fields: ["label"],
      approved_attributes: [],
      returned_count: 1,
      total_count: 1,
      truncated: false,
      items: [{ action_ref: "act_0", label: "person", attributes: {} }],
    },
    action_targets: [{ ref: "act_0", kind: "focus_annotation", annotation_id: annotation }],
  };
}

function renderPanels(props: WorkbenchPluginBridgeParams, detachedVisible: boolean) {
  function Panels({ visible }: { visible: boolean }) {
    const bridge = useWorkbenchPluginBridge(props);
    return (
      <>
        <PluginInspectorHostPanel bridge={bridge} detachedPanelKeys={props.detachedPanelKeys} />
        <WorkbenchPanelVisibleContext.Provider value={visible}>
          <DetachedPluginPanelHost panelKey="inst-a:inspect" bridge={bridge} />
        </WorkbenchPanelVisibleContext.Provider>
      </>
    );
  }
  const mounted = render(<Panels visible={detachedVisible} />);
  return (visible: boolean) => mounted.rerender(<Panels visible={visible} />);
}

describe("useWorkbenchPluginBridge", () => {
  const originalAuthSession = useAuthStore.getState().sessionId;
  beforeEach(() => {
    vi.spyOn(pluginUiApi, "listPanels").mockReset();
    vi.spyOn(pluginUiApi, "fetchPanelScript").mockReset();
    vi.spyOn(pluginUiApi, "readTaskSummary").mockReset();
    vi.spyOn(pluginUiApi, "invokeRpc").mockReset();
    vi.spyOn(pluginUiApi, "invokeProposal").mockReset();
    vi.spyOn(pluginUiApi, "commitProposal").mockReset();
  });
  afterEach(async () => {
    await act(async () => useAuthStore.setState({ sessionId: originalAuthSession }));
    vi.restoreAllMocks();
  });

  it("restores tab order and selection, preserving unavailable preferences without activating detached panels", async () => {
    const a = makePanel();
    const b = makePanel({ installation_id: "inst-b" });
    const c = makePanel({ panel_id: "other" });
    mockedApi.listPanels.mockResolvedValue({ panels: [a, b, c] });
    mockedApi.invokeRpc.mockImplementation(async (_pid, inst, method, req) => ({
      installation_id: inst,
      installation_revision: 1,
      panel_id: req.panel_id,
      method,
      context: "annotate:image",
      view: makeView(inst),
      timing_ms: { total_ms: 1, api_auth_ms: 1, inference_ms: 0 },
    }));
    const onPluginHostChange = vi.fn();
    const props = {
      ...makeProps(),
      pluginHost: {
        activePanelKey: "missing:inspect",
        tabOrder: ["missing:inspect", "inst-b:inspect"],
      },
      onPluginHostChange,
      detachedPanelKeys: ["inst-a:other"],
    };
    const { result, rerender } = renderHook(useWorkbenchPluginBridge, { initialProps: props });
    await waitFor(() => expect(result.current.view?.title).toBe("inst-b"));
    expect(result.current.availablePanels.map((panel) => panel.installation_id)).toEqual([
      "inst-b",
      "inst-a",
      "inst-a",
    ]);
    expect(onPluginHostChange).not.toHaveBeenCalled();
    act(() => result.current.selectPanel("inst-a:inspect"));
    const next = {
      activePanelKey: "inst-a:inspect",
      tabOrder: ["missing:inspect", "inst-b:inspect", "inst-a:inspect", "inst-a:other"],
    };
    expect(onPluginHostChange).toHaveBeenCalledWith(next);
    rerender({ ...props, pluginHost: next });
    await waitFor(() => expect(result.current.view?.title).toBe("inst-a"));
    rerender({
      ...props,
      pluginHost: next,
      detachedPanelKeys: ["inst-a:inspect", "inst-b:inspect", "inst-a:other"],
    });
    expect(result.current.activePanel).toBeNull();
    expect(result.current.view).toBeNull();
    expect(mockedApi.invokeRpc).toHaveBeenCalledTimes(2);
    expect(onPluginHostChange).toHaveBeenCalledTimes(1);
  });

  it("stops after one rediscovery on task denial and re-fetches the detached script on retry", async () => {
    const catalog = () => ({
      panels: [makeSandbox(), makePanel({ installation_id: "inst-b" })],
      host_capabilities: hostCapabilities,
    });
    mockedApi.listPanels
      .mockResolvedValueOnce(catalog())
      .mockResolvedValueOnce(catalog())
      .mockResolvedValue({ panels: [] });
    mockedApi.invokeRpc.mockImplementation(async (_pid, inst, method) => ({
      installation_id: inst,
      installation_revision: 1,
      panel_id: "inspect",
      method,
      context: "annotate:image",
      view: makeView("另一面板仍可用"),
      timing_ms: { total_ms: 1, api_auth_ms: 1, inference_ms: 0 },
    }));
    const script = { scriptSource: "self.onmessage = null;", sha256: "a".repeat(64) };
    mockedApi.fetchPanelScript
      .mockResolvedValueOnce(script)
      .mockRejectedValueOnce(new Error("脚本加载失败"))
      .mockResolvedValueOnce(script);
    mockedApi.readTaskSummary
      .mockRejectedValueOnce(new ApiError(403, "任务不允许此面板"))
      .mockResolvedValueOnce(makeSummary("ann"));
    const setVisible = renderPanels(
      {
        ...makeProps(),
        detachedPanelKeys: ["inst-a:inspect"],
      },
      true,
    );
    await screen.findByText("任务不允许此面板");
    expect(mockedApi.listPanels).toHaveBeenCalledTimes(2);
    expect(mockedApi.readTaskSummary).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId("sandbox-panel-iframe")).toBeNull();
    fireEvent.click(screen.getByTestId("plugin-panel-retry"));
    await screen.findByText("脚本加载失败");
    fireEvent.click(screen.getByTestId("sandbox-panel-retry"));
    await screen.findByTestId("sandbox-panel-iframe");
    expect(mockedApi.fetchPanelScript).toHaveBeenCalledTimes(3);
    expect(mockedApi.readTaskSummary).toHaveBeenCalledTimes(2);
    setVisible(false);
    expect(screen.queryByTestId("sandbox-panel-iframe")).toBeNull();
    expect(mockedApi.invokeRpc).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId("plugin-inspector-host-panel")).toHaveTextContent("另一面板仍可用");
  });

  it("invalidates stale buttons synchronously and reauthorizes the original target on click", async () => {
    const props = makeProps();
    mockedApi.listPanels.mockResolvedValue({
      panels: [makeSandbox()],
      host_capabilities: hostCapabilities,
    });
    mockedApi.fetchPanelScript.mockResolvedValue({
      scriptSource: "script",
      sha256: "a".repeat(64),
    });
    mockedApi.readTaskSummary.mockResolvedValue(makeSummary("A"));
    const { result, rerender } = renderHook(useWorkbenchPluginBridge, { initialProps: props });
    await waitFor(() => expect(result.current.sandboxActionTargets[0]?.annotation_id).toBe("A"));
    const clickA = result.current.executeAction;
    const action = { kind: "focus_annotation" as const, annotation_id: "A", label: "定位" };
    await act(() => clickA({ ...action, annotation_id: "forged" }));
    expect(mockedApi.readTaskSummary).toHaveBeenCalledTimes(1);
    await act(() => clickA(action));
    expect(props.onFocusAnnotation).toHaveBeenCalledWith("A", null);

    const delayed = deferred<PluginUiTaskSummaryResponse>();
    mockedApi.readTaskSummary
      .mockReturnValueOnce(delayed.promise)
      .mockResolvedValue(makeSummary("B"));
    let navigating: Promise<void>;
    act(() => {
      navigating = clickA(action);
    });
    const requests = mockedApi.readTaskSummary.mock.calls;
    const signal = requests[requests.length - 1][3]?.signal;
    rerender({ ...props, selectedAnnotationIds: ["B"] });
    expect(signal?.aborted).toBe(true);
    expect(result.current.sandboxContextPayload).toBeNull();
    expect(result.current.sandboxActionTargets).toEqual([]);
    await act(async () => {
      delayed.resolve(makeSummary("A"));
      await navigating;
    });
    await waitFor(() => expect(result.current.sandboxActionTargets[0]?.annotation_id).toBe("B"));
    await act(() => clickA(action));
    expect(props.onFocusAnnotation).toHaveBeenCalledTimes(1);
    mockedApi.readTaskSummary.mockResolvedValueOnce(makeSummary("C"));
    await act(() => result.current.executeAction({ ...action, annotation_id: "B" }));
    expect(result.current.sandboxActionTargets[0]?.annotation_id).toBe("C");
    expect(props.onFocusAnnotation).toHaveBeenCalledTimes(1);
    mockedApi.readTaskSummary.mockRejectedValueOnce(new ApiError(403, "已撤销"));
    await act(() => result.current.executeAction({ ...action, annotation_id: "C" }));
    expect(props.onFocusAnnotation).toHaveBeenCalledTimes(1);
    expect(result.current.sandboxScriptSource).toBeNull();
    expect(result.current.sandboxContextPayload).toBeNull();
    expect(result.current.sandboxActionTargets).toEqual([]);
    expect(result.current.error).toBe("已撤销");
  });

  it("revalidates a backend sandbox action and its original input before dispatching the declared RPC", async () => {
    const base = makeSandbox();
    const panel: PluginUiPanelDiscoveryItem = {
      ...base,
      extension_point: "inference",
      sandbox: {
        ...base.sandbox!,
        required_capabilities: ["rpc.read_only", "action.invoke_rpc"],
        data_source: "backend_rpc",
        allowed_actions: ["invoke_rpc"],
      },
      view_protocol: "yoao-ui-view/v1",
      initial_method: "inspect",
      methods: ["inspect", "details"],
    };
    mockedApi.listPanels.mockResolvedValue({
      panels: [panel],
      host_capabilities: hostCapabilities,
    });
    mockedApi.fetchPanelScript.mockResolvedValue({
      scriptSource: "script",
      sha256: "a".repeat(64),
    });
    const details = {
      kind: "invoke_rpc" as const,
      label: "详情",
      method: "details",
      input: { row: 1 },
    };
    let row = 1;
    mockedApi.invokeRpc.mockImplementation(async (_pid, installation, method) => ({
      installation_id: installation,
      installation_revision: 1,
      panel_id: "inspect",
      method,
      context: "annotate:image",
      view: {
        protocol: "yoao-ui-view/v1",
        nodes: [{ type: "action_bar", actions: [{ ...details, input: { row } }] }],
      },
      timing_ms: { total_ms: 1, api_auth_ms: 1, inference_ms: 1 },
    }));
    const { result } = renderHook(useWorkbenchPluginBridge, { initialProps: makeProps() });
    await waitFor(() => expect(result.current.sandboxActionTargets[0]?.method).toBe("details"));
    const forged = { ...details, input: { row: 2 } };
    await act(() => result.current.executeAction(forged));
    expect(mockedApi.invokeRpc).toHaveBeenCalledTimes(1);
    row = 2;
    await act(() => result.current.executeAction(details));
    expect(mockedApi.invokeRpc.mock.calls.map((call) => call[2])).toEqual(["inspect", "inspect"]);
    expect(result.current.sandboxActionTargets[0]?.input).toEqual({ row: 2 });
    await act(() => result.current.executeAction({ ...details, input: { row: 2 } }));
    expect(mockedApi.invokeRpc).toHaveBeenLastCalledWith(
      "project",
      "inst-a",
      "details",
      expect.objectContaining({ input: { row: 2 } }),
      expect.anything(),
    );
    expect(mockedApi.readTaskSummary).not.toHaveBeenCalled();
  });

  it("keeps detached proposals on the shared canvas with a single owner until hide or confirmation", async () => {
    const panel = makePanel({ proposal_methods: ["suggest"] });
    const props = { ...makeProps(), detachedPanelKeys: ["inst-a:inspect"] };
    mockedApi.listPanels.mockResolvedValue({
      panels: [panel, { ...panel, installation_id: "inst-b" }],
    });
    mockedApi.invokeRpc.mockImplementation(async (_pid, inst, method) => ({
      installation_id: inst,
      installation_revision: 1,
      panel_id: "inspect",
      method,
      context: "annotate:image",
      view: {
        protocol: "yoao-ui-view/v1",
        nodes: [
          {
            type: "action_bar",
            actions: [{ kind: "focus_annotation", annotation_id: inst, label: "定位" }],
          },
        ],
      },
      timing_ms: { total_ms: 1, api_auth_ms: 1, inference_ms: 0 },
    }));
    mockedApi.invokeProposal.mockImplementation(async (_pid, installation, method, req) => ({
      provenance: {
        installation_id: installation,
        installation_revision: 1,
        plugin_id: panel.plugin_id,
        plugin_version: panel.plugin_version,
        artifact: "artifact",
        panel_id: req.panel_id,
        method,
        request_id: req.request_id,
        source_revision: req.source_revision,
        context: "annotate:image",
      },
      proposal_token: "token",
      timing_ms: { total_ms: 1, api_auth_ms: 1, inference_ms: 1 },
      proposal: {
        protocol: "yoao-ui-proposal/v1",
        kind: "propose_candidates",
        request_id: req.request_id,
        source_revision: req.source_revision,
        candidates: [
          {
            id: "candidate",
            label: "person",
            geometry: { type: "bbox", x: 0.1, y: 0.2, w: 0.3, h: 0.4 },
          },
        ],
      },
    }));
    const setVisible = renderPanels(props, true);
    const shared = within(screen.getByTestId("plugin-inspector-host-panel"));
    const detached = within(await screen.findByTestId("detached-plugin-panel-inst-a:inspect"));
    const sharedSubmit = await shared.findByTestId("plugin-proposal-trigger-suggest");
    fireEvent.click(detached.getByTestId("plugin-proposal-trigger-suggest"));
    await detached.findByText("person");
    expect(sharedSubmit).toBeDisabled();
    expect(shared.queryByTestId("plugin-proposal-confirm")).toBeNull();
    fireEvent.click(shared.getByRole("button", { name: "定位" }));
    expect(props.onFocusAnnotation).not.toHaveBeenCalled();
    expect(mockedApi.invokeRpc).toHaveBeenCalledTimes(2);
    fireEvent.click(sharedSubmit);
    expect(mockedApi.invokeProposal).toHaveBeenCalledTimes(1);
    const committed = deferred<PluginUiProposalCommitResponse>();
    mockedApi.commitProposal.mockReturnValueOnce(committed.promise);
    fireEvent.click(detached.getByTestId("plugin-proposal-confirm"));
    expect(mockedApi.commitProposal.mock.calls[0][1]).toMatchObject({
      installation_id: "inst-a",
      panel_id: "inspect",
      selected_candidate_ids: ["candidate"],
    });
    setVisible(false);
    expect(sharedSubmit).toBeEnabled();
    fireEvent.click(sharedSubmit);
    await shared.findByText("person");
    await act(async () => committed.resolve({ kind: "propose_candidates", replayed: false }));
    expect(props.onProposalReconcile).toHaveBeenCalledTimes(1);
    expect(props.onProposalCommitted).not.toHaveBeenCalled();
    expect(shared.getByTestId("plugin-proposal-preview")).toBeInTheDocument();
    await act(async () => setVisible(true));
    expect(mockedApi.commitProposal).toHaveBeenCalledTimes(1);
    expect(mockedApi.listPanels).toHaveBeenCalledTimes(1);
    expect(mockedApi.invokeRpc.mock.calls.map((call) => call[1]).sort()).toEqual([
      "inst-a",
      "inst-a",
      "inst-b",
    ]);
  });

  it("does not invoke RPC while closed, fetches on open, and isolates two installations sharing panel_id", async () => {
    const panelA = makePanel({ installation_id: "inst-a", plugin_display_name: "插件 A" });
    const panelB = makePanel({ installation_id: "inst-b", plugin_display_name: "插件 B" });
    mockedApi.listPanels.mockResolvedValue({ panels: [panelA, panelB] });
    mockedApi.invokeRpc.mockImplementation(async (_pid, instId) => ({
      installation_id: instId,
      installation_revision: 1,
      panel_id: "inspect",
      method: "inspect_required_attributes",
      context: "annotate:image",
      view: makeView(instId === "inst-a" ? "来自 A" : "来自 B"),
      timing_ms: { total_ms: 5, api_auth_ms: 1, inference_ms: 2, plugin_ms: 1 },
    }));

    const baseProps: WorkbenchPluginBridgeParams = {
      userId: "user-1",
      projectId: "proj-1",
      taskId: "task-1",
      workspaceContext: "annotate:image",
      selectedAnnotationIds: [],
      panelVisible: false,
      onFocusAnnotation: vi.fn().mockResolvedValue(true),
      onSeekFrame: vi.fn().mockResolvedValue(true),
    };

    const { result, rerender } = renderHook(
      (props: WorkbenchPluginBridgeParams) => useWorkbenchPluginBridge(props),
      { initialProps: baseProps },
    );

    await waitFor(() => expect(result.current.availablePanels).toHaveLength(2));
    expect(mockedApi.invokeRpc).not.toHaveBeenCalled();

    rerender({ ...baseProps, panelVisible: true });
    await waitFor(() => expect(result.current.view?.title).toBe("来自 A"));
    expect(mockedApi.invokeRpc).toHaveBeenCalledTimes(1);

    act(() => {
      result.current.selectPanel("inst-b:inspect");
    });
    await waitFor(() => expect(result.current.view?.title).toBe("来自 B"));
    expect(result.current.activePanel?.installation_id).toBe("inst-b");
  });

  it("drops stale out-of-order responses on rapid frame changes and aborts on project switch / close", async () => {
    const panel = makePanel();
    mockedApi.listPanels.mockImplementation(async (projectId) => ({
      panels: projectId === "proj-with-plugin" ? [panel] : [],
    }));
    const first = deferred<{
      installation_id: string;
      installation_revision: number;
      panel_id: string;
      method: string;
      context: "annotate:video";
      view: PluginUiViewV1;
      timing_ms: { total_ms: number; api_auth_ms: number; inference_ms: number };
    }>();
    const second = deferred<{
      installation_id: string;
      installation_revision: number;
      panel_id: string;
      method: string;
      context: "annotate:video";
      view: PluginUiViewV1;
      timing_ms: { total_ms: number; api_auth_ms: number; inference_ms: number };
    }>();

    let call = 0;
    mockedApi.invokeRpc.mockImplementation(() => {
      call += 1;
      return call === 1 ? first.promise : second.promise;
    });

    const baseProps: WorkbenchPluginBridgeParams = {
      userId: "user-1",
      projectId: "proj-with-plugin",
      taskId: "task-v1",
      workspaceContext: "annotate:video",
      frameIndex: 0,
      selectedAnnotationIds: [],
      panelVisible: true,
      onFocusAnnotation: vi.fn().mockResolvedValue(true),
      onSeekFrame: vi.fn().mockResolvedValue(true),
    };

    const { result, rerender } = renderHook(
      (props: WorkbenchPluginBridgeParams) => useWorkbenchPluginBridge(props),
      { initialProps: baseProps },
    );

    await waitFor(() => expect(mockedApi.invokeRpc).toHaveBeenCalledTimes(1));

    rerender({ ...baseProps, frameIndex: 10 });
    await waitFor(() => expect(mockedApi.invokeRpc).toHaveBeenCalledTimes(2));

    await act(async () => {
      second.resolve({
        installation_id: "inst-a",
        installation_revision: 1,
        panel_id: "inspect",
        method: "inspect_required_attributes",
        context: "annotate:video",
        view: makeView("帧 10 结果"),
        timing_ms: { total_ms: 4, api_auth_ms: 1, inference_ms: 2 },
      });
      await Promise.resolve();
    });
    expect(result.current.view?.title).toBe("帧 10 结果");

    await act(async () => {
      first.resolve({
        installation_id: "inst-a",
        installation_revision: 1,
        panel_id: "inspect",
        method: "inspect_required_attributes",
        context: "annotate:video",
        view: makeView("迟到的帧 0 结果"),
        timing_ms: { total_ms: 4, api_auth_ms: 1, inference_ms: 2 },
      });
      await Promise.resolve();
    });
    expect(result.current.view?.title).toBe("帧 10 结果");

    rerender({ ...baseProps, projectId: "proj-no-plugin" });
    await waitFor(() => expect(result.current.panelsLoaded).toBe(true));
    expect(result.current.hasAvailablePanels).toBe(false);
    expect(result.current.view).toBeNull();
    expect(mockedApi.invokeRpc).toHaveBeenCalledTimes(2);

    rerender({ ...baseProps, projectId: "proj-with-plugin" });
    await waitFor(() => expect(result.current.hasAvailablePanels).toBe(true));
  });

  it("refreshes discovery on 409 revision conflict and clears view immediately on 403 revocation", async () => {
    const panelV1 = makePanel({ installation_revision: 1 });
    const panelV2 = makePanel({ installation_revision: 2 });
    mockedApi.listPanels
      .mockResolvedValueOnce({ panels: [panelV1] })
      .mockResolvedValueOnce({ panels: [panelV2] })
      .mockResolvedValueOnce({ panels: [] });
    mockedApi.invokeRpc
      .mockRejectedValueOnce(
        new ApiError(409, "版本过期", { error_code: "installation_revision_mismatch" }),
      )
      .mockResolvedValueOnce({
        installation_id: "inst-a",
        installation_revision: 2,
        panel_id: "inspect",
        method: "inspect_required_attributes",
        context: "annotate:image",
        view: makeView("修订 2 视图"),
        timing_ms: { total_ms: 4, api_auth_ms: 1, inference_ms: 2 },
      })
      .mockRejectedValueOnce(new ApiError(403, "权限已撤销"));

    const props: WorkbenchPluginBridgeParams = {
      userId: "user-1",
      projectId: "proj-1",
      taskId: "task-1",
      workspaceContext: "annotate:image",
      selectedAnnotationIds: [],
      panelVisible: true,
      onFocusAnnotation: vi.fn().mockResolvedValue(true),
      onSeekFrame: vi.fn().mockResolvedValue(true),
    };

    const { result } = renderHook(() => useWorkbenchPluginBridge(props));

    await waitFor(() => expect(result.current.activePanel?.installation_revision).toBe(2));
    await waitFor(() => expect(result.current.view?.title).toBe("修订 2 视图"));

    act(() => {
      result.current.invokeRpc("inspect_required_attributes", {});
    });
    await waitFor(() => expect(result.current.view).toBeNull());
    await waitFor(() => expect(result.current.hasAvailablePanels).toBe(false));
  });

  it("enforces source_revision invalidation on edit/frame switch-back, If-Match 409 conflict without undo push, and idempotent retry on timeout", async () => {
    const proposalPanel = makePanel({
      installation_revision: 3,
      proposal_methods: ["propose_missing_attributes", "propose_sample_candidates"],
    });
    mockedApi.listPanels.mockResolvedValue({ panels: [proposalPanel] });
    mockedApi.invokeRpc.mockResolvedValue({
      installation_id: "inst-a",
      installation_revision: 3,
      panel_id: "inspect",
      method: "inspect_required_attributes",
      context: "annotate:video",
      view: makeView("质检视图"),
      timing_ms: { total_ms: 4, api_auth_ms: 1, inference_ms: 2 },
    });

    const annV2 = {
      id: "ann-1",
      task_id: "task-1",
      annotation_type: "bbox",
      class_name: "person",
      geometry: { type: "bbox", x: 0.1, y: 0.1, w: 0.2, h: 0.2 },
      attributes: {},
      version: 2,
      is_locked: false,
    } as never;

    const onProposalCommitted = vi.fn();
    const onProposalConflict = vi.fn();
    const baseProps: WorkbenchPluginBridgeParams = {
      userId: "user-1",
      projectId: "proj-1",
      taskId: "task-1",
      workspaceContext: "annotate:video",
      frameIndex: 5,
      selectedAnnotationIds: ["ann-1"],
      annotations: [annV2],
      canEdit: true,
      panelVisible: true,
      onFocusAnnotation: vi.fn().mockResolvedValue(true),
      onSeekFrame: vi.fn().mockResolvedValue(true),
      onProposalCommitted,
      onProposalConflict,
    };

    const { result, rerender } = renderHook(
      (p: WorkbenchPluginBridgeParams) => useWorkbenchPluginBridge(p),
      { initialProps: baseProps },
    );

    await waitFor(() => expect(result.current.canPropose).toBe(true));

    const pendingReq = deferred<Awaited<ReturnType<typeof pluginUiApi.invokeProposal>>>();
    mockedApi.invokeProposal.mockReturnValueOnce(pendingReq.promise);

    let reqPromise: Promise<void>;
    act(() => {
      reqPromise = result.current.requestProposal("propose_missing_attributes", {});
    });
    const sentReq = mockedApi.invokeProposal.mock.calls[0][3];

    rerender({ ...baseProps, frameIndex: 9 });
    rerender({ ...baseProps, frameIndex: 5 });

    await act(async () => {
      pendingReq.resolve({
        provenance: {
          installation_id: "inst-a",
          installation_revision: 3,
          plugin_id: "yoao.sample.attribute-qc",
          plugin_version: "1.1.0",
          artifact: "art",
          panel_id: "inspect",
          method: "propose_missing_attributes",
          request_id: sentReq.request_id,
          source_revision: sentReq.source_revision,
          context: "annotate:video",
        },
        proposal: {
          protocol: "yoao-ui-proposal/v1",
          kind: "patch_selected_attributes",
          request_id: sentReq.request_id,
          source_revision: sentReq.source_revision,
          patch: {
            annotation_id: "ann-1",
            expected_version: 2,
            attributes: { occluded: "none" },
          },
        },
        proposal_token: "v1.tok.sig",
        timing_ms: { total_ms: 4, api_auth_ms: 1, inference_ms: 2 },
      });
      await reqPromise!;
    });

    expect(result.current.pendingProposal).toBeNull();
    expect(result.current.proposalNotice).toBe("画布已变更，请重新生成");

    mockedApi.invokeProposal.mockImplementationOnce(async (_pid, _iid, _m, req) => ({
      provenance: {
        installation_id: "inst-a",
        installation_revision: 3,
        plugin_id: "yoao.sample.attribute-qc",
        plugin_version: "1.1.0",
        artifact: "art",
        panel_id: "inspect",
        method: "propose_missing_attributes",
        request_id: req.request_id,
        source_revision: req.source_revision,
        context: "annotate:video",
      },
      proposal: {
        protocol: "yoao-ui-proposal/v1",
        kind: "patch_selected_attributes",
        request_id: req.request_id,
        source_revision: req.source_revision,
        patch: {
          annotation_id: "ann-1",
          expected_version: 2,
          attributes: { occluded: "none" },
        },
      },
      proposal_token: "v1.tok2.sig",
      timing_ms: { total_ms: 4, api_auth_ms: 1, inference_ms: 2 },
    }));

    await act(async () => {
      await result.current.requestProposal("propose_missing_attributes", {});
    });
    expect(result.current.pendingProposal?.bundle.kind).toBe("patch_selected_attributes");

    mockedApi.commitProposal.mockRejectedValueOnce(
      new ApiError(409, "版本冲突", { reason: "version_mismatch", current_version: 3 }),
    );
    await act(async () => {
      await result.current.confirmProposal();
    });
    expect(mockedApi.commitProposal).toHaveBeenLastCalledWith(
      "task-1",
      expect.anything(),
      expect.objectContaining({ ifMatch: 'W/"2"' }),
    );
    expect(onProposalCommitted).not.toHaveBeenCalled();
    expect(onProposalConflict).toHaveBeenCalledTimes(1);
    expect(result.current.pendingProposal).toBeNull();
    expect(result.current.proposalError).toContain("版本冲突");

    mockedApi.invokeProposal.mockImplementationOnce(async (_pid, _iid, _m, req) => ({
      provenance: {
        installation_id: "inst-a",
        installation_revision: 3,
        plugin_id: "yoao.sample.attribute-qc",
        plugin_version: "1.1.0",
        artifact: "art",
        panel_id: "inspect",
        method: "propose_sample_candidates",
        request_id: req.request_id,
        source_revision: req.source_revision,
        context: "annotate:video",
      },
      proposal: {
        protocol: "yoao-ui-proposal/v1",
        kind: "propose_candidates",
        request_id: req.request_id,
        source_revision: req.source_revision,
        candidates: [
          {
            id: "c1",
            label: "person",
            geometry: { type: "bbox", x: 0.1, y: 0.2, w: 0.3, h: 0.4 },
          },
          {
            id: "c2",
            label: "person",
            geometry: {
              type: "polygon",
              points: [
                [0.1, 0.1],
                [0.4, 0.1],
                [0.4, 0.5],
              ],
            },
          },
        ],
      },
      proposal_token: "v1.tok3.sig",
      timing_ms: { total_ms: 4, api_auth_ms: 1, inference_ms: 2 },
    }));

    await act(async () => {
      await result.current.requestProposal("propose_sample_candidates", {});
    });
    expect(result.current.previewCandidates).toHaveLength(2);
    act(() => {
      result.current.toggleProposalCandidate("c2");
    });
    expect(result.current.previewCandidates).toHaveLength(1);

    mockedApi.commitProposal.mockRejectedValueOnce(new Error("timeout")).mockResolvedValueOnce({
      kind: "propose_candidates",
      replayed: false,
      created_annotations: [{ id: "new-ann-1" } as never],
      acceptance_key: "acc-key-1",
      result_versions: { "new-ann-1": 1 },
    });

    await act(async () => {
      await result.current.confirmProposal();
    });
    expect(onProposalCommitted).not.toHaveBeenCalled();
    expect(result.current.pendingProposal).not.toBeNull();
    const originalCommit = mockedApi.commitProposal.mock.calls[1][1];

    act(() => {
      result.current.toggleProposalCandidate("c2");
      result.current.selectAllProposalCandidates();
      result.current.clearProposalCandidateSelection();
    });
    await act(async () => {
      await result.current.confirmProposal();
    });
    expect(mockedApi.commitProposal.mock.calls[2][1]).toEqual(originalCommit);
    expect(onProposalCommitted).toHaveBeenCalledTimes(1);
    expect(result.current.pendingProposal).toBeNull();
  });

  it.each([
    ["frame round trip", "success", true],
    ["segment", "success", true],
    ["selection", "success", true],
    ["geometry edit", "success", true],
    ["project", "success", true],
    ["task", "version conflict", true],
    ["permission", "success", true],
    ["close", "revoked", false],
    ["installation", "revoked", false],
    ["new preview", "success", true],
    ["account", "success", false],
    ["same-account login", "success", false],
    ["unmount", "success", true],
  ] as const)(
    "retires a pending confirmation on %s (%s)",
    async (transition, outcome, reconcile) => {
      const panel = makePanel({ proposal_methods: ["suggest"] });
      const secondPanel = makePanel({ installation_id: "inst-b", proposal_methods: ["suggest"] });
      mockedApi.listPanels.mockResolvedValue({ panels: [panel, secondPanel] });
      mockedApi.invokeRpc.mockImplementation(async (_project, installation) => ({
        installation_id: installation,
        installation_revision: 1,
        panel_id: "inspect",
        method: panel.initial_method ?? "inspect",
        context: "annotate:video",
        view: makeView("检查结果"),
        timing_ms: { total_ms: 1, api_auth_ms: 1, inference_ms: 1 },
      }));
      mockedApi.invokeProposal.mockImplementation(async (_project, installation, method, req) => ({
        provenance: {
          installation_id: installation,
          installation_revision: 1,
          plugin_id: panel.plugin_id,
          plugin_version: panel.plugin_version,
          artifact: "artifact",
          panel_id: req.panel_id,
          method,
          request_id: req.request_id,
          source_revision: req.source_revision,
          context: "annotate:video",
        },
        proposal_token: "token",
        timing_ms: { total_ms: 1, api_auth_ms: 1, inference_ms: 1 },
        proposal: {
          protocol: "yoao-ui-proposal/v1",
          kind: "propose_candidates",
          request_id: req.request_id,
          source_revision: req.source_revision,
          candidates: [
            {
              id: "candidate",
              label: "person",
              geometry: { type: "bbox", x: 0.1, y: 0.2, w: 0.3, h: 0.4 },
            },
          ],
        },
      }));

      const geometry = { type: "bbox" as const, x: 0.1, y: 0.2, w: 0.3, h: 0.4 };
      const annotation = {
        id: "primary",
        version: 1,
        geometry,
      } as NonNullable<WorkbenchPluginBridgeParams["annotations"]>[number];
      const baseProps: WorkbenchPluginBridgeParams = {
        userId: "user-1",
        projectId: "project-1",
        taskId: "task-1",
        workspaceContext: "annotate:video",
        videoSegmentId: "segment-1",
        frameIndex: 5,
        selectedAnnotationIds: ["primary", "secondary"],
        annotations: [annotation],
        canEdit: true,
        panelVisible: true,
        onFocusAnnotation: vi.fn(),
        onSeekFrame: vi.fn(),
        onProposalCommitted: vi.fn(),
        onProposalConflict: vi.fn(),
        onProposalReconcile: vi.fn(),
      };
      const { result, rerender, unmount } = renderHook(useWorkbenchPluginBridge, {
        initialProps: baseProps,
      });
      await waitFor(() => expect(result.current.view).not.toBeNull());
      await act(() => result.current.requestProposal("suggest"));
      const first = result.current.pendingProposal!;
      const confirmation = deferred<PluginUiProposalCommitResponse>();
      mockedApi.commitProposal.mockReturnValueOnce(confirmation.promise);
      let commit: Promise<void>;
      act(() => {
        commit = result.current.confirmProposal();
        void result.current.confirmProposal();
      });
      expect(mockedApi.commitProposal).toHaveBeenCalledTimes(1);

      switch (transition) {
        case "frame round trip":
          rerender({ ...baseProps, frameIndex: 7 });
          rerender(baseProps);
          break;
        case "segment":
          rerender({ ...baseProps, videoSegmentId: "segment-2" });
          break;
        case "selection":
          rerender({ ...baseProps, selectedAnnotationIds: ["primary", "another"] });
          break;
        case "geometry edit":
          rerender({
            ...baseProps,
            annotations: [{ ...annotation, geometry: { ...geometry, x: 0.2 } }],
          });
          rerender(baseProps);
          break;
        case "project":
          rerender({ ...baseProps, projectId: "project-2" });
          break;
        case "task":
          rerender({ ...baseProps, taskId: "task-2" });
          break;
        case "permission":
          rerender({ ...baseProps, canEdit: false });
          break;
        case "close":
          rerender({ ...baseProps, panelVisible: false });
          break;
        case "installation":
          act(() => result.current.selectPanel("inst-b:inspect"));
          break;
        case "account":
          rerender({ ...baseProps, userId: "user-2" });
          break;
        case "same-account login":
          await act(async () => useAuthStore.setState({ sessionId: "new-login" }));
          break;
        case "unmount":
          unmount();
          break;
        case "new preview":
          break;
      }

      if (transition !== "unmount") {
        if (transition === "close" || transition === "permission") {
          expect(result.current.pendingProposal).toBeNull();
        } else {
          await waitFor(() => expect(result.current.canPropose).toBe(true));
          await act(() => result.current.requestProposal("suggest"));
          expect(result.current.pendingProposal?.captured.sourceRevision).not.toBe(
            first.captured.sourceRevision,
          );
        }
      }

      const rpcCount = mockedApi.invokeRpc.mock.calls.length;
      const discoveryCount = mockedApi.listPanels.mock.calls.length;
      const currentProposal = result.current.pendingProposal;
      const nextConfirmation = deferred<PluginUiProposalCommitResponse>();
      if (transition === "new preview") {
        mockedApi.commitProposal.mockReturnValueOnce(nextConfirmation.promise);
        act(() => {
          void result.current.confirmProposal();
        });
      }
      await act(async () => {
        if (outcome === "success") {
          confirmation.resolve({ kind: "propose_candidates", replayed: false });
        } else if (outcome === "version conflict") {
          confirmation.reject(new ApiError(409, "冲突", { reason: "version_mismatch" }));
        } else {
          confirmation.reject(new ApiError(403, "已撤权", { reason: "installation_unavailable" }));
        }
        await commit!;
      });
      expect(result.current.pendingProposal).toBe(currentProposal);
      expect(result.current.proposalError).toBeNull();
      expect(result.current.proposalNotice).toBeNull();
      expect(mockedApi.invokeRpc).toHaveBeenCalledTimes(rpcCount);
      expect(mockedApi.listPanels).toHaveBeenCalledTimes(discoveryCount);
      expect(baseProps.onProposalCommitted).not.toHaveBeenCalled();
      expect(baseProps.onProposalConflict).not.toHaveBeenCalled();
      expect(baseProps.onProposalReconcile).toHaveBeenCalledTimes(reconcile ? 1 : 0);
      if (transition === "new preview") {
        expect(result.current.proposalCommitting).toBe(true);
        await act(async () => {
          nextConfirmation.resolve({ kind: "propose_candidates", replayed: false });
        });
        expect(baseProps.onProposalCommitted).toHaveBeenCalledTimes(1);
      }
    },
  );
});

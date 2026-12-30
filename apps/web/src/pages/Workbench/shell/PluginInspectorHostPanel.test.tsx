import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { PluginUiPanelDiscoveryOut, PluginUiViewV1 } from "../../../api/pluginUi";
import { WorkbenchPanelVisibleContext } from "../layout/workbenchPanelRegistry";
import type { WorkbenchPluginBridgeState } from "../state/useWorkbenchPluginBridge";
import { PluginInspectorHostPanel } from "./PluginInspectorHostPanel";

function makePanel(
  installationId: string,
  panelId: string,
  displayName: string,
  overrides: Partial<PluginUiPanelDiscoveryOut> = {},
): PluginUiPanelDiscoveryOut {
  return {
    installation_id: installationId,
    installation_revision: 1,
    plugin_id: `plugin-${installationId}`,
    plugin_version: "1.0.0",
    plugin_display_name: displayName,
    panel_id: panelId,
    title: "属性质检",
    slot: "workbench.inspector",
    renderer: "declarative",
    view_protocol: "yoao-ui-view/v1",
    contexts: ["annotate:image", "annotate:video"],
    methods: ["inspect_required_attributes"],
    rpc_methods: [],
    initial_method: "inspect_required_attributes",
    ...overrides,
  };
}

const SAMPLE_VIEW: PluginUiViewV1 = {
  protocol: "yoao-ui-view/v1",
  title: "质检概览",
  nodes: [
    {
      type: "alert",
      tone: "info",
      title: "检查完成",
      message: "共 1 条记录",
    },
  ],
};

function makeBridge(
  overrides: Partial<WorkbenchPluginBridgeState> = {},
): WorkbenchPluginBridgeState {
  const panelA = makePanel("inst-a", "qc-panel", "质检实例 A");
  return {
    panelsLoading: false,
    panelsLoaded: true,
    discoveryError: null,
    availablePanels: [panelA],
    hasAvailablePanels: true,
    selectedPanelKey: "inst-a:qc-panel",
    activePanel: panelA,
    activePanelSupported: true,
    canPropose: false,
    sessionKey: "u1|p1|t1|annotate:image|inst-a|1|qc-panel",
    view: SAMPLE_VIEW,
    loading: false,
    error: null,
    actionNotice: null,
    revisionStale: false,
    proposalLoading: false,
    proposalCommitting: false,
    proposalError: null,
    proposalNotice: null,
    pendingProposal: null,
    previewCandidates: [],
    selectPanel: vi.fn(),
    refreshDiscovery: vi.fn().mockResolvedValue(undefined),
    retryCurrentPanel: vi.fn(),
    invokeRpc: vi.fn(),
    executeAction: vi.fn().mockResolvedValue(undefined),
    requestProposal: vi.fn().mockResolvedValue(undefined),
    toggleProposalCandidate: vi.fn(),
    selectAllProposalCandidates: vi.fn(),
    clearProposalCandidateSelection: vi.fn(),
    confirmProposal: vi.fn().mockResolvedValue(undefined),
    discardProposal: vi.fn(),
    ...overrides,
  };
}

describe("PluginInspectorHostPanel", () => {
  it("switches between two installations sharing the same panel_id with accessible label and hint", () => {
    const panelA = makePanel("inst-a", "qc-panel", "质检实例 A");
    const panelB = makePanel("inst-b", "qc-panel", "质检实例 B");
    const selectPanel = vi.fn();
    const bridge = makeBridge({
      availablePanels: [panelA, panelB],
      selectedPanelKey: "inst-a:qc-panel",
      activePanel: panelA,
      selectPanel,
    });

    render(
      <WorkbenchPanelVisibleContext.Provider value={true}>
        <PluginInspectorHostPanel bridge={bridge} />
      </WorkbenchPanelVisibleContext.Provider>,
    );

    const selector = screen.getByLabelText("当前面板") as HTMLSelectElement;
    expect(selector.value).toBe("inst-a:qc-panel");
    expect(selector.getAttribute("aria-describedby")).toBeTruthy();
    expect(selector.options).toHaveLength(2);

    fireEvent.change(selector, { target: { value: "inst-b:qc-panel" } });
    expect(selectPanel).toHaveBeenCalledWith("inst-b:qc-panel");
  });

  it("disables only an unsupported renderer/protocol panel while allowing switching away", () => {
    const unsupported = makePanel("inst-x", "future-panel", "未来插件", {
      renderer: "webview" as unknown as "declarative",
      view_protocol: "yoao-ui-view/v2" as unknown as "yoao-ui-view/v1",
    });
    const supported = makePanel("inst-a", "qc-panel", "质检实例 A");
    const bridge = makeBridge({
      availablePanels: [unsupported, supported],
      selectedPanelKey: "inst-x:future-panel",
      activePanel: unsupported,
      activePanelSupported: false,
      view: null,
    });

    render(
      <WorkbenchPanelVisibleContext.Provider value={true}>
        <PluginInspectorHostPanel bridge={bridge} />
      </WorkbenchPanelVisibleContext.Provider>,
    );

    expect(screen.getByTestId("plugin-panel-unsupported")).toHaveTextContent(
      "当前客户端不支持此插件面板",
    );
    expect(screen.getByTestId("plugin-panel-selector")).toBeInTheDocument();
  });

  it("refreshes discovery on stale revision instead of retrying stale RPC or resubmitting forms", () => {
    const refreshDiscovery = vi.fn().mockResolvedValue(undefined);
    const retryCurrentPanel = vi.fn();
    const bridge = makeBridge({
      revisionStale: true,
      error: "插件安装已更新，请刷新当前面板。",
      refreshDiscovery,
      retryCurrentPanel,
    });

    render(
      <WorkbenchPanelVisibleContext.Provider value={true}>
        <PluginInspectorHostPanel bridge={bridge} />
      </WorkbenchPanelVisibleContext.Provider>,
    );

    fireEvent.click(screen.getByTestId("plugin-panel-retry"));
    expect(refreshDiscovery).toHaveBeenCalledTimes(1);
    expect(retryCurrentPanel).not.toHaveBeenCalled();
  });

  it("propagates visibility changes on toggle and resets to false on unmount", () => {
    const onVisibilityChange = vi.fn();
    const bridge = makeBridge();
    const { rerender, unmount } = render(
      <WorkbenchPanelVisibleContext.Provider value={true}>
        <PluginInspectorHostPanel bridge={bridge} onVisibilityChange={onVisibilityChange} />
      </WorkbenchPanelVisibleContext.Provider>,
    );

    expect(onVisibilityChange).toHaveBeenLastCalledWith(true);

    rerender(
      <WorkbenchPanelVisibleContext.Provider value={false}>
        <PluginInspectorHostPanel bridge={bridge} onVisibilityChange={onVisibilityChange} />
      </WorkbenchPanelVisibleContext.Provider>,
    );
    expect(onVisibilityChange).toHaveBeenLastCalledWith(false);

    rerender(
      <WorkbenchPanelVisibleContext.Provider value={true}>
        <PluginInspectorHostPanel bridge={bridge} onVisibilityChange={onVisibilityChange} />
      </WorkbenchPanelVisibleContext.Provider>,
    );
    expect(onVisibilityChange).toHaveBeenLastCalledWith(true);

    unmount();
    expect(onVisibilityChange).toHaveBeenLastCalledWith(false);
  });

  it("submits typed proposal fields and resets invalid drafts to defaults on a new session", () => {
    const requestProposal = vi.fn();
    const panel = makePanel("install", "inspect", "Inspector", {
      proposal_methods: ["candidates"],
      rpc_methods: [
        {
          name: "candidates",
          description: "生成候选",
          read_only: false,
          output_kind: "proposal_bundle",
          timeout_ms: 5000,
          view_protocol: "yoao-ui-view/v1",
          input_schema: {
            type: "object",
            properties: {
              count: {
                title: "候选数量",
                type: "integer",
                minimum: 1,
                maximum: 500,
                default: 2,
              },
              labels: {
                title: "候选类别",
                type: "array",
                items: { type: "string" },
                default: ["person"],
              },
            },
          },
        },
      ],
    });
    const view = (sessionKey: string) => (
      <PluginInspectorHostPanel
        bridge={makeBridge({
          sessionKey,
          availablePanels: [panel],
          activePanel: panel,
          canPropose: true,
          requestProposal,
        })}
      />
    );
    const { rerender } = render(view("image"));
    const labels = screen.getByRole("textbox", { name: "候选类别" });
    const submit = screen.getByRole("button", { name: "生成候选" });
    fireEvent.change(screen.getByRole("slider"), { target: { value: "500" } });
    fireEvent.change(labels, { target: { value: '["car"]' } });
    fireEvent.click(submit);
    expect(requestProposal).toHaveBeenCalledWith("candidates", { count: 500, labels: ["car"] });

    fireEvent.change(labels, { target: { value: '{"id":"car"}' } });
    fireEvent.click(submit);
    expect(requestProposal).toHaveBeenCalledTimes(1);

    rerender(view("video"));
    expect(screen.getByRole("slider")).toHaveValue("2");
    fireEvent.click(screen.getByRole("button", { name: "生成候选" }));
    expect(requestProposal).toHaveBeenLastCalledWith("candidates", {
      count: 2,
      labels: ["person"],
    });
  });

  it("renders host-owned proposal controls only when canPropose=true and confirms attribute diff or candidates", () => {
    const requestProposal = vi.fn().mockResolvedValue(undefined);
    const confirmProposal = vi.fn().mockResolvedValue(undefined);
    const toggleProposalCandidate = vi.fn();
    const panel = makePanel("inst-a", "qc-panel", "质检实例 A", {
      proposal_methods: ["propose_missing_attributes"],
      rpc_methods: [
        {
          name: "propose_missing_attributes",
          description: "建议补齐必填属性",
          read_only: false,
          output_kind: "proposal_bundle",
          view_protocol: "yoao-ui-view/v1",
          timeout_ms: 5000,
          input_schema: {},
        },
      ],
    });
    const readOnlyBridge = makeBridge({
      availablePanels: [panel],
      activePanel: panel,
      canPropose: false,
    });
    const { rerender } = render(
      <WorkbenchPanelVisibleContext.Provider value={true}>
        <PluginInspectorHostPanel bridge={readOnlyBridge} />
      </WorkbenchPanelVisibleContext.Provider>,
    );
    expect(screen.queryByTestId("plugin-proposal-controls")).toBeNull();

    const editableBridge = makeBridge({
      availablePanels: [panel],
      activePanel: panel,
      canPropose: true,
      requestProposal,
      confirmProposal,
      toggleProposalCandidate,
      pendingProposal: {
        bundle: {
          protocol: "yoao-ui-proposal/v1",
          kind: "patch_selected_attributes",
          request_id: "req-1",
          source_revision: "rev-1",
          title: "必填属性补齐建议",
          patch: {
            annotation_id: "ann-1",
            expected_version: 2,
            attributes: { occluded: "none" },
            reason: "补齐缺项",
          },
        },
        proposalToken: "v1.tok.sig",
        captured: {
          requestId: "req-1",
          sourceRevision: "rev-1",
          userId: "u1",
          projectId: "p1",
          taskId: "t1",
          workspaceContext: "annotate:image",
          videoSegmentId: null,
          frameIndex: null,
          installationId: "inst-a",
          installationRevision: 1,
          panelId: "qc-panel",
          method: "propose_missing_attributes",
          selectedAnnotationId: "ann-1",
          selectedAnnotationVersion: 2,
          selectedAnnotationLabel: "person",
          selectedAnnotationBeforeAttributes: {},
          editGeneration: 0,
          navigationEpoch: 0,
        },
        selectedCandidateIds: [],
        commitIdempotencyKey: "idem-1",
      },
    });
    rerender(
      <WorkbenchPanelVisibleContext.Provider value={true}>
        <PluginInspectorHostPanel bridge={editableBridge} />
      </WorkbenchPanelVisibleContext.Provider>,
    );

    fireEvent.click(screen.getByTestId("plugin-proposal-trigger-propose_missing_attributes"));
    expect(requestProposal).toHaveBeenCalledWith("propose_missing_attributes", {});
    expect(screen.getByTestId("plugin-proposal-preview")).toHaveTextContent("occluded");
    expect(screen.getByTestId("plugin-proposal-preview")).toHaveTextContent("none");
    fireEvent.click(screen.getByTestId("plugin-proposal-confirm"));
    expect(confirmProposal).toHaveBeenCalledTimes(1);
  });
});

import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "../../../api/client";
import {
  PLUGIN_UI_IMAGE_ANALYSIS_PROTOCOL,
  PLUGIN_UI_SANDBOX_SUPPORTED_CAPABILITIES,
  pluginUiApi,
  type PluginUiImageAnalysisBinding,
  type PluginUiImageAnalysisResponse,
  type PluginUiPanelDiscoveryItem,
} from "../../../api/pluginUi";
import { useAuthStore } from "../../../stores/authStore";
import {
  usePluginPanelSession,
  useWorkbenchPluginBridge,
  type WorkbenchPluginBridgeParams,
} from "./useWorkbenchPluginBridge";

vi.mock("../../../api/pluginUi", async () => {
  const actual =
    await vi.importActual<typeof import("../../../api/pluginUi")>("../../../api/pluginUi");
  return {
    ...actual,
    pluginUiApi: {
      listPanels: vi.fn(),
      readTaskSummary: vi.fn(),
      fetchPanelScript: vi.fn(),
      invokeRpc: vi.fn(),
      analyzeImage: vi.fn(),
      invokeProposal: vi.fn(),
      commitProposal: vi.fn(),
    },
  };
});

const mockedApi = vi.mocked(pluginUiApi);
const SHA = "a".repeat(64);
const IMAGE_SHA = "b".repeat(64);
const request = { model_id: "classifier-r50", target: {} };
const hostCapabilities = {
  sandbox_web_enabled: true,
  sandbox_desktop_enabled: true,
  bridge_version: "1.1",
  capabilities: [...PLUGIN_UI_SANDBOX_SUPPORTED_CAPABILITIES],
};

function deferred<T>() {
  let resolve!: (val: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeAnalysisPanel(
  overrides: Partial<PluginUiPanelDiscoveryItem> = {},
): PluginUiPanelDiscoveryItem {
  return {
    extension_point: "inference",
    installation_id: "inst-hm",
    installation_revision: 2,
    plugin_id: "org.example.heatmap",
    plugin_display_name: "Attribution Lens",
    plugin_version: "0.1.0",
    panel_id: "heatmap-panel",
    title: "Attribution Lens",
    slot: "workbench.inspector",
    renderer: "webview",
    view_protocol: null,
    contexts: ["annotate:image", "review:image"],
    methods: [],
    proposal_methods: [],
    initial_method: null,
    rpc_methods: [],
    sandbox: {
      entry: "panel.worker.js",
      media_type: "application/javascript",
      sha256: SHA,
      size_bytes: 512,
      targets: ["web", "desktop"],
      bridge_version: "1.1",
      required_capabilities: ["image.analyze_read_only", "overlay.heatmap_2d"],
      data_source: "backend_rpc",
      allowed_actions: ["analyze_image"],
    },
    image_analysis: {
      protocol: PLUGIN_UI_IMAGE_ANALYSIS_PROTOCOL,
      method: "analyze_heatmap",
      output_types: ["heatmap_2d"],
      models: [
        {
          model_id: "classifier-r50",
          display_name: "Classifier R50",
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
          supported_colormaps: ["inferno", "viridis", "turbo"],
          default_colormap: "inferno",
          default_opacity: 0.55,
        },
      ],
    },
    ...overrides,
  };
}

function makeHeatmapResponse(
  sessionId: string,
  binding: Partial<PluginUiImageAnalysisBinding> = {},
): PluginUiImageAnalysisResponse {
  return {
    result_ref: "hm_ref_1",
    context: "review:image",
    binding: {
      session_id: sessionId,
      project_id: "proj-1",
      task_id: "task-1",
      image_version: `${IMAGE_SHA}:r1`,
      installation_id: "inst-hm",
      installation_revision: 2,
      panel_id: "heatmap-panel",
      method: "analyze_heatmap",
      model_id: "classifier-r50",
      target: { target_class: "cat" },
      ...binding,
    },
    heatmap: {
      width: 2,
      height: 2,
      encoding: "float_list",
      values: [0, 0.25, 0.75, 1],
      value_range: [0, 1],
      transform: {
        source_width: 400,
        source_height: 200,
        input_width: 224,
        input_height: 224,
        scale_x: 0.56,
        scale_y: 0.56,
        pad: { left: 0, top: 56, right: 0, bottom: 56 },
      },
    },
    stats: { min: 0, max: 1, mean: 0.5, nonzero_fraction: 0.75 },
    summary: "Cat attribution",
    timing_ms: { total_ms: 15, api_auth_ms: 2, inference_ms: 12, plugin_ms: 10 },
  };
}

async function openAnalysisPanel() {
  const props: WorkbenchPluginBridgeParams = {
    userId: "reviewer-1",
    projectId: "proj-1",
    taskId: "task-1",
    displayedImageSha256: IMAGE_SHA,
    workspaceContext: "review:image",
    selectedAnnotationIds: [],
    panelVisible: true,
    onFocusAnnotation: vi.fn(),
    onSeekFrame: vi.fn(),
  };
  const hook = renderHook(useWorkbenchPluginBridge, { initialProps: props });
  await waitFor(() => expect(hook.result.current.imageAnalysisState?.status).toBe("idle"));
  return { ...hook, props };
}

describe("useWorkbenchPluginBridge read-only image analysis & heatmap lifecycle (A7)", () => {
  const originalSession = useAuthStore.getState().sessionId;

  beforeEach(() => {
    vi.clearAllMocks();
    useAuthStore.setState({ sessionId: "auth-a7" });
    mockedApi.listPanels.mockResolvedValue({
      panels: [makeAnalysisPanel()],
      host_capabilities: hostCapabilities,
    });
    mockedApi.analyzeImage.mockImplementation(async (_project, _installation, _method, payload) =>
      makeHeatmapResponse(payload.session_id),
    );
    mockedApi.fetchPanelScript.mockResolvedValue({
      scriptSource: "// worker",
      sha256: SHA,
    });
  });

  afterEach(() => {
    cleanup();
    useAuthStore.setState({ sessionId: originalSession });
  });

  it("never auto-analyzes on panel open, works in review mode, adjusts display without re-inference, and clears on hide/task switch/late response", async () => {
    const { result, rerender, props } = await openAnalysisPanel();

    expect(mockedApi.analyzeImage).not.toHaveBeenCalled();
    expect(result.current.activeHeatmaps).toHaveLength(0);

    await act(() => result.current.runImageAnalysis(request));
    expect(mockedApi.analyzeImage.mock.calls[0][3]).toMatchObject({
      session_id: result.current.sessionKey,
      expected_image_version: IMAGE_SHA,
      target: { target_class: "cat" },
    });
    expect(mockedApi.analyzeImage).toHaveBeenCalledTimes(1);
    expect(result.current.activeHeatmaps).toHaveLength(1);
    expect(result.current.activeHeatmaps[0].display).toEqual({
      visible: true,
      colormap: "inferno",
      opacity: 0.55,
    });

    act(() => {
      result.current.updateHeatmapDisplay({
        result_ref: "hm_ref_1",
        visible: true,
        colormap: "viridis",
        opacity: 0.8,
      });
    });
    expect(mockedApi.analyzeImage).toHaveBeenCalledTimes(1);
    expect(result.current.activeHeatmaps[0].display).toEqual({
      visible: true,
      colormap: "viridis",
      opacity: 0.8,
    });

    act(() => {
      result.current.updateHeatmapDisplay({
        result_ref: "hm_other_panel",
        visible: false,
        colormap: "turbo",
        opacity: 0.1,
      });
    });
    expect(result.current.activeHeatmaps).toHaveLength(1);
    expect(result.current.activeHeatmaps[0].display.colormap).toBe("viridis");

    act(() => {
      result.current.updateHeatmapDisplay({
        result_ref: "hm_ref_1",
        visible: false,
        colormap: "viridis",
        opacity: 0.8,
      });
    });
    expect(result.current.activeHeatmaps).toHaveLength(0);

    const late = deferred<PluginUiImageAnalysisResponse>();
    mockedApi.analyzeImage.mockReturnValueOnce(late.promise);
    let inflight!: Promise<void>;
    act(() => {
      inflight = result.current.runImageAnalysis({
        model_id: "classifier-r50",
        target: { target_class: "dog" },
      });
    });

    const originalSession = result.current.sessionKey;
    rerender({ ...props, taskId: "task-2" });
    expect(result.current.activeHeatmaps).toHaveLength(0);

    await act(async () => {
      late.resolve(makeHeatmapResponse(originalSession, { target: { target_class: "dog" } }));
      await inflight;
    });
    expect(result.current.activeHeatmaps).toHaveLength(0);
  });

  it("rejects mismatched response contexts, identities, revisions and resolved targets", async () => {
    const { result } = await openAnalysisPanel();
    const mismatches: Partial<PluginUiImageAnalysisBinding>[] = [
      { project_id: "other" },
      { task_id: "other" },
      { session_id: "retired" },
      { installation_id: "other" },
      { installation_revision: 3 },
      { panel_id: "other" },
      { method: "other" },
      { model_id: "other" },
      { target: {} },
      { target: { target_class: "dog" } },
      { target: { target_class: "cat", extra: "dog" } },
      { image_version: `${SHA}:r1` },
      { image_version: IMAGE_SHA },
      { image_version: `${IMAGE_SHA}:r1:other` },
    ];
    const session = result.current.sessionKey;
    for (const response of [
      ...mismatches.map((binding) => makeHeatmapResponse(session, binding)),
      { ...makeHeatmapResponse(session), context: "annotate:image" as const },
    ]) {
      mockedApi.analyzeImage.mockResolvedValueOnce(response);
      await act(() => result.current.runImageAnalysis(request));
      expect(result.current.imageAnalysisState).toMatchObject({
        status: "error",
        activeResult: null,
        display: null,
      });
      expect(result.current.activeHeatmaps).toHaveLength(0);
    }
  });

  it("retires a replaced image and a temporary scene preview, including late responses", async () => {
    const { result, rerender, props } = await openAnalysisPanel();
    await act(() => result.current.runImageAnalysis(request));
    expect(result.current.activeHeatmaps).toHaveLength(1);

    rerender({ ...props, displayedImageSha256: SHA });
    expect(result.current.activeHeatmaps).toHaveLength(0);
    expect(result.current.imageAnalysisState?.activeResult).toBeNull();
    rerender(props);
    expect(result.current.activeHeatmaps).toHaveLength(0);

    const staleRun = result.current.runImageAnalysis;
    const late = deferred<PluginUiImageAnalysisResponse>();
    mockedApi.analyzeImage.mockReturnValueOnce(late.promise);
    let pending!: Promise<void>;
    act(() => {
      pending = staleRun(request);
    });
    const session = result.current.sessionKey;
    rerender({ ...props, displayedImageSha256: null });
    expect(result.current.imageAnalysisState).toBeNull();
    expect(mockedApi.analyzeImage.mock.calls[1][4]?.signal?.aborted).toBe(true);
    await act(() => result.current.runImageAnalysis(request));
    rerender(props);
    await act(() => staleRun(request));
    expect(mockedApi.analyzeImage).toHaveBeenCalledTimes(2);
    await act(async () => {
      late.resolve(makeHeatmapResponse(session));
      await pending;
    });
    expect(result.current.activeHeatmaps).toHaveLength(0);
    expect(result.current.imageAnalysisState).toMatchObject({ status: "idle", activeResult: null });
    await act(() => result.current.runImageAnalysis(request));
    expect(result.current.activeHeatmaps).toHaveLength(1);
  });

  it("explains how to retry offline analysis and clears the error after recovery", async () => {
    const { result } = await openAnalysisPanel();
    const online = vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    try {
      mockedApi.analyzeImage.mockRejectedValueOnce(new TypeError("Failed to fetch"));
      await act(() => result.current.runImageAnalysis(request));
      expect(result.current.imageAnalysisState?.error).toMatch(/网络.*恢复连接.*分析当前图片/);
    } finally {
      online.mockRestore();
    }
    await act(() => result.current.runImageAnalysis(request));
    expect(result.current.imageAnalysisState).toMatchObject({ status: "ready", error: null });
  });

  it("clears results, stats and in-flight work on null, including a failed rerun", async () => {
    const { result } = await openAnalysisPanel();
    await act(() => result.current.runImageAnalysis(request));
    expect(result.current.imageAnalysisState?.activeResult?.stats.mean).toBe(0.5);
    mockedApi.analyzeImage.mockRejectedValueOnce(new ApiError(504, "超时"));
    await act(() => result.current.runImageAnalysis(request));
    expect(result.current.activeHeatmaps).toHaveLength(0);
    expect(result.current.imageAnalysisState).toMatchObject({
      status: "error",
      activeResult: null,
    });

    const late = deferred<PluginUiImageAnalysisResponse>();
    mockedApi.analyzeImage.mockReturnValueOnce(late.promise);
    let pending!: Promise<void>;
    act(() => {
      pending = result.current.runImageAnalysis(request);
    });
    expect(result.current.imageAnalysisState?.status).toBe("running");
    act(() => result.current.updateHeatmapDisplay(null));
    expect(mockedApi.analyzeImage.mock.calls[2][4]?.signal?.aborted).toBe(true);
    await act(async () => {
      late.resolve(makeHeatmapResponse(result.current.sessionKey));
      await pending;
    });
    expect(result.current.activeHeatmaps).toHaveLength(0);
    expect(result.current.imageAnalysisState).toEqual({
      status: "idle",
      activeResult: null,
      error: null,
      display: null,
    });
  });

  it("drops a revoked model even when discovery returns the same installation revision", async () => {
    const { result } = await openAnalysisPanel();
    await act(() => result.current.runImageAnalysis(request));
    const panel = makeAnalysisPanel();
    const model = panel.image_analysis!.models[0];
    panel.image_analysis!.models = [{ ...model, model_id: "new-model" }];
    mockedApi.listPanels.mockResolvedValueOnce({
      panels: [panel],
      host_capabilities: hostCapabilities,
    });
    await act(() => result.current.refreshDiscovery());
    expect(result.current.activeHeatmaps).toHaveLength(0);
    await waitFor(() => expect(result.current.imageAnalysisState?.status).toBe("idle"));
    expect(result.current.imageAnalysisState?.activeResult).toBeNull();
    await act(() => result.current.runImageAnalysis(request));
    expect(mockedApi.analyzeImage).toHaveBeenCalledTimes(1);
  });

  it("omits analysis-only video panels and preserves ordinary methods on mixed panels", async () => {
    const pure = makeAnalysisPanel({ contexts: ["review:image", "review:video"] });
    const mixed = {
      ...pure,
      panel_id: "mixed",
      methods: ["inspect"],
      initial_method: "inspect",
      view_protocol: "yoao-ui-view/v1",
    };
    mockedApi.listPanels.mockResolvedValueOnce({
      panels: [pure, mixed],
      host_capabilities: hostCapabilities,
    });
    const { result } = renderHook(() =>
      useWorkbenchPluginBridge({
        userId: "reviewer",
        projectId: "project",
        taskId: "video",
        workspaceContext: "review:video",
        selectedAnnotationIds: [],
        panelVisible: false,
        onFocusAnnotation: vi.fn(),
        onSeekFrame: vi.fn(),
      }),
    );
    await waitFor(() => expect(result.current.panelsLoaded).toBe(true));
    expect(result.current.availablePanels).toEqual([{ ...mixed, image_analysis: null }]);
    expect(result.current.activePanelSupported).toBe(true);
  });

  it("isolates heatmap ownership across sibling panels and clears on panel hide or revocation", async () => {
    const panelA = makeAnalysisPanel({ installation_id: "inst-a", panel_id: "panel-a" });
    const panelB = makeAnalysisPanel({ installation_id: "inst-b", panel_id: "panel-b" });
    mockedApi.listPanels.mockResolvedValue({
      panels: [panelA, panelB],
      host_capabilities: hostCapabilities,
    });
    mockedApi.analyzeImage.mockImplementationOnce(async (_p, _i, _m, payload) => ({
      ...makeHeatmapResponse(payload.session_id, {
        installation_id: "inst-a",
        panel_id: "panel-a",
      }),
      context: "annotate:image",
      result_ref: "hm_from_a",
    }));

    const baseProps: WorkbenchPluginBridgeParams = {
      userId: "user-1",
      projectId: "proj-1",
      taskId: "task-1",
      displayedImageSha256: IMAGE_SHA,
      workspaceContext: "annotate:image",
      selectedAnnotationIds: [],
      panelVisible: true,
      detachedPanelKeys: ["inst-b:panel-b"],
      onFocusAnnotation: vi.fn().mockResolvedValue(true),
      onSeekFrame: vi.fn().mockResolvedValue(true),
    };

    const { result, rerender } = renderHook(
      ({ props, bVisible }: { props: WorkbenchPluginBridgeParams; bVisible: boolean }) => {
        const bridge = useWorkbenchPluginBridge(props);
        const panelBObj = bridge.availablePanels.find((p) => p.panel_id === "panel-b") ?? null;
        const sessionB = usePluginPanelSession(bridge.sharedContext, panelBObj, bVisible);
        return { bridge, sessionB };
      },
      { initialProps: { props: baseProps, bVisible: true } },
    );

    await waitFor(() => expect(result.current.bridge.imageAnalysisState?.status).toBe("idle"));
    await waitFor(() => expect(result.current.sessionB.imageAnalysisState?.status).toBe("idle"));

    await act(async () => {
      await result.current.bridge.runImageAnalysis({
        model_id: "classifier-r50",
        target: { target_class: "cat" },
      });
    });
    expect(result.current.bridge.activeHeatmaps).toHaveLength(1);

    act(() => {
      result.current.sessionB.updateHeatmapDisplay({
        result_ref: "hm_from_a",
        visible: false,
        colormap: "turbo",
        opacity: 0.1,
      });
      result.current.sessionB.clearHeatmap();
    });
    expect(result.current.bridge.activeHeatmaps).toHaveLength(1);
    expect(result.current.bridge.activeHeatmaps[0].resultRef).toBe("hm_from_a");

    rerender({ props: { ...baseProps, panelVisible: false }, bVisible: true });
    expect(result.current.bridge.activeHeatmaps).toHaveLength(0);

    rerender({ props: { ...baseProps, panelVisible: true }, bVisible: true });
    await waitFor(() => expect(result.current.bridge.imageAnalysisState?.status).toBe("idle"));
    mockedApi.analyzeImage.mockRejectedValueOnce(new ApiError(403, "权限已撤销"));
    mockedApi.listPanels.mockResolvedValueOnce({ panels: [] });
    await act(async () => {
      await result.current.bridge.runImageAnalysis({
        model_id: "classifier-r50",
        target: { target_class: "cat" },
      });
    });
    expect(result.current.bridge.activeHeatmaps).toHaveLength(0);
    await waitFor(() => expect(result.current.bridge.availablePanels).toHaveLength(0));
  });
});

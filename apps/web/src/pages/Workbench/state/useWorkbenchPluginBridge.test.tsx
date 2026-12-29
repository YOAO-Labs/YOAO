import { act, renderHook, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "../../../api/client";
import {
  pluginUiApi,
  type PluginUiPanelDiscoveryOut,
  type PluginUiViewV1,
} from "../../../api/pluginUi";
import {
  useWorkbenchPluginBridge,
  type WorkbenchPluginBridgeParams,
} from "./useWorkbenchPluginBridge";

vi.mock("../../../api/pluginUi", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../api/pluginUi")>();
  return {
    ...actual,
    pluginUiApi: {
      listPanels: vi.fn(),
      invokeRpc: vi.fn(),
    },
  };
});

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

describe("useWorkbenchPluginBridge", () => {
  beforeEach(() => {
    vi.clearAllMocks();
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
    await waitFor(() => expect(result.current.hasAvailablePanels).toBe(false));
    expect(result.current.view).toBeNull();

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
});

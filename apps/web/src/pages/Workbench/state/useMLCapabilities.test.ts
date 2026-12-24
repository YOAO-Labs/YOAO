import { createElement, type ReactNode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mlBackendsApi, type InferenceUiModeV1, type MLBackendCapability } from "@/api/ml-backends";
import { WORKBENCH_TOOL_ICON_IDS, isWorkbenchToolIconId } from "@/components/ui/WorkbenchToolIcon";
import { useMLCapabilities } from "./useMLCapabilities";

let client: QueryClient;

function wrapper({ children }: { children: ReactNode }) {
  return createElement(QueryClientProvider, { client }, children);
}

beforeEach(() => {
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
});

afterEach(() => {
  cleanup();
  client.clear();
  vi.restoreAllMocks();
});

describe("useMLCapabilities paramsSchema resolution", () => {
  it("reads model-level params directly without merging top-level params in multi-model capabilities", async () => {
    const capability: MLBackendCapability = {
      name: "SAM Suite",
      supported_prompts: ["point", "interactive_box"],
      params: {
        type: "object",
        properties: {
          top_level_only: { type: "number", default: 0.3 },
          simplify_tolerance: { type: "number", default: 1.0 },
        },
        required: ["top_level_only"],
      },
      models: [
        {
          id: "sam-point",
          is_interactive: true,
          supported_prompts: ["point"],
          params: {
            type: "object",
            properties: {
              simplify_tolerance: {
                type: "number",
                default: 2.5,
                "x-ui-placement": "primary",
              },
              refine_holes: { type: "boolean", default: true },
            },
            required: ["simplify_tolerance"],
          },
        },
        {
          id: "sam-box",
          is_interactive: true,
          supported_prompts: ["interactive_box"],
          params: {
            type: "object",
            properties: {
              box_margin: { type: "number", default: 4 },
            },
          },
        },
      ],
    };
    vi.spyOn(mlBackendsApi, "setup").mockResolvedValue(capability);

    const { result } = renderHook(() => useMLCapabilities("proj-1", "backend-1"), { wrapper });

    await waitFor(() => expect(result.current.capability).toBeDefined());
    expect(result.current.activeModelId).toBe("sam-point");
    expect(result.current.paramsSchema).toEqual(capability.models![0].params);
    expect(result.current.paramsSchema?.properties).not.toHaveProperty("top_level_only");

    act(() => {
      result.current.setActiveModelId("sam-box");
    });
    expect(result.current.activeModelId).toBe("sam-box");
    expect(result.current.paramsSchema).toEqual(capability.models![1].params);
    expect(result.current.paramsSchema?.properties).not.toHaveProperty("top_level_only");
    expect(result.current.paramsSchema?.properties).not.toHaveProperty("simplify_tolerance");
  });

  it("falls back to top-level params when the selected model has missing or empty params", async () => {
    const topParams: MLBackendCapability["params"] = {
      type: "object",
      properties: {
        score_threshold: { type: "number", default: 0.5 },
      },
    };
    const capability: MLBackendCapability = {
      name: "Fallback Suite",
      supported_prompts: ["point", "interactive_box"],
      params: topParams,
      models: [
        {
          id: "model-empty-props",
          is_interactive: true,
          supported_prompts: ["point"],
          params: { type: "object", properties: {} },
        },
        {
          id: "model-no-params",
          is_interactive: true,
          supported_prompts: ["point"],
        },
        {
          id: "model-own-params",
          is_interactive: true,
          supported_prompts: ["point"],
          params: {
            type: "object",
            properties: {
              custom_flag: { type: "boolean", default: false },
            },
          },
        },
      ],
    };
    vi.spyOn(mlBackendsApi, "setup").mockResolvedValue(capability);

    const { result } = renderHook(() => useMLCapabilities("proj-1", "backend-2"), { wrapper });

    await waitFor(() => expect(result.current.capability).toBeDefined());
    expect(result.current.activeModelId).toBe("model-empty-props");
    expect(result.current.paramsSchema).toBe(topParams);

    act(() => {
      result.current.setActiveModelId("model-no-params");
    });
    expect(result.current.paramsSchema).toBe(topParams);

    act(() => {
      result.current.setActiveModelId("model-own-params");
    });
    expect(result.current.paramsSchema).toEqual({
      type: "object",
      properties: {
        custom_flag: { type: "boolean", default: false },
      },
    });
  });

  it("uses top-level params for legacy single-model backends without models[]", async () => {
    const topParams: MLBackendCapability["params"] = {
      type: "object",
      properties: {
        simplify_tolerance: { type: "number", default: 1.5 },
      },
      required: ["simplify_tolerance"],
    };
    const capability: MLBackendCapability = {
      name: "Legacy SAM",
      supported_prompts: ["point", "interactive_box"],
      params: topParams,
    };
    vi.spyOn(mlBackendsApi, "setup").mockResolvedValue(capability);

    const { result } = renderHook(() => useMLCapabilities("proj-1", "backend-legacy"), { wrapper });

    await waitFor(() => expect(result.current.capability).toBeDefined());
    expect(result.current.activeModel).toBeUndefined();
    expect(result.current.paramsSchema).toBe(topParams);
  });

  it("exposes normalized ui_modes and warnings from /setup and validates host tool icons", async () => {
    const hostMode: InferenceUiModeV1 = {
      id: "sam3-box-polygon",
      label: "框选分割",
      description: "拖框生成多边形候选",
      prompt_family: "interactive_box",
      model_id: "sam3-interactive-seg",
      default_params: { simplify_tolerance: 1.5 },
      default_output_geometry: "polygon",
      icon: { kind: "host", id: "smart-box" },
      suggested_hotkey: null,
    };
    const pluginSvgMode: InferenceUiModeV1 = {
      id: "sam3-point-mask",
      label: "点选掩码",
      prompt_family: "point",
      model_id: "sam3-interactive-seg",
      default_params: {},
      default_output_geometry: "mask",
      icon: {
        kind: "plugin_svg",
        path: "icon.svg",
        icon_url: `/api/v1/plugins/icons/${"a".repeat(64)}.svg`,
      },
      suggested_hotkey: "Shift+P",
    };
    const capability: MLBackendCapability = {
      name: "sam3-backend",
      supported_prompts: ["point", "interactive_box"],
      models: [
        {
          id: "sam3-interactive-seg",
          task: "interactive_seg",
          is_interactive: true,
          supported_prompts: ["point", "interactive_box"],
          supported_inputs: ["point_prompt", "bbox_prompt"],
          supported_geometric_outputs: ["polygon", "mask"],
        },
      ],
      ui_modes: [hostMode, pluginSvgMode],
      warnings: [
        {
          level: "warning",
          model_id: "missing-model",
          field: "ui_modes.model_id",
          value: "missing-model",
          message: "unknown model",
        },
      ],
    };
    vi.spyOn(mlBackendsApi, "setup").mockResolvedValue(capability);

    const { result } = renderHook(() => useMLCapabilities("proj-1", "backend-sam3"), { wrapper });

    await waitFor(() => expect(result.current.capability).toBeDefined());
    expect(result.current.capability?.ui_modes).toEqual([hostMode, pluginSvgMode]);
    expect(result.current.capability?.warnings).toHaveLength(1);
    expect(WORKBENCH_TOOL_ICON_IDS).toHaveLength(20);
    expect(isWorkbenchToolIconId("smart-box")).toBe(true);
    expect(isWorkbenchToolIconId("not-a-host-icon")).toBe(false);
  });

  it("enforces strict boundModelId without falling back to preferredModelId, session selection, or models[0]", async () => {
    const capability: MLBackendCapability = {
      name: "SAM Suite",
      supported_prompts: ["point", "interactive_box"],
      models: [
        {
          id: "sam-first",
          task: "interactive_seg",
          is_interactive: true,
          supported_prompts: ["point"],
          supported_inputs: ["point_prompt"],
          supported_geometric_outputs: ["polygon"],
          params: {
            type: "object",
            properties: { first_param: { type: "number", default: 1 } },
          },
        },
        {
          id: "sam-second",
          task: "interactive_seg",
          is_interactive: true,
          supported_prompts: ["interactive_box"],
          supported_inputs: ["bbox_prompt"],
          supported_geometric_outputs: ["mask"],
          params: {
            type: "object",
            properties: { second_param: { type: "number", default: 2 } },
          },
        },
      ],
    };
    vi.spyOn(mlBackendsApi, "setup").mockResolvedValue(capability);

    const { result, rerender } = renderHook(
      ({ boundModelId }: { boundModelId: string | null | undefined }) =>
        useMLCapabilities("proj-1", "backend-strict", "sam-first", null, boundModelId),
      { initialProps: { boundModelId: "sam-second" as string | null | undefined }, wrapper },
    );

    await waitFor(() => expect(result.current.capability).toBeDefined());
    expect(result.current.activeModelId).toBe("sam-second");
    expect(result.current.prompts).toEqual(["interactive_box"]);
    expect(result.current.paramsSchema?.properties).toHaveProperty("second_param");

    rerender({ boundModelId: "missing-model" });
    expect(result.current.activeModel).toBeUndefined();
    expect(result.current.activeModelId).toBeUndefined();
    expect(result.current.prompts).toEqual([]);
    expect(result.current.inputs).toEqual([]);
    expect(result.current.paramsSchema).toBeUndefined();
  });

  it("scopes session selectedModelId per backendId so switching backends never leaks selection", async () => {
    const capA: MLBackendCapability = {
      name: "Backend A",
      supported_prompts: ["point"],
      models: [
        { id: "shared-model-1", is_interactive: true, supported_prompts: ["point"] },
        { id: "shared-model-2", is_interactive: true, supported_prompts: ["point"] },
      ],
    };
    const capB: MLBackendCapability = {
      name: "Backend B",
      supported_prompts: ["point"],
      models: [
        { id: "shared-model-1", is_interactive: true, supported_prompts: ["point"] },
        { id: "shared-model-2", is_interactive: true, supported_prompts: ["point"] },
      ],
    };
    vi.spyOn(mlBackendsApi, "setup").mockImplementation(async (_projectId, backendId) =>
      backendId === "backend-a" ? capA : capB,
    );

    const { result, rerender } = renderHook(
      ({ backendId }: { backendId: string }) => useMLCapabilities("proj-1", backendId),
      { initialProps: { backendId: "backend-a" }, wrapper },
    );

    await waitFor(() => expect(result.current.activeModelId).toBe("shared-model-1"));
    act(() => {
      result.current.setActiveModelId("shared-model-2");
    });
    expect(result.current.activeModelId).toBe("shared-model-2");

    rerender({ backendId: "backend-b" });
    await waitFor(() => expect(result.current.capability?.name).toBe("Backend B"));
    expect(result.current.activeModelId).toBe("shared-model-1");
  });
});

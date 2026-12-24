import { createElement, type ReactNode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mlBackendsApi, type MLBackendCapability } from "@/api/ml-backends";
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
});

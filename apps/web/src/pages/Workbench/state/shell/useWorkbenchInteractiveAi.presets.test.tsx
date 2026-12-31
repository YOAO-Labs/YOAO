import { createElement, useRef, useState, type ReactNode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { toast } from "sonner";
import { authApi, type UserPreferences } from "@/api/auth";
import {
  mlBackendsApi,
  mlBackendSetupQueryKey,
  type InferenceUiModeV1,
  type InteractiveAnnotateResponse,
  type MLBackendCapability,
} from "@/api/ml-backends";
import type { ProjectResponse } from "@/api/projects";
import { useAuthStore } from "@/stores/authStore";
import type { AnnotationResponse } from "@/types";
import type { ToolId } from "../../stage/tools";
import type { StageKind } from "../../stages/types";
import { useBackendRouting } from "../useBackendRouting";
import type { TextOutputMode } from "../useInteractiveAI";
import type { VideoTool } from "../useWorkbenchState";
import { userPreferencesQueryKey } from "../useUserPreferences";
import { useWorkbenchInteractiveAi } from "./useWorkbenchInteractiveAi";

vi.mock("../../stage/shared/useRasterMaskRecords", () => ({
  useRasterMaskRecords: () => ({ records: [], statusById: {}, retry: vi.fn() }),
}));

vi.mock("@/hooks/useProjects", () => ({
  useUpdateProject: () => ({ mutate: vi.fn() }),
}));

function makeMode(overrides: Partial<InferenceUiModeV1> = {}): InferenceUiModeV1 {
  return {
    id: "sam3-box-polygon",
    label: "框选分割",
    description: "拖框生成多边形候选",
    prompt_family: "interactive_box",
    model_id: "sam3-interactive-seg",
    default_params: { simplify_tolerance: 0.5 },
    default_output_geometry: "polygon",
    icon: { kind: "host", id: "smart-box" },
    suggested_hotkey: null,
    ...overrides,
  };
}

function makeCapability(
  name: string,
  modes: InferenceUiModeV1[],
  extra?: Partial<MLBackendCapability>,
): MLBackendCapability {
  return {
    name,
    supported_prompts: ["point", "interactive_box", "scribble", "exemplar"],
    models: [
      {
        id: "sam3-interactive-seg",
        task: "interactive_seg",
        is_interactive: true,
        supported_prompts: ["point", "interactive_box", "scribble", "exemplar"],
        supported_inputs: ["point_prompt", "bbox_prompt", "scribble_prompt", "mask_prompt"],
        supported_geometric_outputs: ["polygon", "mask"],
        params: {
          type: "object",
          properties: {
            simplify_tolerance: {
              type: "number",
              minimum: 0,
              maximum: 10,
              default: 1.5,
              "x-ui-placement": "primary",
            },
            refine_holes: {
              type: "boolean",
              default: false,
            },
            padding_px: {
              type: "number",
              default: 4,
            },
          },
        },
      },
    ],
    ui_modes: modes,
    ...extra,
  };
}

function okResponse(label = "car"): InteractiveAnnotateResponse {
  return {
    result: [
      {
        type: "polygonlabels",
        value: {
          points: [
            [0.1, 0.1],
            [0.4, 0.1],
            [0.4, 0.4],
          ],
          polygonlabels: [label],
        },
        score: 0.92,
      },
    ],
    score: 0.92,
    inference_time_ms: 15,
  };
}

function makeRasterMaskAnnotation(overrides: Partial<AnnotationResponse> = {}): AnnotationResponse {
  return {
    id: "ann-mask-1",
    task_id: "task-1",
    class_name: "car",
    is_active: true,
    is_locked: false,
    is_hidden: false,
    version: 3,
    geometry: {
      type: "raster_mask",
      rle: { size: [10, 10], counts: [100] },
    },
    ...overrides,
  } as AnnotationResponse;
}

interface HarnessProps {
  projectId?: string;
  taskId?: string;
  stageKind?: StageKind;
  isVideoTask?: boolean;
  reviewMode?: boolean;
  backends: Array<{ id: string; name: string; state?: string }>;
  visibleAnnotationsData?: AnnotationResponse[];
  selectedId?: string | null;
  imageMaskPersistenceMode?: "native" | "legacy" | "blocked";
  exemplarOutputMode?: TextOutputMode;
  initialTool?: ToolId;
  initialVideoTool?: VideoTool;
  aiInteractiveEnabled?: boolean;
}

let client: QueryClient;
let warningMessages: string[];

function makePrefs(ai: UserPreferences["ai"] = {}): UserPreferences {
  return {
    workbench: {} as UserPreferences["workbench"],
    ai,
    ui: {} as UserPreferences["ui"],
  };
}

function wrapper({ children }: { children: ReactNode }) {
  return createElement(QueryClientProvider, { client }, children);
}

beforeEach(() => {
  client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  warningMessages = [];
  vi.spyOn(toast, "warning").mockImplementation((msg) => {
    warningMessages.push(String(msg));
    return "";
  });
  vi.spyOn(toast, "success").mockImplementation(() => "");
  vi.spyOn(toast, "error").mockImplementation(() => "");
  vi.spyOn(authApi, "getPreferences").mockResolvedValue(makePrefs());
  vi.spyOn(mlBackendsApi, "interactiveAnnotate").mockResolvedValue(okResponse());
  useAuthStore.setState({
    user: { id: "user-1", username: "tester" } as never,
    sessionId: "sess-1",
  });
});

afterEach(() => {
  cleanup();
  client.clear();
  vi.restoreAllMocks();
});

function renderInteractiveAi(initialProps: HarnessProps) {
  return renderHook(
    (props: HarnessProps) => {
      const [tool, setTool] = useState<ToolId>(props.initialTool ?? "select");
      const [videoTool, setVideoTool] = useState<VideoTool>(props.initialVideoTool ?? "select");
      const videoControlsRef = useRef(null);
      const maskQcAiCandidateRef = useRef(null);
      const projectId = props.projectId ?? "proj-1";
      const routing = useBackendRouting({
        projectId,
        backends: props.backends,
        defaultBackendId: props.backends[0]?.id ?? null,
        savedInteractiveBackendId: null,
        onSaveInteractiveBackend: vi.fn(),
      });
      const currentProject = {
        id: projectId,
        ai_interactive_enabled: props.aiInteractiveEnabled ?? true,
        default_variants: {},
        tool_bindings: {},
      } as unknown as ProjectResponse;
      const ai = useWorkbenchInteractiveAi({
        projectId,
        taskId: props.taskId ?? "task-1",
        stageKind: props.stageKind ?? "image",
        isVideoTask: props.isVideoTask ?? false,
        reviewMode: props.reviewMode ?? false,
        backends: props.backends,
        currentProject,
        tool,
        setTool,
        videoTool,
        setVideoTool,
        videoFrameIndex: 0,
        selectedId: props.selectedId ?? null,
        selectedIds: props.selectedId ? [props.selectedId] : [],
        visibleAnnotationsData: props.visibleAnnotationsData ?? [],
        enabledToolUnits: new Set(["bbox", "region"]),
        isVideoToolEnabled: () => true,
        imageMaskSizeDisabledReason: undefined,
        imageMaskPersistenceMode: props.imageMaskPersistenceMode ?? "native",
        routing,
        videoControlsRef,
        rasterMaskWorkerPool: {} as never,
        rasterResources: {} as never,
        maskQcAiCandidateRef,
        seedCollecting: false,
        collectPoint: vi.fn(),
        collectBox: vi.fn(),
        exemplarOutputMode: props.exemplarOutputMode ?? "mask",
      });
      return { ai, routing, tool, setTool, videoTool, setVideoTool };
    },
    { initialProps, wrapper },
  );
}

describe("useWorkbenchInteractiveAi preset binding, session invalidation, and preferences", () => {
  it("sends a newly declared axis once, outside ordinary parameters, even when its schema overlaps", async () => {
    const capability = makeCapability("Alpha", [makeMode()]);
    const model = capability.models![0];
    model.supported_variants = [
      { key: "encoder", title: "编码器", variants: [{ value: "micro" }] },
    ];
    model.params!.properties!.encoder = { type: "string", enum: ["micro"], default: "micro" };
    vi.spyOn(mlBackendsApi, "setup").mockResolvedValue(capability);
    const annotate = vi.spyOn(mlBackendsApi, "interactiveAnnotate").mockResolvedValue(okResponse());
    const { result } = renderInteractiveAi({
      backends: [{ id: "backend-a", name: "Alpha", state: "connected" }],
    });
    await waitFor(() => expect(result.current.ai.eligiblePresets).toHaveLength(1));
    act(() => {
      result.current.ai.selectPreset("backend-a", "sam3-box-polygon");
    });
    await act(async () => {
      await result.current.ai.sam.runBbox([0.1, 0.1, 0.5, 0.5]);
    });
    const context = annotate.mock.calls[0][2].context;
    expect(context).toMatchObject({ model_variants: { encoder: "micro" } });
    expect(context).not.toHaveProperty("encoder");
  });

  it("routes requests strictly to the selected backend when two backends share a model name and exits without fallback when that backend disconnects", async () => {
    const modeA = makeMode({
      id: "box-a",
      label: "Alpha 框选",
      default_params: { simplify_tolerance: 1.0 },
    });
    const modeB = makeMode({
      id: "box-b",
      label: "Beta 框选",
      default_params: { simplify_tolerance: 0.25 },
      default_output_geometry: "polygon",
    });
    vi.spyOn(mlBackendsApi, "setup").mockImplementation(async (_pid, backendId) =>
      backendId === "backend-a"
        ? makeCapability("Alpha", [modeA])
        : makeCapability("Beta", [modeB]),
    );
    const annotateSpy = vi
      .spyOn(mlBackendsApi, "interactiveAnnotate")
      .mockResolvedValue(okResponse());

    const backends = [
      { id: "backend-a", name: "Alpha", state: "connected" },
      { id: "backend-b", name: "Beta", state: "connected" },
    ];
    const { result, rerender } = renderInteractiveAi({ backends });

    await waitFor(() => expect(result.current.ai.eligiblePresets).toHaveLength(2));

    act(() => {
      expect(result.current.ai.selectPreset("backend-b", "box-b")).toBe(true);
    });
    expect(result.current.tool).toBe("smart-box");
    expect(result.current.ai.activePreset?.backendId).toBe("backend-b");
    expect(result.current.ai.interactiveBackendId).toBe("backend-b");
    expect(result.current.routing.preferredInteractiveId).toBe("backend-a");

    await act(async () => {
      result.current.ai.sam.runBbox([0.1, 0.1, 0.5, 0.5]);
    });
    expect(annotateSpy).toHaveBeenCalledTimes(1);
    expect(annotateSpy.mock.calls[0][1]).toBe("backend-b");
    expect(annotateSpy.mock.calls[0][2].context).toMatchObject({
      type: "interactive_box",
      model_id: "sam3-interactive-seg",
      output_geometry: "polygon",
      simplify_tolerance: 0.25,
    });

    rerender({
      backends: [
        { id: "backend-a", name: "Alpha", state: "connected" },
        { id: "backend-b", name: "Beta", state: "disconnected" },
      ],
    });

    await waitFor(() => expect(result.current.ai.activePreset).toBeNull());
    expect(result.current.ai.sam.candidates).toEqual([]);
    expect(warningMessages.some((msg) => msg.includes("Beta 框选"))).toBe(true);
  });

  it("cancels in-flight requests and drops late responses when switching between same-model presets that differ only in default_params or when re-selecting the active preset", async () => {
    const modeFast = makeMode({
      id: "box-fast",
      label: "快速框选",
      default_params: { simplify_tolerance: 3.0 },
    });
    const modeFine = makeMode({
      id: "box-fine",
      label: "精细框选",
      default_params: { simplify_tolerance: 0.2 },
    });
    vi.spyOn(mlBackendsApi, "setup").mockResolvedValue(
      makeCapability("SAM3", [modeFast, modeFine]),
    );

    const pendingResolvers: Array<(resp: InteractiveAnnotateResponse) => void> = [];
    const annotateSpy = vi.spyOn(mlBackendsApi, "interactiveAnnotate").mockImplementation(
      () =>
        new Promise<InteractiveAnnotateResponse>((resolve) => {
          pendingResolvers.push(resolve);
        }),
    );

    const backends = [{ id: "backend-1", name: "SAM3", state: "connected" }];
    const { result } = renderInteractiveAi({ backends });
    await waitFor(() => expect(result.current.ai.eligiblePresets).toHaveLength(2));

    act(() => {
      result.current.ai.selectPreset("backend-1", "box-fast");
    });
    act(() => {
      result.current.ai.sam.runBbox([0.1, 0.1, 0.4, 0.4]);
    });
    expect(result.current.ai.sam.isRunning).toBe(true);
    expect(annotateSpy).toHaveBeenCalledTimes(1);
    expect(annotateSpy.mock.calls[0][2].context).toMatchObject({ simplify_tolerance: 3.0 });

    const genBeforeSwitch = result.current.ai.sessionGeneration;
    act(() => {
      result.current.ai.selectPreset("backend-1", "box-fine");
    });
    expect(result.current.ai.sessionGeneration).toBeGreaterThan(genBeforeSwitch);
    expect(result.current.ai.sam.isRunning).toBe(false);

    await act(async () => {
      pendingResolvers[0](okResponse("stale-fast"));
    });
    expect(result.current.ai.sam.candidates).toEqual([]);

    act(() => {
      result.current.ai.handleInteractiveParamsChange({ simplify_tolerance: 4.5 });
    });
    expect(result.current.ai.hasPresetTempEdits).toBe(true);
    expect(result.current.ai.interactiveParamsValue).toMatchObject({ simplify_tolerance: 4.5 });

    act(() => {
      result.current.ai.sam.runBbox([0.2, 0.2, 0.6, 0.6]);
    });
    expect(annotateSpy).toHaveBeenCalledTimes(2);
    expect(annotateSpy.mock.calls[1][2].context).toMatchObject({ simplify_tolerance: 4.5 });

    const genBeforeReselect = result.current.ai.sessionGeneration;
    act(() => {
      result.current.ai.selectPreset("backend-1", "box-fine");
    });
    expect(result.current.ai.sessionGeneration).toBeGreaterThan(genBeforeReselect);
    expect(result.current.ai.hasPresetTempEdits).toBe(false);
    expect(result.current.ai.interactiveParamsValue).toMatchObject({ simplify_tolerance: 0.2 });

    await act(async () => {
      pendingResolvers[1](okResponse("stale-reselect"));
    });
    expect(result.current.ai.sam.candidates).toEqual([]);
  });

  it("exits preset and invalidates session on /setup drift, capability failure, or project switch, and syncs default_params refresh", async () => {
    const mode1 = makeMode({
      id: "box-1",
      label: "框选模式",
      default_params: { simplify_tolerance: 1.0 },
    });
    vi.spyOn(mlBackendsApi, "setup").mockResolvedValue(makeCapability("SAM3", [mode1]));
    vi.spyOn(mlBackendsApi, "interactiveAnnotate").mockResolvedValue(okResponse());

    const backends = [{ id: "backend-1", name: "SAM3", state: "connected" }];
    const { result, rerender } = renderInteractiveAi({ projectId: "proj-1", backends });
    await waitFor(() => expect(result.current.ai.eligiblePresets).toHaveLength(1));

    act(() => {
      result.current.ai.selectPreset("backend-1", "box-1");
    });
    await act(async () => {
      result.current.ai.sam.runBbox([0.1, 0.1, 0.5, 0.5]);
    });
    expect(result.current.ai.sam.candidates).toHaveLength(1);

    const genBeforeParamsSync = result.current.ai.sessionGeneration;
    act(() => {
      client.setQueryData(
        mlBackendSetupQueryKey("proj-1", "backend-1"),
        makeCapability("SAM3", [
          makeMode({
            id: "box-1",
            label: "框选模式",
            default_params: { simplify_tolerance: 2.25 },
          }),
        ]),
      );
    });
    await waitFor(() =>
      expect(result.current.ai.interactiveParamsValue).toMatchObject({
        simplify_tolerance: 2.25,
      }),
    );
    expect(result.current.ai.sessionGeneration).toBeGreaterThan(genBeforeParamsSync);
    expect(result.current.ai.sam.candidates).toEqual([]);

    act(() => {
      client.setQueryData(
        mlBackendSetupQueryKey("proj-1", "backend-1"),
        makeCapability("SAM3", [
          makeMode({
            id: "box-1",
            label: "框选模式",
            default_output_geometry: "mask",
          }),
        ]),
      );
    });
    await waitFor(() => expect(result.current.ai.activePreset).toBeNull());
    expect(warningMessages.some((msg) => msg.includes("框选模式"))).toBe(true);

    act(() => {
      client.setQueryData(
        mlBackendSetupQueryKey("proj-1", "backend-1"),
        makeCapability("SAM3", [mode1]),
      );
    });
    await waitFor(() => expect(result.current.ai.eligiblePresets).toHaveLength(1));
    act(() => {
      result.current.ai.selectPreset("backend-1", "box-1");
    });
    expect(result.current.ai.activePreset?.mode.id).toBe("box-1");

    const toastsBeforeProjectSwitch = warningMessages.length;
    rerender({ projectId: "proj-2", backends });
    await waitFor(() => expect(result.current.ai.activePreset).toBeNull());
    expect(warningMessages).toHaveLength(toastsBeforeProjectSwitch);
  });

  it("enforces video, scribble mask refinement, and exemplar output eligibility dynamically", async () => {
    const modes: InferenceUiModeV1[] = [
      makeMode({
        id: "box-poly",
        label: "框选多边形",
        prompt_family: "interactive_box",
        default_output_geometry: "polygon",
      }),
      makeMode({
        id: "box-mask",
        label: "框选 Mask",
        prompt_family: "interactive_box",
        default_output_geometry: "mask",
      }),
      makeMode({
        id: "scribble-mask",
        label: "笔迹精修",
        prompt_family: "scribble",
        default_output_geometry: "mask",
      }),
      makeMode({
        id: "exemplar-mask",
        label: "示例 Mask",
        prompt_family: "exemplar",
        default_output_geometry: "mask",
      }),
      makeMode({
        id: "exemplar-poly",
        label: "示例多边形",
        prompt_family: "exemplar",
        default_output_geometry: "polygon",
      }),
    ];
    vi.spyOn(mlBackendsApi, "setup").mockResolvedValue(makeCapability("SAM3", modes));
    const backends = [{ id: "backend-1", name: "SAM3", state: "connected" }];

    const maskAnn = makeRasterMaskAnnotation();
    const { result, rerender } = renderInteractiveAi({
      backends,
      visibleAnnotationsData: [maskAnn],
      selectedId: null,
      exemplarOutputMode: "mask",
    });

    await waitFor(() => expect(result.current.ai.eligiblePresets).toHaveLength(4));
    expect(result.current.ai.eligiblePresets.map((p) => p.mode.id)).not.toContain("scribble-mask");

    rerender({
      backends,
      visibleAnnotationsData: [maskAnn],
      selectedId: maskAnn.id,
      exemplarOutputMode: "mask",
    });
    await waitFor(() =>
      expect(result.current.ai.eligiblePresets.map((p) => p.mode.id)).toEqual([
        "box-mask",
        "scribble-mask",
        "exemplar-mask",
        "exemplar-poly",
      ]),
    );

    act(() => {
      expect(result.current.ai.selectPreset("backend-1", "scribble-mask")).toBe(true);
    });
    expect(result.current.tool).toBe("smart-scribble");

    rerender({
      backends,
      visibleAnnotationsData: [{ ...maskAnn, is_locked: true }],
      selectedId: maskAnn.id,
      exemplarOutputMode: "mask",
    });
    await waitFor(() => expect(result.current.ai.activePreset).toBeNull());
    expect(result.current.tool).toBe("select");

    rerender({
      backends,
      visibleAnnotationsData: [],
      selectedId: null,
      exemplarOutputMode: "mask",
    });
    await waitFor(() =>
      expect(result.current.ai.eligiblePresets.map((p) => p.mode.id)).toContain("exemplar-mask"),
    );
    act(() => {
      expect(result.current.ai.selectPreset("backend-1", "exemplar-mask")).toBe(true);
    });

    rerender({
      backends,
      visibleAnnotationsData: [],
      selectedId: null,
      exemplarOutputMode: "box",
    });
    await waitFor(() => expect(result.current.ai.activePreset).toBeNull());
    expect(result.current.ai.eligiblePresets.map((p) => p.mode.id)).not.toContain("exemplar-mask");
    expect(result.current.ai.eligiblePresets.map((p) => p.mode.id)).toContain("exemplar-poly");

    rerender({
      backends,
      stageKind: "video",
      isVideoTask: true,
      visibleAnnotationsData: [maskAnn],
      selectedId: null,
      exemplarOutputMode: "mask",
    });
    await waitFor(() =>
      expect(result.current.ai.eligiblePresets.map((p) => p.mode.id)).not.toContain(
        "scribble-mask",
      ),
    );
    act(() => {
      expect(result.current.ai.selectPreset("backend-1", "box-poly")).toBe(true);
    });
    expect(result.current.videoTool).toBe("smart-box");
  });

  it("layers preset defaults and temporary edits without mutating user param prefs and restores user prefs on exit", async () => {
    const mode = makeMode({
      id: "box-precision",
      label: "高精度框选",
      default_params: { simplify_tolerance: 0.5 },
      default_output_geometry: "polygon",
    });
    vi.spyOn(mlBackendsApi, "setup").mockResolvedValue(makeCapability("SAM3", [mode]));
    const updatePrefsSpy = vi.spyOn(authApi, "updatePreferences").mockResolvedValue({} as never);

    const seededPrefs = makePrefs({
      params_by_backend: {
        "backend-1": {
          simplify_tolerance: 2.0,
          refine_holes: true,
          padding_px: 12,
        },
      },
    });
    vi.spyOn(authApi, "getPreferences").mockResolvedValue(seededPrefs);
    client.setQueryData(userPreferencesQueryKey("user-1"), seededPrefs);

    const backends = [{ id: "backend-1", name: "SAM3", state: "connected" }];
    const { result } = renderInteractiveAi({ backends, initialTool: "smart-box" });

    await waitFor(() => expect(result.current.ai.eligiblePresets).toHaveLength(1));
    expect(result.current.ai.interactiveParamsValue).toEqual({
      simplify_tolerance: 2.0,
      refine_holes: true,
      padding_px: 12,
    });
    expect(result.current.ai.effectiveSingleFrameOutputGeometry).toBe("mask");

    act(() => {
      result.current.ai.selectPreset("backend-1", "box-precision");
    });
    expect(result.current.ai.interactiveParamsValue).toEqual({
      simplify_tolerance: 0.5,
      refine_holes: true,
      padding_px: 12,
    });
    expect(result.current.ai.effectiveSingleFrameOutputGeometry).toBe("polygon");
    expect(result.current.ai.hasPresetTempEdits).toBe(false);

    act(() => {
      result.current.ai.handleInteractiveParamsChange({
        simplify_tolerance: 3.25,
        refine_holes: true,
        padding_px: 12,
      });
    });
    expect(result.current.ai.hasPresetTempEdits).toBe(true);
    expect(result.current.ai.interactiveParamsValue).toEqual({
      simplify_tolerance: 3.25,
      refine_holes: true,
      padding_px: 12,
    });
    expect(updatePrefsSpy).not.toHaveBeenCalled();

    act(() => {
      result.current.ai.resetPresetParams();
    });
    expect(result.current.ai.hasPresetTempEdits).toBe(false);
    expect(result.current.ai.interactiveParamsValue).toEqual({
      simplify_tolerance: 0.5,
      refine_holes: true,
      padding_px: 12,
    });

    act(() => {
      result.current.ai.exitPreset({ silent: true });
    });
    expect(result.current.ai.activePreset).toBeNull();
    expect(result.current.ai.interactiveParamsValue).toEqual({
      simplify_tolerance: 2.0,
      refine_holes: true,
      padding_px: 12,
    });
    expect(result.current.ai.effectiveSingleFrameOutputGeometry).toBe("mask");
    expect(updatePrefsSpy).not.toHaveBeenCalled();
  });
});

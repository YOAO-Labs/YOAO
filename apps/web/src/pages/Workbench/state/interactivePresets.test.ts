import { describe, expect, it } from "vitest";
import type { InferenceUiModeV1, MLBackendCapability } from "@/api/ml-backends";
import type { JsonSchemaObject } from "../components/SchemaForm";
import {
  EMPTY_OVERRIDES,
  resolveEffectiveCommands,
  type ShortcutOverridesByDomain,
} from "./hotkeyBindings";
import {
  collectEligibleInteractivePresets,
  isPresetEligibleInContext,
  makeInteractivePresetKey,
  mergeInteractivePresetTempParams,
  parseSuggestedHotkey,
  resolveInteractivePresetHotkeys,
  resolveInteractivePresetParamsValue,
  toolIdForPromptFamily,
  validateInteractivePreset,
  type InteractivePresetContext,
} from "./interactivePresets";
import { buildCapEntry, capFingerprint, type CapIndex } from "./useBackendRouting";

function makeMode(overrides: Partial<InferenceUiModeV1> = {}): InferenceUiModeV1 {
  return {
    id: "sam3-box-polygon",
    label: "框选分割",
    description: "拖框生成多边形候选",
    prompt_family: "interactive_box",
    model_id: "sam3-interactive-seg",
    default_params: { simplify_tolerance: 1.5 },
    default_output_geometry: "polygon",
    icon: { kind: "host", id: "smart-box" },
    suggested_hotkey: null,
    ...overrides,
  };
}

function makeCapability(overrides: Partial<MLBackendCapability> = {}): MLBackendCapability {
  return {
    name: "SAM3 Service",
    supported_prompts: ["point", "interactive_box", "scribble", "exemplar"],
    models: [
      {
        id: "sam3-interactive-seg",
        task: "interactive_seg",
        is_interactive: true,
        supported_prompts: ["point", "interactive_box", "scribble", "exemplar"],
        supported_inputs: ["point_prompt", "bbox_prompt", "scribble_prompt", "mask_prompt"],
        supported_geometric_outputs: ["polygon", "mask"],
      },
    ],
    ui_modes: [makeMode()],
    ...overrides,
  };
}

function makeContext(overrides: Partial<InteractivePresetContext> = {}): InteractivePresetContext {
  return {
    stageKind: "image",
    isVideoTask: false,
    reviewMode: false,
    aiInteractiveEnabled: true,
    selectedMaskPromptSource: null,
    imageMaskSizeDisabledReason: undefined,
    imageMaskPersistenceMode: "native",
    exemplarOutputMode: "mask",
    enabledToolUnits: new Set(["bbox", "region"]),
    isVideoToolEnabled: () => true,
    ...overrides,
  };
}

describe("interactivePresets routing and validation", () => {
  it("binds presets strictly to backend_id + mode_id + model_id when two backends share a model name", () => {
    const backends = [
      { id: "backend-a", name: "SAM3 Alpha", state: "connected" },
      { id: "backend-b", name: "SAM3 Beta", state: "connected" },
    ];
    const modeA = makeMode({ id: "box-fast", default_params: { simplify_tolerance: 1.0 } });
    const modeB = makeMode({ id: "box-fine", default_params: { simplify_tolerance: 0.25 } });
    const capIndex: CapIndex = {
      "backend-a": buildCapEntry(makeCapability({ ui_modes: [modeA] })),
      "backend-b": buildCapEntry(makeCapability({ ui_modes: [modeB] })),
    };

    const presets = collectEligibleInteractivePresets(backends, capIndex, makeContext());
    expect(presets.map((p) => p.key)).toEqual([
      makeInteractivePresetKey("backend-a", "box-fast"),
      makeInteractivePresetKey("backend-b", "box-fine"),
    ]);

    const validB = validateInteractivePreset(
      backends,
      capIndex,
      "backend-b",
      "box-fine",
      makeContext(),
      "sam3-interactive-seg",
    );
    expect(validB.ok).toBe(true);
    if (validB.ok) {
      expect(validB.preset.backendId).toBe("backend-b");
      expect(validB.preset.backendName).toBe("SAM3 Beta");
      expect(validB.preset.toolId).toBe("smart-box");
    }

    const disconnectedBackends = [
      { id: "backend-a", name: "SAM3 Alpha", state: "connected" },
      { id: "backend-b", name: "SAM3 Beta", state: "disconnected" },
    ];
    const invalidB = validateInteractivePreset(
      disconnectedBackends,
      capIndex,
      "backend-b",
      "box-fine",
      makeContext(),
      "sam3-interactive-seg",
    );
    expect(invalidB.ok).toBe(false);
    if (!invalidB.ok) {
      expect(invalidB.reason).toBe("backend_unavailable");
    }

    const missingMode = validateInteractivePreset(
      backends,
      capIndex,
      "backend-a",
      "box-fine",
      makeContext(),
    );
    expect(missingMode.ok).toBe(false);
    if (!missingMode.ok) {
      expect(missingMode.reason).toBe("mode_missing");
    }

    const modelDrift = validateInteractivePreset(
      backends,
      capIndex,
      "backend-b",
      "box-fine",
      makeContext(),
      "different-model",
    );
    expect(modelDrift.ok).toBe(false);
    if (!modelDrift.ok) {
      expect(modelDrift.reason).toBe("model_mismatch");
    }
  });

  it("changes capFingerprint when model IDs or ui_modes change on /setup refresh", () => {
    const cap1 = makeCapability({
      ui_modes: [makeMode({ default_params: { simplify_tolerance: 1.5 } })],
    });
    const cap2 = makeCapability({
      ui_modes: [makeMode({ default_params: { simplify_tolerance: 2.5 } })],
    });
    const cap3 = makeCapability({
      models: [
        {
          id: "sam3-v2",
          task: "interactive_seg",
          is_interactive: true,
          supported_prompts: ["point", "interactive_box"],
          supported_inputs: ["point_prompt", "bbox_prompt"],
          supported_geometric_outputs: ["polygon", "mask"],
        },
      ],
      ui_modes: [makeMode({ model_id: "sam3-v2" })],
    });
    expect(capFingerprint(cap1)).not.toBe(capFingerprint(cap2));
    expect(capFingerprint(cap1)).not.toBe(capFingerprint(cap3));
  });

  it("rejects non-interactive_seg models such as tracker or ocr", () => {
    const backends = [{ id: "b1", name: "Mixed", state: "connected" }];
    const capIndex: CapIndex = {
      b1: buildCapEntry({
        name: "Mixed",
        supported_prompts: ["interactive_box"],
        models: [
          {
            id: "ocr-e2e",
            task: "ocr",
            is_interactive: true,
            supported_prompts: ["interactive_box"],
            supported_inputs: ["bbox_prompt"],
            supported_geometric_outputs: ["polygon"],
          },
        ],
        ui_modes: [makeMode({ model_id: "ocr-e2e" })],
      }),
    };
    const res = validateInteractivePreset(
      backends,
      capIndex,
      "b1",
      "sam3-box-polygon",
      makeContext(),
    );
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.reason).toBe("model_mismatch");
    }
    expect(collectEligibleInteractivePresets(backends, capIndex, makeContext())).toEqual([]);
  });
});

describe("interactivePresets context filtering", () => {
  const fullModel = buildCapEntry(makeCapability()).interactiveModels[0];
  const noMaskPromptModel = buildCapEntry(
    makeCapability({
      models: [
        {
          id: "sam3-interactive-seg",
          task: "interactive_seg",
          is_interactive: true,
          supported_prompts: ["point", "interactive_box", "scribble", "exemplar"],
          supported_inputs: ["point_prompt", "bbox_prompt", "scribble_prompt"],
          supported_geometric_outputs: ["polygon", "mask"],
        },
      ],
    }),
  ).interactiveModels[0];

  it("filters out all presets in review mode, 3d stage, or when aiInteractiveEnabled is false", () => {
    const mode = makeMode();
    expect(isPresetEligibleInContext(mode, fullModel, makeContext({ reviewMode: true }))).toBe(
      false,
    );
    expect(isPresetEligibleInContext(mode, fullModel, makeContext({ stageKind: "3d" }))).toBe(
      false,
    );
    expect(
      isPresetEligibleInContext(mode, fullModel, makeContext({ aiInteractiveEnabled: false })),
    ).toBe(false);
  });

  it("excludes scribble and unknown text modes on video and enforces isVideoToolEnabled", () => {
    const videoCtx = makeContext({ stageKind: "video", isVideoTask: true });
    const scribbleMode = makeMode({
      id: "scribble-mask",
      prompt_family: "scribble",
      default_output_geometry: "mask",
    });
    const textMode = makeMode({
      id: "text-invalid",
      prompt_family: "text" as unknown as InferenceUiModeV1["prompt_family"],
    });
    const boxMode = makeMode({
      id: "box-mask",
      prompt_family: "interactive_box",
      default_output_geometry: "mask",
    });

    expect(
      isPresetEligibleInContext(
        scribbleMode,
        fullModel,
        makeContext({
          stageKind: "video",
          isVideoTask: true,
          selectedMaskPromptSource: { annotation_id: "ann-1", source_version: 2 },
        }),
      ),
    ).toBe(false);
    expect(isPresetEligibleInContext(textMode, fullModel, videoCtx)).toBe(false);
    expect(isPresetEligibleInContext(boxMode, fullModel, videoCtx)).toBe(true);
    expect(
      isPresetEligibleInContext(
        boxMode,
        fullModel,
        makeContext({
          stageKind: "video",
          isVideoTask: true,
          isVideoToolEnabled: (t) => t !== "smart-box",
        }),
      ),
    ).toBe(false);
  });

  it("allows scribble only on image when a saved unlocked native Mask is selected and native masks are enabled", () => {
    const scribbleMode = makeMode({
      id: "scribble-mask",
      prompt_family: "scribble",
      default_output_geometry: "mask",
    });
    const maskSource = { annotation_id: "mask-1", source_version: 3, class_name: "car" };

    expect(isPresetEligibleInContext(scribbleMode, fullModel, makeContext())).toBe(false);
    expect(
      isPresetEligibleInContext(
        scribbleMode,
        fullModel,
        makeContext({ selectedMaskPromptSource: maskSource }),
      ),
    ).toBe(true);
    expect(
      isPresetEligibleInContext(
        scribbleMode,
        noMaskPromptModel,
        makeContext({ selectedMaskPromptSource: maskSource }),
      ),
    ).toBe(false);
    expect(
      isPresetEligibleInContext(
        scribbleMode,
        fullModel,
        makeContext({
          selectedMaskPromptSource: maskSource,
          imageMaskPersistenceMode: "legacy",
        }),
      ),
    ).toBe(false);
    expect(
      isPresetEligibleInContext(
        scribbleMode,
        fullModel,
        makeContext({
          selectedMaskPromptSource: maskSource,
          imageMaskSizeDisabledReason: "exceeds limit",
        }),
      ),
    ).toBe(false);
  });

  it("enforces mask refinement geometry and mask_prompt input for point and interactive_box", () => {
    const boxPolygon = makeMode({
      id: "box-poly",
      prompt_family: "interactive_box",
      default_output_geometry: "polygon",
    });
    const boxMask = makeMode({
      id: "box-mask",
      prompt_family: "interactive_box",
      default_output_geometry: "mask",
    });
    const maskSource = { annotation_id: "mask-1", source_version: 1 };

    expect(
      isPresetEligibleInContext(
        boxPolygon,
        fullModel,
        makeContext({ selectedMaskPromptSource: maskSource }),
      ),
    ).toBe(false);
    expect(
      isPresetEligibleInContext(
        boxMask,
        fullModel,
        makeContext({ selectedMaskPromptSource: maskSource }),
      ),
    ).toBe(true);
    expect(
      isPresetEligibleInContext(
        boxMask,
        noMaskPromptModel,
        makeContext({ selectedMaskPromptSource: maskSource }),
      ),
    ).toBe(false);
    expect(
      isPresetEligibleInContext(
        boxMask,
        fullModel,
        makeContext({ imageMaskPersistenceMode: "legacy" }),
      ),
    ).toBe(false);
    expect(
      isPresetEligibleInContext(
        boxPolygon,
        fullModel,
        makeContext({ imageMaskPersistenceMode: "legacy" }),
      ),
    ).toBe(true);
  });

  it("excludes mask exemplar presets when exemplarOutputMode forces polygon output", () => {
    const exPoly = makeMode({
      id: "ex-poly",
      prompt_family: "exemplar",
      default_output_geometry: "polygon",
    });
    const exMask = makeMode({
      id: "ex-mask",
      prompt_family: "exemplar",
      default_output_geometry: "mask",
    });

    expect(
      isPresetEligibleInContext(exPoly, fullModel, makeContext({ exemplarOutputMode: "box" })),
    ).toBe(true);
    expect(
      isPresetEligibleInContext(exMask, fullModel, makeContext({ exemplarOutputMode: "box" })),
    ).toBe(false);
    expect(
      isPresetEligibleInContext(exMask, fullModel, makeContext({ exemplarOutputMode: "mask" })),
    ).toBe(true);
    expect(
      isPresetEligibleInContext(exMask, fullModel, makeContext({ exemplarOutputMode: "both" })),
    ).toBe(true);
    expect(
      isPresetEligibleInContext(
        exMask,
        fullModel,
        makeContext({ exemplarOutputMode: "both", imageMaskPersistenceMode: "legacy" }),
      ),
    ).toBe(false);
  });

  it("maps every supported prompt family to its host tool id", () => {
    expect(toolIdForPromptFamily("point")).toBe("smart-point");
    expect(toolIdForPromptFamily("interactive_box")).toBe("smart-box");
    expect(toolIdForPromptFamily("scribble")).toBe("smart-scribble");
    expect(toolIdForPromptFamily("exemplar")).toBe("exemplar");
  });
});

describe("interactivePresets 4-layer parameter precedence", () => {
  const schema: JsonSchemaObject = {
    type: "object",
    properties: {
      sam_variant: { type: "string", enum: ["base", "large"], default: "base" },
      readonly_version: { type: "string", readOnly: true, default: "v1" },
      simplify_tolerance: { type: "number", default: 1.0 },
      refine_holes: { type: "boolean", default: false },
      padding_px: { type: "number", default: 4 },
      smoothing: { type: "number", default: 0.2 },
    },
  };

  it("layers schema defaults < saved user prefs < preset default_params < preset tempParams", () => {
    const savedParams = {
      simplify_tolerance: 2.0,
      refine_holes: true,
      padding_px: 8,
      sam_variant: "large",
      readonly_version: "tampered",
    };
    const presetDefaults = {
      simplify_tolerance: 3.5,
      refine_holes: false,
      sam_variant: "large",
      readonly_version: "override",
    };
    const tempParams = {
      simplify_tolerance: 5.0,
    };

    expect(
      resolveInteractivePresetParamsValue(schema, savedParams, presetDefaults, tempParams),
    ).toEqual({
      simplify_tolerance: 5.0,
      refine_holes: false,
      padding_px: 8,
      smoothing: 0.2,
    });
  });

  it("merges partition edits into tempParams without touching other partitions or reverting untouched baseline values", () => {
    const primarySchema: JsonSchemaObject = {
      type: "object",
      properties: {
        simplify_tolerance: { type: "number", default: 1.0 },
        refine_holes: { type: "boolean", default: false },
      },
    };
    const advancedSchema: JsonSchemaObject = {
      type: "object",
      properties: {
        padding_px: { type: "number", default: 4 },
      },
    };
    const baseline = resolveInteractivePresetParamsValue(
      schema,
      { padding_px: 8 },
      { simplify_tolerance: 3.5, refine_holes: false },
      undefined,
    );

    const step1 = mergeInteractivePresetTempParams(
      {},
      primarySchema,
      { simplify_tolerance: 3.5, refine_holes: true },
      baseline,
    );
    expect(step1).toEqual({ refine_holes: true });

    const step2 = mergeInteractivePresetTempParams(
      step1,
      advancedSchema,
      { padding_px: 12 },
      baseline,
    );
    expect(step2).toEqual({ refine_holes: true, padding_px: 12 });

    const step3 = mergeInteractivePresetTempParams(
      step2,
      primarySchema,
      { simplify_tolerance: 3.5, refine_holes: false },
      baseline,
    );
    expect(step3).toEqual({ padding_px: 12 });
  });
});

describe("interactivePresets hotkey parsing and conflict resolution", () => {
  it("parses valid suggested hotkeys and rejects invalid, reserved, duplicate-modifier, AltGr, and plain digit hotkeys", () => {
    expect(parseSuggestedHotkey("Alt+P")).toEqual({ key: "p", modifiers: ["alt"] });
    expect(parseSuggestedHotkey("Mod+Shift+J")).toBeNull();
    expect(parseSuggestedHotkey("Mod+Shift+E")).toEqual({
      key: "e",
      modifiers: ["mod", "shift"],
    });
    expect(parseSuggestedHotkey("Ctrl+Alt+B")).toBeNull();
    expect(parseSuggestedHotkey("Ctrl+Meta+E")).toBeNull();
    expect(parseSuggestedHotkey("Shift+Shift+B")).toBeNull();
    expect(parseSuggestedHotkey("F12")).toBeNull();
    expect(parseSuggestedHotkey("Shift+F12")).toBeNull();
    expect(parseSuggestedHotkey("F2")).toEqual({ key: "f2", modifiers: [] });
    expect(parseSuggestedHotkey("Mod+K")).toBeNull();
    expect(parseSuggestedHotkey("Mod+B")).toBeNull();
    expect(parseSuggestedHotkey("Mod+Shift+P")).toBeNull();
    expect(parseSuggestedHotkey("Alt+T")).toBeNull();
    expect(parseSuggestedHotkey("Mod+W")).toBeNull();
    expect(parseSuggestedHotkey("1")).toBeNull();
    expect(parseSuggestedHotkey("Alt+Shift+1")).toEqual({
      key: "1",
      modifiers: ["alt", "shift"],
    });
    expect(parseSuggestedHotkey("Invalid+Key")).toBeNull();
    expect(parseSuggestedHotkey(null)).toBeNull();
  });

  it("drops hotkeys that collide with fixed shortcuts, user-rebound commands, physical-unmappable keys, or sibling presets", () => {
    const backends = [
      { id: "b1", name: "SAM A", state: "connected" },
      { id: "b2", name: "SAM B", state: "connected" },
    ];
    const capIndex: CapIndex = {
      b1: buildCapEntry(
        makeCapability({
          ui_modes: [
            makeMode({ id: "mode-free", suggested_hotkey: "Alt+P" }),
            makeMode({ id: "mode-fixed-conflict", suggested_hotkey: "Shift+A" }),
            makeMode({ id: "mode-user-conflict", suggested_hotkey: "Alt+Q" }),
            makeMode({ id: "mode-sibling-1", suggested_hotkey: "Alt+M" }),
            makeMode({ id: "mode-shift-digit", suggested_hotkey: "Shift+1" }),
          ],
        }),
      ),
      b2: buildCapEntry(
        makeCapability({
          ui_modes: [makeMode({ id: "mode-sibling-2", suggested_hotkey: "Alt+M" })],
        }),
      ),
    };
    const presets = collectEligibleInteractivePresets(backends, capIndex, makeContext());
    const overrides: ShortcutOverridesByDomain = {
      ...EMPTY_OVERRIDES,
      image: {
        "image.tool.box": [{ key: "q", modifiers: ["alt"] }],
      },
    };
    const effective = resolveEffectiveCommands(overrides);

    const charHotkeys = resolveInteractivePresetHotkeys(presets, "image", effective, "character");
    expect(charHotkeys.map((entry) => entry.modeId)).toEqual(["mode-free", "mode-shift-digit"]);
    expect(charHotkeys[0]).toMatchObject({
      backendId: "b1",
      modeId: "mode-free",
      binding: { key: "p", modifiers: ["alt"] },
    });

    const physicalHotkeys = resolveInteractivePresetHotkeys(
      presets,
      "image",
      effective,
      "physical",
    );
    expect(physicalHotkeys.map((entry) => entry.modeId)).toEqual(["mode-free"]);

    expect(resolveInteractivePresetHotkeys(presets, "threed", effective, "character")).toEqual([]);
  });
});

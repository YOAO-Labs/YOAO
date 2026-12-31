import type { ShortcutMatchMode } from "@/api/auth";
import type {
  InferenceUiModeDefaultParamValue,
  InferenceUiModeOutputGeometry,
  InferenceUiModePromptFamily,
  InferenceUiModeV1,
} from "@/api/ml-backends";
import { isVariantField } from "@/api/inferenceVariants";
import { type JsonSchemaField, type JsonSchemaObject } from "../components/SchemaForm";
import { toolUnitForTool } from "../stage/tools/toolUnits";
import type { StageKind } from "../stages/types";
import {
  bindingKeyLabels,
  bindingToken,
  commandDomain,
  domainOverlaps,
  FIXED_SHORTCUTS,
  type EffectiveCommandState,
  type ShortcutBinding,
  type ShortcutModifier,
} from "./hotkeyBindings";
import type { HotkeyStage } from "./hotkeys";
import { resolveInteractiveParamsValue } from "./interactiveParams";
import { hasPhysicalKey } from "./shortcutMode";
import type { BackendCapEntry, CapIndex } from "./useBackendRouting";
import type { TextOutputMode } from "./useInteractiveAI";
import type { VideoTool } from "./useWorkbenchState";

export type InteractivePresetToolId = "smart-point" | "smart-box" | "smart-scribble" | "exemplar";

export interface InteractivePresetBackendRef {
  id: string;
  name: string;
  state?: string;
}

export interface ProjectInteractivePreset {
  readonly key: string;
  readonly backendId: string;
  readonly backendName: string;
  readonly mode: InferenceUiModeV1;
  readonly toolId: InteractivePresetToolId;
}

export interface ActiveInteractivePreset {
  readonly projectId: string;
  readonly key: string;
  readonly backendId: string;
  readonly backendName: string;
  readonly mode: InferenceUiModeV1;
  readonly toolId: InteractivePresetToolId;
  readonly tempParams: Record<string, unknown>;
}

export interface InteractivePresetContext {
  readonly stageKind: StageKind;
  readonly isVideoTask: boolean;
  readonly reviewMode: boolean;
  readonly aiInteractiveEnabled?: boolean;
  readonly selectedMaskPromptSource: {
    readonly annotation_id: string;
    readonly source_version: number;
    readonly class_name?: string;
  } | null;
  readonly imageMaskSizeDisabledReason?: string;
  readonly imageMaskPersistenceMode: "native" | "legacy" | "blocked";
  readonly exemplarOutputMode: TextOutputMode;
  readonly enabledToolUnits: ReadonlySet<string> | null;
  readonly isVideoToolEnabled?: (tool: VideoTool) => boolean;
}

export type PresetValidationReason =
  | "backend_unavailable"
  | "mode_missing"
  | "model_mismatch"
  | "context_ineligible";

export type PresetValidationResult =
  | { readonly ok: true; readonly preset: ProjectInteractivePreset }
  | { readonly ok: false; readonly reason: PresetValidationReason; readonly message: string };

export interface ResolvedInteractivePresetHotkey {
  readonly key: string;
  readonly backendId: string;
  readonly modeId: string;
  readonly binding: ShortcutBinding;
  readonly label: string;
}

type BackendInteractiveModelEntry = BackendCapEntry["interactiveModels"][number];

const UI_MODE_HOTKEY_RE =
  /^(?:(?:Mod|Ctrl|Alt|Shift|Meta)\+){0,3}(?:[A-Za-z0-9]|F(?:[1-9]|1[0-2]))$/;

const BROWSER_RESERVED_TOKENS: ReadonlySet<string> = new Set([
  "mod+t",
  "mod+shift+t",
  "mod+n",
  "mod+shift+n",
  "mod+w",
  "mod+shift+w",
  "mod+q",
  "mod+shift+q",
  "mod+r",
  "mod+shift+r",
  "mod+l",
  "mod+shift+p",
  "mod+shift+i",
  "mod+shift+j",
  "mod+shift+c",
  "+f12",
]);

const GLOBAL_APP_SHORTCUT_TOKENS: ReadonlySet<string> = new Set([
  "mod+k",
  "mod+b",
  "mod+shift+p",
  "alt+t",
]);

const PHYSICAL_EXCEPTION_KEYS: ReadonlySet<string> = new Set(["`", "~", "tab", "enter", "escape"]);

const REQUIRED_INPUT_BY_PROMPT_FAMILY: Partial<Record<InferenceUiModePromptFamily, string>> = {
  point: "point_prompt",
  interactive_box: "bbox_prompt",
  scribble: "scribble_prompt",
};

export function makeInteractivePresetKey(backendId: string, modeId: string): string {
  return `${backendId}::${modeId}`;
}

export function toolIdForPromptFamily(
  family: InferenceUiModePromptFamily,
): InteractivePresetToolId {
  switch (family) {
    case "point":
      return "smart-point";
    case "interactive_box":
      return "smart-box";
    case "scribble":
      return "smart-scribble";
    case "exemplar":
      return "exemplar";
    default: {
      const _exhaustive: never = family;
      return _exhaustive;
    }
  }
}

function resolvePromptFamilyToolId(family: string): InteractivePresetToolId | null {
  switch (family) {
    case "point":
      return "smart-point";
    case "interactive_box":
      return "smart-box";
    case "scribble":
      return "smart-scribble";
    case "exemplar":
      return "exemplar";
    default:
      return null;
  }
}

function isOutputGeometry(value: string): value is InferenceUiModeOutputGeometry {
  return value === "polygon" || value === "mask";
}

function isBackendAvailableForPreset(
  backend: InteractivePresetBackendRef | undefined,
  capEntry: BackendCapEntry | undefined,
): backend is InteractivePresetBackendRef {
  return Boolean(
    backend &&
    (backend.state === undefined || backend.state === "connected") &&
    capEntry?.reachable === true,
  );
}

export function isPresetEligibleInContext(
  mode: InferenceUiModeV1,
  model: BackendInteractiveModelEntry,
  ctx: InteractivePresetContext,
): boolean {
  if (ctx.reviewMode || ctx.stageKind === "3d" || ctx.aiInteractiveEnabled === false) {
    return false;
  }
  const toolId = resolvePromptFamilyToolId(mode.prompt_family);
  if (!toolId || !isOutputGeometry(mode.default_output_geometry)) {
    return false;
  }
  if (model.task !== undefined && model.task !== "interactive_seg") {
    return false;
  }
  if (!model.prompts.has(mode.prompt_family)) {
    return false;
  }
  if (!model.outputs.has(mode.default_output_geometry)) {
    return false;
  }
  const requiredInput = REQUIRED_INPUT_BY_PROMPT_FAMILY[mode.prompt_family];
  if (requiredInput && !model.inputs.has(requiredInput)) {
    return false;
  }

  const isVideo = ctx.isVideoTask || ctx.stageKind === "video";
  if (isVideo) {
    if (mode.prompt_family === "scribble") return false;
    if (ctx.isVideoToolEnabled && !ctx.isVideoToolEnabled(toolId as VideoTool)) {
      return false;
    }
  } else if (ctx.enabledToolUnits && !ctx.enabledToolUnits.has(toolUnitForTool(toolId))) {
    return false;
  }

  const nativeMaskAllowed =
    ctx.imageMaskSizeDisabledReason == null &&
    (isVideo || ctx.imageMaskPersistenceMode === "native");

  if (mode.prompt_family === "scribble") {
    return (
      ctx.selectedMaskPromptSource != null &&
      nativeMaskAllowed &&
      mode.default_output_geometry === "mask" &&
      model.inputs.has("scribble_prompt") &&
      model.inputs.has("mask_prompt") &&
      model.outputs.has("mask")
    );
  }

  if (mode.prompt_family === "point" || mode.prompt_family === "interactive_box") {
    if (ctx.selectedMaskPromptSource != null) {
      return (
        nativeMaskAllowed &&
        mode.default_output_geometry === "mask" &&
        requiredInput != null &&
        model.inputs.has(requiredInput) &&
        model.inputs.has("mask_prompt") &&
        model.outputs.has("mask")
      );
    }
    if (mode.default_output_geometry === "mask") {
      return nativeMaskAllowed;
    }
    return true;
  }

  if (ctx.exemplarOutputMode === "box") {
    return mode.default_output_geometry === "polygon";
  }
  if (mode.default_output_geometry === "mask") {
    return nativeMaskAllowed;
  }
  return true;
}

export function validateInteractivePreset(
  backends: readonly InteractivePresetBackendRef[],
  capIndex: CapIndex,
  backendId: string,
  modeId: string,
  ctx: InteractivePresetContext,
  expectedModelId?: string | null,
): PresetValidationResult {
  const backend = backends.find((item) => item.id === backendId);
  const capEntry = capIndex[backendId];
  if (!isBackendAvailableForPreset(backend, capEntry)) {
    return {
      ok: false,
      reason: "backend_unavailable",
      message: "声明该预设的模型服务当前不可用或已断开连接",
    };
  }
  const mode = capEntry.uiModes.find((item) => item.id === modeId);
  if (!mode) {
    return {
      ok: false,
      reason: "mode_missing",
      message: "所选模型服务已不再提供该预设模式",
    };
  }
  if (expectedModelId != null && mode.model_id !== expectedModelId) {
    return {
      ok: false,
      reason: "model_mismatch",
      message: "预设绑定的模型已变更，请重新选择预设",
    };
  }
  const model = capEntry.interactiveModels.find((item) => item.id === mode.model_id);
  if (!model || (model.task !== undefined && model.task !== "interactive_seg")) {
    return {
      ok: false,
      reason: "model_mismatch",
      message: "所选模型服务已不再提供该预设绑定的交互模型",
    };
  }
  if (!isPresetEligibleInContext(mode, model, ctx)) {
    return {
      ok: false,
      reason: "context_ineligible",
      message: "当前编辑上下文不支持该预设模式",
    };
  }
  const toolId = resolvePromptFamilyToolId(mode.prompt_family);
  if (!toolId) {
    return {
      ok: false,
      reason: "context_ineligible",
      message: "当前编辑上下文不支持该预设模式",
    };
  }
  return {
    ok: true,
    preset: {
      key: makeInteractivePresetKey(backend.id, mode.id),
      backendId: backend.id,
      backendName: backend.name,
      mode,
      toolId,
    },
  };
}

export function collectEligibleInteractivePresets(
  backends: readonly InteractivePresetBackendRef[],
  capIndex: CapIndex,
  ctx: InteractivePresetContext,
): ProjectInteractivePreset[] {
  if (ctx.reviewMode || ctx.stageKind === "3d" || ctx.aiInteractiveEnabled === false) {
    return [];
  }
  const out: ProjectInteractivePreset[] = [];
  const seen = new Set<string>();
  for (const backend of backends) {
    const capEntry = capIndex[backend.id];
    if (!isBackendAvailableForPreset(backend, capEntry)) continue;
    for (const mode of capEntry.uiModes) {
      const key = makeInteractivePresetKey(backend.id, mode.id);
      if (seen.has(key)) continue;
      const model = capEntry.interactiveModels.find((item) => item.id === mode.model_id);
      if (!model || !isPresetEligibleInContext(mode, model, ctx)) continue;
      const toolId = resolvePromptFamilyToolId(mode.prompt_family);
      if (!toolId) continue;
      seen.add(key);
      out.push({
        key,
        backendId: backend.id,
        backendName: backend.name,
        mode,
        toolId,
      });
    }
  }
  return out;
}

function asSchemaField(raw: unknown): JsonSchemaField {
  if (raw != null && typeof raw === "object" && !Array.isArray(raw)) {
    return raw as JsonSchemaField;
  }
  return {};
}

function isEditableSchemaField(key: string, raw: unknown): boolean {
  const field = asSchemaField(raw);
  return !isVariantField(key, field) && !field.readOnly;
}

export function resolveInteractivePresetParamsValue(
  schema: JsonSchemaObject | undefined,
  savedParams: Record<string, unknown> | undefined,
  presetDefaultParams: Record<string, InferenceUiModeDefaultParamValue> | undefined,
  presetTempParams: Record<string, unknown> | undefined,
): Record<string, unknown> {
  const out = resolveInteractiveParamsValue(schema, savedParams);
  if (!schema?.properties) return out;
  const applyLayer = (layer: Record<string, unknown> | undefined) => {
    if (!layer) return;
    for (const [key, raw] of Object.entries(schema.properties ?? {})) {
      if (!isEditableSchemaField(key, raw)) continue;
      if (!Object.prototype.hasOwnProperty.call(layer, key)) continue;
      const value = layer[key];
      if (value !== undefined) {
        out[key] = value;
      }
    }
  };
  applyLayer(presetDefaultParams);
  applyLayer(presetTempParams);
  return out;
}

export function mergeInteractivePresetTempParams(
  prevTemp: Record<string, unknown>,
  schema: JsonSchemaObject | undefined,
  nextValues: Record<string, unknown>,
  baselineValues?: Record<string, unknown>,
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...prevTemp };
  if (!schema?.properties) return out;
  for (const [key, raw] of Object.entries(schema.properties)) {
    if (!isEditableSchemaField(key, raw)) continue;
    const nextValue = Object.prototype.hasOwnProperty.call(nextValues, key)
      ? nextValues[key]
      : undefined;
    if (
      nextValue === undefined ||
      (baselineValues !== undefined &&
        Object.prototype.hasOwnProperty.call(baselineValues, key) &&
        Object.is(nextValue, baselineValues[key]))
    ) {
      delete out[key];
    } else {
      out[key] = nextValue;
    }
  }
  return out;
}

export function parseSuggestedHotkey(raw: string | null | undefined): ShortcutBinding | null {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > 32) {
    return null;
  }
  if (!UI_MODE_HOTKEY_RE.test(raw)) {
    return null;
  }
  const parts = raw.split("+");
  const rawKey = parts[parts.length - 1];
  const rawModifiers = parts.slice(0, -1);
  const modifierSet = new Set<ShortcutModifier>();

  for (const rawMod of rawModifiers) {
    let normalized: ShortcutModifier;
    if (rawMod === "Mod" || rawMod === "Ctrl" || rawMod === "Meta") {
      normalized = "mod";
    } else if (rawMod === "Alt") {
      normalized = "alt";
    } else if (rawMod === "Shift") {
      normalized = "shift";
    } else {
      return null;
    }
    if (modifierSet.has(normalized)) {
      return null;
    }
    modifierSet.add(normalized);
  }

  const key = rawKey.toLowerCase();
  if (key === "f12" || PHYSICAL_EXCEPTION_KEYS.has(key)) {
    return null;
  }
  if (modifierSet.size === 0 && /^[0-9]$/.test(key)) {
    return null;
  }
  if (modifierSet.has("alt") && modifierSet.has("mod") && key.length === 1) {
    return null;
  }

  const binding: ShortcutBinding = {
    key,
    modifiers: [...modifierSet].sort(),
  };
  const token = bindingToken(binding);
  if (BROWSER_RESERVED_TOKENS.has(token) || GLOBAL_APP_SHORTCUT_TOKENS.has(token)) {
    return null;
  }
  return binding;
}

export function resolveInteractivePresetHotkeys(
  presets: readonly ProjectInteractivePreset[],
  stage: HotkeyStage,
  effectiveCommands: ReadonlyMap<string, EffectiveCommandState>,
  matchMode: ShortcutMatchMode = "character",
): ResolvedInteractivePresetHotkey[] {
  if (stage === "threed" || presets.length === 0) {
    return [];
  }

  const claimedTokens = new Set<string>(GLOBAL_APP_SHORTCUT_TOKENS);
  for (const fixed of FIXED_SHORTCUTS) {
    if (!domainOverlaps(stage, fixed.domain)) continue;
    for (const binding of fixed.bindings) {
      claimedTokens.add(bindingToken(binding));
    }
  }
  for (const state of effectiveCommands.values()) {
    if (state.disabled) continue;
    if (!domainOverlaps(stage, commandDomain(state.id))) continue;
    for (const binding of state.bindings) {
      claimedTokens.add(bindingToken(binding));
    }
  }

  const candidates: Array<{
    preset: ProjectInteractivePreset;
    binding: ShortcutBinding;
    token: string;
  }> = [];
  const tokenCounts = new Map<string, number>();

  for (const preset of presets) {
    const binding = parseSuggestedHotkey(preset.mode.suggested_hotkey);
    if (!binding) continue;
    if (matchMode === "physical" && !hasPhysicalKey(binding)) continue;
    const token = bindingToken(binding);
    if (claimedTokens.has(token)) continue;
    tokenCounts.set(token, (tokenCounts.get(token) ?? 0) + 1);
    candidates.push({ preset, binding, token });
  }

  const resolved: ResolvedInteractivePresetHotkey[] = [];
  for (const candidate of candidates) {
    if (tokenCounts.get(candidate.token) !== 1) continue;
    resolved.push({
      key: candidate.preset.key,
      backendId: candidate.preset.backendId,
      modeId: candidate.preset.mode.id,
      binding: candidate.binding,
      label: bindingKeyLabels(candidate.binding).join("+"),
    });
  }
  return resolved;
}

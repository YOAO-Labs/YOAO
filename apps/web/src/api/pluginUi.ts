import { apiClient } from "./client";
import { getActiveTaskLockToken } from "./tasks";
import type {
  PluginUiMethodSummaryOut,
  PluginUiPanelDiscoveryOut,
  PluginUiPanelsResponse,
  PluginUiProposalCommitRequest,
  PluginUiProposalCommitResponse,
  PluginUiProposalInvokeRequest,
  PluginUiProposalInvokeResponse,
  PluginUiProposalProvenanceOut,
  PluginUiRpcInvokeRequest,
  PluginUiRpcInvokeResponse,
  PluginUiViewV1,
  ProposalAttributePatchV1,
  ProposalBundlePatchSelectedAttributesV1,
  ProposalBundleProposeCandidatesV1,
  ProposalCandidateItemV1,
  UiActionBarNodeV1,
  UiActionFocusAnnotationV1,
  UiActionInvokeRpcV1,
  UiActionSeekFrameV1,
  UiAlertNodeV1,
  UiFormNodeV1,
  UiKvListNodeV1,
  UiMarkdownNodeV1,
  UiMetricRowNodeV1,
  UiSectionNodeV1,
  UiTableNodeV1,
} from "@yoao/api-types";

export type {
  PluginUiMethodSummaryOut,
  PluginUiPanelDiscoveryOut,
  PluginUiPanelsResponse,
  PluginUiProposalCommitRequest,
  PluginUiProposalCommitResponse,
  PluginUiProposalInvokeRequest,
  PluginUiProposalInvokeResponse,
  PluginUiProposalProvenanceOut,
  PluginUiRpcInvokeRequest,
  PluginUiRpcInvokeResponse,
  PluginUiViewV1,
  ProposalAttributePatchV1,
  ProposalBundlePatchSelectedAttributesV1,
  ProposalBundleProposeCandidatesV1,
  ProposalCandidateItemV1,
  UiActionBarNodeV1,
  UiActionFocusAnnotationV1,
  UiActionInvokeRpcV1,
  UiActionSeekFrameV1,
  UiAlertNodeV1,
  UiFormNodeV1,
  UiKvListNodeV1,
  UiMarkdownNodeV1,
  UiMetricRowNodeV1,
  UiSectionNodeV1,
  UiTableNodeV1,
};

export type ProposalBundleV1 =
  | ProposalBundleProposeCandidatesV1
  | ProposalBundlePatchSelectedAttributesV1;

export type PluginUiNodeV1 = NonNullable<PluginUiViewV1["nodes"]>[number];
export type PluginUiActionV1 =
  | UiActionFocusAnnotationV1
  | UiActionSeekFrameV1
  | UiActionInvokeRpcV1;

export type PluginUiSupportedContext =
  | "annotate:image"
  | "annotate:video"
  | "review:image"
  | "review:video";

export const PLUGIN_UI_VIEW_PROTOCOL = "yoao-ui-view/v1";
export const PLUGIN_UI_IMAGE_ANALYSIS_PROTOCOL = "yoao-image-analysis/v1";
export const PLUGIN_UI_SANDBOX_BRIDGE_VERSION = "1.1";
export const PLUGIN_UI_SANDBOX_BASE_CAPABILITIES = [
  "summary.read",
  "rpc.read_only",
  "action.focus_annotation",
  "action.seek_frame",
  "action.invoke_rpc",
] as const;
export const PLUGIN_UI_SANDBOX_IMAGE_ANALYSIS_CAPABILITIES = [
  "image.analyze_read_only",
  "overlay.heatmap_2d",
] as const;
export const PLUGIN_UI_SANDBOX_SUPPORTED_CAPABILITIES = [
  ...PLUGIN_UI_SANDBOX_BASE_CAPABILITIES,
  ...PLUGIN_UI_SANDBOX_IMAGE_ANALYSIS_CAPABILITIES,
] as const;
export const PLUGIN_UI_HEATMAP_COLORMAPS = [
  "inferno",
  "viridis",
  "turbo",
  "magma",
  "jet",
  "grayscale",
] as const;
export const PLUGIN_UI_MAX_DEPTH = 4;
export const PLUGIN_UI_MAX_NODES = 200;

export type SandboxTargetPlatform = "web" | "desktop";
export type SandboxDataSource = "task_summary" | "backend_rpc";
export type SandboxAllowedAction =
  | "focus_annotation"
  | "seek_frame"
  | "invoke_rpc"
  | "analyze_image";
export type HeatmapColormap = (typeof PLUGIN_UI_HEATMAP_COLORMAPS)[number];
export type HeatmapEncoding = "float_list" | "float32_le_b64";

export interface HeatmapCropBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface HeatmapPadding {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

export interface HeatmapCoordinateTransform {
  source_width: number;
  source_height: number;
  input_width: number;
  input_height: number;
  scale_x: number;
  scale_y: number;
  crop?: HeatmapCropBox | null;
  pad?: HeatmapPadding | null;
}

export interface Heatmap2DStats {
  min: number;
  max: number;
  mean: number;
  nonzero_fraction: number;
}

export interface Heatmap2DData {
  width: number;
  height: number;
  encoding: HeatmapEncoding;
  values?: number[] | null;
  values_b64?: string | null;
  value_range: [number, number];
  transform: HeatmapCoordinateTransform;
}

export interface PluginUiImageAnalysisTargetOption {
  value: string;
  label: string;
  description?: string | null;
}

export interface PluginUiImageAnalysisOptionGroup {
  key: string;
  label: string;
  required?: boolean;
  default?: string | null;
  options: PluginUiImageAnalysisTargetOption[];
}

export interface PluginUiImageAnalysisModelSpec {
  model_id: string;
  display_name?: string | null;
  output_types?: Array<"heatmap_2d">;
  target_groups?: PluginUiImageAnalysisOptionGroup[];
  supported_colormaps?: HeatmapColormap[];
  default_colormap?: HeatmapColormap;
  default_opacity?: number;
}

export interface PluginUiImageAnalysisSpec {
  protocol?: "yoao-image-analysis/v1";
  method: string;
  output_types?: Array<"heatmap_2d">;
  models: PluginUiImageAnalysisModelSpec[];
}

export interface PluginUiImageAnalysisRequest {
  task_id: string;
  panel_id: string;
  installation_revision: number;
  session_id: string;
  model_id: string;
  target: Record<string, string>;
  params: Record<string, unknown>;
  expected_image_version: string;
}

export function resolveImageAnalysisTarget(
  model: PluginUiImageAnalysisModelSpec,
  selection: Record<string, string>,
): Record<string, string> | null {
  const groups = model.target_groups ?? [];
  const target: Record<string, string> = {};
  for (const [key, value] of Object.entries(selection)) {
    const group = groups.find((item) => item.key === key);
    if (!group?.options.some((option) => option.value === value)) return null;
    target[key] = value;
  }
  for (const group of groups) {
    if (Object.prototype.hasOwnProperty.call(target, group.key)) continue;
    if (group.default != null) target[group.key] = group.default;
    else if (group.required !== false) return null;
  }
  return target;
}

export function sameImageAnalysisTarget(
  actual: Record<string, string>,
  expected: Record<string, string>,
): boolean {
  return (
    isRecord(actual) &&
    Object.keys(actual).length === Object.keys(expected).length &&
    Object.entries(expected).every(([key, value]) => actual[key] === value)
  );
}

export interface PluginUiImageAnalysisBinding {
  session_id: string;
  project_id: string;
  task_id: string;
  image_version: string;
  installation_id: string;
  installation_revision: number;
  panel_id: string;
  method: string;
  model_id: string;
  target: Record<string, string>;
}

export interface PluginUiImageAnalysisResponse {
  result_ref: string;
  context: PluginUiSupportedContext;
  binding: PluginUiImageAnalysisBinding;
  heatmap: Heatmap2DData;
  stats: Heatmap2DStats;
  summary?: string | null;
  timing_ms: {
    total_ms: number;
    api_auth_ms: number;
    inference_ms: number;
    plugin_ms?: number | null;
  };
}

export interface SandboxHeatmapDisplayDirective {
  result_ref: string;
  visible: boolean;
  colormap: HeatmapColormap;
  opacity: number;
}

export interface PluginUiSandboxSummaryFields {
  fields?: string[];
  attributes?: string[];
}

export interface PluginUiSandboxMeta {
  entry: string;
  media_type: "application/javascript" | "text/javascript";
  sha256: string;
  size_bytes: number;
  targets: SandboxTargetPlatform[];
  bridge_version: string;
  required_capabilities?: string[];
  data_source: SandboxDataSource;
  summary_fields?: PluginUiSandboxSummaryFields | null;
  allowed_actions?: SandboxAllowedAction[];
}

export interface PluginUiHostCapabilities {
  sandbox_web_enabled: boolean;
  sandbox_desktop_enabled: boolean;
  bridge_version: string;
  capabilities: string[];
}

export interface PluginUiPanelDiscoveryItem extends Omit<
  PluginUiPanelDiscoveryOut,
  | "renderer"
  | "view_protocol"
  | "initial_method"
  | "methods"
  | "rpc_methods"
  | "sandbox"
  | "image_analysis"
> {
  extension_point?: "inference" | "workbench";
  renderer: "declarative" | "webview" | string;
  view_protocol?: "yoao-ui-view/v1" | string | null;
  methods?: string[];
  initial_method?: string | null;
  rpc_methods?: PluginUiMethodSummaryOut[];
  sandbox?: PluginUiSandboxMeta | null;
  image_analysis?: PluginUiImageAnalysisSpec | null;
}

export interface PluginUiPanelsDiscoveryPayload {
  panels: PluginUiPanelDiscoveryItem[];
  host_capabilities?: PluginUiHostCapabilities;
}

export interface PluginUiTaskSummaryRequest {
  task_id: string;
  panel_id: string;
  installation_revision: number;
  video_segment_id?: string | null;
  frame_index?: number | null;
  selected_annotation_ids?: string[];
}

export interface PluginUiSummaryItem {
  action_ref: string;
  label?: string | null;
  type?: string | null;
  frame_index?: number | null;
  track_id?: string | null;
  is_locked?: boolean | null;
  attributes: Record<string, unknown>;
}

export interface PluginUiActionTarget {
  ref: string;
  kind: "focus_annotation" | "seek_frame" | "invoke_rpc";
  annotation_id?: string | null;
  frame_index?: number | null;
  method?: string | null;
  input?: Record<string, unknown> | null;
  label_hint?: string | null;
}

export interface PluginUiTaskSummaryPayload {
  protocol: "yoao-task-summary/v1";
  context: PluginUiSupportedContext;
  mode: "annotate" | "review";
  task_file_type: "image" | "video";
  frame_index?: number | null;
  items: PluginUiSummaryItem[];
  truncated: boolean;
  total_count: number;
  returned_count: number;
  approved_fields: string[];
  approved_attributes: string[];
}

export interface PluginUiTaskSummaryResponse {
  installation_id: string;
  installation_revision: number;
  panel_id: string;
  context: PluginUiSupportedContext;
  summary: PluginUiTaskSummaryPayload;
  action_targets: PluginUiActionTarget[];
}

export interface SandboxActionRefHostButton {
  id: string;
  label: string;
  action_ref: string;
  kind?: undefined;
  style?: "default" | "primary" | "ghost";
  disabled?: boolean;
}

export interface SandboxAnalyzeImageHostButton {
  id: string;
  label: string;
  kind: "analyze_image";
  model_id: string;
  target: Record<string, string>;
  params: Record<string, unknown>;
  style?: "default" | "primary" | "ghost";
  disabled?: boolean;
}

export type SandboxHostActionButton = SandboxActionRefHostButton | SandboxAnalyzeImageHostButton;

export function detectClientSandboxTarget(): SandboxTargetPlatform {
  if (typeof globalThis !== "undefined" && "__YOAO_DESKTOP__" in globalThis) {
    return "desktop";
  }
  return "web";
}

export function isBridgeVersionCompatible(
  requiredVersion: string,
  hostVersion: string = PLUGIN_UI_SANDBOX_BRIDGE_VERSION,
): boolean {
  const reqMatch = /^(\d+)\.(\d+)$/.exec(requiredVersion);
  const hostMatch = /^(\d+)\.(\d+)$/.exec(hostVersion);
  if (!reqMatch || !hostMatch) return false;
  return (
    Number(reqMatch[1]) === Number(hostMatch[1]) && Number(hostMatch[2]) >= Number(reqMatch[2])
  );
}

const ALLOWED_NODE_TYPES = new Set([
  "section",
  "kv_list",
  "table",
  "metric_row",
  "form",
  "action_bar",
  "alert",
  "markdown",
]);

const ALLOWED_ACTION_KINDS = new Set(["focus_annotation", "seek_frame", "invoke_rpc"]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function validateAction(action: unknown, allowedMethods: Set<string>, path: string): string | null {
  if (!isRecord(action)) return `${path} 必须为对象`;
  const kind = action.kind;
  if (typeof kind !== "string" || !ALLOWED_ACTION_KINDS.has(kind)) {
    return `${path}.kind 不受支持（${String(kind)}）`;
  }
  if (typeof action.label !== "string" || !action.label.trim()) {
    return `${path}.label 不能为空`;
  }
  if (kind === "focus_annotation") {
    if (typeof action.annotation_id !== "string" || !action.annotation_id.trim()) {
      return `${path}.annotation_id 无效`;
    }
    if (
      action.frame_index !== undefined &&
      action.frame_index !== null &&
      (!Number.isInteger(action.frame_index) || (action.frame_index as number) < 0)
    ) {
      return `${path}.frame_index 无效`;
    }
    return null;
  }
  if (kind === "seek_frame") {
    if (!Number.isInteger(action.frame_index) || (action.frame_index as number) < 0) {
      return `${path}.frame_index 无效`;
    }
    return null;
  }
  if (typeof action.method !== "string" || !allowedMethods.has(action.method)) {
    return `${path}.method 未在当前面板声明`;
  }
  if (action.input !== undefined && !isRecord(action.input)) {
    return `${path}.input 必须为对象`;
  }
  return null;
}

function validateNodeTree(
  nodes: unknown,
  depth: number,
  counter: { count: number },
  allowedMethods: Set<string>,
  path: string,
): string | null {
  if (depth > PLUGIN_UI_MAX_DEPTH) {
    return `视图嵌套深度超过上限（最大 ${PLUGIN_UI_MAX_DEPTH} 层）`;
  }
  if (!Array.isArray(nodes) || nodes.length === 0) {
    return `${path} 必须包含至少一个节点`;
  }
  for (let i = 0; i < nodes.length; i += 1) {
    const node = nodes[i];
    const nodePath = `${path}[${i}]`;
    counter.count += 1;
    if (counter.count > PLUGIN_UI_MAX_NODES) {
      return `视图总节点数超过上限（最大 ${PLUGIN_UI_MAX_NODES} 个）`;
    }
    if (!isRecord(node) || typeof node.type !== "string" || !ALLOWED_NODE_TYPES.has(node.type)) {
      return `${nodePath} 包含不支持的节点类型`;
    }
    if (node.type === "section") {
      if (typeof node.title !== "string" || !node.title.trim()) {
        return `${nodePath}.title 不能为空`;
      }
      const childErr = validateNodeTree(
        node.children,
        depth + 1,
        counter,
        allowedMethods,
        `${nodePath}.children`,
      );
      if (childErr) return childErr;
    } else if (node.type === "action_bar") {
      if (!Array.isArray(node.actions) || node.actions.length === 0) {
        return `${nodePath}.actions 不能为空`;
      }
      for (let j = 0; j < node.actions.length; j += 1) {
        const err = validateAction(node.actions[j], allowedMethods, `${nodePath}.actions[${j}]`);
        if (err) return err;
      }
    } else if (node.type === "table") {
      if (!Array.isArray(node.columns) || node.columns.length === 0) {
        return `${nodePath}.columns 不能为空`;
      }
      if (node.rows !== undefined) {
        if (!Array.isArray(node.rows)) return `${nodePath}.rows 必须为数组`;
        for (let r = 0; r < node.rows.length; r += 1) {
          const row = node.rows[r];
          if (!isRecord(row) || typeof row.id !== "string" || !isRecord(row.cells)) {
            return `${nodePath}.rows[${r}] 格式无效`;
          }
          if (row.action !== undefined && row.action !== null) {
            const err = validateAction(row.action, allowedMethods, `${nodePath}.rows[${r}].action`);
            if (err) return err;
          }
        }
      }
    } else if (node.type === "form") {
      if (typeof node.method !== "string" || !allowedMethods.has(node.method)) {
        return `${nodePath}.method 未在当前面板声明`;
      }
      if (typeof node.submit_label !== "string" || !node.submit_label.trim()) {
        return `${nodePath}.submit_label 不能为空`;
      }
      if (!isRecord(node.schema)) {
        return `${nodePath}.schema 无效`;
      }
    } else if (node.type === "metric_row") {
      if (!Array.isArray(node.items) || node.items.length === 0) {
        return `${nodePath}.items 不能为空`;
      }
    } else if (node.type === "kv_list") {
      if (!Array.isArray(node.items) || node.items.length === 0) {
        return `${nodePath}.items 不能为空`;
      }
    } else if (node.type === "alert") {
      if (typeof node.title !== "string" || !node.title.trim()) {
        return `${nodePath}.title 不能为空`;
      }
    } else if (node.type === "markdown") {
      if (typeof node.content !== "string" || !node.content.trim()) {
        return `${nodePath}.content 不能为空`;
      }
    }
  }
  return null;
}

export function validatePluginUiView(
  view: unknown,
  allowedMethods: readonly string[],
): { ok: true; view: PluginUiViewV1 } | { ok: false; error: string } {
  if (!isRecord(view)) {
    return { ok: false, error: "插件视图响应不是有效 JSON 对象" };
  }
  if (view.protocol !== PLUGIN_UI_VIEW_PROTOCOL) {
    return {
      ok: false,
      error: `不支持的视图协议版本：${String(view.protocol ?? "未知")}`,
    };
  }
  const err = validateNodeTree(view.nodes, 1, { count: 0 }, new Set(allowedMethods), "nodes");
  if (err) {
    return { ok: false, error: err };
  }
  return { ok: true, view: view as PluginUiViewV1 };
}

export function isPluginPanelSupportedByHost(
  panel: PluginUiPanelDiscoveryItem,
  hostCapabilities?: PluginUiHostCapabilities | null,
  clientTarget: SandboxTargetPlatform = detectClientSandboxTarget(),
): boolean {
  if (panel.slot !== "workbench.inspector") return false;
  if (panel.renderer === "declarative") {
    return panel.view_protocol === PLUGIN_UI_VIEW_PROTOCOL;
  }
  if (panel.renderer === "webview") {
    const sb = panel.sandbox;
    if (!sb) return false;
    const enabled =
      clientTarget === "desktop"
        ? Boolean(hostCapabilities?.sandbox_desktop_enabled)
        : Boolean(hostCapabilities?.sandbox_web_enabled);
    if (!enabled) return false;
    if (!sb.targets.includes(clientTarget)) return false;
    const hostVer = hostCapabilities?.bridge_version ?? PLUGIN_UI_SANDBOX_BRIDGE_VERSION;
    if (!isBridgeVersionCompatible(sb.bridge_version, hostVer)) return false;
    const hostCaps = new Set(
      hostCapabilities?.capabilities ?? PLUGIN_UI_SANDBOX_SUPPORTED_CAPABILITIES,
    );
    if ((sb.required_capabilities ?? []).some((cap) => !hostCaps.has(cap))) return false;
    if (sb.data_source === "backend_rpc") {
      const hasRpc =
        panel.view_protocol === PLUGIN_UI_VIEW_PROTOCOL && (panel.methods?.length ?? 0) > 0;
      const hasImageAnalysis =
        (panel.image_analysis?.protocol ?? PLUGIN_UI_IMAGE_ANALYSIS_PROTOCOL) ===
          PLUGIN_UI_IMAGE_ANALYSIS_PROTOCOL && (panel.image_analysis?.models?.length ?? 0) > 0;
      return hasRpc || hasImageAnalysis;
    }
    return sb.data_source === "task_summary";
  }
  return false;
}

export function extractBackendViewForSandbox(
  view: PluginUiViewV1,
  allowedActions: readonly SandboxAllowedAction[],
  allowedMethods: readonly string[],
): {
  sandboxView: {
    protocol: "yoao-ui-view-summary/v1";
    title?: string | null;
    summary?: string | null;
    tables: Array<{
      title?: string | null;
      columns: Array<{ key: string; label: string; align?: string; mono?: boolean }>;
      rows: Array<{
        id: string;
        cells: Record<string, unknown>;
        action_ref?: string;
        tone?: string;
      }>;
    }>;
    action_refs: Array<{ ref: string; label: string; kind: string }>;
  };
  actionTargets: PluginUiActionTarget[];
} {
  const allowedActionSet = new Set(allowedActions);
  const allowedMethodSet = new Set(allowedMethods);
  const actionTargets: PluginUiActionTarget[] = [];
  const actionRefs: Array<{ ref: string; label: string; kind: string }> = [];
  const tables: Array<{
    title?: string | null;
    columns: Array<{ key: string; label: string; align?: string; mono?: boolean }>;
    rows: Array<{ id: string; cells: Record<string, unknown>; action_ref?: string; tone?: string }>;
  }> = [];

  const registerAction = (action: PluginUiActionV1 | null | undefined): string | undefined => {
    if (!action || !allowedActionSet.has(action.kind as SandboxAllowedAction)) return undefined;
    if (action.kind === "invoke_rpc" && !allowedMethodSet.has(action.method)) return undefined;
    const ref = `rpc_act_${actionTargets.length}`;
    if (action.kind === "focus_annotation") {
      actionTargets.push({
        ref,
        kind: "focus_annotation",
        annotation_id: action.annotation_id,
        frame_index: action.frame_index ?? null,
        label_hint: action.label,
      });
    } else if (action.kind === "seek_frame") {
      actionTargets.push({
        ref,
        kind: "seek_frame",
        frame_index: action.frame_index,
        label_hint: action.label,
      });
    } else if (action.kind === "invoke_rpc") {
      actionTargets.push({
        ref,
        kind: "invoke_rpc",
        method: action.method,
        input: (action.input as Record<string, unknown>) ?? {},
        label_hint: action.label,
      });
    }
    actionRefs.push({ ref, label: action.label, kind: action.kind });
    return ref;
  };

  const walk = (nodes: readonly PluginUiNodeV1[]) => {
    for (const node of nodes) {
      if (node.type === "section") {
        walk(node.children);
      } else if (node.type === "action_bar") {
        for (const act of node.actions) {
          registerAction(act as PluginUiActionV1);
        }
      } else if (node.type === "table") {
        tables.push({
          title: node.title ?? null,
          columns: node.columns.map((c) => ({
            key: c.key,
            label: c.label,
            align: c.align,
            mono: c.mono,
          })),
          rows: (node.rows ?? []).map((r) => ({
            id: r.id,
            cells: { ...(r.cells as Record<string, unknown>) },
            action_ref: registerAction(r.action as PluginUiActionV1 | undefined),
            tone: r.tone,
          })),
        });
      }
    }
  };
  walk(view.nodes);
  return {
    sandboxView: {
      protocol: "yoao-ui-view-summary/v1",
      title: view.title ?? null,
      summary: view.summary ?? null,
      tables,
      action_refs: actionRefs,
    },
    actionTargets,
  };
}

export interface PluginPanelContent {
  context: PluginUiSupportedContext;
  view: PluginUiViewV1 | null;
  payload: Record<string, unknown> | null;
  targets: readonly PluginUiActionTarget[];
  method: string | null;
  input: Record<string, unknown>;
}

export async function readPluginPanelContent(
  projectId: string,
  panel: PluginUiPanelDiscoveryItem,
  task: PluginUiTaskSummaryRequest,
  method: string | null,
  input: Record<string, unknown>,
  signal: AbortSignal,
): Promise<PluginPanelContent> {
  const { installation_id, installation_revision, panel_id, sandbox } = panel;
  const checkSource = (response: PluginUiTaskSummaryResponse | PluginUiRpcInvokeResponse) => {
    if (
      response.installation_id !== installation_id ||
      response.installation_revision !== installation_revision ||
      response.panel_id !== panel_id ||
      !panel.contexts.includes(response.context)
    ) {
      throw new Error("插件响应与当前面板不匹配，请刷新面板。");
    }
  };
  if (panel.renderer === "webview" && sandbox?.data_source === "task_summary") {
    const response = await pluginUiApi.readTaskSummary(projectId, installation_id, task, {
      signal,
    });
    checkSource(response);
    return {
      context: response.context,
      view: null,
      payload: { data_source: "task_summary", summary: response.summary },
      targets: response.action_targets,
      method: null,
      input,
    };
  }
  if (
    panel.renderer === "webview" &&
    sandbox?.data_source === "backend_rpc" &&
    !method &&
    panel.image_analysis
  ) {
    const imageContext = panel.contexts.find((ctx) => ctx.endsWith(":image")) ?? panel.contexts[0];
    return {
      context: imageContext,
      view: null,
      payload: {
        data_source: "image_analysis",
        image_analysis: {
          protocol: panel.image_analysis.protocol ?? PLUGIN_UI_IMAGE_ANALYSIS_PROTOCOL,
          output_types: panel.image_analysis.output_types ?? ["heatmap_2d"],
          models: panel.image_analysis.models,
        },
      },
      targets: [],
      method: null,
      input,
    };
  }
  if (!method || !panel.methods?.includes(method)) {
    throw new Error("当前面板未声明此只读方法。");
  }
  const response = await pluginUiApi.invokeRpc(
    projectId,
    installation_id,
    method,
    { ...task, input },
    { signal },
  );
  checkSource(response);
  if (response.method !== method) throw new Error("插件响应与当前方法不匹配，请刷新面板。");
  const checked = validatePluginUiView(response.view, panel.methods);
  if (!checked.ok)
    throw new Error(`插件返回了不兼容的视图，已阻止渲染与动作执行：${checked.error}`);
  const result = { context: response.context, method, input };
  if (panel.renderer === "webview" && sandbox) {
    const { sandboxView, actionTargets } = extractBackendViewForSandbox(
      checked.view,
      sandbox.allowed_actions ?? [],
      panel.methods,
    );
    return {
      ...result,
      view: null,
      payload: { data_source: "backend_rpc", view: sandboxView },
      targets: actionTargets,
    };
  }
  return { ...result, view: checked.view, payload: null, targets: [] };
}

export function hasPluginPanelAction(
  content: PluginPanelContent,
  action: PluginUiActionV1,
): boolean {
  const matches = (target: PluginUiActionTarget | PluginUiActionV1) => {
    switch (action.kind) {
      case "focus_annotation":
        return (
          target.kind === action.kind &&
          target.annotation_id === action.annotation_id &&
          (target.frame_index ?? null) === (action.frame_index ?? null)
        );
      case "seek_frame":
        return target.kind === action.kind && target.frame_index === action.frame_index;
      case "invoke_rpc":
        return (
          target.kind === action.kind &&
          target.method === action.method &&
          JSON.stringify(target.input ?? {}) === JSON.stringify(action.input ?? {})
        );
    }
  };
  if (!content.view) return content.targets.some(matches);
  const contains = (nodes: readonly PluginUiNodeV1[]): boolean =>
    nodes.some((node) => {
      if (node.type === "section") return contains(node.children);
      if (node.type === "action_bar") return node.actions.some(matches);
      if (node.type === "table") return node.rows?.some((row) => row.action && matches(row.action));
      return false;
    });
  return contains(content.view.nodes);
}

export function pluginPanelKey(
  panel: Pick<PluginUiPanelDiscoveryItem, "installation_id" | "panel_id">,
): string {
  return `${panel.installation_id}:${panel.panel_id}`;
}

export const pluginUiApi = {
  listPanels: (projectId: string, opts?: { signal?: AbortSignal }) =>
    apiClient.silentGet<PluginUiPanelsDiscoveryPayload>(
      `/projects/${encodeURIComponent(projectId)}/plugin-ui/panels`,
      { signal: opts?.signal, cache: "no-store" },
    ),
  readTaskSummary: (
    projectId: string,
    installationId: string,
    payload: PluginUiTaskSummaryRequest,
    opts?: { signal?: AbortSignal },
  ) =>
    apiClient.silentPost<PluginUiTaskSummaryResponse>(
      `/projects/${encodeURIComponent(projectId)}/plugins/${encodeURIComponent(installationId)}/summary`,
      payload,
      opts?.signal ? { signal: opts.signal } : undefined,
    ),
  fetchPanelScript: async (
    projectId: string,
    installationId: string,
    panelId: string,
    params: { installation_revision: number; target: SandboxTargetPlatform },
    opts?: { signal?: AbortSignal },
  ): Promise<{ scriptSource: string; sha256: string | null }> => {
    const qs = new URLSearchParams({
      installation_revision: String(params.installation_revision),
      target: params.target,
    });
    const res = await apiClient.silentGetResponse(
      `/projects/${encodeURIComponent(projectId)}/plugins/${encodeURIComponent(installationId)}/panels/${encodeURIComponent(panelId)}/script?${qs.toString()}`,
      { signal: opts?.signal, cache: "no-store" },
    );
    const sha256 = res.headers.get("X-Plugin-Script-SHA256");
    const scriptSource = await res.text();
    return { scriptSource, sha256 };
  },
  invokeRpc: (
    projectId: string,
    installationId: string,
    method: string,
    payload: PluginUiRpcInvokeRequest,
    opts?: { signal?: AbortSignal },
  ) =>
    apiClient.silentPost<PluginUiRpcInvokeResponse>(
      `/projects/${encodeURIComponent(projectId)}/plugins/${encodeURIComponent(installationId)}/rpc/${encodeURIComponent(method)}`,
      payload,
      opts?.signal ? { signal: opts.signal } : undefined,
    ),
  analyzeImage: (
    projectId: string,
    installationId: string,
    method: string,
    payload: PluginUiImageAnalysisRequest,
    opts?: { signal?: AbortSignal },
  ) =>
    apiClient.silentPost<PluginUiImageAnalysisResponse>(
      `/projects/${encodeURIComponent(projectId)}/plugins/${encodeURIComponent(installationId)}/image-analysis/${encodeURIComponent(method)}`,
      payload,
      opts?.signal ? { signal: opts.signal } : undefined,
    ),
  invokeProposal: (
    projectId: string,
    installationId: string,
    method: string,
    payload: PluginUiProposalInvokeRequest,
    opts?: { signal?: AbortSignal },
  ) => {
    const lockToken = getActiveTaskLockToken(payload.task_id);
    const headers: Record<string, string> = {};
    if (lockToken) headers["X-Task-Lock-Token"] = lockToken;
    return apiClient.silentPost<PluginUiProposalInvokeResponse>(
      `/projects/${encodeURIComponent(projectId)}/plugins/${encodeURIComponent(installationId)}/proposals/${encodeURIComponent(method)}`,
      payload,
      {
        ...(opts?.signal ? { signal: opts.signal } : {}),
        ...(Object.keys(headers).length > 0 ? { headers } : {}),
      },
    );
  },
  commitProposal: (
    taskId: string,
    payload: PluginUiProposalCommitRequest,
    opts?: { ifMatch?: string; signal?: AbortSignal },
  ) => {
    const lockToken = getActiveTaskLockToken(taskId);
    const headers: Record<string, string> = {
      "Idempotency-Key": payload.idempotency_key,
    };
    if (opts?.ifMatch) headers["If-Match"] = opts.ifMatch;
    if (lockToken) headers["X-Task-Lock-Token"] = lockToken;
    return apiClient.silentPost<PluginUiProposalCommitResponse>(
      `/tasks/${encodeURIComponent(taskId)}/plugin-proposals/commit`,
      payload,
      {
        headers,
        ...(opts?.signal ? { signal: opts.signal } : {}),
      },
    );
  },
};

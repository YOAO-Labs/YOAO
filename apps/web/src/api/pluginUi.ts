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
} from "./generated/types.gen";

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
export const PLUGIN_UI_MAX_DEPTH = 4;
export const PLUGIN_UI_MAX_NODES = 200;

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

export function isPluginPanelSupportedByHost(panel: PluginUiPanelDiscoveryOut): boolean {
  return (
    panel.slot === "workbench.inspector" &&
    panel.renderer === "declarative" &&
    panel.view_protocol === PLUGIN_UI_VIEW_PROTOCOL
  );
}

export function pluginPanelKey(
  panel: Pick<PluginUiPanelDiscoveryOut, "installation_id" | "panel_id">,
): string {
  return `${panel.installation_id}:${panel.panel_id}`;
}

export const pluginUiApi = {
  listPanels: (projectId: string, opts?: { signal?: AbortSignal }) =>
    apiClient.silentGet<PluginUiPanelsResponse>(
      `/projects/${encodeURIComponent(projectId)}/plugin-ui/panels`,
      opts?.signal ? { signal: opts.signal } : undefined,
    ),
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

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ApiError } from "../../../api/client";
import {
  isPluginPanelSupportedByHost,
  pluginPanelKey,
  pluginUiApi,
  validatePluginUiView,
  type PluginUiActionV1,
  type PluginUiPanelDiscoveryOut,
  type PluginUiSupportedContext,
  type PluginUiViewV1,
} from "../../../api/pluginUi";
import type { WorkspaceContext } from "../layout/workbenchLayoutSnapshot";

const CONTEXT_REFRESH_DEBOUNCE_MS = 120;

export interface WorkbenchPluginBridgeParams {
  userId: string | undefined;
  projectId: string | undefined;
  taskId: string | undefined;
  workspaceContext: WorkspaceContext;
  frameIndex?: number | null;
  videoSegmentId?: string | null;
  selectedAnnotationIds: readonly string[];
  panelVisible: boolean;
  onFocusAnnotation: (
    annotationId: string,
    frameIndex?: number | null,
  ) => Promise<boolean> | boolean;
  onSeekFrame: (frameIndex: number) => Promise<boolean> | boolean;
}

export interface WorkbenchPluginBridgeState {
  panelsLoading: boolean;
  panelsLoaded: boolean;
  discoveryError: string | null;
  availablePanels: readonly PluginUiPanelDiscoveryOut[];
  hasAvailablePanels: boolean;
  selectedPanelKey: string | null;
  activePanel: PluginUiPanelDiscoveryOut | null;
  activePanelSupported: boolean;
  sessionKey: string;
  view: PluginUiViewV1 | null;
  loading: boolean;
  error: string | null;
  actionNotice: string | null;
  revisionStale: boolean;
  selectPanel: (key: string) => void;
  refreshDiscovery: () => Promise<void>;
  retryCurrentPanel: () => void;
  invokeRpc: (method: string, input?: Record<string, unknown>) => void;
  executeAction: (action: PluginUiActionV1) => Promise<void>;
}

function isSupportedContext(ctx: WorkspaceContext): ctx is PluginUiSupportedContext {
  return (
    ctx === "annotate:image" ||
    ctx === "annotate:video" ||
    ctx === "review:image" ||
    ctx === "review:video"
  );
}

function isAbortError(err: unknown): boolean {
  return err instanceof DOMException && err.name === "AbortError";
}

function formatBridgeError(err: unknown): {
  message: string;
  isRevisionConflict: boolean;
  isRevoked: boolean;
} {
  if (err instanceof ApiError) {
    if (err.status === 409) {
      const code = err.code;
      if (code === "installation_revision_mismatch" || code === "installation_changed_in_flight") {
        return {
          message: err.message || "插件版本已更新或状态已变更，请刷新面板后重试。",
          isRevisionConflict: true,
          isRevoked: false,
        };
      }
      return {
        message: err.message || "插件实例当前不可用或已停用。",
        isRevisionConflict: true,
        isRevoked: true,
      };
    }
    if (err.status === 403) {
      return {
        message: err.message || "当前账号或项目无权调用该插件面板。",
        isRevisionConflict: false,
        isRevoked: true,
      };
    }
    if (err.status === 404) {
      return {
        message: err.message || "当前任务不可见或插件实例已移除。",
        isRevisionConflict: false,
        isRevoked: true,
      };
    }
    if (err.status === 504) {
      return {
        message: err.message || "插件面板响应超时，可稍后手动重试。",
        isRevisionConflict: false,
        isRevoked: false,
      };
    }
    return {
      message: err.message || `插件调用失败（HTTP ${err.status}）`,
      isRevisionConflict: false,
      isRevoked: false,
    };
  }
  return {
    message: err instanceof Error ? err.message : "加载插件面板失败，请手动重试。",
    isRevisionConflict: false,
    isRevoked: false,
  };
}

export function useWorkbenchPluginBridge(
  params: WorkbenchPluginBridgeParams,
): WorkbenchPluginBridgeState {
  const {
    userId,
    projectId,
    taskId,
    workspaceContext,
    frameIndex,
    videoSegmentId,
    selectedAnnotationIds,
    panelVisible,
    onFocusAnnotation,
    onSeekFrame,
  } = params;

  const [allPanels, setAllPanels] = useState<PluginUiPanelDiscoveryOut[]>([]);
  const [panelsLoading, setPanelsLoading] = useState(false);
  const [panelsLoaded, setPanelsLoaded] = useState(false);
  const [discoveryError, setDiscoveryError] = useState<string | null>(null);
  const [selectedPanelKey, setSelectedPanelKey] = useState<string | null>(null);

  const [view, setView] = useState<PluginUiViewV1 | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [actionNotice, setActionNotice] = useState<string | null>(null);
  const [revisionStale, setRevisionStale] = useState(false);
  const [sessionEpoch, setSessionEpoch] = useState(0);

  const discoveryAbortRef = useRef<AbortController | null>(null);
  const discoveryGenRef = useRef(0);
  const rpcAbortRef = useRef<AbortController | null>(null);
  const debounceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const sessionGenRef = useRef(0);
  const lastImmediateSessionRef = useRef<string | null>(null);

  const selectedIdsNormalized = useMemo(() => {
    if (!selectedAnnotationIds.length) return [] as string[];
    return [...new Set(selectedAnnotationIds)].sort();
  }, [selectedAnnotationIds]);
  const selectedIdsKey = selectedIdsNormalized.join(",");

  const invalidateRpcSession = useCallback((clearView: boolean) => {
    sessionGenRef.current += 1;
    if (debounceTimerRef.current !== null) {
      clearTimeout(debounceTimerRef.current);
      debounceTimerRef.current = null;
    }
    if (rpcAbortRef.current) {
      rpcAbortRef.current.abort();
      rpcAbortRef.current = null;
    }
    setLoading(false);
    setActionNotice(null);
    if (clearView) {
      setView(null);
      setError(null);
      setRevisionStale(false);
      setSessionEpoch((prev) => prev + 1);
    }
  }, []);

  const refreshDiscovery = useCallback(async () => {
    if (discoveryAbortRef.current) {
      discoveryAbortRef.current.abort();
      discoveryAbortRef.current = null;
    }
    discoveryGenRef.current += 1;
    const gen = discoveryGenRef.current;

    if (!userId || !projectId || !isSupportedContext(workspaceContext)) {
      setAllPanels([]);
      setPanelsLoading(false);
      setPanelsLoaded(true);
      setDiscoveryError(null);
      return;
    }

    const controller = new AbortController();
    discoveryAbortRef.current = controller;
    setPanelsLoading(true);
    setDiscoveryError(null);

    try {
      const response = await pluginUiApi.listPanels(projectId, { signal: controller.signal });
      if (discoveryGenRef.current !== gen || controller.signal.aborted) return;
      const items = Array.isArray(response?.panels) ? response.panels : [];
      setAllPanels(items);
      setPanelsLoaded(true);
    } catch (err) {
      if (isAbortError(err) || discoveryGenRef.current !== gen) return;
      setAllPanels([]);
      setPanelsLoaded(true);
      setDiscoveryError(err instanceof Error ? err.message : "获取可用插件面板失败");
    } finally {
      if (discoveryGenRef.current === gen) {
        if (discoveryAbortRef.current === controller) {
          discoveryAbortRef.current = null;
        }
        setPanelsLoading(false);
      }
    }
  }, [projectId, userId, workspaceContext]);

  useEffect(() => {
    invalidateRpcSession(true);
    setAllPanels([]);
    setPanelsLoaded(false);
    void refreshDiscovery();
    return () => {
      if (discoveryAbortRef.current) {
        discoveryAbortRef.current.abort();
        discoveryAbortRef.current = null;
      }
    };
  }, [invalidateRpcSession, refreshDiscovery]);

  const availablePanels = useMemo(() => {
    if (!isSupportedContext(workspaceContext)) return [] as PluginUiPanelDiscoveryOut[];
    return allPanels.filter(
      (panel) => Array.isArray(panel.contexts) && panel.contexts.includes(workspaceContext),
    );
  }, [allPanels, workspaceContext]);

  const hasAvailablePanels = availablePanels.length > 0;

  const effectiveSelectedKey = useMemo(() => {
    if (!availablePanels.length) return null;
    if (
      selectedPanelKey &&
      availablePanels.some((panel) => pluginPanelKey(panel) === selectedPanelKey)
    ) {
      return selectedPanelKey;
    }
    return pluginPanelKey(availablePanels[0]);
  }, [availablePanels, selectedPanelKey]);

  const activePanel = useMemo(() => {
    if (!effectiveSelectedKey) return null;
    return availablePanels.find((panel) => pluginPanelKey(panel) === effectiveSelectedKey) ?? null;
  }, [availablePanels, effectiveSelectedKey]);

  const activePanelSupported = useMemo(
    () => (activePanel ? isPluginPanelSupportedByHost(activePanel) : false),
    [activePanel],
  );

  const sessionKey = useMemo(() => {
    if (!userId || !projectId || !taskId || !activePanel) {
      return `none:${sessionEpoch}`;
    }
    return [
      userId,
      projectId,
      taskId,
      workspaceContext,
      activePanel.installation_id,
      String(activePanel.installation_revision),
      activePanel.panel_id,
      String(sessionEpoch),
    ].join(":");
  }, [activePanel, projectId, sessionEpoch, taskId, userId, workspaceContext]);

  const activePanelIdentityKey = useMemo(() => {
    if (!userId || !projectId || !activePanel) return null;
    return [
      userId,
      projectId,
      workspaceContext,
      activePanel.installation_id,
      String(activePanel.installation_revision),
      activePanel.panel_id,
    ].join(":");
  }, [activePanel, projectId, userId, workspaceContext]);

  const dispatchRpc = useCallback(
    async (
      panel: PluginUiPanelDiscoveryOut,
      method: string,
      input: Record<string, unknown>,
      gen: number,
    ) => {
      if (!projectId || !taskId) return;
      if (rpcAbortRef.current) {
        rpcAbortRef.current.abort();
      }
      const controller = new AbortController();
      rpcAbortRef.current = controller;
      setLoading(true);
      setError(null);
      setActionNotice(null);
      setRevisionStale(false);

      const isVideo = workspaceContext.endsWith(":video");
      try {
        const res = await pluginUiApi.invokeRpc(
          projectId,
          panel.installation_id,
          method,
          {
            task_id: taskId,
            panel_id: panel.panel_id,
            installation_revision: panel.installation_revision,
            ...(isVideo && typeof frameIndex === "number" ? { frame_index: frameIndex } : {}),
            ...(isVideo && videoSegmentId ? { video_segment_id: videoSegmentId } : {}),
            selected_annotation_ids: selectedIdsNormalized,
            input,
          },
          { signal: controller.signal },
        );
        if (sessionGenRef.current !== gen || controller.signal.aborted) return;

        const checked = validatePluginUiView(res?.view, panel.methods ?? []);
        if (!checked.ok) {
          setView(null);
          setError(`插件返回了不兼容的视图，已阻止渲染与动作执行：${checked.error}`);
          return;
        }
        setView(checked.view);
        setError(null);
      } catch (err) {
        if (isAbortError(err) || sessionGenRef.current !== gen) return;
        const formatted = formatBridgeError(err);
        setError(formatted.message);
        if (formatted.isRevoked) {
          setView(null);
          setSessionEpoch((prev) => prev + 1);
          void refreshDiscovery();
        } else if (formatted.isRevisionConflict) {
          setView(null);
          setRevisionStale(true);
          setSessionEpoch((prev) => prev + 1);
          void refreshDiscovery();
        }
      } finally {
        if (sessionGenRef.current === gen) {
          if (rpcAbortRef.current === controller) {
            rpcAbortRef.current = null;
          }
          setLoading(false);
        }
      }
    },
    [
      frameIndex,
      projectId,
      refreshDiscovery,
      selectedIdsNormalized,
      taskId,
      videoSegmentId,
      workspaceContext,
    ],
  );

  useEffect(() => {
    if (!panelVisible || !activePanel || !taskId || !projectId || !userId) {
      invalidateRpcSession(true);
      lastImmediateSessionRef.current = null;
      return;
    }
    if (!activePanelSupported) {
      invalidateRpcSession(true);
      lastImmediateSessionRef.current = null;
      return;
    }

    const identityChanged = lastImmediateSessionRef.current !== activePanelIdentityKey;
    lastImmediateSessionRef.current = activePanelIdentityKey;
    invalidateRpcSession(identityChanged);
    const gen = sessionGenRef.current;

    const delayMs = identityChanged ? 0 : CONTEXT_REFRESH_DEBOUNCE_MS;
    if (delayMs === 0) {
      void dispatchRpc(activePanel, activePanel.initial_method, {}, gen);
    } else {
      debounceTimerRef.current = setTimeout(() => {
        debounceTimerRef.current = null;
        if (sessionGenRef.current !== gen) return;
        void dispatchRpc(activePanel, activePanel.initial_method, {}, gen);
      }, delayMs);
    }

    return () => {
      sessionGenRef.current += 1;
      if (debounceTimerRef.current !== null) {
        clearTimeout(debounceTimerRef.current);
        debounceTimerRef.current = null;
      }
      if (rpcAbortRef.current) {
        rpcAbortRef.current.abort();
        rpcAbortRef.current = null;
      }
    };
  }, [
    activePanel,
    activePanelIdentityKey,
    activePanelSupported,
    dispatchRpc,
    frameIndex,
    invalidateRpcSession,
    panelVisible,
    projectId,
    selectedIdsKey,
    taskId,
    userId,
    videoSegmentId,
  ]);

  const selectPanel = useCallback(
    (key: string) => {
      invalidateRpcSession(true);
      lastImmediateSessionRef.current = null;
      setSelectedPanelKey(key);
    },
    [invalidateRpcSession],
  );

  const retryCurrentPanel = useCallback(() => {
    if (!panelVisible || !activePanel || !activePanelSupported || !taskId || !projectId) {
      void refreshDiscovery();
      return;
    }
    invalidateRpcSession(false);
    const gen = sessionGenRef.current;
    void dispatchRpc(activePanel, activePanel.initial_method, {}, gen);
  }, [
    activePanel,
    activePanelSupported,
    dispatchRpc,
    invalidateRpcSession,
    panelVisible,
    projectId,
    refreshDiscovery,
    taskId,
  ]);

  const invokeRpc = useCallback(
    (method: string, input: Record<string, unknown> = {}) => {
      if (!panelVisible || !activePanel || !activePanelSupported || !view) return;
      if (!activePanel.methods.includes(method)) {
        setActionNotice(`方法 ${method} 未在当前面板声明，已忽略。`);
        return;
      }
      invalidateRpcSession(false);
      const gen = sessionGenRef.current;
      void dispatchRpc(activePanel, method, input, gen);
    },
    [activePanel, activePanelSupported, dispatchRpc, invalidateRpcSession, panelVisible, view],
  );

  const executeAction = useCallback(
    async (action: PluginUiActionV1) => {
      if (!panelVisible || !activePanel || !activePanelSupported || !view) return;
      const gen = sessionGenRef.current;
      setActionNotice(null);

      if (action.kind === "invoke_rpc") {
        invokeRpc(action.method, (action.input as Record<string, unknown> | undefined) ?? {});
        return;
      }
      if (action.kind === "focus_annotation") {
        const ok = await onFocusAnnotation(action.annotation_id, action.frame_index ?? null);
        if (sessionGenRef.current !== gen) return;
        if (!ok) {
          setActionNotice("目标标注不在当前可见范围内，或当前存在未保存的编辑草稿。");
        }
        return;
      }
      if (action.kind === "seek_frame") {
        if (!workspaceContext.endsWith(":video")) {
          setActionNotice("仅视频任务支持跳转到指定帧。");
          return;
        }
        const ok = await onSeekFrame(action.frame_index);
        if (sessionGenRef.current !== gen) return;
        if (!ok) {
          setActionNotice("目标帧超出当前视频范围，或当前存在未保存的编辑草稿。");
        }
      }
    },
    [
      activePanel,
      activePanelSupported,
      invokeRpc,
      onFocusAnnotation,
      onSeekFrame,
      panelVisible,
      view,
      workspaceContext,
    ],
  );

  return {
    panelsLoading,
    panelsLoaded,
    discoveryError,
    availablePanels,
    hasAvailablePanels,
    selectedPanelKey: effectiveSelectedKey,
    activePanel,
    activePanelSupported,
    sessionKey,
    view,
    loading,
    error,
    actionNotice,
    revisionStale,
    selectPanel,
    refreshDiscovery,
    retryCurrentPanel,
    invokeRpc,
    executeAction,
  };
}

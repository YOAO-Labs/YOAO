import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ApiError } from "../../../api/client";
import {
  isPluginPanelSupportedByHost,
  pluginPanelKey,
  pluginUiApi,
  validatePluginUiView,
  type PluginUiActionV1,
  type PluginUiPanelDiscoveryOut,
  type PluginUiProposalCommitResponse,
  type PluginUiSupportedContext,
  type PluginUiViewV1,
  type ProposalBundleV1,
} from "../../../api/pluginUi";
import type { AnnotationResponse } from "../../../types";
import { randomId } from "../../../utils/id";
import type { WorkspaceContext } from "../layout/workbenchLayoutSnapshot";
import type { SamCandidateShape } from "../stage/image/imageStageTypes";

const CONTEXT_REFRESH_DEBOUNCE_MS = 120;

export interface ProposalCapturedSnapshot {
  requestId: string;
  sourceRevision: string;
  userId: string;
  projectId: string;
  taskId: string;
  workspaceContext: PluginUiSupportedContext;
  videoSegmentId: string | null;
  frameIndex: number | null;
  installationId: string;
  installationRevision: number;
  panelId: string;
  method: string;
  selectedAnnotationId: string | null;
  selectedAnnotationVersion: number | null;
  selectedAnnotationLabel: string | null;
  selectedAnnotationBeforeAttributes: Record<string, unknown> | null;
  editGeneration: number;
  navigationEpoch: number;
}

export interface PendingPluginProposal {
  bundle: ProposalBundleV1;
  proposalToken: string;
  captured: ProposalCapturedSnapshot;
  selectedCandidateIds: readonly string[];
  commitIdempotencyKey: string;
}

export interface WorkbenchPluginBridgeParams {
  userId: string | undefined;
  projectId: string | undefined;
  taskId: string | undefined;
  workspaceContext: WorkspaceContext;
  frameIndex?: number | null;
  videoSegmentId?: string | null;
  selectedAnnotationIds: readonly string[];
  annotations?: readonly AnnotationResponse[];
  canEdit?: boolean;
  panelVisible: boolean;
  onFocusAnnotation: (
    annotationId: string,
    frameIndex?: number | null,
  ) => Promise<boolean> | boolean;
  onSeekFrame: (frameIndex: number) => Promise<boolean> | boolean;
  onProposalCommitted?: (result: PluginUiProposalCommitResponse) => void;
  onProposalConflict?: () => void;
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
  canPropose: boolean;
  sessionKey: string;
  view: PluginUiViewV1 | null;
  loading: boolean;
  error: string | null;
  actionNotice: string | null;
  revisionStale: boolean;
  proposalLoading: boolean;
  proposalCommitting: boolean;
  proposalError: string | null;
  proposalNotice: string | null;
  pendingProposal: PendingPluginProposal | null;
  previewCandidates: readonly SamCandidateShape[];
  selectPanel: (key: string) => void;
  refreshDiscovery: () => Promise<void>;
  retryCurrentPanel: () => void;
  invokeRpc: (method: string, input?: Record<string, unknown>) => void;
  executeAction: (action: PluginUiActionV1) => Promise<void>;
  requestProposal: (method: string, input?: Record<string, unknown>) => Promise<void>;
  toggleProposalCandidate: (candidateId: string) => void;
  selectAllProposalCandidates: () => void;
  clearProposalCandidateSelection: () => void;
  confirmProposal: () => Promise<void>;
  discardProposal: () => void;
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

function buildAnnotationsFingerprint(annotations: readonly AnnotationResponse[]): string {
  if (!annotations.length) return "empty";
  return annotations
    .map(
      (a) =>
        `${a.id}:${a.version ?? 0}:${a.is_locked ? 1 : 0}:${a.class_name}:${JSON.stringify(a.attributes ?? {})}`,
    )
    .join("|");
}

function extractErrorReason(err: unknown): string | null {
  if (!(err instanceof ApiError)) return null;
  if (err.code) return err.code;
  const raw = err.detailRaw;
  if (raw && typeof raw === "object") {
    const rec = raw as Record<string, unknown>;
    if (typeof rec.reason === "string") return rec.reason;
    if (typeof rec.error_code === "string") return rec.error_code;
  }
  return null;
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
    annotations = [],
    canEdit = false,
    panelVisible,
    onFocusAnnotation,
    onSeekFrame,
    onProposalCommitted,
    onProposalConflict,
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

  const [proposalLoading, setProposalLoading] = useState(false);
  const [proposalCommitting, setProposalCommitting] = useState(false);
  const [proposalError, setProposalError] = useState<string | null>(null);
  const [proposalNotice, setProposalNotice] = useState<string | null>(null);
  const [pendingProposal, setPendingProposal] = useState<PendingPluginProposal | null>(null);

  const discoveryAbortRef = useRef<AbortController | null>(null);
  const discoveryGenRef = useRef(0);
  const rpcAbortRef = useRef<AbortController | null>(null);
  const proposalAbortRef = useRef<AbortController | null>(null);
  const debounceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const sessionGenRef = useRef(0);
  const proposalReqGenRef = useRef(0);
  const lastImmediateSessionRef = useRef<string | null>(null);

  const editGenerationRef = useRef(0);
  const navigationEpochRef = useRef(0);
  const lastAnnotationsFpRef = useRef<string | null>(null);
  const lastNavigationKeyRef = useRef<string | null>(null);
  const pendingProposalRef = useRef<PendingPluginProposal | null>(null);
  pendingProposalRef.current = pendingProposal;
  const proposalInFlightRef = useRef(false);

  const selectedIdsNormalized = useMemo(() => {
    if (!selectedAnnotationIds.length) return [] as string[];
    return [...new Set(selectedAnnotationIds)].sort();
  }, [selectedAnnotationIds]);
  const selectedIdsKey = selectedIdsNormalized.join(",");

  const primarySelectedAnnotation = useMemo(() => {
    if (!selectedAnnotationIds.length) return null;
    const firstId = selectedAnnotationIds[0];
    return annotations.find((ann) => ann.id === firstId) ?? null;
  }, [annotations, selectedAnnotationIds]);

  const annotationsFingerprint = useMemo(
    () => buildAnnotationsFingerprint(annotations),
    [annotations],
  );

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

  const canPropose = Boolean(
    canEdit &&
    workspaceContext.startsWith("annotate:") &&
    panelVisible &&
    activePanel &&
    activePanelSupported &&
    (activePanel.proposal_methods?.length ?? 0) > 0,
  );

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

  const liveNavigationKey = useMemo(
    () =>
      [
        userId ?? "",
        projectId ?? "",
        taskId ?? "",
        workspaceContext,
        videoSegmentId ?? "",
        frameIndex === null || frameIndex === undefined ? "" : String(frameIndex),
        primarySelectedAnnotation?.id ?? "",
        primarySelectedAnnotation?.version != null ? String(primarySelectedAnnotation.version) : "",
        activePanelIdentityKey ?? "",
        panelVisible ? "1" : "0",
      ].join("|"),
    [
      activePanelIdentityKey,
      frameIndex,
      panelVisible,
      primarySelectedAnnotation?.id,
      primarySelectedAnnotation?.version,
      projectId,
      taskId,
      userId,
      videoSegmentId,
      workspaceContext,
    ],
  );

  const invalidateProposalState = useCallback((staleNotice: string | null) => {
    proposalReqGenRef.current += 1;
    proposalInFlightRef.current = false;
    if (proposalAbortRef.current) {
      proposalAbortRef.current.abort();
      proposalAbortRef.current = null;
    }
    setProposalLoading(false);
    setProposalCommitting(false);
    setPendingProposal(null);
    setProposalError(null);
    setProposalNotice(staleNotice);
  }, []);

  useEffect(() => {
    if (lastAnnotationsFpRef.current === null) {
      lastAnnotationsFpRef.current = annotationsFingerprint;
      return;
    }
    if (lastAnnotationsFpRef.current !== annotationsFingerprint) {
      lastAnnotationsFpRef.current = annotationsFingerprint;
      editGenerationRef.current += 1;
      if (pendingProposalRef.current || proposalInFlightRef.current) {
        invalidateProposalState("画布已变更，请重新生成");
      }
    }
  }, [annotationsFingerprint, invalidateProposalState]);

  useEffect(() => {
    if (lastNavigationKeyRef.current === null) {
      lastNavigationKeyRef.current = liveNavigationKey;
      return;
    }
    if (lastNavigationKeyRef.current !== liveNavigationKey) {
      lastNavigationKeyRef.current = liveNavigationKey;
      navigationEpochRef.current += 1;
      if (pendingProposalRef.current || proposalInFlightRef.current) {
        invalidateProposalState(panelVisible ? "画布已变更，请重新生成" : null);
      } else if (!panelVisible) {
        setProposalNotice(null);
        setProposalError(null);
      }
    }
  }, [invalidateProposalState, liveNavigationKey, panelVisible]);

  useEffect(() => {
    if (!canPropose && (pendingProposalRef.current || proposalInFlightRef.current)) {
      invalidateProposalState(null);
    }
  }, [canPropose, invalidateProposalState]);

  const invalidateRpcSession = useCallback(
    (clearView: boolean) => {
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
        invalidateProposalState(null);
        setView(null);
        setError(null);
        setRevisionStale(false);
        setSessionEpoch((prev) => prev + 1);
      }
    },
    [invalidateProposalState],
  );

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
          invalidateProposalState(null);
          setSessionEpoch((prev) => prev + 1);
          void refreshDiscovery();
        } else if (formatted.isRevisionConflict) {
          setView(null);
          invalidateProposalState(null);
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
      invalidateProposalState,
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

  const isSnapshotStillFresh = useCallback(
    (snap: ProposalCapturedSnapshot): boolean => {
      if (!canPropose || !activePanel || !userId || !projectId || !taskId) return false;
      if (
        snap.userId !== userId ||
        snap.projectId !== projectId ||
        snap.taskId !== taskId ||
        snap.workspaceContext !== workspaceContext ||
        snap.installationId !== activePanel.installation_id ||
        snap.installationRevision !== activePanel.installation_revision ||
        snap.panelId !== activePanel.panel_id
      ) {
        return false;
      }
      const curSeg = workspaceContext.endsWith(":video") ? (videoSegmentId ?? null) : null;
      const curFrame = workspaceContext.endsWith(":video") ? (frameIndex ?? null) : null;
      if (snap.videoSegmentId !== curSeg || snap.frameIndex !== curFrame) {
        return false;
      }
      if (
        snap.editGeneration !== editGenerationRef.current ||
        snap.navigationEpoch !== navigationEpochRef.current
      ) {
        return false;
      }
      if (snap.selectedAnnotationId !== (primarySelectedAnnotation?.id ?? null)) {
        return false;
      }
      if (snap.selectedAnnotationVersion !== (primarySelectedAnnotation?.version ?? null)) {
        return false;
      }
      return true;
    },
    [
      activePanel,
      canPropose,
      frameIndex,
      primarySelectedAnnotation?.id,
      primarySelectedAnnotation?.version,
      projectId,
      taskId,
      userId,
      videoSegmentId,
      workspaceContext,
    ],
  );

  const requestProposal = useCallback(
    async (method: string, input: Record<string, unknown> = {}) => {
      if (!canPropose || !activePanel || !userId || !projectId || !taskId) {
        setProposalError("当前上下文不支持发起写提案。");
        return;
      }
      if (!isSupportedContext(workspaceContext) || !workspaceContext.startsWith("annotate:")) {
        setProposalError("审核模式禁止发起或提交插件提案。");
        return;
      }
      if (!(activePanel.proposal_methods ?? []).includes(method)) {
        setProposalError(`提案方法 ${method} 未获当前面板授权。`);
        return;
      }

      if (proposalAbortRef.current) {
        proposalAbortRef.current.abort();
      }
      const controller = new AbortController();
      proposalAbortRef.current = controller;
      proposalReqGenRef.current += 1;
      const reqGen = proposalReqGenRef.current;
      proposalInFlightRef.current = true;

      const isVideo = workspaceContext.endsWith(":video");
      const requestId = randomId();
      const captured: ProposalCapturedSnapshot = {
        requestId,
        sourceRevision: [
          userId,
          projectId,
          taskId,
          workspaceContext,
          isVideo ? (videoSegmentId ?? "-") : "-",
          isVideo && typeof frameIndex === "number" ? String(frameIndex) : "-",
          activePanel.installation_id,
          String(activePanel.installation_revision),
          primarySelectedAnnotation?.id ?? "-",
          primarySelectedAnnotation?.version != null
            ? String(primarySelectedAnnotation.version)
            : "-",
          String(editGenerationRef.current),
          String(navigationEpochRef.current),
        ].join(":"),
        userId,
        projectId,
        taskId,
        workspaceContext,
        videoSegmentId: isVideo ? (videoSegmentId ?? null) : null,
        frameIndex: isVideo && typeof frameIndex === "number" ? frameIndex : null,
        installationId: activePanel.installation_id,
        installationRevision: activePanel.installation_revision,
        panelId: activePanel.panel_id,
        method,
        selectedAnnotationId: primarySelectedAnnotation?.id ?? null,
        selectedAnnotationVersion: primarySelectedAnnotation?.version ?? null,
        selectedAnnotationLabel: primarySelectedAnnotation?.class_name ?? null,
        selectedAnnotationBeforeAttributes: primarySelectedAnnotation
          ? { ...(primarySelectedAnnotation.attributes ?? {}) }
          : null,
        editGeneration: editGenerationRef.current,
        navigationEpoch: navigationEpochRef.current,
      };

      setProposalLoading(true);
      setProposalError(null);
      setProposalNotice(null);
      setPendingProposal(null);

      try {
        const res = await pluginUiApi.invokeProposal(
          projectId,
          activePanel.installation_id,
          method,
          {
            task_id: taskId,
            panel_id: activePanel.panel_id,
            installation_revision: activePanel.installation_revision,
            request_id: captured.requestId,
            source_revision: captured.sourceRevision,
            ...(isVideo && captured.videoSegmentId
              ? { video_segment_id: captured.videoSegmentId }
              : {}),
            ...(isVideo && typeof captured.frameIndex === "number"
              ? { frame_index: captured.frameIndex }
              : {}),
            ...(captured.selectedAnnotationId
              ? {
                  selected_annotation_id: captured.selectedAnnotationId,
                  ...(captured.selectedAnnotationVersion != null
                    ? { selected_annotation_version: captured.selectedAnnotationVersion }
                    : {}),
                }
              : {}),
            input,
          },
          { signal: controller.signal },
        );
        if (proposalReqGenRef.current !== reqGen || controller.signal.aborted) return;

        if (!isSnapshotStillFresh(captured)) {
          setPendingProposal(null);
          setProposalNotice("画布已变更，请重新生成");
          return;
        }
        const bundle = res.proposal as ProposalBundleV1;
        if (
          bundle.request_id !== captured.requestId ||
          bundle.source_revision !== captured.sourceRevision
        ) {
          setProposalError("提案响应与发起快照不匹配，已拒绝预览。");
          return;
        }
        const initialSelection =
          bundle.kind === "propose_candidates" ? bundle.candidates.map((c) => c.id) : [];
        setPendingProposal({
          bundle,
          proposalToken: res.proposal_token,
          captured,
          selectedCandidateIds: initialSelection,
          commitIdempotencyKey: randomId(),
        });
      } catch (err) {
        if (isAbortError(err) || proposalReqGenRef.current !== reqGen) return;
        const reason = extractErrorReason(err);
        if (reason === "version_mismatch") {
          setProposalNotice("画布已变更，请重新生成");
          onProposalConflict?.();
          return;
        }
        const formatted = formatBridgeError(err);
        setProposalError(formatted.message);
        if (formatted.isRevoked || formatted.isRevisionConflict) {
          invalidateRpcSession(true);
          void refreshDiscovery();
        }
      } finally {
        if (proposalReqGenRef.current === reqGen) {
          proposalInFlightRef.current = false;
          if (proposalAbortRef.current === controller) {
            proposalAbortRef.current = null;
          }
          setProposalLoading(false);
        }
      }
    },
    [
      activePanel,
      canPropose,
      frameIndex,
      invalidateRpcSession,
      isSnapshotStillFresh,
      onProposalConflict,
      primarySelectedAnnotation,
      projectId,
      refreshDiscovery,
      taskId,
      userId,
      videoSegmentId,
      workspaceContext,
    ],
  );

  const toggleProposalCandidate = useCallback((candidateId: string) => {
    setPendingProposal((prev) => {
      if (!prev || prev.bundle.kind !== "propose_candidates") return prev;
      const set = new Set(prev.selectedCandidateIds);
      if (set.has(candidateId)) set.delete(candidateId);
      else set.add(candidateId);
      return { ...prev, selectedCandidateIds: Array.from(set) };
    });
  }, []);

  const selectAllProposalCandidates = useCallback(() => {
    setPendingProposal((prev) => {
      if (!prev || prev.bundle.kind !== "propose_candidates") return prev;
      return { ...prev, selectedCandidateIds: prev.bundle.candidates.map((c) => c.id) };
    });
  }, []);

  const clearProposalCandidateSelection = useCallback(() => {
    setPendingProposal((prev) => {
      if (!prev || prev.bundle.kind !== "propose_candidates") return prev;
      return { ...prev, selectedCandidateIds: [] };
    });
  }, []);

  const discardProposal = useCallback(() => {
    invalidateProposalState(null);
  }, [invalidateProposalState]);

  const confirmProposal = useCallback(async () => {
    const current = pendingProposalRef.current;
    if (!current || proposalCommitting) return;
    if (!isSnapshotStillFresh(current.captured)) {
      invalidateProposalState("画布已变更，请重新生成");
      return;
    }
    if (current.bundle.kind === "propose_candidates" && current.selectedCandidateIds.length === 0) {
      setProposalError("请至少选择一条候选后再确认采纳。");
      return;
    }
    if (
      current.bundle.kind === "patch_selected_attributes" &&
      current.captured.selectedAnnotationVersion == null
    ) {
      invalidateProposalState("画布已变更，请重新生成");
      return;
    }

    setProposalCommitting(true);
    setProposalError(null);
    setProposalNotice(null);

    try {
      const ifMatch =
        current.bundle.kind === "patch_selected_attributes"
          ? `W/"${current.captured.selectedAnnotationVersion}"`
          : undefined;
      const result = await pluginUiApi.commitProposal(
        current.captured.taskId,
        {
          installation_id: current.captured.installationId,
          installation_revision: current.captured.installationRevision,
          panel_id: current.captured.panelId,
          method: current.captured.method,
          proposal_token: current.proposalToken,
          proposal: current.bundle,
          ...(current.bundle.kind === "propose_candidates"
            ? { selected_candidate_ids: [...current.selectedCandidateIds] }
            : {}),
          ...(current.captured.videoSegmentId
            ? { video_segment_id: current.captured.videoSegmentId }
            : {}),
          ...(typeof current.captured.frameIndex === "number"
            ? { frame_index: current.captured.frameIndex }
            : {}),
          idempotency_key: current.commitIdempotencyKey,
        },
        { ifMatch },
      );

      setPendingProposal(null);
      setProposalCommitting(false);
      setProposalNotice(
        result.kind === "patch_selected_attributes"
          ? "已应用属性修改（支持撤销与重做）。"
          : `已采纳 ${result.created_annotations?.length ?? 0} 条候选（支持撤销与重做）。`,
      );
      onProposalCommitted?.(result);

      if (activePanel && panelVisible) {
        const gen = sessionGenRef.current + 1;
        sessionGenRef.current = gen;
        void dispatchRpc(activePanel, activePanel.initial_method, {}, gen);
      }
    } catch (err) {
      setProposalCommitting(false);
      const reason = extractErrorReason(err);
      if (err instanceof ApiError && err.status === 409 && reason === "version_mismatch") {
        setPendingProposal(null);
        setProposalError("标注已被其他会话修改（版本冲突），已保留当前编辑，请重新生成提案。");
        onProposalConflict?.();
        return;
      }
      if (
        err instanceof ApiError &&
        (err.status === 409 || err.status === 403) &&
        (reason === "installation_unavailable" ||
          reason === "proposal_method_not_authorized" ||
          reason === "proposal_provenance_mismatch")
      ) {
        setPendingProposal(null);
        setProposalError(err.message || "插件已停用或撤权，提案无法提交。");
        void refreshDiscovery();
        return;
      }
      setProposalError(
        err instanceof Error
          ? `提交未确认：${err.message}（保留相同幂等键，可安全重试核对结果）`
          : "提交超时或网络异常，未记为成功；可重试核对原操作结果。",
      );
    }
  }, [
    activePanel,
    dispatchRpc,
    invalidateProposalState,
    isSnapshotStillFresh,
    onProposalCommitted,
    onProposalConflict,
    panelVisible,
    proposalCommitting,
    refreshDiscovery,
  ]);

  const previewCandidates = useMemo<SamCandidateShape[]>(() => {
    if (!pendingProposal || pendingProposal.bundle.kind !== "propose_candidates") {
      return [];
    }
    const selectedSet = new Set(pendingProposal.selectedCandidateIds);
    const out: SamCandidateShape[] = [];
    for (const cand of pendingProposal.bundle.candidates) {
      if (!selectedSet.has(cand.id)) continue;
      if (cand.geometry.type === "bbox") {
        out.push({
          id: `plugin-proposal-${cand.id}`,
          type: "rectanglelabels",
          bbox: {
            x: cand.geometry.x,
            y: cand.geometry.y,
            width: cand.geometry.w,
            height: cand.geometry.h,
          },
        });
      } else if (cand.geometry.type === "polygon") {
        out.push({
          id: `plugin-proposal-${cand.id}`,
          type: "polygonlabels",
          points: cand.geometry.points.map((p) => [p[0], p[1]] as [number, number]),
        });
      }
    }
    return out;
  }, [pendingProposal]);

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
    canPropose,
    sessionKey,
    view,
    loading,
    error,
    actionNotice,
    revisionStale,
    proposalLoading,
    proposalCommitting,
    proposalError,
    proposalNotice,
    pendingProposal,
    previewCandidates,
    selectPanel,
    refreshDiscovery,
    retryCurrentPanel,
    invokeRpc,
    executeAction,
    requestProposal,
    toggleProposalCandidate,
    selectAllProposalCandidates,
    clearProposalCandidateSelection,
    confirmProposal,
    discardProposal,
  };
}

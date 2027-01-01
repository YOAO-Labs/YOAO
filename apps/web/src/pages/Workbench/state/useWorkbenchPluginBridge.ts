import {
  useCallback,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type SetStateAction,
} from "react";
import { replaceEqualDeep } from "@tanstack/react-query";
import { ApiError } from "../../../api/client";
import {
  PLUGIN_UI_HEATMAP_COLORMAPS,
  detectClientSandboxTarget,
  hasPluginPanelAction,
  isPluginPanelSupportedByHost,
  pluginPanelKey,
  pluginUiApi,
  readPluginPanelContent,
  resolveImageAnalysisTarget,
  sameImageAnalysisTarget,
  type Heatmap2DData,
  type Heatmap2DStats,
  type HeatmapColormap,
  type PluginPanelContent,
  type PluginUiActionTarget,
  type PluginUiActionV1,
  type PluginUiHostCapabilities,
  type PluginUiImageAnalysisBinding,
  type PluginUiPanelDiscoveryItem,
  type PluginUiProposalCommitResponse,
  type PluginUiSupportedContext,
  type PluginUiViewV1,
  type ProposalBundleV1,
  type ProposalCandidateItemV1,
  type SandboxHeatmapDisplayDirective,
} from "../../../api/pluginUi";
import { nativeMaskAcceptance } from "../../../hooks/useAcceptNativeMaskCandidate";
import type { PendingMaskCandidate } from "./useInteractiveAI";
import { useAuthStore } from "../../../stores/authStore";
import type { AnnotationResponse } from "../../../types";
import { randomId } from "../../../utils/id";
import {
  MAX_PLUGIN_HOST_TAB_ORDER,
  type WorkspaceContext,
  type WorkspacePluginHostState,
} from "../layout/workbenchLayoutSnapshot";

const CONTEXT_REFRESH_DEBOUNCE_MS = 120;
const NO_PANELS: readonly PluginUiPanelDiscoveryItem[] = [];
const NO_ANNOTATIONS: readonly AnnotationResponse[] = [];
const NO_ACTION_TARGETS: readonly PluginUiActionTarget[] = [];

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
  panelTitle?: string;
  pluginDisplayName?: string;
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
  selectionLocked?: boolean;
}

export interface HeatmapDisplayState {
  visible: boolean;
  colormap: HeatmapColormap;
  opacity: number;
}

export interface ActivePluginHeatmap {
  ownerId: string;
  ownerPanelKey: string;
  resultRef: string;
  binding: PluginUiImageAnalysisBinding;
  heatmap: Heatmap2DData;
  stats: Heatmap2DStats;
  summary: string | null;
  display: HeatmapDisplayState;
}

export interface PluginImageAnalysisSessionState {
  status: "idle" | "running" | "ready" | "error";
  error: string | null;
  activeResult: {
    result_ref: string;
    model_id: string;
    target: Record<string, string>;
    summary: string | null;
    stats: Heatmap2DStats;
  } | null;
  display: HeatmapDisplayState | null;
}

export interface RunImageAnalysisInput {
  model_id: string;
  target: Record<string, string>;
  params?: Record<string, unknown>;
}

export interface WorkbenchPluginBridgeParams {
  userId: string | undefined;
  projectId: string | undefined;
  taskId: string | undefined;
  displayedImageSha256?: string | null;
  workspaceContext: WorkspaceContext;
  frameIndex?: number | null;
  videoSegmentId?: string | null;
  selectedAnnotationIds: readonly string[];
  annotations?: readonly AnnotationResponse[];
  canEdit?: boolean;
  panelVisible: boolean;
  detachedPanelKeys?: readonly string[];
  pluginHost?: WorkspacePluginHostState;
  onPluginHostChange?: (state: WorkspacePluginHostState) => void;
  onFocusAnnotation: (
    annotationId: string,
    frameIndex?: number | null,
  ) => Promise<boolean> | boolean;
  onSeekFrame: (frameIndex: number) => Promise<boolean> | boolean;
  nativeMask?: PendingMaskCandidate;
  onNativeMaskAccepted?: () => void;
  onProposalCommitted?: (result: PluginUiProposalCommitResponse) => void;
  onProposalConflict?: () => void;
  onProposalReconcile?: () => void;
}

export interface WorkbenchPluginBridgeState extends PluginPanelSession {
  panelsLoaded: boolean;
  availablePanels: readonly PluginUiPanelDiscoveryItem[];
  hasAvailablePanels: boolean;
  selectedPanelKey: string | null;
  previewCandidates: readonly ProposalCandidateItemV1[];
  activeHeatmaps: readonly ActivePluginHeatmap[];
  sharedContext: PluginSessionContext;
  selectPanel: (key: string) => void;
}

interface PluginHostArbiter {
  slot: { owner: string; proposal: PendingPluginProposal | null } | null;
  claim: (id: string) => boolean;
  update: (id: string, next: SetStateAction<PendingPluginProposal | null>) => void;
  beginNavigation: (id: string, controller: AbortController) => boolean;
  heatmaps: ReadonlyMap<string, ActivePluginHeatmap>;
  setHeatmap: (id: string, next: ActivePluginHeatmap | null) => void;
  updateHeatmapDisplay: (id: string, resultRef: string, display: HeatmapDisplayState) => boolean;
}

interface PluginSessionContext {
  params: WorkbenchPluginBridgeParams;
  authSession: string | null;
  discoveryScope: string;
  hostCapabilities: PluginUiHostCapabilities | null;
  refreshDiscovery: () => Promise<void>;
  panelsLoading: boolean;
  discoveryError: string | null;
  arbiter: PluginHostArbiter;
}

export interface PluginPanelSession {
  activePanel: PluginUiPanelDiscoveryItem | null;
  panelsLoading: boolean;
  discoveryError: string | null;
  hostCapabilities: PluginUiHostCapabilities | null;
  activePanelSupported: boolean;
  canPropose: boolean;
  sessionKey: string;
  sessionEpoch: number;
  view: PluginUiViewV1 | null;
  sandboxScriptSource: string | null;
  sandboxScriptLoading: boolean;
  sandboxScriptError: string | null;
  sandboxContextPayload: Record<string, unknown> | null;
  sandboxActionTargets: readonly PluginUiActionTarget[];
  loading: boolean;
  error: string | null;
  actionNotice: string | null;
  revisionStale: boolean;
  proposalLoading: boolean;
  proposalCommitting: boolean;
  proposalError: string | null;
  proposalNotice: string | null;
  pendingProposal: PendingPluginProposal | null;
  proposalBlocked: boolean;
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
  imageAnalysisState: PluginImageAnalysisSessionState | null;
  runImageAnalysis: (input: RunImageAnalysisInput) => Promise<void>;
  updateHeatmapDisplay: (directive: SandboxHeatmapDisplayDirective | null) => void;
  clearHeatmap: () => void;
}

function isSupportedContext(ctx: WorkspaceContext): ctx is PluginUiSupportedContext {
  return (
    ctx === "annotate:image" ||
    ctx === "annotate:video" ||
    ctx === "review:image" ||
    ctx === "review:video"
  );
}

function matchesImageVersion(version: string, sha256: string): boolean {
  return version.slice(0, 64) === sha256 && /^:r\d+$/.test(version.slice(64));
}

function isAbortError(err: unknown): boolean {
  return err instanceof DOMException && err.name === "AbortError";
}

interface PanelFailure {
  message: string;
  isRevisionConflict: boolean;
  isRevoked: boolean;
}

function formatBridgeError(err: unknown): PanelFailure {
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
    if (err.status === 401 || err.status === 403) {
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
        `${a.id}:${a.version ?? 0}:${a.is_locked ? 1 : 0}:${a.class_name}:${JSON.stringify(a.attributes ?? {})}:${JSON.stringify(a.geometry)}`,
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

function usePluginHostArbiter(): PluginHostArbiter {
  const owner = useRef<string | null>(null);
  const navigation = useRef<AbortController | null>(null);
  const [slot, setSlot] = useState<PluginHostArbiter["slot"]>(null);
  const claim = useCallback((id: string) => {
    if (owner.current !== null && owner.current !== id) return false;
    navigation.current?.abort();
    owner.current = id;
    setSlot({ owner: id, proposal: null });
    return true;
  }, []);
  const update = useCallback((id: string, next: SetStateAction<PendingPluginProposal | null>) => {
    if (owner.current !== id) return;
    if (next === null) {
      owner.current = null;
      setSlot(null);
      return;
    }
    setSlot((prev) => {
      if (prev?.owner !== id) return prev;
      const proposal = typeof next === "function" ? next(prev.proposal) : next;
      return proposal === prev.proposal ? prev : { owner: id, proposal };
    });
  }, []);

  const [heatmaps, setHeatmaps] = useState<ReadonlyMap<string, ActivePluginHeatmap>>(
    () => new Map(),
  );
  const setHeatmap = useCallback((id: string, next: ActivePluginHeatmap | null) => {
    setHeatmaps((prev) => {
      if (next === null) {
        if (!prev.has(id)) return prev;
        const copy = new Map(prev);
        copy.delete(id);
        return copy;
      }
      const copy = new Map(prev);
      copy.set(id, next);
      return copy;
    });
  }, []);
  const updateHeatmapDisplay = useCallback(
    (id: string, resultRef: string, display: HeatmapDisplayState) => {
      let updated = false;
      setHeatmaps((prev) => {
        const current = prev.get(id);
        if (!current || current.resultRef !== resultRef) return prev;
        updated = true;
        if (
          current.display.visible === display.visible &&
          current.display.colormap === display.colormap &&
          current.display.opacity === display.opacity
        ) {
          return prev;
        }
        const copy = new Map(prev);
        copy.set(id, { ...current, display });
        return copy;
      });
      return updated;
    },
    [],
  );

  const beginNavigation = useCallback((id: string, controller: AbortController) => {
    if (owner.current !== null && owner.current !== id) return false;
    navigation.current?.abort();
    navigation.current = controller;
    return true;
  }, []);
  return {
    slot,
    claim,
    update,
    beginNavigation,
    heatmaps,
    setHeatmap,
    updateHeatmapDisplay,
  };
}

export function useWorkbenchPluginBridge(
  params: WorkbenchPluginBridgeParams,
): WorkbenchPluginBridgeState {
  const { userId, projectId, workspaceContext, detachedPanelKeys, pluginHost, onPluginHostChange } =
    params;
  const authSession = useAuthStore((state) => state.sessionId);
  const discoveryScope = JSON.stringify([authSession, userId, projectId, workspaceContext]);
  const [discovered, setDiscovered] = useState<{
    scope: string;
    panels: PluginUiPanelDiscoveryItem[];
    hostCapabilities: PluginUiHostCapabilities | null;
  } | null>(null);
  const allPanels = discovered?.scope === discoveryScope ? discovered.panels : NO_PANELS;
  const hostCapabilities =
    discovered?.scope === discoveryScope ? discovered.hostCapabilities : null;
  const [panelsLoading, setPanelsLoading] = useState(false);
  const [panelsLoaded, setPanelsLoaded] = useState(false);
  const [discoveryError, setDiscoveryError] = useState<string | null>(null);
  const [localSelection, setLocalSelection] = useState<{ scope: string; key: string } | null>(null);
  const discoveryAbortRef = useRef<AbortController | null>(null);

  const refreshDiscovery = useCallback(async () => {
    if (useAuthStore.getState().sessionId !== authSession) return;
    discoveryAbortRef.current?.abort();

    if (!userId || !projectId || !isSupportedContext(workspaceContext)) {
      setDiscovered(null);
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
      if (controller.signal.aborted || useAuthStore.getState().sessionId !== authSession) return;
      setDiscovered((previous) => {
        const byKey = new Map(
          previous?.scope === discoveryScope
            ? previous.panels.map((panel) => [pluginPanelKey(panel), panel] as const)
            : [],
        );
        const panels = response.panels.map((panel) => {
          const previousPanel = byKey.get(pluginPanelKey(panel));
          if (
            !previousPanel ||
            previousPanel.installation_revision !== panel.installation_revision
          ) {
            return panel;
          }
          const prior = previousPanel.image_analysis;
          return replaceEqualDeep(prior, panel.image_analysis) === prior ? previousPanel : panel;
        });
        return {
          scope: discoveryScope,
          panels,
          hostCapabilities: response.host_capabilities ?? null,
        };
      });
      setPanelsLoaded(true);
    } catch (err) {
      if (isAbortError(err) || controller.signal.aborted) return;
      if (formatBridgeError(err).isRevoked) setDiscovered(null);
      setPanelsLoaded(true);
      setDiscoveryError(err instanceof Error ? err.message : "获取可用插件面板失败");
    } finally {
      if (discoveryAbortRef.current === controller) {
        discoveryAbortRef.current = null;
        setPanelsLoading(false);
      }
    }
  }, [authSession, discoveryScope, projectId, userId, workspaceContext]);

  useLayoutEffect(() => {
    setDiscovered(null);
    setPanelsLoaded(false);
    void refreshDiscovery();
    return () => {
      discoveryAbortRef.current?.abort();
      discoveryAbortRef.current = null;
    };
  }, [refreshDiscovery]);

  const tabOrder = pluginHost?.tabOrder;
  const availablePanels = useMemo(() => {
    if (!isSupportedContext(workspaceContext)) return NO_PANELS;
    const panels: PluginUiPanelDiscoveryItem[] = [];
    for (const panel of allPanels) {
      if (!panel.contexts.includes(workspaceContext)) continue;
      if (panel.image_analysis && workspaceContext.endsWith(":video")) {
        if (panel.methods?.length) panels.push({ ...panel, image_analysis: null });
      } else {
        panels.push(panel);
      }
    }
    if (!tabOrder?.length) return panels;
    const order = new Map(tabOrder.map((key, index) => [key, index]));
    return panels.sort(
      (a, b) =>
        (order.get(pluginPanelKey(a)) ?? order.size) - (order.get(pluginPanelKey(b)) ?? order.size),
    );
  }, [allPanels, tabOrder, workspaceContext]);

  const detachedKeySet = useMemo(() => new Set(detachedPanelKeys ?? []), [detachedPanelKeys]);

  const sharedHostPanels = useMemo(
    () => availablePanels.filter((panel) => !detachedKeySet.has(pluginPanelKey(panel))),
    [availablePanels, detachedKeySet],
  );

  const preferredKey =
    !onPluginHostChange && localSelection?.scope === discoveryScope
      ? localSelection.key
      : pluginHost?.activePanelKey;
  const activePanel =
    sharedHostPanels.find((panel) => pluginPanelKey(panel) === preferredKey) ??
    sharedHostPanels[0] ??
    null;
  const selectPanel = useCallback(
    (key: string) => {
      if (!sharedHostPanels.some((panel) => pluginPanelKey(panel) === key)) return;
      if (!onPluginHostChange) {
        setLocalSelection({ scope: discoveryScope, key });
        return;
      }
      const ordered = new Set(tabOrder);
      for (const panel of availablePanels) {
        if (ordered.size >= MAX_PLUGIN_HOST_TAB_ORDER) break;
        ordered.add(pluginPanelKey(panel));
      }
      onPluginHostChange({ activePanelKey: key, tabOrder: [...ordered] });
    },
    [availablePanels, discoveryScope, onPluginHostChange, sharedHostPanels, tabOrder],
  );

  const arbiter = usePluginHostArbiter();
  const sharedContext = {
    params,
    authSession,
    discoveryScope,
    hostCapabilities,
    panelsLoading,
    discoveryError,
    refreshDiscovery,
    arbiter,
  };
  const session = usePluginPanelSession(sharedContext, activePanel, params.panelVisible);
  const pendingProposal = arbiter.slot?.proposal ?? null;
  const previewCandidates = useMemo(() => {
    if (pendingProposal?.bundle.kind !== "propose_candidates") return [];
    const selected = new Set(pendingProposal.selectedCandidateIds);
    return pendingProposal.bundle.candidates.filter(
      (item) => item.geometry.type !== "native_mask_ref" && selected.has(item.id),
    );
  }, [pendingProposal]);
  const activeHeatmaps = useMemo(() => {
    const sha256 = params.displayedImageSha256;
    if (!sha256 || !params.workspaceContext.endsWith(":image")) return [];
    return Array.from(arbiter.heatmaps.values()).filter(
      ({ binding, display }) =>
        display.visible &&
        binding.project_id === params.projectId &&
        binding.task_id === params.taskId &&
        matchesImageVersion(binding.image_version, sha256),
    );
  }, [
    arbiter.heatmaps,
    params.displayedImageSha256,
    params.projectId,
    params.taskId,
    params.workspaceContext,
  ]);
  return {
    ...session,
    panelsLoaded,
    availablePanels,
    hasAvailablePanels: availablePanels.length > 0,
    selectedPanelKey: activePanel ? pluginPanelKey(activePanel) : null,
    selectPanel,
    sharedContext,
    pendingProposal,
    previewCandidates,
    activeHeatmaps,
  };
}

export function usePluginPanelSession(
  context: PluginSessionContext,
  activePanel: PluginUiPanelDiscoveryItem | null,
  panelVisible: boolean,
): PluginPanelSession {
  const { params, authSession, discoveryScope, hostCapabilities, refreshDiscovery, arbiter } =
    context;
  const {
    userId,
    projectId,
    taskId,
    displayedImageSha256,
    workspaceContext,
    frameIndex,
    videoSegmentId,
    selectedAnnotationIds,
    annotations = NO_ANNOTATIONS,
    canEdit = false,
    nativeMask,
    onNativeMaskAccepted,
    onProposalCommitted,
    onProposalConflict,
    onProposalReconcile,
  } = params;
  const latestParams = useRef(params);
  useLayoutEffect(() => {
    latestParams.current = params;
  }, [params]);

  const [response, setResponse] = useState<{ key: string; content: PluginPanelContent } | null>(
    null,
  );
  const contentRef = useRef<PluginPanelContent | null>(null);
  const [script, setScript] = useState<{ key: string; source: string } | null>(null);
  const scriptReady = useRef(false);
  const [sandboxScriptLoading, setSandboxScriptLoading] = useState(false);
  const [sandboxScriptError, setSandboxScriptError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [failure, setFailure] = useState<PanelFailure | null>(null);
  const revisionStale = failure?.isRevisionConflict ?? false;
  const [actionNotice, setActionNotice] = useState<string | null>(null);
  const [sessionEpoch, setSessionEpoch] = useState(0);

  const [proposalLoading, setProposalLoading] = useState(false);
  const [proposalCommitting, setProposalCommitting] = useState(false);
  const [proposalError, setProposalError] = useState<string | null>(null);
  const [proposalNotice, setProposalNotice] = useState<string | null>(null);
  const owner = useId();
  const {
    slot,
    claim,
    update,
    beginNavigation,
    heatmaps,
    setHeatmap,
    updateHeatmapDisplay: updateArbiterHeatmapDisplay,
  } = arbiter;
  const proposalBlocked = slot !== null && slot.owner !== owner;
  const pendingProposal = slot?.owner === owner ? slot.proposal : null;
  const setPendingProposal = useCallback(
    (next: SetStateAction<PendingPluginProposal | null>) => update(owner, next),
    [owner, update],
  );
  const ownedHeatmap = heatmaps.get(owner) ?? null;
  const [analysisStatus, setAnalysisStatus] = useState<"idle" | "running" | "ready" | "error">(
    "idle",
  );
  const [analysisError, setAnalysisError] = useState<string | null>(null);

  const rpcAbortRef = useRef<AbortController | null>(null);
  const actionAbortRef = useRef<AbortController | null>(null);
  const proposalAbortRef = useRef<AbortController | null>(null);
  const analysisAbortRef = useRef<AbortController | null>(null);
  const debounceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const proposalReqGenRef = useRef(0);
  const lastImmediateSessionRef = useRef<string | null>(null);
  const editGenerationRef = useRef(0);
  const navigationEpochRef = useRef(0);
  const lastAnnotationsFpRef = useRef<string | null>(null);
  const lastNavigationKeyRef = useRef<string | null>(null);
  const pendingProposalRef = useRef<PendingPluginProposal | null>(null);
  useLayoutEffect(() => {
    pendingProposalRef.current = pendingProposal;
  }, [pendingProposal]);
  const proposalInFlightRef = useRef(false);
  const committingProposalRef = useRef<PendingPluginProposal | null>(null);

  const selectedIdsKey = useMemo(
    () => [...new Set(selectedAnnotationIds)].sort().join(","),
    [selectedAnnotationIds],
  );
  const selectedIdsNormalized = useMemo(
    () => (selectedIdsKey ? selectedIdsKey.split(",") : []),
    [selectedIdsKey],
  );
  const primarySelectedAnnotationId = selectedAnnotationIds[0];
  const primarySelectedAnnotation = useMemo(() => {
    if (!primarySelectedAnnotationId) return null;
    return annotations.find((ann) => ann.id === primarySelectedAnnotationId) ?? null;
  }, [annotations, primarySelectedAnnotationId]);

  const activePanelSupported = useMemo(
    () => (activePanel ? isPluginPanelSupportedByHost(activePanel, hostCapabilities) : false),
    [activePanel, hostCapabilities],
  );

  const activePanelIdentityKey = useMemo(() => {
    if (!userId || !projectId || !taskId || !activePanel) return null;
    return [
      discoveryScope,
      taskId,
      activePanel.installation_id,
      String(activePanel.installation_revision),
      activePanel.panel_id,
    ].join(":");
  }, [activePanel, discoveryScope, projectId, taskId, userId]);

  const sessionKey = `${owner}:${sessionEpoch}`;
  const contextKey = JSON.stringify([
    activePanelIdentityKey,
    videoSegmentId,
    frameIndex,
    selectedIdsKey,
    primarySelectedAnnotationId,
  ]);
  const enabled = Boolean(panelVisible && activePanelSupported && activePanelIdentityKey);
  const content = enabled && response?.key === contextKey ? response.content : null;
  const sandboxScriptSource =
    enabled && script?.key === activePanelIdentityKey ? script.source : null;
  const canPropose = Boolean(
    enabled &&
    canEdit &&
    !revisionStale &&
    !failure?.isRevoked &&
    workspaceContext.startsWith("annotate:") &&
    !content?.context.startsWith("review:") &&
    activePanel?.renderer === "declarative" &&
    (activePanel.proposal_methods?.length ?? 0) > 0,
  );

  const annotationsFingerprint = useMemo(
    () => (canPropose ? buildAnnotationsFingerprint(annotations) : null),
    [annotations, canPropose],
  );

  const liveNavigationKey = useMemo(
    () =>
      [
        discoveryScope,
        taskId ?? "",
        videoSegmentId ?? "",
        frameIndex === null || frameIndex === undefined ? "" : String(frameIndex),
        selectedIdsKey,
        primarySelectedAnnotationId ?? "",
        primarySelectedAnnotation?.version != null ? String(primarySelectedAnnotation.version) : "",
        activePanelIdentityKey ?? "",
        nativeMask?.idempotencyKey ?? "",
        panelVisible ? "1" : "0",
      ].join("|"),
    [
      activePanelIdentityKey,
      discoveryScope,
      nativeMask?.idempotencyKey,
      frameIndex,
      panelVisible,
      primarySelectedAnnotationId,
      primarySelectedAnnotation?.version,
      selectedIdsKey,
      taskId,
      videoSegmentId,
    ],
  );

  const proposalScope = useMemo(
    () => ({ liveNavigationKey, canPropose }),
    [canPropose, liveNavigationKey],
  );
  const currentProposalScope = useRef<typeof proposalScope | null>(null);
  useLayoutEffect(() => {
    currentProposalScope.current = proposalScope;
    return () => {
      currentProposalScope.current = null;
    };
  }, [proposalScope]);

  const invalidateProposalState = useCallback(
    (staleNotice: string | null) => {
      proposalReqGenRef.current += 1;
      proposalInFlightRef.current = false;
      committingProposalRef.current = null;
      pendingProposalRef.current = null;
      if (proposalAbortRef.current) {
        proposalAbortRef.current.abort();
        proposalAbortRef.current = null;
      }
      setProposalLoading(false);
      setProposalCommitting(false);
      setPendingProposal(null);
      setProposalError(null);
      setProposalNotice(staleNotice);
    },
    [setPendingProposal],
  );

  const clearHeatmap = useCallback(() => {
    analysisAbortRef.current?.abort();
    analysisAbortRef.current = null;
    setHeatmap(owner, null);
    setAnalysisStatus("idle");
    setAnalysisError(null);
  }, [owner, setHeatmap]);

  const analysisScope = useMemo(() => {
    if (
      !content ||
      !activePanel?.image_analysis ||
      context.discoveryError ||
      !workspaceContext.endsWith(":image") ||
      !displayedImageSha256 ||
      !/^[0-9a-f]{64}$/.test(displayedImageSha256)
    ) {
      return null;
    }
    return { content, spec: activePanel.image_analysis, sha256: displayedImageSha256, sessionKey };
  }, [
    activePanel?.image_analysis,
    content,
    context.discoveryError,
    displayedImageSha256,
    sessionKey,
    workspaceContext,
  ]);
  const currentAnalysisScope = useRef<typeof analysisScope>(null);
  useLayoutEffect(() => {
    if (!analysisScope) return;
    currentAnalysisScope.current = analysisScope;
    return () => {
      currentAnalysisScope.current = null;
      clearHeatmap();
    };
  }, [analysisScope, clearHeatmap]);

  useLayoutEffect(
    () => () => {
      proposalReqGenRef.current += 1;
      proposalAbortRef.current?.abort();
      setPendingProposal(null);
    },
    [setPendingProposal],
  );

  useLayoutEffect(() => {
    if (annotationsFingerprint === null || lastAnnotationsFpRef.current === null) {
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

  useLayoutEffect(() => {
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

  useLayoutEffect(() => {
    if (!canPropose && (pendingProposalRef.current || proposalInFlightRef.current)) {
      invalidateProposalState(null);
    }
  }, [canPropose, invalidateProposalState]);

  const cancelRequests = useCallback(() => {
    contentRef.current = null;
    if (debounceTimerRef.current !== null) {
      clearTimeout(debounceTimerRef.current);
      debounceTimerRef.current = null;
    }
    rpcAbortRef.current?.abort();
    rpcAbortRef.current = null;
    actionAbortRef.current?.abort();
    actionAbortRef.current = null;
  }, []);

  const invalidateRpcSession = useCallback(
    (retire: boolean) => {
      cancelRequests();
      setResponse(null);
      setLoading(false);
      setActionNotice(null);
      setFailure(null);
      setSandboxScriptLoading(false);
      setSandboxScriptError(null);
      if (retire) {
        invalidateProposalState(null);
        clearHeatmap();
        scriptReady.current = false;
        setScript(null);
        setSessionEpoch((prev) => prev + 1);
      }
    },
    [cancelRequests, clearHeatmap, invalidateProposalState],
  );

  const failRequest = useCallback(
    (formatted: PanelFailure, scriptFailed = false) => {
      const denied = formatted.isRevoked || formatted.isRevisionConflict;
      invalidateRpcSession(denied);
      if (denied) void refreshDiscovery();
      if (scriptFailed && !formatted.isRevisionConflict) {
        setSandboxScriptError(formatted.message);
      } else {
        setFailure(formatted);
      }
    },
    [invalidateRpcSession, refreshDiscovery],
  );

  const readContent = useCallback(
    (
      panel: PluginUiPanelDiscoveryItem,
      method: string | null,
      input: Record<string, unknown>,
      signal: AbortSignal,
    ) => {
      if (!projectId || !taskId) throw new Error("当前任务不可用。");
      const isVideo = workspaceContext.endsWith(":video");
      return readPluginPanelContent(
        projectId,
        panel,
        {
          task_id: taskId,
          panel_id: panel.panel_id,
          installation_revision: panel.installation_revision,
          ...(isVideo && typeof frameIndex === "number" ? { frame_index: frameIndex } : {}),
          ...(isVideo && videoSegmentId ? { video_segment_id: videoSegmentId } : {}),
          selected_annotation_ids: selectedIdsNormalized,
        },
        method,
        input,
        signal,
      );
    },
    [frameIndex, projectId, selectedIdsNormalized, taskId, videoSegmentId, workspaceContext],
  );

  const dispatchPanel = useCallback(
    async (
      method: string | null = activePanel?.initial_method ?? null,
      input: Record<string, unknown> = {},
    ) => {
      if (
        !enabled ||
        !activePanel ||
        !activePanelIdentityKey ||
        !projectId ||
        useAuthStore.getState().sessionId !== authSession
      )
        return;
      const controller = new AbortController();
      rpcAbortRef.current = controller;
      const current = () =>
        !controller.signal.aborted && useAuthStore.getState().sessionId === authSession;
      setLoading(true);
      let fetchingScript = false;
      try {
        if (activePanel.renderer === "webview" && !scriptReady.current) {
          fetchingScript = true;
          setSandboxScriptLoading(true);
          const { scriptSource, sha256 } = await pluginUiApi.fetchPanelScript(
            projectId,
            activePanel.installation_id,
            activePanel.panel_id,
            {
              installation_revision: activePanel.installation_revision,
              target: detectClientSandboxTarget(),
            },
            { signal: controller.signal },
          );
          if (!current()) return;
          if (sha256 !== activePanel.sandbox?.sha256) {
            throw new Error("插件脚本摘要校验失败，已阻止加载。");
          }
          scriptReady.current = true;
          setScript({ key: activePanelIdentityKey, source: scriptSource });
          setSandboxScriptLoading(false);
          fetchingScript = false;
        }
        const result = await readContent(activePanel, method, input, controller.signal);
        if (!current()) return;
        contentRef.current = result;
        setResponse({ key: contextKey, content: result });
      } catch (err) {
        if (current() && !isAbortError(err)) failRequest(formatBridgeError(err), fetchingScript);
      } finally {
        if (rpcAbortRef.current === controller) {
          rpcAbortRef.current = null;
          setLoading(false);
          setSandboxScriptLoading(false);
        }
      }
    },
    [
      activePanel,
      activePanelIdentityKey,
      authSession,
      contextKey,
      enabled,
      failRequest,
      projectId,
      readContent,
    ],
  );

  useLayoutEffect(() => {
    if (!enabled) {
      invalidateRpcSession(true);
      lastImmediateSessionRef.current = null;
      return;
    }
    const identityChanged = lastImmediateSessionRef.current !== activePanelIdentityKey;
    lastImmediateSessionRef.current = activePanelIdentityKey;
    invalidateRpcSession(identityChanged);
    if (identityChanged) {
      void dispatchPanel();
    } else {
      debounceTimerRef.current = setTimeout(() => {
        debounceTimerRef.current = null;
        void dispatchPanel();
      }, CONTEXT_REFRESH_DEBOUNCE_MS);
    }
    return cancelRequests;
  }, [activePanelIdentityKey, cancelRequests, dispatchPanel, enabled, invalidateRpcSession]);

  const isSnapshotStillFresh = useCallback(
    (snap: ProposalCapturedSnapshot): boolean => {
      if (
        !canPropose ||
        !activePanel ||
        !userId ||
        !projectId ||
        !taskId ||
        useAuthStore.getState().sessionId !== authSession
      ) {
        return false;
      }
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
      authSession,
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
      if (
        currentProposalScope.current !== proposalScope ||
        useAuthStore.getState().sessionId !== authSession
      )
        return;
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
      if (pendingProposalRef.current?.selectionLocked || !claim(owner)) return;

      if (proposalAbortRef.current) {
        proposalAbortRef.current.abort();
      }
      const controller = new AbortController();
      proposalAbortRef.current = controller;
      proposalReqGenRef.current += 1;
      const reqGen = proposalReqGenRef.current;
      proposalInFlightRef.current = true;
      committingProposalRef.current = null;
      pendingProposalRef.current = null;
      setProposalCommitting(false);

      const isVideo = workspaceContext.endsWith(":video");
      const captured: ProposalCapturedSnapshot = {
        requestId: randomId(),
        sourceRevision: randomId(),
        userId,
        projectId,
        taskId,
        workspaceContext,
        videoSegmentId: isVideo ? (videoSegmentId ?? null) : null,
        frameIndex: isVideo && typeof frameIndex === "number" ? frameIndex : null,
        installationId: activePanel.installation_id,
        installationRevision: activePanel.installation_revision,
        panelId: activePanel.panel_id,
        panelTitle: activePanel.title,
        pluginDisplayName: activePanel.plugin_display_name,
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
      let accepted = false;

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
            ...(nativeMask ? { native_mask_receipt: nativeMask.receipt } : {}),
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
        accepted = true;
      } catch (err) {
        if (isAbortError(err) || proposalReqGenRef.current !== reqGen) return;
        const reason = extractErrorReason(err);
        if (reason === "version_mismatch") {
          setProposalNotice("画布已变更，请重新生成");
          onProposalConflict?.();
          return;
        }
        const formatted = formatBridgeError(err);
        if (formatted.isRevoked || formatted.isRevisionConflict) failRequest(formatted);
        else setProposalError(formatted.message);
      } finally {
        if (proposalReqGenRef.current === reqGen) {
          if (!accepted) setPendingProposal(null);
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
      authSession,
      canPropose,
      claim,
      failRequest,
      frameIndex,
      isSnapshotStillFresh,
      onProposalConflict,
      nativeMask,
      owner,
      primarySelectedAnnotation,
      projectId,
      proposalScope,
      setPendingProposal,
      taskId,
      userId,
      videoSegmentId,
      workspaceContext,
    ],
  );

  const toggleProposalCandidate = useCallback(
    (candidateId: string) => {
      if (committingProposalRef.current) return;
      setPendingProposal((prev) => {
        if (!prev || prev.selectionLocked || prev.bundle.kind !== "propose_candidates") return prev;
        const set = new Set(prev.selectedCandidateIds);
        if (set.has(candidateId)) set.delete(candidateId);
        else set.add(candidateId);
        return { ...prev, selectedCandidateIds: Array.from(set) };
      });
    },
    [setPendingProposal],
  );

  const selectAllProposalCandidates = useCallback(() => {
    if (committingProposalRef.current) return;
    setPendingProposal((prev) => {
      if (!prev || prev.selectionLocked || prev.bundle.kind !== "propose_candidates") return prev;
      return { ...prev, selectedCandidateIds: prev.bundle.candidates.map((c) => c.id) };
    });
  }, [setPendingProposal]);

  const clearProposalCandidateSelection = useCallback(() => {
    if (committingProposalRef.current) return;
    setPendingProposal((prev) => {
      if (!prev || prev.selectionLocked || prev.bundle.kind !== "propose_candidates") return prev;
      return { ...prev, selectedCandidateIds: [] };
    });
  }, [setPendingProposal]);

  const discardProposal = useCallback(() => {
    if (!pendingProposal || pendingProposalRef.current !== pendingProposal) return;
    invalidateProposalState(null);
  }, [invalidateProposalState, pendingProposal]);

  const confirmProposal = useCallback(async () => {
    const current = pendingProposalRef.current;
    if (!current || current !== pendingProposal || committingProposalRef.current) return;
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

    const gen = proposalReqGenRef.current;
    committingProposalRef.current = current;
    const sameAccount = () =>
      latestParams.current.userId === current.captured.userId &&
      useAuthStore.getState().sessionId === authSession;
    const ownsPreview = () =>
      sameAccount() &&
      proposalReqGenRef.current === gen &&
      committingProposalRef.current === current &&
      isSnapshotStillFresh(current.captured);
    const reconcileRetired = () => {
      if (sameAccount()) onProposalReconcile?.();
    };
    setProposalCommitting(true);
    setProposalError(null);
    setProposalNotice(null);

    const mask =
      current.bundle.kind === "propose_candidates"
        ? current.bundle.candidates.find(
            (c) =>
              c.geometry.type === "native_mask_ref" && current.selectedCandidateIds.includes(c.id),
          )
        : undefined;
    let result: PluginUiProposalCommitResponse;
    try {
      const ifMatch =
        current.bundle.kind === "patch_selected_attributes"
          ? `W/"${current.captured.selectedAnnotationVersion}"`
          : undefined;
      result = await pluginUiApi.commitProposal(
        current.captured.taskId,
        {
          installation_id: current.captured.installationId,
          installation_revision: current.captured.installationRevision,
          panel_id: current.captured.panelId,
          method: current.captured.method,
          proposal_token: current.proposalToken,
          proposal: current.bundle,
          ...(mask && nativeMask
            ? {
                native_mask: nativeMaskAcceptance(
                  {
                    candidate: nativeMask,
                    className: mask.label,
                    target: { mode: "create", frame_index: current.captured.frameIndex },
                  },
                  current.captured.videoSegmentId,
                ),
              }
            : {}),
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
    } catch (err) {
      const reason = extractErrorReason(err);
      const versionConflict =
        err instanceof ApiError && err.status === 409 && reason === "version_mismatch";
      if (!ownsPreview()) {
        if (versionConflict) reconcileRetired();
        return;
      }
      committingProposalRef.current = null;
      setProposalCommitting(false);
      if (versionConflict) {
        pendingProposalRef.current = null;
        setPendingProposal(null);
        setProposalError("标注已被其他会话修改（版本冲突），已保留当前编辑，请重新生成提案。");
        onProposalConflict?.();
        return;
      }
      if (err instanceof ApiError && err.status === 409 && reason === "proposal_expired") {
        pendingProposalRef.current = null;
        setPendingProposal(null);
        setProposalError(err.message || "提案已过期，请重新生成。");
        return;
      }
      const formatted = formatBridgeError(err);
      if (formatted.isRevoked || formatted.isRevisionConflict) {
        failRequest(formatted);
        return;
      }
      const locked = { ...current, selectionLocked: true };
      pendingProposalRef.current = locked;
      setPendingProposal(locked);
      setProposalError(
        err instanceof Error
          ? `提交未确认：${err.message}（保留相同幂等键，可安全重试核对结果）`
          : "提交超时或网络异常，未记为成功；可重试核对原操作结果。",
      );
      return;
    }

    if (!ownsPreview()) {
      reconcileRetired();
      return;
    }
    committingProposalRef.current = null;
    pendingProposalRef.current = null;
    setPendingProposal(null);
    setProposalCommitting(false);
    setProposalNotice(
      result.kind === "patch_selected_attributes"
        ? "已应用属性修改（支持撤销与重做）。"
        : `已采纳 ${result.created_annotations?.length ?? 0} 条候选（支持撤销与重做）。`,
    );
    if (mask) onNativeMaskAccepted?.();
    onProposalCommitted?.(result);

    if (
      activePanel &&
      activePanel.initial_method &&
      proposalReqGenRef.current === gen &&
      isSnapshotStillFresh(current.captured)
    ) {
      invalidateRpcSession(false);
      void dispatchPanel();
    }
  }, [
    activePanel,
    authSession,
    dispatchPanel,
    failRequest,
    invalidateProposalState,
    invalidateRpcSession,
    isSnapshotStillFresh,
    nativeMask,
    onNativeMaskAccepted,
    onProposalCommitted,
    onProposalConflict,
    onProposalReconcile,
    pendingProposal,
    setPendingProposal,
  ]);

  const retryCurrentPanel = useCallback(() => {
    if (!enabled || revisionStale) {
      void refreshDiscovery();
      return;
    }
    invalidateRpcSession(activePanel?.renderer === "webview");
    void dispatchPanel();
  }, [activePanel, dispatchPanel, enabled, invalidateRpcSession, refreshDiscovery, revisionStale]);

  const invokeRpc = useCallback(
    (method: string, input: Record<string, unknown> = {}) => {
      if (activePanel?.renderer !== "declarative" || !content || contentRef.current !== content)
        return;
      if (!activePanel.methods?.includes(method)) {
        setActionNotice(`方法 ${method} 未在当前面板声明，已忽略。`);
        return;
      }
      invalidateRpcSession(false);
      void dispatchPanel(method, input);
    },
    [activePanel, content, dispatchPanel, invalidateRpcSession],
  );

  const executeAction = useCallback(
    async (action: PluginUiActionV1) => {
      if (
        !activePanel ||
        !content ||
        contentRef.current !== content ||
        useAuthStore.getState().sessionId !== authSession
      )
        return;
      const sandbox = activePanel.sandbox;
      if (
        (sandbox && !sandbox.allowed_actions?.includes(action.kind)) ||
        !hasPluginPanelAction(content, action)
      ) {
        setActionNotice("动作目标已过期或未获授权，请刷新面板后重试。");
        return;
      }
      if (action.kind === "seek_frame" && !workspaceContext.endsWith(":video")) {
        setActionNotice("仅视频任务支持跳转到指定帧。");
        return;
      }
      setActionNotice(null);
      actionAbortRef.current?.abort();
      const controller = new AbortController();
      if (action.kind !== "invoke_rpc" && !beginNavigation(owner, controller)) {
        setActionNotice("请先在发起提案的面板中确认或放弃预览。");
        return;
      }
      actionAbortRef.current = controller;
      const current = () =>
        !controller.signal.aborted &&
        contentRef.current === content &&
        useAuthStore.getState().sessionId === authSession;
      try {
        const fresh = await readContent(
          activePanel,
          content.method,
          content.input,
          controller.signal,
        );
        if (!current()) return;
        if (fresh.context !== content.context || !hasPluginPanelAction(fresh, action)) {
          contentRef.current = fresh;
          setResponse({ key: contextKey, content: fresh });
          setActionNotice("动作目标已变化，请在新视图中重新选择。");
          return;
        }
        if (action.kind === "invoke_rpc") {
          invalidateRpcSession(false);
          await dispatchPanel(action.method, action.input);
          return;
        }
        const ok =
          action.kind === "focus_annotation"
            ? await latestParams.current.onFocusAnnotation(
                action.annotation_id,
                action.frame_index ?? null,
              )
            : await latestParams.current.onSeekFrame(action.frame_index);
        if (current() && !ok) {
          setActionNotice(
            action.kind === "focus_annotation"
              ? "目标标注不在当前可见范围内，或当前存在未保存的编辑草稿。"
              : "目标帧超出当前视频范围，或当前存在未保存的编辑草稿。",
          );
        }
      } catch (err) {
        if (current() && !isAbortError(err)) failRequest(formatBridgeError(err));
      } finally {
        if (actionAbortRef.current === controller) actionAbortRef.current = null;
      }
    },
    [
      activePanel,
      authSession,
      beginNavigation,
      content,
      contextKey,
      dispatchPanel,
      failRequest,
      invalidateRpcSession,
      owner,
      readContent,
      workspaceContext,
    ],
  );

  const runImageAnalysis = useCallback(
    async (req: RunImageAnalysisInput) => {
      if (!analysisScope || !activePanel || !projectId || !taskId) return;
      const { spec, sha256, sessionKey } = analysisScope;
      const current = () =>
        currentAnalysisScope.current === analysisScope &&
        contentRef.current === analysisScope.content &&
        useAuthStore.getState().sessionId === authSession;
      if (!current()) return;

      clearHeatmap();
      const model = spec.models.find((item) => item.model_id === req.model_id);
      const target = model && resolveImageAnalysisTarget(model, req.target);
      if (!model || !target) {
        setAnalysisStatus("error");
        setAnalysisError("分析模型或目标不可用，请重新选择。");
        return;
      }
      const previousDisplay =
        ownedHeatmap?.binding.model_id === model.model_id &&
        sameImageAnalysisTarget(ownedHeatmap.binding.target, target)
          ? ownedHeatmap.display
          : null;
      const controller = new AbortController();
      analysisAbortRef.current = controller;
      setAnalysisStatus("running");
      try {
        const res = await pluginUiApi.analyzeImage(
          projectId,
          activePanel.installation_id,
          spec.method,
          {
            task_id: taskId,
            panel_id: activePanel.panel_id,
            installation_revision: activePanel.installation_revision,
            session_id: sessionKey,
            expected_image_version: sha256,
            model_id: model.model_id,
            target,
            params: req.params ?? {},
          },
          { signal: controller.signal },
        );
        if (controller.signal.aborted || !current()) return;
        const { binding } = res;
        if (
          res.context !== workspaceContext ||
          binding.session_id !== sessionKey ||
          binding.project_id !== projectId ||
          binding.task_id !== taskId ||
          !matchesImageVersion(binding.image_version, sha256) ||
          binding.installation_id !== activePanel.installation_id ||
          binding.installation_revision !== activePanel.installation_revision ||
          binding.panel_id !== activePanel.panel_id ||
          binding.method !== spec.method ||
          binding.model_id !== model.model_id ||
          !sameImageAnalysisTarget(binding.target, target)
        ) {
          throw new Error("图片分析结果与当前会话或任务不匹配，已丢弃。");
        }
        setHeatmap(owner, {
          ownerId: owner,
          ownerPanelKey: pluginPanelKey(activePanel),
          resultRef: res.result_ref,
          binding,
          heatmap: res.heatmap,
          stats: res.stats,
          summary: res.summary ?? null,
          display: previousDisplay ?? {
            visible: true,
            colormap: model.default_colormap ?? "inferno",
            opacity: model.default_opacity ?? 0.55,
          },
        });
        setAnalysisStatus("ready");
      } catch (err) {
        if (controller.signal.aborted || !current()) return;
        const formatted = formatBridgeError(err);
        if (formatted.isRevoked || formatted.isRevisionConflict) {
          failRequest(formatted);
          return;
        }
        setAnalysisStatus("error");
        setAnalysisError(
          err instanceof TypeError && !navigator.onLine
            ? "网络已断开，请恢复连接后点击「分析当前图片」。"
            : formatted.message,
        );
      } finally {
        if (analysisAbortRef.current === controller) analysisAbortRef.current = null;
      }
    },
    [
      activePanel,
      analysisScope,
      authSession,
      clearHeatmap,
      failRequest,
      ownedHeatmap,
      owner,
      projectId,
      setHeatmap,
      taskId,
      workspaceContext,
    ],
  );

  const updateHeatmapDisplay = useCallback(
    (directive: SandboxHeatmapDisplayDirective | null) => {
      if (!analysisScope || currentAnalysisScope.current !== analysisScope) return;
      if (directive === null) {
        clearHeatmap();
        return;
      }
      if (!ownedHeatmap || ownedHeatmap.resultRef !== directive.result_ref) return;
      const modelSpec = analysisScope.spec.models.find(
        (m) => m.model_id === ownedHeatmap.binding.model_id,
      );
      const supportedColormaps = modelSpec?.supported_colormaps ?? PLUGIN_UI_HEATMAP_COLORMAPS;
      if (!modelSpec || !supportedColormaps.includes(directive.colormap)) {
        return;
      }
      if (!Number.isFinite(directive.opacity) || directive.opacity < 0 || directive.opacity > 1) {
        return;
      }
      updateArbiterHeatmapDisplay(owner, directive.result_ref, {
        visible: Boolean(directive.visible),
        colormap: directive.colormap,
        opacity: directive.opacity,
      });
    },
    [analysisScope, clearHeatmap, ownedHeatmap, owner, updateArbiterHeatmapDisplay],
  );

  const imageAnalysisState: PluginImageAnalysisSessionState | null = useMemo(() => {
    if (!analysisScope) return null;
    if (currentAnalysisScope.current !== analysisScope) {
      return { status: "idle", error: null, activeResult: null, display: null };
    }
    return {
      status: analysisStatus,
      error: analysisError,
      activeResult: ownedHeatmap
        ? {
            result_ref: ownedHeatmap.resultRef,
            model_id: ownedHeatmap.binding.model_id,
            target: ownedHeatmap.binding.target,
            summary: ownedHeatmap.summary,
            stats: ownedHeatmap.stats,
          }
        : null,
      display: ownedHeatmap?.display ?? null,
    };
  }, [analysisScope, analysisError, analysisStatus, ownedHeatmap]);

  return {
    panelsLoading: context.panelsLoading,
    discoveryError: !activePanel || revisionStale ? context.discoveryError : null,
    hostCapabilities,
    activePanel,
    activePanelSupported,
    canPropose,
    sessionKey,
    sessionEpoch,
    view: content?.view ?? null,
    sandboxScriptSource,
    sandboxScriptLoading,
    sandboxScriptError,
    sandboxContextPayload: content?.payload ?? null,
    sandboxActionTargets: content?.targets ?? NO_ACTION_TARGETS,
    loading,
    error: failure?.message ?? null,
    actionNotice,
    revisionStale,
    proposalLoading,
    proposalCommitting,
    proposalError,
    proposalNotice,
    pendingProposal,
    proposalBlocked,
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
    imageAnalysisState,
    runImageAnalysis,
    updateHeatmapDisplay,
    clearHeatmap,
  };
}

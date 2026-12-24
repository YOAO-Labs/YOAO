import { ScrollArea } from "@/components/shadcn/ui/scroll-area";
import { CopyableError } from "@/components/ui/CopyableError";
import { normalizeTask } from "@/api/generated/capabilityVocab.gen";
import { FilterGroup } from "@/components/filters/FilterControls";
import { FilterCombobox, type FilterComboboxOption } from "@/components/filters/FilterCombobox";
import { SegmentedControl, SegmentedControlItem } from "@/components/shadcn/ui/toggle-group";
import { AnimatePresence, motion } from "motion/react";
import { ArrowUpDown, ScanEye } from "lucide-react";
import { Link, useInRouterContext, useLocation, useParams } from "react-router-dom";
import { usePermissions } from "@/hooks/usePermissions";
import {
  blur as motionBlur,
  ReducedMotionConfig,
  transition as motionTransition,
  useShouldReduceMotion,
  useTempoTransition,
} from "@animate-ui/react/utils/motion";
import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { Icon } from "@/components/ui/Icon";
import { NativeSelect } from "@/components/ui/NativeSelect";
import { ProgressBar } from "@/components/ui/ProgressBar";
import { SelectionBar } from "@/components/ui/SelectionBar";
import {
  InspectorDockHostContext,
  InspectorListQueryContext,
  type InspectorSortMode,
} from "./inspectorDockHost";
import type { Annotation, AnnotationResponse, Box3DGeometry } from "@/types";
import { filterBoxesByFrame, firstTrackFrame, type FrameFilter } from "./annotationFrameScope";
import { Box3DMultiCameraMatrix, type MultimodalInspectorConfig } from "./Box3DMultiCameraMatrix";
import { resolveCamera2DOwnershipKind } from "../stages/three-d/multimodalAnnotations";
import type { AttributeField, AttributeSchema } from "@/api/projects";
import type { CapabilityWarning } from "../state/useCapabilityValidation";
import type { WorkbenchAiRequestPresentation } from "../state/useWorkbenchAiRequest";
import type { VideoSelectionCommand } from "../state/videoSelectionCommand";
import { useViewportVisibleIds } from "../state/viewportFrustumStore";
import { shouldShowInManualAnnotationSection } from "../state/useWorkbenchShellModel.helpers";
import { isWorkbenchInputFocused } from "../state/useWorkbenchHotkeys";
import {
  PREDICTION_SOURCE_FILTERS,
  predictionSourceLabel,
  type AiBox,
  type PredictionSourceCounts,
  type PredictionSourceFilter,
  type PredictionSourceVisibility,
} from "../state/transforms";
import { annotationToolMeta, BoxListItem } from "../stage/BoxListItem";
import { QUEUE_ROW_HEIGHT } from "../components/QueueRow";
import { aiBoxOnFrame } from "../stage/aiBoxFrames";
import type { RasterMaskRecordStatus } from "../stage/shared/useRasterMaskRecords";
import { displayClassName } from "../stage/colors";
import { AttributeForm, getMissingRequired } from "./AttributeForm";
import { CapabilityWarningsPopover } from "./CapabilityWarningsPopover";
import { workbenchAiScopeLabel } from "../layout/workbenchPanelRegistry";
import { type PreannotateConfig } from "@/pages/AIPreAnnotate/components/usePreannotateConfig";

const LazyPreannotateConfigForm = lazy(() =>
  import("@/pages/AIPreAnnotate/components/PreannotateConfigForm").then((m) => ({
    default: m.PreannotateConfigForm,
  })),
);
import {
  AI_PANEL_CONTEXT_BAR_CLASS,
  AI_PANEL_FOOTER_CLASS,
  AI_PANEL_SECTION_CLASS,
  AI_PANEL_SURFACE_CLASS,
} from "./workbenchAiPanelChrome";

const SECTION_HEADER_CLASS =
  "flex h-(--sc-ctrl-h-sm) w-full shrink-0 items-center justify-between gap-2 bg-card px-3 text-foreground";

export const INSPECTOR_CHEVRON_CLASS =
  "shrink-0 text-muted-foreground transition-transform duration-(--sc-duration-disclosure) ease-(--sc-ease-soft) motion-reduce:transition-none";

const COLLAPSIBLE_CONTENT_VAR = "--animate-ui-panel-content";
const COLLAPSIBLE_EDGE_MASK = `linear-gradient(to bottom, black max(100% - 16px, 200% - var(${COLLAPSIBLE_CONTENT_VAR}, 100%)), transparent)`;
const COLLAPSIBLE_STYLE: CSSProperties = {
  overflow: "hidden",
  maskImage: COLLAPSIBLE_EDGE_MASK,
  WebkitMaskImage: COLLAPSIBLE_EDGE_MASK,
};
const COLLAPSED_STATE = {
  height: 0,
  opacity: 0,
  filter: motionBlur.disclosure,
};
const EXPANDED_STATE = {
  height: "auto",
  opacity: 1,
  filter: "blur(0px)",
  transitionEnd: { filter: "none" },
};
const INSTANT_HEIGHT = { duration: 0 };

export function InspectorCollapsible({
  open,
  className,
  children,
}: {
  open: boolean;
  className?: string;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const reduced = useShouldReduceMotion();
  const baseTransition = useTempoTransition(motionTransition.disclosure);
  const panelTransition = reduced ? { ...baseTransition, height: INSTANT_HEIGHT } : baseTransition;

  return (
    <ReducedMotionConfig>
      <AnimatePresence initial={false}>
        {open && (
          <motion.div
            ref={ref}
            initial={COLLAPSED_STATE}
            animate={{ ...EXPANDED_STATE, transition: panelTransition }}
            exit={{ ...COLLAPSED_STATE, transition: panelTransition }}
            onAnimationStart={() => {
              const el = ref.current;
              if (el) el.style.setProperty(COLLAPSIBLE_CONTENT_VAR, `${el.scrollHeight}px`);
            }}
            onAnimationComplete={() => {
              if (open) ref.current?.style.removeProperty(COLLAPSIBLE_CONTENT_VAR);
            }}
            // eslint-disable-next-line no-restricted-syntax -- Animate UI disclosure panel clipping and edge-fade mask
            style={COLLAPSIBLE_STYLE}
            className={className}
          >
            {children}
          </motion.div>
        )}
      </AnimatePresence>
    </ReducedMotionConfig>
  );
}

interface AIInspectorPanelProps {
  open: boolean;
  width: number;
  onResize: (w: number) => void;
  isVideoTask?: boolean;
  isSceneTask?: boolean;
  attrCollapsed?: boolean;
  onToggleAttrCollapsed?: () => void;
  aiSectionCollapsed?: boolean;
  onToggleAiSection?: () => void;
  manualSectionCollapsed?: boolean;
  onToggleManualSection?: () => void;
  widthMin?: number;
  widthMax?: number;
  widthResetTo?: number;
  taskId?: string | null;
  aiBoxes: AiBox[];
  predictionSourceFilter?: PredictionSourceFilterState;
  userBoxes: Annotation[];
  rasterMaskStatusById?: ReadonlyMap<string, RasterMaskRecordStatus>;
  onRetryRasterMask?: (id: string) => void;
  orphanUserBoxIds?: Set<string>;
  selectedId: string | null;
  selectedIds?: string[];
  dimmedAiIds?: Set<string>;
  imageWidth: number | null;
  imageHeight: number | null;
  attributeSchema?: AttributeSchema;
  selectedAnnotation?: AnnotationResponse | null;
  onUpdateAttributes?: (annotationId: string, next: Record<string, unknown>) => void;
  onBulkUpdateAttributes?: (ids: string[], patch: { attributes?: Record<string, unknown> }) => void;
  hasMorePredictions?: boolean;
  isFetchingMorePredictions?: boolean;
  onFetchMorePredictions?: () => void;
  currentFrameIndex?: number;
  onSeekFrame?: (frameIndex: number) => void;
  onSelect: (id: string, opts?: { shift?: boolean }) => void;
  onSelectVideoObject?: VideoSelectionCommand;
  onAcceptPrediction: (b: AiBox, attributeOverrides?: Record<string, unknown>) => void;
  onRejectPrediction?: (b: AiBox) => void;
  onRefinePrediction?: (b: AiBox) => void;
  onRefineUserPolygon?: (annotationId: string) => void;
  onEditRasterMask?: (annotationId: string) => void;
  onClearSelection: () => void;
  onDeleteUserBox: (id: string) => void;
  onChangeUserBoxClass?: (id: string) => void;
  onToggleUserBoxFlag?: (id: string, flag: "is_locked" | "is_hidden") => void;
  readOnly?: boolean;
  trackNumbers?: ReadonlyMap<string, number>;
  filterScopeKey?: string | null;
  videoTrackPanel?: React.ReactNode | ((frameFilter: FrameFilter) => React.ReactNode);
  onDetach?: () => void;
  floating?: boolean;
  capabilityWarnings?: CapabilityWarning[];
  onFillAttribute?: (field: AttributeField) => void;
  multimodal?: MultimodalInspectorConfig | null;
}

export type MultimodalInspectorFilter = "all" | "3d" | "current-camera" | "all-2d";
export type {
  MultimodalInspectorCamera,
  MultimodalInspectorConfig,
} from "./Box3DMultiCameraMatrix";

const EMPTY_STRING_SET: ReadonlySet<string> = new Set();

function isLinkedCameraMember(box: Annotation, config?: MultimodalInspectorConfig | null) {
  return Boolean(
    box.sensor_role &&
    config &&
    resolveCamera2DOwnershipKind(
      box,
      config.primarySceneTrackIds ?? EMPTY_STRING_SET,
      config.primaryTrackIds,
      config.ownerSensorRoleByTrackId,
    ) === "linked-3d",
  );
}

function cn(...parts: Array<string | false | null | undefined>) {
  return parts.filter(Boolean).join(" ");
}

interface PredictionSourceFilterState {
  visibility: PredictionSourceVisibility;
  counts: PredictionSourceCounts;
  totalCount: number;
  visibleCount?: number;
  onToggle: (source: PredictionSourceFilter, visible: boolean) => void;
}

export function AIInspectorPanel({
  open,
  taskId,
  aiBoxes,
  predictionSourceFilter,
  userBoxes,
  orphanUserBoxIds,
  rasterMaskStatusById,
  onRetryRasterMask,
  selectedId,
  selectedIds,
  dimmedAiIds,
  imageWidth,
  imageHeight,
  attributeSchema,
  selectedAnnotation,
  onUpdateAttributes,
  onBulkUpdateAttributes,
  hasMorePredictions,
  isFetchingMorePredictions,
  onFetchMorePredictions,
  currentFrameIndex,
  onSeekFrame,
  onSelect,
  onSelectVideoObject,
  onAcceptPrediction,
  onRejectPrediction,
  onRefinePrediction,
  onRefineUserPolygon,
  onEditRasterMask,
  onClearSelection,
  onDeleteUserBox,
  onChangeUserBoxClass,
  onToggleUserBoxFlag,
  readOnly = false,
  trackNumbers,
  filterScopeKey,
  videoTrackPanel,
  onDetach,
  floating = false,
  capabilityWarnings,
  onFillAttribute,
  attrCollapsed: attrCollapsedProp,
  onToggleAttrCollapsed,
  isVideoTask,
  isSceneTask = false,
  aiSectionCollapsed = false,
  onToggleAiSection,
  manualSectionCollapsed = false,
  onToggleManualSection,
  multimodal = null,
}: AIInspectorPanelProps) {
  const manualBoxes = useMemo(
    () =>
      isSceneTask
        ? userBoxes.filter(
            (box) =>
              shouldShowInManualAnnotationSection(box, false, true) ||
              isLinkedCameraMember(box, multimodal),
          )
        : userBoxes,
    [isSceneTask, multimodal, userBoxes],
  );
  const selSet =
    selectedIds && selectedIds.length > 0
      ? new Set(selectedIds)
      : selectedId
        ? new Set([selectedId])
        : new Set<string>();
  const multiCount = selSet.size > 1 ? selSet.size : 0;
  const [attrCollapsedLocal, setAttrCollapsedLocal] = useState(false);
  const attrCollapsed = attrCollapsedProp ?? attrCollapsedLocal;
  const toggleAttrCollapsed = onToggleAttrCollapsed ?? (() => setAttrCollapsedLocal((v) => !v));
  const attrMissing =
    selectedAnnotation && attributeSchema
      ? getMissingRequired(
          attributeSchema,
          selectedAnnotation.class_name,
          selectedAnnotation.attributes ?? {},
        )
      : [];
  const selectedAiBox =
    !selectedAnnotation && selSet.size === 1
      ? (aiBoxes.find((b) => selSet.has(b.id)) ?? null)
      : null;
  const [editedAiBoxAttrs, setEditedAiBoxAttrs] = useState<Record<string, unknown> | null>(null);
  const editedBoxIdRef = useRef<string | null>(null);
  if (selectedAiBox && selectedAiBox.id !== editedBoxIdRef.current) {
    editedBoxIdRef.current = selectedAiBox.id;
    if (editedAiBoxAttrs !== null) setEditedAiBoxAttrs(null);
  }
  const aiBoxAttrs = selectedAiBox
    ? { ...(selectedAiBox.attributes ?? {}), ...(editedAiBoxAttrs ?? {}) }
    : null;
  const aiAttrMissing = selectedAiBox
    ? getMissingRequired(attributeSchema, selectedAiBox.cls, aiBoxAttrs ?? {})
    : [];

  const acceptWithReviewEdits = (box: AiBox, overrides?: Record<string, unknown>) => {
    if (readOnly || (box.id === selectedAiBox?.id && aiAttrMissing.length > 0)) return;
    const shouldAttachReviewEdits =
      box.id === selectedAiBox?.id &&
      editedAiBoxAttrs !== null &&
      Object.keys(editedAiBoxAttrs).length > 0;
    if (shouldAttachReviewEdits) {
      onAcceptPrediction(box, { ...editedAiBoxAttrs, ...(overrides ?? {}) });
    } else {
      onAcceptPrediction(box, overrides);
    }
  };
  const handleCandidateKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (
      event.defaultPrevented ||
      readOnly ||
      !selectedAiBox ||
      isWorkbenchInputFocused(event.target) ||
      event.repeat ||
      event.nativeEvent.isComposing ||
      event.nativeEvent.keyCode === 229 ||
      event.ctrlKey ||
      event.metaKey ||
      event.altKey ||
      event.shiftKey ||
      (currentFrameIndex !== undefined && !aiBoxOnFrame(selectedAiBox, currentFrameIndex))
    ) {
      return;
    }
    const key = event.key.toLowerCase();
    if (key !== "a" && key !== "d") return;
    if (key === "d" && !onRejectPrediction) return;
    event.preventDefault();
    event.stopPropagation();
    if (key === "a") acceptWithReviewEdits(selectedAiBox);
    else onRejectPrediction?.(selectedAiBox);
  };

  if (!open) {
    return null;
  }

  return (
    <div
      data-workbench-ai-toolbar={selectedAiBox ? "" : undefined}
      data-testid="ai-inspector-panel"
      onKeyDown={handleCandidateKeyDown}
      className={cn(
        "@container relative flex h-full min-h-0 flex-col overflow-hidden bg-card",
        floating ? "border-l-0" : "border-l border-border",
      )}
    >
      {onDetach && (
        <div className="flex h-(--sc-ctrl-h-sm) shrink-0 items-center justify-end border-b border-border px-2">
          <button
            type="button"
            className="inline-flex size-6 cursor-pointer appearance-none items-center justify-center rounded-sm border border-border bg-background p-0 text-muted-foreground hover:border-strong hover:text-foreground"
            onClick={onDetach}
            aria-label="分离为浮窗"
            title="分离为浮窗"
          >
            <Icon name="pictureInPicture2" size={14} />
          </button>
        </div>
      )}

      <BoxesList
        aiBoxes={aiBoxes}
        capabilityWarnings={capabilityWarnings}
        onFillAttribute={onFillAttribute}
        predictionSourceFilter={predictionSourceFilter}
        userBoxes={manualBoxes}
        orphanUserBoxIds={orphanUserBoxIds}
        rasterMaskStatusById={rasterMaskStatusById}
        onRetryRasterMask={onRetryRasterMask}
        selSet={selSet}
        multiCount={multiCount}
        selectionBar={
          <SelectionBar
            placement="dock"
            compact
            className="min-h-(--sc-ctrl-h-sm) py-0"
            count={multiCount}
            label={
              <>
                已选 <b className="font-semibold tabular-nums">{multiCount}</b> 个 user 框
              </>
            }
            ariaLabel="多选标注状态"
            onClear={onSelectVideoObject ? () => onSelectVideoObject(null) : onClearSelection}
            clearLabel="清除"
            clearButtonProps={
              onSelectVideoObject ? { "data-workbench-video-tool-command": "" } : undefined
            }
          />
        }
        hasSelectionBar={multiCount > 0}
        dimmedAiIds={dimmedAiIds}
        imageWidth={imageWidth}
        imageHeight={imageHeight}
        hasMore={hasMorePredictions}
        isFetchingMore={isFetchingMorePredictions}
        onFetchMore={onFetchMorePredictions}
        taskId={taskId}
        currentFrameIndex={currentFrameIndex}
        onSeekFrame={onSeekFrame}
        onSelect={onSelect}
        onSelectVideoObject={onSelectVideoObject}
        onAcceptPrediction={acceptWithReviewEdits}
        onRejectPrediction={onRejectPrediction}
        onRefinePrediction={onRefinePrediction}
        onRefineUserPolygon={onRefineUserPolygon}
        onEditRasterMask={onEditRasterMask}
        readOnly={readOnly}
        onDeleteUserBox={onDeleteUserBox}
        onChangeUserBoxClass={onChangeUserBoxClass}
        onToggleUserBoxFlag={onToggleUserBoxFlag}
        trackNumbers={trackNumbers}
        filterScopeKey={filterScopeKey}
        videoTrackPanel={videoTrackPanel}
        aiSectionCollapsed={aiSectionCollapsed}
        onToggleAiSection={onToggleAiSection}
        manualSectionCollapsed={manualSectionCollapsed}
        onToggleManualSection={onToggleManualSection}
        attributeSchema={attributeSchema}
        selectedAnnotation={selectedAnnotation}
        onUpdateAttributes={onUpdateAttributes}
        selectedAiBox={selectedAiBox}
        aiBoxAttrs={aiBoxAttrs}
        editedAiBoxAttrs={editedAiBoxAttrs}
        onChangeAiBoxAttrs={setEditedAiBoxAttrs}
        attrMissing={attrMissing}
        aiAttrMissing={aiAttrMissing}
        isVideoTask={isVideoTask}
        multimodal={multimodal}
      />

      {multimodal &&
        multimodal.cameras.length > 0 &&
        multiCount <= 1 &&
        selectedAnnotation &&
        selectedAnnotation.geometry.type === "box_3d" && (
          <Box3DMultiCameraMatrix
            box3D={selectedAnnotation as AnnotationResponse & { geometry: Box3DGeometry }}
            multimodal={multimodal}
            readOnly={readOnly}
          />
        )}

      {multiCount > 1 &&
        !isVideoTask &&
        selectedAnnotation &&
        attributeSchema &&
        onUpdateAttributes && (
          <div className="flex max-h-[45%] flex-[0_0_auto] flex-col border-t border-border bg-card">
            <button
              type="button"
              className="flex min-h-(--sc-ctrl-h-sm) w-full cursor-pointer appearance-none items-center gap-1.5 border-0 bg-transparent px-(--sc-pad-box-x) py-1 text-left text-sm font-semibold text-foreground hover:bg-muted"
              onClick={toggleAttrCollapsed}
              aria-expanded={!attrCollapsed}
              title={attrCollapsed ? "展开批量属性" : "折叠批量属性"}
            >
              <Icon
                name="chevRight"
                size={13}
                className={cn(INSPECTOR_CHEVRON_CLASS, !attrCollapsed && "rotate-90")}
              />
              <span>批量属性</span>
              <span className="text-xs font-normal tabular-nums text-muted-foreground">
                · {multiCount} 项
              </span>
              <span className="ml-auto min-w-0 break-all text-xs font-normal text-muted-foreground">
                {displayClassName(selectedAnnotation.class_name)}
              </span>
            </button>
            <InspectorCollapsible open={!attrCollapsed} className="flex min-h-0 flex-1 flex-col">
              <ScrollArea className="overflow-y-auto px-3 pb-2 pt-1">
                <AttributeForm
                  schema={attributeSchema}
                  className={selectedAnnotation.class_name}
                  attributes={selectedAnnotation.attributes ?? {}}
                  attributesMeta={selectedAnnotation.attributes_meta}
                  onChange={(next) => {
                    if (onBulkUpdateAttributes) {
                      onBulkUpdateAttributes(Array.from(selSet), { attributes: next });
                    } else {
                      onUpdateAttributes(selectedAnnotation.id, next);
                    }
                  }}
                  batchCount={multiCount}
                  readOnly={readOnly}
                  hideHeading
                  compact
                  shortcutRegion={!isVideoTask}
                />
              </ScrollArea>
            </InspectorCollapsible>
          </div>
        )}
    </div>
  );
}

interface AIPredictionPopoverProps {
  aiModel: string;
  aiRunning: boolean;
  aiBoxCount: number;
  request?: WorkbenchAiRequestPresentation;
  onRetryRequest?: () => void;
  onCancelRequest?: () => void;
  onReviewCandidates?: () => void;
  isVideoTask?: boolean;
  isSceneTask?: boolean;
  confThreshold: number;
  aiTakeoverRate: number;
  onClose: () => void;
  onRunAi: () => void;
  hasProjectPipeline?: boolean;
  projectPipelineStageCount?: number;
  projectPipelineRunnable?: boolean;
  pipelineMissingBackendCount?: number;
  onRunPipeline?: () => void;
  onAcceptAll: () => void;
  batchEligibleCount?: number;
  onSetConfThreshold: (v: number) => void;
  taskAiCost?: number;
  taskAiAvgMs?: number | null;
  taskAiPredictionCount?: number;
  cfg: PreannotateConfig;
  runUnavailableReason?: string;
  backends?: Array<{ id: string; name: string }>;
  selectedBackendId?: string | null;
  onSelectBackend?: (id: string | null) => void;
  projectMlBackendId?: string | null;
  projectId?: string | null;
  returnTo?: string | null;
}

function buildPluginMarketInferenceHref(projectId: string | null, returnTo: string | null): string {
  const params = new URLSearchParams({ cat: "inference" });
  if (projectId) params.set("project_id", projectId);
  if (returnTo) params.set("return_to", returnTo);
  return `/plugins?${params.toString()}`;
}

function RouterAwareMarketLink({
  projectId,
  returnTo,
}: {
  projectId?: string | null;
  returnTo?: string | null;
}) {
  const location = useLocation();
  const params = useParams<{ id?: string; projectId?: string }>();
  const resolvedProjectId = projectId ?? params.projectId ?? params.id ?? null;
  const resolvedReturnTo = returnTo ?? `${location.pathname}${location.search}`;
  return (
    <Link
      data-testid="ai-popover-market-cta"
      to={buildPluginMarketInferenceHref(resolvedProjectId, resolvedReturnTo)}
      className="inline-flex h-(--sc-ctrl-h-sm) w-full items-center justify-center gap-(--sc-ctrl-gap-sm) rounded-md bg-primary px-(--sc-ctrl-px-sm) text-sm leading-none font-medium text-primary-foreground no-underline hover:bg-primary-hover"
    >
      <Icon name="puzzle" size={12} />
      前往插件市场配置模型服务
    </Link>
  );
}

function WorkbenchNoBackendNotice({
  projectId,
  returnTo,
}: {
  projectId?: string | null;
  returnTo?: string | null;
}) {
  const { role } = usePermissions();
  const inRouter = useInRouterContext();
  const canConfigure = role === "super_admin" || role === "project_admin";

  if (!canConfigure) {
    return (
      <p
        data-testid="ai-popover-contact-admin"
        className="my-1 text-xs leading-normal text-muted-foreground"
      >
        当前项目尚未配置可用模型服务，请联系管理员配置模型服务。
      </p>
    );
  }

  return (
    <div className="my-1.5 flex flex-col gap-2">
      <p className="m-0 text-xs leading-normal text-muted-foreground">
        当前项目尚未配置可用模型服务，可前往插件市场安装或启用后直接回到此处。
      </p>
      {inRouter ? (
        <RouterAwareMarketLink projectId={projectId} returnTo={returnTo} />
      ) : (
        <a
          data-testid="ai-popover-market-cta"
          href={buildPluginMarketInferenceHref(projectId ?? null, returnTo ?? null)}
          className="inline-flex h-(--sc-ctrl-h-sm) w-full items-center justify-center gap-(--sc-ctrl-gap-sm) rounded-md bg-primary px-(--sc-ctrl-px-sm) text-sm leading-none font-medium text-primary-foreground no-underline hover:bg-primary-hover"
        >
          <Icon name="puzzle" size={12} />
          前往插件市场配置模型服务
        </a>
      )}
    </div>
  );
}

function requestInputSummary(input: Record<string, unknown>): Array<[string, string]> {
  const rows: Array<[string, string]> = [];
  if (typeof input.prompt === "string" && input.prompt.trim()) {
    rows.push(["提示词", input.prompt]);
  }
  const taskLabels: Record<string, string> = {
    detect: "检测",
    segment: "分割",
    pose: "关键点",
    obb: "旋转框检测",
    ocr: "文字识别",
    doc_layout: "文档版面",
  };
  const task = input.task ?? input.task_type;
  if (typeof task === "string") {
    const canonicalTask = normalizeTask(task);
    rows.push(["任务类型", taskLabels[canonicalTask] ?? canonicalTask]);
  }
  const variants = input.model_variants;
  if (variants && typeof variants === "object" && !Array.isArray(variants)) {
    const names: Record<string, string> = {
      size: "尺寸",
      series: "系列",
      version: "版本",
      lang: "语言",
      precision: "精度",
    };
    const values = Object.entries(variants)
      .filter(([, value]) => typeof value === "string" || typeof value === "number")
      .map(([key, value]) => `${names[key] ?? key}：${String(value)}`);
    if (values.length > 0) rows.push(["权重", values.join(" · ")]);
  }
  const outputLabels: Record<string, string> = {
    box: "矩形框",
    mask: "掩膜",
    both: "矩形框与掩膜",
  };
  if (typeof input.output_mode === "string" && outputLabels[input.output_mode]) {
    rows.push(["输出", outputLabels[input.output_mode]]);
  }
  if (Array.isArray(input.class_filter) && input.class_filter.length > 0) {
    rows.push(["类别筛选", `${input.class_filter.length} 个模型类别`]);
  }
  if (Array.isArray(input.pipeline_stages)) {
    rows.push(["项目编排", `${input.pipeline_stages.length} 个阶段`]);
  }
  return rows;
}

export function AIPredictionPopover({
  aiModel,
  aiRunning,
  aiBoxCount,
  request,
  onRetryRequest,
  onCancelRequest,
  onReviewCandidates,
  isVideoTask,
  isSceneTask,
  confThreshold,
  aiTakeoverRate,
  onClose: _onClose,
  onRunAi,
  hasProjectPipeline,
  projectPipelineStageCount,
  projectPipelineRunnable = true,
  pipelineMissingBackendCount = 0,
  onRunPipeline,
  onAcceptAll,
  batchEligibleCount: batchEligibleCountProp,
  onSetConfThreshold,
  taskAiCost,
  taskAiAvgMs,
  taskAiPredictionCount,
  cfg,
  runUnavailableReason,
  backends,
  selectedBackendId,
  onSelectBackend,
  projectMlBackendId,
  projectId,
  returnTo,
}: AIPredictionPopoverProps) {
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const aiPanelTitle = `${workbenchAiScopeLabel(!!isVideoTask || !!isSceneTask)} AI`;
  const advancedId = useId();
  const promptId = useId();
  const thresholdId = useId();
  const thresholdHintId = useId();
  const primaryHintId = useId();
  const running = request ? request.status === "running" : aiRunning;
  const batchEligibleCount = batchEligibleCountProp ?? aiBoxCount;
  const phase = running
    ? "running"
    : request?.status === "error"
      ? "error"
      : aiBoxCount > 0 || batchEligibleCount > 0
        ? "review"
        : "idle";
  const dispatchLabel =
    request?.dispatchState === "submitting"
      ? "提交中…"
      : request?.dispatchState === "accepted"
        ? "已受理，等待作业状态"
        : request?.dispatchState === "queued"
          ? "排队中"
          : null;
  const phaseLabels = {
    idle: "准备运行",
    running: dispatchLabel ?? "推理中",
    review: "待审阅",
    error: "请求失败",
  };
  const summary = request?.summary;
  const progressPct =
    request?.progressPct != null && Number.isFinite(request.progressPct)
      ? Math.min(100, Math.max(0, request.progressPct))
      : null;
  const canCancel = !!request?.canCancel && !!onCancelRequest;
  const canRetry = !!request?.canRetry && !!onRetryRequest;
  const needsPrompt = !!cfg.backendId && !cfg.isDocMode && !cfg.isGeometricBackend;
  const hasNoBackends = Array.isArray(backends) && backends.length === 0 && !cfg.backendId;
  const canSwitchBackend = Boolean(backends && backends.length > 1 && onSelectBackend);
  const activeBackendName =
    backends?.find((backend) => backend.id === (selectedBackendId ?? cfg.backendId))?.name ??
    backends?.[0]?.name ??
    (hasNoBackends ? "未接入模型服务" : aiModel);

  const renderConfidenceAndBatchControls = () => (
    <div className="flex flex-col gap-1.5">
      <div className="flex items-center justify-between gap-2 text-xs">
        <label htmlFor={thresholdId} className="font-medium text-foreground">
          置信度阈值
        </label>
        <span className="rounded-sm bg-status-info-soft px-1.5 py-0.5 text-xs leading-none font-semibold tabular-nums text-status-info">
          {(confThreshold * 100).toFixed(0)}%
        </span>
      </div>
      <input
        id={thresholdId}
        type="range"
        min={0}
        max={1}
        step={0.01}
        value={confThreshold}
        onChange={(event) => onSetConfThreshold(Number(parseFloat(event.target.value).toFixed(2)))}
        onWheel={(event) => {
          event.preventDefault();
          const step = event.shiftKey ? 0.1 : 0.05;
          const next = Math.min(1, Math.max(0, confThreshold + (event.deltaY < 0 ? step : -step)));
          onSetConfThreshold(Number(next.toFixed(2)));
        }}
        className="my-0.5 w-full cursor-pointer accent-primary"
        aria-label="置信度阈值"
        aria-describedby={thresholdHintId}
        data-testid="ai-threshold-display"
      />
      <p id={thresholdHintId} className="text-xs leading-normal text-muted-foreground">
        低于阈值的候选会隐藏，不纳入批量采纳。可用工具栏{" "}
        <kbd className="rounded border border-border bg-muted px-1 font-mono text-xs text-foreground">
          [
        </kbd>{" "}
        /{" "}
        <kbd className="rounded border border-border bg-muted px-1 font-mono text-xs text-foreground">
          ]
        </kbd>{" "}
        或滚轮微调。
      </p>
      <p
        data-testid="ai-prediction-bulk-scope"
        className="text-xs leading-normal text-muted-foreground"
      >
        批量采纳沿用当前题已加载、符合筛选的候选范围（{batchEligibleCount}{" "}
        个），跳过与人工标注重复的候选。
        {isVideoTask && "视频范围可能包括其他帧。"}
      </p>
      <Button
        type="button"
        size="sm"
        data-testid="ai-prediction-accept-all"
        onClick={onAcceptAll}
        disabled={batchEligibleCount === 0}
        className="mt-0.5 w-full"
      >
        <Icon name="check" size={12} />
        采纳已加载候选（{batchEligibleCount}）
      </Button>
    </div>
  );

  return (
    <section
      aria-label={aiPanelTitle}
      data-testid="ai-prediction-popover"
      data-workbench-ai-toolbar
      className={AI_PANEL_SURFACE_CLASS}
    >
      <div className={AI_PANEL_CONTEXT_BAR_CLASS}>
        <div className="flex min-w-0 flex-1 items-center gap-1.5">
          <Icon name="bot" size={14} className="text-muted-foreground" />
          {canSwitchBackend && backends && onSelectBackend ? (
            <NativeSelect
              size="sm"
              aria-label="切换可用模型服务"
              data-testid="ai-prediction-backend-switcher"
              disabled={running}
              title={running ? "推理进行中，完成后可切换模型服务" : activeBackendName}
              value={selectedBackendId ?? ""}
              onChange={(event) => {
                cfg.setCatalogModel?.("");
                onSelectBackend(event.target.value || null);
              }}
              wrapperClassName="min-w-0 flex-1"
              className="h-(--sc-ctrl-h-xs) truncate border-transparent bg-transparent pl-1 text-xs font-medium text-foreground hover:bg-muted disabled:opacity-70"
            >
              {!selectedBackendId && <option value="" disabled hidden />}
              {backends.map((backend) => (
                <option key={backend.id} value={backend.id}>
                  {backend.name}
                  {backend.id === projectMlBackendId ? "（默认）" : ""}
                </option>
              ))}
            </NativeSelect>
          ) : (
            <span
              className={cn(
                "truncate text-xs font-medium",
                hasNoBackends ? "text-muted-foreground" : "text-foreground",
              )}
              title={activeBackendName}
            >
              {activeBackendName}
            </span>
          )}
        </div>
        <Badge variant={phase === "error" ? "danger" : "ai"} className="shrink-0 gap-1">
          {running && (
            <Icon name="loader2" size={10} className="animate-spin motion-reduce:animate-none" />
          )}
          <span className="truncate" title={phaseLabels[phase]}>
            {phaseLabels[phase]}
          </span>
        </Badge>
      </div>

      <ScrollArea className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
        <div
          className={AI_PANEL_SECTION_CLASS}
          data-testid="ai-prediction-phase"
          data-phase={phase}
        >
          {phase === "idle" ? (
            <div className="flex flex-col gap-2">
              {request?.status === "cancelled" && (
                <p
                  role="status"
                  className="rounded-md bg-muted px-2.5 py-1.5 text-xs text-muted-foreground"
                >
                  本次请求已取消，可以调整输入后重新运行。
                </p>
              )}
              {request?.status === "completed" && aiBoxCount === 0 && (
                <p
                  role="status"
                  className="rounded-md bg-muted px-2.5 py-1.5 text-xs text-muted-foreground"
                >
                  本次运行已完成，当前没有待审候选。
                </p>
              )}
              <div hidden={advancedOpen}>
                {needsPrompt ? (
                  <div className="flex flex-col gap-1.5">
                    <div className="flex items-center justify-between gap-2">
                      <label htmlFor={promptId} className="text-xs font-medium text-foreground">
                        目标提示词
                      </label>
                      <span className="truncate text-xs text-muted-foreground" title={aiModel}>
                        {aiModel}
                      </span>
                    </div>
                    <textarea
                      id={promptId}
                      rows={2}
                      data-testid="ai-prediction-prompt"
                      value={cfg.prompt}
                      onChange={(event) => cfg.setPrompt(event.target.value)}
                      placeholder="例如：car, person"
                      aria-describedby={`${promptId}-hint`}
                      className="w-full resize-y rounded-md border border-input bg-card px-2.5 py-1.5 text-sm text-foreground placeholder:text-muted-foreground"
                    />
                    <p
                      id={`${promptId}-hint`}
                      className="text-xs leading-normal text-muted-foreground"
                    >
                      {isVideoTask
                        ? "仅对当前帧做单帧检测，以逗号分隔。整段追踪可用 Ctrl+B 打开视频追踪。"
                        : "仅对当前图片运行检测，以逗号分隔。"}
                    </p>
                  </div>
                ) : hasNoBackends ? (
                  <WorkbenchNoBackendNotice projectId={projectId} returnTo={returnTo} />
                ) : (
                  <div className="flex flex-col gap-1">
                    <div className="text-xs text-muted-foreground">
                      当前模型：<span className="font-medium text-foreground">{aiModel}</span>
                    </div>
                    <p className="text-xs leading-normal text-muted-foreground">
                      {cfg.backendId
                        ? "使用当前模型与输入配置，可在高级配置中调整参数。"
                        : "请在上方选择已接入的模型服务后再运行。"}
                    </p>
                  </div>
                )}
              </div>
              {cfg.sourceBatchableWarning && (
                <p role="alert" className="text-xs text-status-caution">
                  {cfg.sourceBatchableWarning}
                </p>
              )}
              {isVideoTask && !needsPrompt && (
                <p className="text-xs leading-normal text-muted-foreground">
                  仅对当前帧做单帧检测。整段目标可用 Ctrl+B 种子追踪，或到「AI
                  预标」批量页按整段序列运行。
                </p>
              )}
            </div>
          ) : (
            <div className="flex flex-col gap-2.5">
              {summary ? (
                <div data-testid="ai-request-summary">
                  <h3 className="mb-1.5 text-xs font-semibold text-foreground">本次请求</h3>
                  <dl className="m-0 grid grid-cols-[auto_minmax(0,1fr)] gap-x-2.5 gap-y-1 text-xs leading-normal">
                    <dt className="text-muted-foreground">模型</dt>
                    <dd className="m-0 break-words text-foreground">{summary.modelName}</dd>
                    <dt className="text-muted-foreground">后端</dt>
                    <dd className="m-0 break-words text-foreground">{summary.backendName}</dd>
                    <dt className="text-muted-foreground">任务</dt>
                    <dd className="m-0 break-all text-foreground">
                      {summary.taskLabel ?? summary.taskId}
                    </dd>
                    <dt className="text-muted-foreground">范围</dt>
                    <dd className="m-0 tabular-nums text-foreground">
                      {summary.frameIndex == null ? "当前图片" : `当前帧 F${summary.frameIndex}`}
                    </dd>
                    {requestInputSummary(summary.input).map(([label, value]) => (
                      <div key={label} className="contents">
                        <dt className="text-muted-foreground">{label}</dt>
                        <dd className="m-0 break-words text-foreground">{value}</dd>
                      </div>
                    ))}
                  </dl>
                </div>
              ) : (
                <p className="text-xs leading-normal text-muted-foreground">
                  {phase === "review"
                    ? "请选择候选，核对类别和属性后决定是否接受。"
                    : "暂未获取到本次请求摘要，可重新运行或查看模型服务状态。"}
                </p>
              )}
              {phase === "running" && (
                <div className="flex flex-col gap-1.5" data-testid="ai-request-progress">
                  {dispatchLabel || progressPct == null ? (
                    <p role="status" className="text-xs text-muted-foreground">
                      {dispatchLabel ?? "推理正在进行，等待节点返回进度。"}
                    </p>
                  ) : (
                    <div
                      role="progressbar"
                      aria-label="本次请求进度"
                      aria-valuemin={0}
                      aria-valuemax={100}
                      aria-valuenow={progressPct}
                      className="flex flex-col gap-1"
                    >
                      <div className="flex items-center justify-between text-xs">
                        <span className="text-muted-foreground">推理进度</span>
                        <span className="font-medium tabular-nums text-foreground">
                          {progressPct.toFixed(0)}%
                        </span>
                      </div>
                      <ProgressBar value={progressPct} />
                    </div>
                  )}
                  <p className="text-xs leading-normal text-muted-foreground">
                    隐藏或移动面板不影响本次运行。
                  </p>
                </div>
              )}
              {request?.error && (
                <div className="flex flex-col gap-1.5" data-testid="ai-request-error">
                  <div
                    role="alert"
                    className="break-words rounded-md bg-status-danger-soft px-2.5 py-2 text-xs text-status-danger"
                  >
                    {phase === "error" && request.retryCreatesNewRequest && (
                      <span className="mb-0.5 block font-semibold">本次预标失败</span>
                    )}
                    <CopyableError message={request.error} />
                  </div>
                  {phase === "running" && canRetry && (
                    <Button
                      type="button"
                      variant="ghost"
                      size="xs"
                      data-testid="ai-request-retry-poll"
                      onClick={onRetryRequest}
                    >
                      <Icon name="rotate-ccw" size={11} />
                      重试状态查询
                    </Button>
                  )}
                </div>
              )}
              {phase === "review" && (
                <div className="flex flex-col gap-2.5">
                  <p className="text-sm text-foreground">
                    <span className="font-semibold tabular-nums">{aiBoxCount}</span> 个候选待审阅
                    {batchEligibleCount !== aiBoxCount && (
                      <span className="text-muted-foreground">
                        ，{batchEligibleCount} 个已加载候选可批量采纳
                      </span>
                    )}
                  </p>
                  <div className="border-t border-border pt-2.5">
                    {renderConfidenceAndBatchControls()}
                  </div>
                </div>
              )}
            </div>
          )}
        </div>

        <div className={AI_PANEL_SECTION_CLASS}>
          <div className="mb-1 flex items-center justify-between text-xs">
            <span className="text-muted-foreground">AI 接管率</span>
            <span className="font-semibold tabular-nums text-status-info">{aiTakeoverRate}%</span>
          </div>
          <div
            role="progressbar"
            aria-label="AI 接管率"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={aiTakeoverRate}
          >
            <ProgressBar value={aiTakeoverRate} color="var(--sc-status-info)" />
          </div>
          {taskAiPredictionCount != null && taskAiPredictionCount > 0 && (
            <div
              data-testid="task-ai-cost"
              className="mt-1.5 flex flex-wrap justify-between gap-2 text-xs text-muted-foreground"
            >
              <span>本题统计</span>
              <span className="tabular-nums text-foreground">
                {taskAiCost != null && taskAiCost > 0 ? `¥${taskAiCost.toFixed(4)}` : "¥0"}
                {taskAiAvgMs != null && (
                  <>
                    <span className="mx-1 text-muted-foreground">·</span>
                    {taskAiAvgMs}ms
                  </>
                )}
                <span className="ml-1 text-muted-foreground">({taskAiPredictionCount} 次)</span>
              </span>
            </div>
          )}
        </div>

        <div className="flex h-(--sc-ctrl-h-sm) items-center border-b border-border px-2">
          <Button
            type="button"
            variant="ghost"
            size="xs"
            data-testid="ai-prediction-advanced-toggle"
            aria-expanded={advancedOpen}
            aria-controls={advancedId}
            onClick={() => setAdvancedOpen((open) => !open)}
            className="w-full justify-between"
          >
            <span>{phase === "idle" ? "高级配置" : "下一轮配置与诊断"}</span>
            <Icon name={advancedOpen ? "chevUp" : "chevDown"} size={12} />
          </Button>
        </div>

        <div id={advancedId} data-testid="ai-prediction-advanced" hidden={!advancedOpen}>
          <div className={AI_PANEL_SECTION_CLASS}>
            <h3 className="mb-2 text-xs font-semibold text-foreground">
              {phase === "idle" ? "运行输入" : "下一轮配置"}
            </h3>
            {phase !== "idle" && (
              <p className="mb-2 text-xs leading-normal text-muted-foreground">
                这里的改动用于下一轮，不会改变上方本次请求或重试输入。
              </p>
            )}
            <Suspense fallback={null}>
              <LazyPreannotateConfigForm
                cfg={cfg}
                backends={backends}
                selectedBackendId={selectedBackendId}
                onSelectBackend={onSelectBackend}
                projectMlBackendId={projectMlBackendId}
                backendSelectorLabel={phase === "idle" ? "本次后端" : "下一轮后端"}
                hideBackendSelector={canSwitchBackend}
                promptScope={isVideoTask ? "frame" : "image"}
              />
            </Suspense>
            {phase !== "idle" && (
              <div className="mt-2 flex flex-col gap-1">
                <Button
                  type="button"
                  size="sm"
                  data-testid="ai-prediction-run-next"
                  onClick={onRunAi}
                  disabled={running || !!runUnavailableReason || !cfg.configReady}
                  className="w-full"
                >
                  <Icon name="wandSparkles" size={12} />
                  运行下一轮
                </Button>
                {runUnavailableReason && (
                  <p className="text-xs leading-normal text-muted-foreground">
                    {runUnavailableReason}
                  </p>
                )}
              </div>
            )}
            {!isVideoTask && hasProjectPipeline && onRunPipeline && (
              <div className="mt-2 flex flex-col gap-1">
                <Button
                  type="button"
                  size="sm"
                  data-testid="ai-prediction-run-pipeline"
                  onClick={onRunPipeline}
                  disabled={running || !projectPipelineRunnable}
                  className="w-full"
                >
                  <Icon name="layers" size={12} />
                  {projectPipelineRunnable
                    ? `运行当前图片（项目编排 · ${projectPipelineStageCount} 阶段）`
                    : `编排引用 ${pipelineMissingBackendCount} 个后端不可用`}
                </Button>
                {!projectPipelineRunnable && (
                  <p className="text-xs leading-normal text-muted-foreground">
                    编排引用的 {pipelineMissingBackendCount}{" "}
                    个后端不可用，请检查项目设置中的后端启用、连接与能力状态。
                  </p>
                )}
              </div>
            )}
          </div>

          {phase !== "review" && (
            <div className={AI_PANEL_SECTION_CLASS}>
              <h3 className="mb-1.5 text-xs font-semibold text-foreground">候选筛选与批量采纳</h3>
              {renderConfidenceAndBatchControls()}
            </div>
          )}

          {summary && (
            <details className={AI_PANEL_SECTION_CLASS} data-testid="ai-request-diagnostics">
              <summary className="cursor-pointer text-xs font-medium text-muted-foreground">
                本次请求诊断
              </summary>
              <p className="my-1 break-all text-xs text-muted-foreground">
                项目 {summary.projectId} · 任务 {summary.taskId}
              </p>
              <ScrollArea
                as="pre"
                className="m-0 max-h-52 overflow-auto overscroll-contain whitespace-pre-wrap break-words rounded-sm bg-muted p-2 font-mono text-xs text-muted-foreground"
              >
                {JSON.stringify(summary.input, null, 2)}
              </ScrollArea>
            </details>
          )}
        </div>
      </ScrollArea>

      <footer className={AI_PANEL_FOOTER_CLASS}>
        {phase === "idle" && runUnavailableReason && (
          <p id={primaryHintId} className="text-xs leading-normal text-muted-foreground">
            {runUnavailableReason}
          </p>
        )}
        {phase === "running" ? (
          <Button
            type="button"
            variant={canCancel ? "default" : "ghost"}
            size="sm"
            data-testid="ai-prediction-primary-action"
            disabled={!canCancel || request?.cancelling}
            onClick={onCancelRequest}
            className="w-full"
          >
            <Icon
              name={canCancel && !request?.cancelling ? "x" : "loader2"}
              size={12}
              className={cn(
                (!canCancel || request?.cancelling) && "animate-spin motion-reduce:animate-none",
              )}
            />
            {request?.cancelling ? "正在取消本次请求" : canCancel ? "取消本次请求" : "推理进行中"}
          </Button>
        ) : (
          <Button
            type="button"
            variant="primary"
            size="sm"
            data-testid="ai-prediction-primary-action"
            disabled={
              phase === "idle"
                ? !!runUnavailableReason || !cfg.configReady
                : phase === "error"
                  ? !canRetry
                  : !onReviewCandidates
            }
            aria-describedby={phase === "idle" && runUnavailableReason ? primaryHintId : undefined}
            onClick={
              phase === "idle" ? onRunAi : phase === "error" ? onRetryRequest : onReviewCandidates
            }
            className="w-full"
          >
            <Icon
              name={phase === "idle" ? "wandSparkles" : phase === "error" ? "rotate-ccw" : "list"}
              size={12}
            />
            {phase === "idle"
              ? isVideoTask
                ? "运行当前帧"
                : "运行当前图片"
              : phase === "error"
                ? request?.retryCreatesNewRequest
                  ? "按原配置重新运行"
                  : "重试本次请求"
                : "审阅候选"}
          </Button>
        )}
      </footer>
    </section>
  );
}

function FrameFilterTabs({
  value,
  onChange,
}: {
  value: FrameFilter;
  onChange: (filter: FrameFilter) => void;
}) {
  const options: Array<{ value: FrameFilter; label: string }> = [
    { value: "all", label: "全部" },
    { value: "current", label: "当前帧" },
  ];
  return (
    <SegmentedControl
      aria-label="帧过滤"
      value={value}
      onValueChange={(next) => {
        if (next !== null) onChange(next);
      }}
      className="inline-flex shrink-0 p-px"
    >
      {options.map((option) => (
        <SegmentedControlItem key={option.value} value={option.value} className="px-1.5 text-xs">
          {option.label}
        </SegmentedControlItem>
      ))}
    </SegmentedControl>
  );
}

type ActiveUtilityPanel = "search" | "filter" | "sort" | null;

const SORT_OPTIONS: ReadonlyArray<{ value: InspectorSortMode; label: string }> = [
  { value: "default", label: "默认顺序" },
  { value: "conf-desc", label: "置信度：高 → 低" },
  { value: "conf-asc", label: "置信度：低 → 高" },
  { value: "class-asc", label: "类别名称：A → Z" },
];

function matchesInspectorQuery(
  box: Annotation | AiBox,
  query: string,
  trackNumbers?: ReadonlyMap<string, number>,
  cameraNameByRole?: ReadonlyMap<string, string>,
): boolean {
  if (!query) return true;
  const q = query.toLowerCase();
  if (displayClassName(box.cls).toLowerCase().includes(q) || box.cls.toLowerCase().includes(q)) {
    return true;
  }
  if ("sensor_role" in box && box.sensor_role) {
    if (box.sensor_role.toLowerCase().includes(q)) return true;
    const camName = cameraNameByRole?.get(box.sensor_role);
    if (camName && camName.toLowerCase().includes(q)) return true;
  }
  if ("track_id" in box && box.track_id) {
    if (box.track_id.toLowerCase().includes(q)) return true;
    const num = trackNumbers?.get(box.track_id);
    if (num != null && `#${num}`.includes(q)) return true;
  }
  if (box.attributes) {
    for (const value of Object.values(box.attributes)) {
      if (typeof value === "string" && value.toLowerCase().includes(q)) return true;
      if (typeof value === "number" && String(value).includes(q)) return true;
    }
  }
  return false;
}

function PredictionSourceFilterInline({ filter }: { filter: PredictionSourceFilterState }) {
  return (
    <FilterGroup
      label="预测来源筛选"
      compact
      hideLabel
      className="min-w-0 flex-wrap items-center justify-end gap-1"
      aria-label="预测来源筛选"
    >
      {PREDICTION_SOURCE_FILTERS.map((source) => {
        const checked = filter.visibility[source];
        const count = filter.counts[source];
        const label = predictionSourceLabel(source);
        const isImport = source === "external_import";
        return (
          <label
            key={source}
            className={cn(
              "inline-flex h-6 shrink-0 cursor-pointer items-center gap-1 whitespace-nowrap rounded-md border border-border bg-muted px-1.5 text-xs text-muted-foreground transition-colors",
              count === 0 && "cursor-not-allowed opacity-55",
              checked && !isImport && "border-status-info/40 bg-status-info-soft text-status-info",
              checked &&
                isImport &&
                "border-status-caution/40 bg-status-caution-soft text-status-caution",
            )}
          >
            <input
              type="checkbox"
              checked={checked}
              disabled={count === 0}
              onChange={(e) => filter.onToggle(source, e.currentTarget.checked)}
              className="size-3 accent-primary"
            />
            <span>{label}</span>
          </label>
        );
      })}
    </FilterGroup>
  );
}

interface BoxesListProps {
  aiBoxes: AiBox[];
  predictionSourceFilter?: PredictionSourceFilterState;
  userBoxes: Annotation[];
  orphanUserBoxIds?: Set<string>;
  rasterMaskStatusById?: ReadonlyMap<string, RasterMaskRecordStatus>;
  onRetryRasterMask?: (id: string) => void;
  selSet: Set<string>;
  multiCount: number;
  selectionBar?: React.ReactNode;
  hasSelectionBar?: boolean;
  dimmedAiIds?: Set<string>;
  imageWidth: number | null;
  imageHeight: number | null;
  hasMore?: boolean;
  isFetchingMore?: boolean;
  onFetchMore?: () => void;
  taskId?: string | null;
  currentFrameIndex?: number;
  onSelect: (id: string, opts?: { shift?: boolean }) => void;
  onSelectVideoObject?: VideoSelectionCommand;
  onAcceptPrediction: (b: AiBox, attributeOverrides?: Record<string, unknown>) => void;
  onRejectPrediction?: (b: AiBox) => void;
  onRefinePrediction?: (b: AiBox) => void;
  onRefineUserPolygon?: (annotationId: string) => void;
  onEditRasterMask?: (annotationId: string) => void;
  readOnly?: boolean;
  onDeleteUserBox: (id: string) => void;
  onChangeUserBoxClass?: (id: string) => void;
  onToggleUserBoxFlag?: (id: string, flag: "is_locked" | "is_hidden") => void;
  onSeekFrame?: (frameIndex: number) => void;
  trackNumbers?: ReadonlyMap<string, number>;
  filterScopeKey?: string | null;
  videoTrackPanel?: React.ReactNode | ((frameFilter: FrameFilter) => React.ReactNode);
  aiSectionCollapsed?: boolean;
  onToggleAiSection?: () => void;
  manualSectionCollapsed?: boolean;
  onToggleManualSection?: () => void;
  attributeSchema?: AttributeSchema;
  selectedAnnotation?: AnnotationResponse | null;
  onUpdateAttributes?: (annotationId: string, next: Record<string, unknown>) => void;
  selectedAiBox: AiBox | null;
  aiBoxAttrs: Record<string, unknown> | null;
  editedAiBoxAttrs: Record<string, unknown> | null;
  onChangeAiBoxAttrs: (next: Record<string, unknown>) => void;
  attrMissing: string[];
  aiAttrMissing: string[];
  isVideoTask?: boolean;
  multimodal?: MultimodalInspectorConfig | null;
  capabilityWarnings?: CapabilityWarning[];
  onFillAttribute?: (field: AttributeField) => void;
}

function BoxesList({
  aiBoxes,
  predictionSourceFilter,
  userBoxes,
  orphanUserBoxIds,
  rasterMaskStatusById,
  onRetryRasterMask,
  selSet,
  multiCount,
  selectionBar,
  hasSelectionBar = false,
  dimmedAiIds,
  imageWidth,
  imageHeight,
  hasMore,
  isFetchingMore,
  onFetchMore,
  taskId,
  currentFrameIndex,
  onSeekFrame,
  onSelect,
  onSelectVideoObject,
  onAcceptPrediction,
  onRejectPrediction,
  onRefinePrediction,
  onRefineUserPolygon,
  onEditRasterMask,
  readOnly = false,
  onDeleteUserBox,
  onChangeUserBoxClass,
  onToggleUserBoxFlag,
  trackNumbers,
  filterScopeKey,
  videoTrackPanel,
  aiSectionCollapsed = false,
  onToggleAiSection,
  manualSectionCollapsed = false,
  onToggleManualSection,
  attributeSchema,
  selectedAnnotation,
  onUpdateAttributes,
  selectedAiBox,
  aiBoxAttrs,
  editedAiBoxAttrs,
  onChangeAiBoxAttrs,
  attrMissing,
  aiAttrMissing,
  isVideoTask,
  multimodal = null,
  capabilityWarnings,
  onFillAttribute,
}: BoxesListProps) {
  const parentRef = useRef<HTMLDivElement>(null);
  const scrollContentRef = useRef<HTMLDivElement>(null);
  const aiListWrapRef = useRef<HTMLDivElement>(null);
  const manualListWrapRef = useRef<HTMLDivElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const [aiScrollMargin, setAiScrollMargin] = useState(0);
  const [manualScrollMargin, setManualScrollMargin] = useState(0);
  const [frameFilter, setFrameFilter] = useState<FrameFilter>("current");
  const [modalityFilter, setModalityFilter] = useState<MultimodalInspectorFilter>("all");
  const [activePanel, setActivePanel] = useState<ActiveUtilityPanel>(null);
  const [searchQuery, setSearchQuery] = useState("");
  const [classFilters, setClassFilters] = useState<string[]>([]);
  const [extraClasses, setExtraClasses] = useState<readonly string[]>([]);
  const [sortMode, setSortMode] = useState<InspectorSortMode>("default");
  const [onScreenOnly, setOnScreenOnly] = useState(false);
  const viewportVisibleIds = useViewportVisibleIds();

  const registerExtraClasses = useCallback((next: readonly string[]) => {
    setExtraClasses((prev) => {
      if (prev.length === next.length && prev.every((v, i) => v === next[i])) return prev;
      return next;
    });
  }, []);

  const resetScopeKey = filterScopeKey ?? taskId;
  useEffect(() => {
    setFrameFilter("current");
    setModalityFilter("all");
    setSearchQuery("");
    setClassFilters([]);
    setSortMode("default");
    setActivePanel(null);
  }, [resetScopeKey]);

  const hasMultimodalCameras = Boolean(multimodal && multimodal.cameras.length > 0);
  const cameraNameByRole = useMemo(() => {
    const map = new Map<string, string>();
    for (const cam of multimodal?.cameras ?? []) {
      map.set(cam.role, cam.name);
    }
    return map;
  }, [multimodal?.cameras]);

  useEffect(() => {
    if (activePanel === "search") {
      searchInputRef.current?.focus();
    }
  }, [activePanel]);

  const showFrameFilter = typeof currentFrameIndex === "number";
  const resolvedVideoTrackPanel = useMemo(
    () => (typeof videoTrackPanel === "function" ? videoTrackPanel(frameFilter) : videoTrackPanel),
    [frameFilter, videoTrackPanel],
  );

  const availableClasses = useMemo(() => {
    const set = new Set<string>();
    for (const b of aiBoxes) set.add(b.cls);
    for (const b of userBoxes) set.add(b.cls);
    for (const cls of extraClasses) set.add(cls);
    return Array.from(set).sort((a, b) =>
      displayClassName(a).localeCompare(displayClassName(b), "zh-CN"),
    );
  }, [aiBoxes, extraClasses, userBoxes]);

  const classOptions = useMemo<FilterComboboxOption[]>(
    () =>
      availableClasses.map((cls) => ({
        value: cls,
        label: displayClassName(cls),
        keywords: cls !== displayClassName(cls) ? [cls] : undefined,
      })),
    [availableClasses],
  );

  const trimmedQuery = searchQuery.trim();
  const classFilterSet = useMemo(
    () => (classFilters.length > 0 ? new Set(classFilters) : null),
    [classFilters],
  );

  const filteredAiBoxes = useMemo(() => {
    let list = filterBoxesByFrame(aiBoxes, currentFrameIndex, frameFilter);
    if (classFilterSet) list = list.filter((b) => classFilterSet.has(b.cls));
    if (trimmedQuery)
      list = list.filter((b) => matchesInspectorQuery(b, trimmedQuery, trackNumbers));
    if (sortMode === "conf-desc") return [...list].sort((a, b) => b.conf - a.conf);
    if (sortMode === "conf-asc") return [...list].sort((a, b) => a.conf - b.conf);
    if (sortMode === "class-asc") {
      return [...list].sort((a, b) =>
        displayClassName(a.cls).localeCompare(displayClassName(b.cls), "zh-CN"),
      );
    }
    return list;
  }, [
    aiBoxes,
    classFilterSet,
    currentFrameIndex,
    frameFilter,
    sortMode,
    trackNumbers,
    trimmedQuery,
  ]);

  const filteredUserBoxes = useMemo(() => {
    let list = filterBoxesByFrame(userBoxes, currentFrameIndex, frameFilter);
    if (hasMultimodalCameras) {
      if (modalityFilter === "3d") {
        list = list.filter((b) => !b.sensor_role);
      } else if (modalityFilter === "current-camera") {
        const activeRole = multimodal?.activeCameraRole ?? null;
        list = activeRole ? list.filter((b) => b.sensor_role === activeRole) : [];
      } else if (modalityFilter === "all-2d") {
        list = list.filter((b) => Boolean(b.sensor_role));
      }
    }
    if (onScreenOnly && viewportVisibleIds !== null) {
      list = list.filter(
        (b) => Boolean(b.sensor_role) || viewportVisibleIds.has(b.id) || selSet.has(b.id),
      );
    }
    if (classFilterSet) list = list.filter((b) => classFilterSet.has(b.cls));
    if (trimmedQuery)
      list = list.filter((b) =>
        matchesInspectorQuery(b, trimmedQuery, trackNumbers, cameraNameByRole),
      );
    if (sortMode === "class-asc") {
      return [...list].sort((a, b) =>
        displayClassName(a.cls).localeCompare(displayClassName(b.cls), "zh-CN"),
      );
    }
    return list;
  }, [
    cameraNameByRole,
    classFilterSet,
    currentFrameIndex,
    frameFilter,
    hasMultimodalCameras,
    modalityFilter,
    multimodal?.activeCameraRole,
    onScreenOnly,
    selSet,
    sortMode,
    trackNumbers,
    trimmedQuery,
    userBoxes,
    viewportVisibleIds,
  ]);

  const orderedUserBoxes = useMemo(() => {
    const userIdSet = new Set(filteredUserBoxes.map((b) => b.id));
    const childrenByParent = new Map<string, Annotation[]>();
    for (const b of filteredUserBoxes) {
      const pid = b.parent_annotation_id;
      if (pid && userIdSet.has(pid)) {
        if (!childrenByParent.has(pid)) childrenByParent.set(pid, []);
        childrenByParent.get(pid)!.push(b);
      }
    }
    const topLevelBoxes = filteredUserBoxes.filter(
      (b) => !(b.parent_annotation_id && userIdSet.has(b.parent_annotation_id)),
    );
    const out: Array<{ box: Annotation; depth: number }> = [];
    for (const b of topLevelBoxes) {
      out.push({ box: b, depth: 0 });
      const kids = childrenByParent.get(b.id);
      if (kids) {
        for (const c of kids) out.push({ box: c, depth: 1 });
      }
    }
    return out;
  }, [filteredUserBoxes]);

  const aiReviewableCount = predictionSourceFilter?.totalCount ?? aiBoxes.length;
  const aiVisibleCount = predictionSourceFilter?.visibleCount ?? aiBoxes.length;
  const hasKnownPredictionSources = predictionSourceFilter
    ? PREDICTION_SOURCE_FILTERS.some((source) => predictionSourceFilter.counts[source] > 0)
    : false;
  const hasSourceHidden = predictionSourceFilter
    ? PREDICTION_SOURCE_FILTERS.some(
        (source) =>
          predictionSourceFilter.counts[source] > 0 && !predictionSourceFilter.visibility[source],
      )
    : false;
  const activeFilterCount = (hasSourceHidden ? 1 : 0) + classFilters.length;
  const listQueryValue = useMemo(
    () => ({
      searchQuery: trimmedQuery,
      classFilters,
      sortMode,
      onScreenOnly,
      registerExtraClasses,
    }),
    [classFilters, onScreenOnly, registerExtraClasses, sortMode, trimmedQuery],
  );

  const showTopFrameBar =
    showFrameFilter &&
    (aiReviewableCount > 0 || userBoxes.length > 0 || Boolean(resolvedVideoTrackPanel));

  const hasAiRows = aiReviewableCount > 0 && filteredAiBoxes.length > 0;
  const aiOpen = !aiSectionCollapsed && hasAiRows;
  const manualOpen = !manualSectionCollapsed && orderedUserBoxes.length > 0;

  useLayoutEffect(() => {
    const syncOffsets = () => {
      if (aiListWrapRef.current) setAiScrollMargin(aiListWrapRef.current.offsetTop);
      if (manualListWrapRef.current) setManualScrollMargin(manualListWrapRef.current.offsetTop);
      const scroller = parentRef.current;
      const content = scrollContentRef.current;
      if (scroller && content) {
        const maxTop = Math.max(0, content.offsetHeight - scroller.clientHeight);
        if (scroller.scrollTop > maxTop) {
          scroller.scrollTop = maxTop;
        }
      }
    };
    syncOffsets();
    const observer = new ResizeObserver(syncOffsets);
    if (scrollContentRef.current) observer.observe(scrollContentRef.current);
    if (aiListWrapRef.current) observer.observe(aiListWrapRef.current);
    if (manualListWrapRef.current) observer.observe(manualListWrapRef.current);
    return () => observer.disconnect();
  }, [
    aiOpen,
    manualOpen,
    hasMultimodalCameras,
    modalityFilter,
    filteredAiBoxes.length,
    orderedUserBoxes.length,
    selectedAiBox?.id,
    selectedAnnotation?.id,
  ]);

  const selectBox = (box: Annotation | AiBox, shift: boolean | undefined) => {
    if (!shift && multimodal && "sensor_role" in box && box.sensor_role) {
      multimodal.onOpenCamera2D(box.sensor_role, box.id);
      return;
    }
    const frame = shift ? null : firstTrackFrame(box);
    if (onSelectVideoObject) {
      onSelectVideoObject(box.id, { shift: !!shift, frameIndex: frame ?? undefined });
      return;
    }
    if (!shift) {
      if (frame !== null) onSeekFrame?.(frame);
    }
    onSelect(box.id, { shift: !!shift });
  };

  const aiVirtualizer = useVirtualizer({
    count: filteredAiBoxes.length,
    getItemKey: useCallback(
      (index: number) => `ai-${filteredAiBoxes[index].id}`,
      [filteredAiBoxes],
    ),
    getScrollElement: () => parentRef.current,
    estimateSize: () => QUEUE_ROW_HEIGHT,
    scrollMargin: aiScrollMargin,
    overscan: 8,
  });

  const manualVirtualizer = useVirtualizer({
    count: orderedUserBoxes.length,
    getItemKey: useCallback(
      (index: number) => `user-${orderedUserBoxes[index].box.id}`,
      [orderedUserBoxes],
    ),
    getScrollElement: () => parentRef.current,
    estimateSize: () => QUEUE_ROW_HEIGHT,
    scrollMargin: manualScrollMargin,
    overscan: 8,
  });

  const aiItems = aiVirtualizer.getVirtualItems();
  const manualItems = manualVirtualizer.getVirtualItems();

  const onFetchMoreRef = useRef(onFetchMore);
  useEffect(() => {
    onFetchMoreRef.current = onFetchMore;
  }, [onFetchMore]);
  const canFetchMore = Boolean(hasMore && !isFetchingMore && onFetchMore);
  useEffect(() => {
    if (!aiOpen || !aiItems.length || !canFetchMore) return;
    const visibleAiNearEnd =
      filteredAiBoxes.length > 0 &&
      aiItems.some((item) => item.index >= Math.max(0, filteredAiBoxes.length - 4));
    if (visibleAiNearEnd) onFetchMoreRef.current?.();
  }, [aiItems, aiOpen, canFetchMore, filteredAiBoxes.length]);

  const [dockSlot, setDockSlot] = useState<HTMLDivElement | null>(null);

  const togglePanel = (panel: Exclude<ActiveUtilityPanel, null>) => {
    setActivePanel((prev) => (prev === panel ? null : panel));
  };

  return (
    <div className="relative flex flex-1 flex-col min-h-0 overflow-hidden">
      <div
        data-testid="inspector-utility-bar"
        className="flex h-(--sc-ctrl-h-sm) shrink-0 items-center justify-between gap-1 overflow-x-auto border-b border-border bg-card px-1.5 [scrollbar-width:none]"
      >
        <div className="flex items-center gap-0.5">
          <button
            type="button"
            data-testid="inspector-search-toggle"
            aria-label="搜索标注"
            aria-expanded={activePanel === "search"}
            title="搜索标注"
            onClick={() => togglePanel("search")}
            className={cn(
              "inline-flex size-(--sc-ctrl-h-xs) shrink-0 cursor-pointer items-center justify-center rounded-sm border border-transparent text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring",
              (activePanel === "search" || trimmedQuery.length > 0) &&
                "border-border bg-selected text-foreground",
            )}
          >
            <Icon name="search" size={14} />
          </button>
          <button
            type="button"
            data-testid="inspector-filter-toggle"
            aria-label="筛选标注"
            aria-expanded={activePanel === "filter"}
            title="筛选来源与类别"
            onClick={() => togglePanel("filter")}
            className={cn(
              "relative inline-flex size-(--sc-ctrl-h-xs) shrink-0 cursor-pointer items-center justify-center rounded-sm border border-transparent text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring",
              (activePanel === "filter" || activeFilterCount > 0) &&
                "border-border bg-selected text-foreground",
            )}
          >
            <Icon name="slidersHorizontal" size={14} />
            {activeFilterCount > 0 && (
              <span
                aria-hidden="true"
                className="absolute right-1 top-1 size-1.5 rounded-full bg-status-info"
              />
            )}
          </button>
          <button
            type="button"
            data-testid="inspector-sort-toggle"
            aria-label="排序标注"
            aria-expanded={activePanel === "sort"}
            title="排序方式"
            onClick={() => togglePanel("sort")}
            className={cn(
              "inline-flex size-(--sc-ctrl-h-xs) shrink-0 cursor-pointer items-center justify-center rounded-sm border border-transparent text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring",
              (activePanel === "sort" || sortMode !== "default") &&
                "border-border bg-selected text-foreground",
            )}
          >
            <ArrowUpDown className="size-3.5" aria-hidden="true" />
          </button>
          {viewportVisibleIds !== null && (
            <button
              type="button"
              data-testid="inspector-on-screen-toggle"
              aria-label="仅显示视野内对象"
              aria-pressed={onScreenOnly}
              title={onScreenOnly ? "显示全部 3D 对象" : "仅显示当前 3D 视锥视野内的对象"}
              onClick={() => setOnScreenOnly((prev) => !prev)}
              className={cn(
                "inline-flex h-(--sc-ctrl-h-xs) shrink-0 cursor-pointer items-center justify-center gap-1 whitespace-nowrap rounded-sm border border-transparent text-xs leading-none text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring",
                showTopFrameBar ? "w-(--sc-ctrl-h-xs)" : "px-1.5",
                onScreenOnly && "border-border bg-selected text-foreground",
              )}
            >
              <ScanEye className="size-3.5 shrink-0" aria-hidden="true" />
              {!showTopFrameBar && <span>视野内</span>}
            </button>
          )}
          {capabilityWarnings && capabilityWarnings.length > 0 && (
            <CapabilityWarningsPopover
              warnings={capabilityWarnings}
              onFillAttribute={onFillAttribute}
              testId="ai-inspector-capability-warnings"
              side="bottom"
              align="end"
            />
          )}
        </div>

        {showTopFrameBar && (
          <FilterGroup label="显示范围" compact hideLabel className="shrink-0">
            <FrameFilterTabs value={frameFilter} onChange={setFrameFilter} />
          </FilterGroup>
        )}
      </div>

      <InspectorCollapsible open={activePanel === "search"} className="shrink-0 bg-muted/40">
        <div className="flex h-(--sc-ctrl-h-sm) items-center gap-1.5 border-b border-border px-2.5">
          <input
            ref={searchInputRef}
            type="search"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                if (searchQuery) setSearchQuery("");
                else setActivePanel(null);
              }
            }}
            placeholder="搜索类别、文本或属性…"
            aria-label="搜索标注内容"
            data-testid="inspector-search-input"
            className="h-(--sc-ctrl-h-xs) min-w-0 flex-1 rounded-sm border border-border bg-card px-2 text-xs text-foreground placeholder:text-muted-foreground focus-visible:outline-2 focus-visible:outline-ring"
          />
          {searchQuery && (
            <button
              type="button"
              aria-label="清除搜索"
              onClick={() => setSearchQuery("")}
              className="inline-flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-sm text-muted-foreground hover:bg-accent hover:text-foreground"
            >
              <Icon name="x" size={12} />
            </button>
          )}
        </div>
      </InspectorCollapsible>

      <InspectorCollapsible
        open={activePanel === "filter"}
        className="shrink-0 border-b border-border bg-muted/40"
      >
        <div data-testid="inspector-filter-panel" className="flex flex-col gap-2 px-2.5 py-2">
          {predictionSourceFilter && hasKnownPredictionSources && (
            <div className="flex items-center justify-between gap-2">
              <span className="shrink-0 text-xs font-medium text-muted-foreground">
                AI 待审来源
              </span>
              <PredictionSourceFilterInline filter={predictionSourceFilter} />
            </div>
          )}
          {availableClasses.length > 0 && (
            <div className="flex flex-col gap-1">
              <span className="text-xs font-medium text-muted-foreground">类别</span>
              <FilterCombobox
                mode="multiple"
                label="类别"
                size="sm"
                placeholder="筛选类别…"
                options={classOptions}
                value={classFilters}
                onValueChange={setClassFilters}
                testId="inspector-class-combobox"
                className="w-full"
              />
            </div>
          )}
          {!hasKnownPredictionSources && availableClasses.length === 0 && (
            <span className="text-xs text-muted-foreground">暂无可筛选项</span>
          )}
        </div>
      </InspectorCollapsible>

      <InspectorCollapsible
        open={activePanel === "sort"}
        className="shrink-0 border-b border-border bg-muted/40"
      >
        <div
          data-testid="inspector-sort-panel"
          role="radiogroup"
          aria-label="排序方式"
          className="flex flex-col gap-0.5 px-1.5 py-1.5"
        >
          {SORT_OPTIONS.map((opt) => {
            const active = sortMode === opt.value;
            return (
              <button
                key={opt.value}
                type="button"
                role="radio"
                aria-checked={active}
                onClick={() => {
                  setSortMode(opt.value);
                  setActivePanel(null);
                }}
                className={cn(
                  "flex h-6 w-full cursor-pointer items-center justify-between rounded-sm px-2 text-left text-xs transition-colors hover:bg-accent",
                  active ? "bg-selected font-medium text-foreground" : "text-muted-foreground",
                )}
              >
                <span>{opt.label}</span>
                {active && <Icon name="check" size={12} className="shrink-0 text-foreground" />}
              </button>
            );
          })}
        </div>
      </InspectorCollapsible>

      <InspectorListQueryContext.Provider value={listQueryValue}>
        <InspectorDockHostContext.Provider value={dockSlot}>
          <ScrollArea
            ref={parentRef}
            className={cn(
              "flex-1 overflow-y-auto scroll-pt-8 [overflow-anchor:none]",
              hasSelectionBar && "pb-16",
            )}
          >
            <div ref={scrollContentRef} className="relative flex flex-col">
              <div
                data-testid="section-header-ai"
                className={cn(
                  SECTION_HEADER_CLASS,
                  "sticky top-0 z-local-3 border-b border-border/60",
                  onToggleAiSection && "transition-colors duration-150 hover:bg-muted",
                )}
              >
                {onToggleAiSection ? (
                  <button
                    type="button"
                    onClick={onToggleAiSection}
                    aria-expanded={!aiSectionCollapsed}
                    title={aiSectionCollapsed ? "展开AI 待审" : "折叠AI 待审"}
                    className="flex min-w-0 flex-1 cursor-pointer appearance-none items-center gap-1 border-0 bg-transparent p-0 text-left text-foreground"
                  >
                    <Icon
                      name="chevRight"
                      size={12}
                      className={cn(INSPECTOR_CHEVRON_CLASS, !aiSectionCollapsed && "rotate-90")}
                    />
                    <span className="whitespace-nowrap text-sm font-semibold">AI 待审</span>
                  </button>
                ) : (
                  <span className="whitespace-nowrap text-sm font-semibold">AI 待审</span>
                )}
                <span className="shrink-0 text-xs font-medium tabular-nums text-muted-foreground">
                  {showFrameFilter && frameFilter === "current"
                    ? `${filteredAiBoxes.length}/${aiVisibleCount}`
                    : filteredAiBoxes.length}
                </span>
              </div>

              <div ref={aiListWrapRef} hidden={!hasAiRows}>
                <InspectorCollapsible open={!aiSectionCollapsed}>
                  <div
                    className="relative py-0.5 h-[var(--ai-inspector-ai-height)]"
                    // eslint-disable-next-line no-restricted-syntax -- Virtualizer total height for AI section
                    style={
                      {
                        "--ai-inspector-ai-height": `${aiVirtualizer.getTotalSize()}px`,
                      } as CSSProperties
                    }
                  >
                    {aiItems.map((vItem) => {
                      const box = filteredAiBoxes[vItem.index];
                      if (!box) return null;
                      const isExpandedAi = selectedAiBox?.id === box.id;
                      const meta = isExpandedAi
                        ? annotationToolMeta(box, imageWidth, imageHeight)
                        : null;
                      const ocrText =
                        isExpandedAi && typeof box.attributes?.text === "string"
                          ? box.attributes.text.trim()
                          : "";
                      return (
                        <div
                          key={`ai-${box.id}`}
                          data-index={vItem.index}
                          data-workbench-video-tool-command={onSelectVideoObject ? "" : undefined}
                          ref={aiVirtualizer.measureElement}
                          // eslint-disable-next-line no-restricted-syntax -- Virtualizer row offset
                          style={
                            {
                              "--ai-inspector-row-y": `${vItem.start - aiScrollMargin}px`,
                            } as CSSProperties
                          }
                          className="absolute left-0 top-0 w-full translate-y-[var(--ai-inspector-row-y)]"
                        >
                          <BoxListItem
                            b={box}
                            isAi
                            rasterMaskStatus={rasterMaskStatusById?.get(box.id)}
                            onRetryRasterMask={
                              onRetryRasterMask ? () => onRetryRasterMask(box.id) : undefined
                            }
                            selected={selSet.has(box.id)}
                            dimmed={dimmedAiIds?.has(box.id) ?? false}
                            imageWidth={imageWidth}
                            imageHeight={imageHeight}
                            onSelect={(e) => selectBox(box, e?.shiftKey)}
                            onAccept={() => onAcceptPrediction(box)}
                            onReject={() => onRejectPrediction?.(box)}
                            onRefine={
                              onRefinePrediction && box.geometry?.type === "polygon"
                                ? () => onRefinePrediction(box)
                                : undefined
                            }
                          />
                          <InspectorCollapsible open={isExpandedAi}>
                            <div
                              data-testid="inline-ai-review-drawer"
                              className="flex flex-col gap-1.5 border-b border-border/50 pl-6 pr-2.5"
                            >
                              {meta && (
                                <div className="flex min-h-(--sc-ctrl-h-sm) flex-wrap items-center gap-x-1.5 gap-y-0.5 text-xs tabular-nums text-muted-foreground">
                                  <span>
                                    {predictionSourceLabel(box.predictionSource)}{" "}
                                    {(box.conf * 100).toFixed(0)}%
                                    {meta.detail ? ` · ${meta.detail}` : ""}
                                  </span>
                                  {editedAiBoxAttrs && Object.keys(editedAiBoxAttrs).length > 0 && (
                                    <span className="text-status-caution">· 已改动</span>
                                  )}
                                  {aiAttrMissing.length > 0 && (
                                    <span className="text-status-caution">
                                      · 缺 {aiAttrMissing.length} 必填
                                    </span>
                                  )}
                                </div>
                              )}
                              {ocrText && (
                                <div className="truncate text-xs text-foreground" title={ocrText}>
                                  {ocrText}
                                </div>
                              )}

                              {aiBoxAttrs && attributeSchema && (
                                <AttributeForm
                                  key={box.id}
                                  schema={attributeSchema}
                                  className={box.cls}
                                  attributes={aiBoxAttrs}
                                  onChange={onChangeAiBoxAttrs}
                                  readOnly={readOnly}
                                  immediate
                                  hideHeading
                                  compact
                                />
                              )}

                              <div
                                data-testid="ai-candidate-review-actions"
                                className="flex min-h-(--sc-ctrl-h-sm) items-center gap-1.5"
                              >
                                <Button
                                  type="button"
                                  variant="primary"
                                  size="xs"
                                  data-testid="ai-candidate-accept"
                                  disabled={readOnly || aiAttrMissing.length > 0}
                                  title={
                                    aiAttrMissing.length > 0
                                      ? "请先补齐候选必填属性"
                                      : "接受当前候选及属性改动"
                                  }
                                  onClick={() => onAcceptPrediction(box)}
                                >
                                  <Icon name="check" size={12} />
                                  接受
                                </Button>
                                <Button
                                  type="button"
                                  variant="ghost"
                                  size="xs"
                                  data-testid="ai-candidate-reject"
                                  disabled={readOnly || !onRejectPrediction}
                                  onClick={() => onRejectPrediction?.(box)}
                                >
                                  <Icon name="x" size={12} />
                                  拒绝
                                </Button>
                              </div>
                            </div>
                          </InspectorCollapsible>
                        </div>
                      );
                    })}
                  </div>
                  {(hasMore || isFetchingMore) && (
                    <div className="px-2 py-1.5 text-center text-xs text-muted-foreground">
                      {isFetchingMore ? (
                        "加载更多预测..."
                      ) : (
                        <button
                          type="button"
                          onClick={onFetchMore}
                          className="cursor-pointer appearance-none rounded border border-border bg-transparent px-3 py-1 text-sm text-muted-foreground hover:bg-muted hover:text-foreground"
                        >
                          加载更多
                        </button>
                      )}
                    </div>
                  )}
                </InspectorCollapsible>
              </div>

              <div
                data-testid="section-header-manual"
                className={cn(
                  SECTION_HEADER_CLASS,
                  "sticky top-(--sc-ctrl-h-sm) z-local-2 border-y border-border/60",
                  resolvedVideoTrackPanel ? "bottom-(--sc-ctrl-h-sm)" : "bottom-0",
                  onToggleManualSection && "transition-colors duration-150 hover:bg-muted",
                )}
              >
                {onToggleManualSection ? (
                  <button
                    type="button"
                    onClick={onToggleManualSection}
                    aria-expanded={!manualSectionCollapsed}
                    title={manualSectionCollapsed ? "展开人工" : "折叠人工"}
                    className="flex min-w-0 flex-1 cursor-pointer appearance-none items-center gap-1 border-0 bg-transparent p-0 text-left text-foreground"
                  >
                    <Icon
                      name="chevRight"
                      size={12}
                      className={cn(
                        INSPECTOR_CHEVRON_CLASS,
                        !manualSectionCollapsed && "rotate-90",
                      )}
                    />
                    <span className="whitespace-nowrap text-sm font-semibold">人工</span>
                  </button>
                ) : (
                  <span className="whitespace-nowrap text-sm font-semibold">人工</span>
                )}
                <span className="shrink-0 text-xs font-medium tabular-nums text-muted-foreground">
                  {(showFrameFilter && frameFilter === "current") ||
                  (hasMultimodalCameras && modalityFilter !== "all")
                    ? `${filteredUserBoxes.length}/${userBoxes.length}`
                    : filteredUserBoxes.length}
                </span>
              </div>

              {hasMultimodalCameras && !manualSectionCollapsed && (
                <div
                  data-testid="inspector-modality-filter"
                  className="flex h-(--sc-ctrl-h-sm) shrink-0 items-center overflow-x-auto border-b border-border/60 bg-card px-1.5 [scrollbar-width:none]"
                >
                  <SegmentedControl
                    aria-label="模态筛选"
                    value={modalityFilter}
                    onValueChange={(next) => {
                      if (next !== null) setModalityFilter(next as MultimodalInspectorFilter);
                    }}
                    className="grid w-full grid-cols-[repeat(4,minmax(max-content,1fr))] p-px"
                  >
                    <SegmentedControlItem value="all" className="px-1 text-xs">
                      全部
                    </SegmentedControlItem>
                    <SegmentedControlItem value="3d" className="px-1 text-xs">
                      3D
                    </SegmentedControlItem>
                    <SegmentedControlItem value="current-camera" className="px-1 text-xs">
                      当前相机
                    </SegmentedControlItem>
                    <SegmentedControlItem value="all-2d" className="px-1 text-xs">
                      全部 2D
                    </SegmentedControlItem>
                  </SegmentedControl>
                </div>
              )}

              <div ref={manualListWrapRef}>
                {hasMultimodalCameras &&
                  !manualSectionCollapsed &&
                  orderedUserBoxes.length === 0 && (
                    <p
                      data-testid="inspector-modality-empty"
                      className="m-0 px-3 py-2 text-xs text-muted-foreground"
                    >
                      {modalityFilter === "current-camera" && !multimodal?.activeCameraRole
                        ? "当前处于 3D 视图，切换至相机标签页后显示当前相机标注"
                        : modalityFilter === "current-camera"
                          ? "当前相机暂无 2D 标注"
                          : modalityFilter === "all-2d"
                            ? "暂无 2D 相机标注"
                            : "暂无匹配标注"}
                    </p>
                  )}
                <InspectorCollapsible open={manualOpen}>
                  <div
                    className="relative py-0.5 h-[var(--ai-inspector-manual-height)]"
                    // eslint-disable-next-line no-restricted-syntax -- Virtualizer total height for manual section
                    style={
                      {
                        "--ai-inspector-manual-height": `${manualVirtualizer.getTotalSize()}px`,
                      } as CSSProperties
                    }
                  >
                    {manualItems.map((vItem) => {
                      const entry = orderedUserBoxes[vItem.index];
                      if (!entry) return null;
                      const { box, depth } = entry;
                      const linkedCameraMember = isLinkedCameraMember(box, multimodal);
                      const isExpandedManual =
                        multiCount <= 1 && selSet.has(box.id) && selSet.size === 1;
                      const meta = isExpandedManual
                        ? annotationToolMeta(box, imageWidth, imageHeight)
                        : null;
                      const canShowManualAttrs =
                        isExpandedManual &&
                        !isVideoTask &&
                        Boolean(selectedAnnotation && selectedAnnotation.id === box.id) &&
                        Boolean(attributeSchema && onUpdateAttributes);

                      return (
                        <div
                          key={`user-${box.id}`}
                          data-index={vItem.index}
                          data-workbench-video-tool-command={onSelectVideoObject ? "" : undefined}
                          ref={manualVirtualizer.measureElement}
                          // eslint-disable-next-line no-restricted-syntax -- Virtualizer row offset
                          style={
                            {
                              "--ai-inspector-row-y": `${vItem.start - manualScrollMargin}px`,
                            } as CSSProperties
                          }
                          className="absolute left-0 top-0 w-full translate-y-[var(--ai-inspector-row-y)]"
                        >
                          <div className={depth ? "ml-4 border-l-2 border-border/60" : undefined}>
                            <BoxListItem
                              b={box}
                              trackNumber={
                                box.track_id ? (trackNumbers?.get(box.track_id) ?? null) : null
                              }
                              cameraLabel={
                                box.sensor_role
                                  ? (cameraNameByRole.get(box.sensor_role) ?? box.sensor_role)
                                  : null
                              }
                              ownershipLabel={linkedCameraMember ? "3D 联动" : null}
                              calibrationStale={box.calibration_stale === true}
                              rasterMaskStatus={rasterMaskStatusById?.get(box.id)}
                              onRetryRasterMask={
                                onRetryRasterMask ? () => onRetryRasterMask(box.id) : undefined
                              }
                              orphan={orphanUserBoxIds?.has(box.id) ?? false}
                              selected={selSet.has(box.id)}
                              imageWidth={imageWidth}
                              imageHeight={imageHeight}
                              onSelect={(e) => selectBox(box, e?.shiftKey)}
                              onDelete={
                                !readOnly && !box.is_locked
                                  ? () => onDeleteUserBox(box.id)
                                  : undefined
                              }
                              onChangeClass={
                                !readOnly &&
                                !box.is_locked &&
                                onChangeUserBoxClass &&
                                !linkedCameraMember
                                  ? () => onChangeUserBoxClass(box.id)
                                  : undefined
                              }
                              onToggleFlag={
                                onToggleUserBoxFlag
                                  ? (flag) => onToggleUserBoxFlag(box.id, flag)
                                  : undefined
                              }
                              onRefine={
                                box.geometry?.type === "raster_mask"
                                  ? !readOnly && !box.is_locked && onEditRasterMask
                                    ? () => onEditRasterMask(box.id)
                                    : undefined
                                  : onRefineUserPolygon && box.geometry?.type === "polygon"
                                    ? () => onRefineUserPolygon(box.id)
                                    : undefined
                              }
                            />
                            <InspectorCollapsible open={isExpandedManual}>
                              <div
                                data-testid="inline-manual-attr-drawer"
                                className="flex min-h-(--sc-ctrl-h-sm) flex-col justify-center gap-1.5 border-b border-border/50 pl-6 pr-2.5 empty:hidden has-[input,select,textarea]:py-1.5"
                              >
                                {meta && (
                                  <div className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-xs tabular-nums text-muted-foreground">
                                    <span>{meta.detail || meta.label}</span>
                                    {attrMissing.length > 0 && canShowManualAttrs && (
                                      <span className="text-status-caution">
                                        · 缺 {attrMissing.length} 必填
                                      </span>
                                    )}
                                  </div>
                                )}
                                {canShowManualAttrs &&
                                  selectedAnnotation &&
                                  attributeSchema &&
                                  onUpdateAttributes && (
                                    <AttributeForm
                                      schema={attributeSchema}
                                      className={selectedAnnotation.class_name}
                                      attributes={selectedAnnotation.attributes ?? {}}
                                      attributesMeta={selectedAnnotation.attributes_meta}
                                      onChange={(next) =>
                                        onUpdateAttributes(selectedAnnotation.id, next)
                                      }
                                      readOnly={readOnly}
                                      hideHeading
                                      compact
                                      shortcutRegion={!isVideoTask}
                                    />
                                  )}
                              </div>
                            </InspectorCollapsible>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </InspectorCollapsible>
              </div>

              {resolvedVideoTrackPanel && (
                <div data-testid="video-track-panel-row" className="contents">
                  {resolvedVideoTrackPanel}
                </div>
              )}
            </div>
          </ScrollArea>
        </InspectorDockHostContext.Provider>
      </InspectorListQueryContext.Provider>
      <div
        ref={setDockSlot}
        className={cn(
          "pointer-events-none absolute inset-x-2 z-local-overlay flex flex-col items-stretch gap-1.5",
          hasSelectionBar ? "bottom-12" : "bottom-2",
        )}
      />
      {selectionBar}
    </div>
  );
}

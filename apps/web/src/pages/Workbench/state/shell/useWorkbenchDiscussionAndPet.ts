import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type MutableRefObject,
  type RefObject,
} from "react";
import type { AnnotationResponse } from "@/types";
import type { AttributeSchema } from "@/api/projects";
import { useAnnotationCommentCounts } from "@/hooks/useAnnotationCommentCounts";
import { isCurrentAuthOwner } from "@/stores/authStore";
import { randomId } from "@/utils/id";
import type { WorkbenchDiscussionRequest } from "@/utils/workbenchNavigation";
import type { WorkbenchWorkspaceCommands } from "../../layout/workbenchPanelRegistry";
import { getMissingRequired } from "../../shell/AttributeForm";
import type { SelectedAnnotationCardProps } from "../../shell/SelectedAnnotationCard";
import type { PetSelectionSourceKind, WorkbenchPetContext } from "../../shell/pet/usePetState";
import type { StageKind } from "../../stages/types";
import type { useDiscussionDraftStore } from "../DiscussionDraftProvider";
import { useCanvasDraftPersistence } from "../useCanvasDraftPersistence";
import { useDiscussionNavigation } from "../useDiscussionNavigation";
import { useWorkbenchSecondaryReady } from "../workbenchReadySignal";
import type { useWorkbenchState } from "../useWorkbenchState";
import type { AiBox } from "../transforms";

type WorkbenchStoreState = ReturnType<typeof useWorkbenchState>;

export interface UseWorkbenchDiscussionAndPetParams {
  mode: "annotate" | "review";
  stageKind: StageKind;
  isVideoTask: boolean;
  projectId: string | undefined;
  taskId: string | undefined;
  meUserId: string | undefined;
  locationKey: string;
  locationPathname: string;
  locationSearch: string;
  discussionRequest: WorkbenchDiscussionRequest;
  discussionTaskError: string | null;
  isProjectLoading: boolean;
  waitingForTaskList: boolean;
  shouldLoadDirectTask: boolean;
  directTaskLoading: boolean;
  refetchDirectTask: () => Promise<unknown>;
  annotationsData: AnnotationResponse[] | undefined;
  annotationsReady: boolean;
  annotationsRef: MutableRefObject<AnnotationResponse[]>;
  refetchAnnotations: (opts: {
    cancelRefetch: boolean;
  }) => Promise<{ isError: boolean; error: unknown; data?: AnnotationResponse[] }>;
  visibleAnnotationsData: AnnotationResponse[];
  selectedId: string | null;
  selectedIds: string[];
  selectedAiBox: AiBox | null;
  selectionCount: number;
  selectionCard: SelectedAnnotationCardProps | null;
  selectionSourceKind: PetSelectionSourceKind;
  attributeSchema: AttributeSchema | undefined;
  diffMode: string | undefined;
  aiBoxesLength: number;
  samCandidatesLength: number;
  samIsRunning: boolean;
  aiRunning: boolean;
  isSubmittingTask: boolean;
  bulkUpdatePending: boolean;
  online: boolean;
  queueCount: number;
  isLocked: boolean;
  showAnnotationComments: boolean;
  discussionDraftStore: ReturnType<typeof useDiscussionDraftStore>;
  canvasDraft: WorkbenchStoreState["canvasDraft"];
  beginCanvasDraft: WorkbenchStoreState["beginCanvasDraft"];
  releaseCanvasDraft: WorkbenchStoreState["releaseCanvasDraft"];
  consumeCanvasResult: WorkbenchStoreState["consumeCanvasResult"];
  currentTaskIdRef: MutableRefObject<string | undefined>;
  maskNavigationGuardRef: MutableRefObject<() => Promise<boolean>>;
  workspaceCommands: RefObject<WorkbenchWorkspaceCommands | null>;
  videoCollaborationEnabled: boolean;
  activeVideoSegmentId: string | null;
  cancelVideoIssueNavigation: () => void;
  requestVideoSelectionReady: (annotationId: string, isCurrent: () => boolean) => Promise<boolean>;
  handleSelectBox: (id: string | null) => void;
}

export function useWorkbenchDiscussionAndPet({
  mode,
  stageKind,
  isVideoTask,
  projectId,
  taskId,
  meUserId,
  locationKey,
  locationPathname,
  locationSearch,
  discussionRequest,
  discussionTaskError,
  isProjectLoading,
  waitingForTaskList,
  shouldLoadDirectTask,
  directTaskLoading,
  refetchDirectTask,
  annotationsData,
  annotationsReady,
  annotationsRef,
  refetchAnnotations,
  visibleAnnotationsData,
  selectedId,
  selectedIds,
  selectedAiBox,
  selectionCount,
  selectionCard,
  selectionSourceKind,
  attributeSchema,
  diffMode,
  aiBoxesLength,
  samCandidatesLength,
  samIsRunning,
  aiRunning,
  isSubmittingTask,
  bulkUpdatePending,
  online,
  queueCount,
  isLocked,
  showAnnotationComments,
  discussionDraftStore,
  canvasDraft,
  beginCanvasDraft,
  releaseCanvasDraft,
  consumeCanvasResult,
  currentTaskIdRef,
  maskNavigationGuardRef,
  workspaceCommands,
  videoCollaborationEnabled,
  activeVideoSegmentId,
  cancelVideoIssueNavigation,
  requestVideoSelectionReady,
  handleSelectBox,
}: UseWorkbenchDiscussionAndPetParams) {
  const discussionAnnotationClassById = useMemo(
    () =>
      annotationsReady
        ? Object.fromEntries((annotationsData ?? []).map((ann) => [ann.id, ann.class_name]))
        : undefined,
    [annotationsData, annotationsReady],
  );
  const discussionAnnotationIds = useMemo(
    () => (annotationsReady ? (annotationsData ?? []).map((ann) => ann.id) : undefined),
    [annotationsData, annotationsReady],
  );
  const secondaryReady = useWorkbenchSecondaryReady(taskId);
  const annotationCommentCountsQuery = useAnnotationCommentCounts(
    taskId,
    projectId,
    secondaryReady && (stageKind === "image" || stageKind === "video") && showAnnotationComments,
  );
  const annotationCommentCounts = annotationCommentCountsQuery.data?.counts;
  useCanvasDraftPersistence({
    taskId,
    projectId,
    store: discussionDraftStore,
    annotationIds: discussionAnnotationIds,
    canvasDraft,
    beginCanvasDraft,
    releaseCanvasDraft,
    consumeCanvasResult,
  });

  const discussionCanvasContextRef = useRef({ projectId, taskId, draft: canvasDraft });
  discussionCanvasContextRef.current = { projectId, taskId, draft: canvasDraft };
  const discussionCanvasOrigin = canvasDraft.origin;
  const canEditDiscussionCanvas = () => {
    const current = discussionCanvasContextRef.current;
    const target = discussionCanvasOrigin?.target;
    return Boolean(
      discussionCanvasOrigin &&
      discussionDraftStore?.isOwned(discussionCanvasOrigin) &&
      current.draft.active &&
      current.draft.origin?.requestId === discussionCanvasOrigin.requestId &&
      target?.projectId === current.projectId &&
      target?.taskId === current.taskId &&
      (target?.kind === "task" ||
        (target?.kind === "annotation" &&
          annotationsRef.current.some((ann) => ann.id === target.annotationId))),
    );
  };
  const discussionCanvasEditable = canEditDiscussionCanvas();

  const { selectedRequiredMissingCount, selectedHasLockedOrHidden } = useMemo(() => {
    const schema = attributeSchema?.fields?.length ? attributeSchema : undefined;
    const checkFlags = selectionCount > 1;
    let selectedRequiredMissingCount = 0;
    let selectedHasLockedOrHidden = false;
    if (selectedIds.length && (schema || checkFlags)) {
      const selected = new Set(selectedIds);
      for (const annotation of visibleAnnotationsData) {
        if (!selected.has(annotation.id)) continue;
        if (schema) {
          selectedRequiredMissingCount += getMissingRequired(
            schema,
            annotation.class_name,
            annotation.attributes ?? {},
          ).length;
        }
        if (checkFlags && (annotation.is_locked || annotation.is_hidden)) {
          selectedHasLockedOrHidden = true;
          if (!schema) break;
        }
      }
    }
    return { selectedRequiredMissingCount, selectedHasLockedOrHidden };
  }, [attributeSchema, selectedIds, selectionCount, visibleAnnotationsData]);
  const petQuality = useMemo<WorkbenchPetContext["quality"]>(() => {
    const warnings: string[] = [];
    if (selectedAiBox) warnings.push("候选待确认");
    if (selectedRequiredMissingCount > 0) warnings.push("必填属性未填");
    if (selectionCount > 1 && selectedHasLockedOrHidden) warnings.push("多选含锁定/隐藏");
    if (selectionSourceKind === "interpolated") warnings.push("插值帧");
    if (isVideoTask && selectionSourceKind === "prediction" && !selectedAiBox)
      warnings.push("预测来源");
    return {
      warningCount: warnings.length,
      primaryWarning: warnings[0] ?? null,
    };
  }, [
    selectedAiBox,
    selectedHasLockedOrHidden,
    selectedRequiredMissingCount,
    isVideoTask,
    selectionCount,
    selectionSourceKind,
  ]);
  const petCandidateCount = (diffMode !== "final" ? aiBoxesLength : 0) + samCandidatesLength;
  const petContext = useMemo<WorkbenchPetContext>(
    () => ({
      selection: {
        count: selectionCount,
        title: selectionCard?.title ?? null,
        collapsed: selectionCard?.collapsed ?? false,
        sourceKind: selectionSourceKind,
      },
      ai: {
        running: aiRunning || samIsRunning,
        candidateCount: petCandidateCount,
        backendOnline: undefined,
      },
      workflow: {
        saving: isSubmittingTask || bulkUpdatePending,
        offline: !online,
        offlineQueueCount: queueCount,
        readOnly: isLocked,
        reviewMode: mode === "review",
      },
      quality: petQuality,
      counts: {
        annotationCount: annotationsData?.length ?? 0,
      },
    }),
    [
      aiRunning,
      annotationsData?.length,
      bulkUpdatePending,
      isLocked,
      isSubmittingTask,
      mode,
      online,
      petCandidateCount,
      petQuality,
      queueCount,
      samIsRunning,
      selectionCard?.collapsed,
      selectionCard?.title,
      selectionCount,
      selectionSourceKind,
    ],
  );

  const discussionNavigationKey = JSON.stringify([locationKey, locationPathname, locationSearch]);
  const discussionRetryOwner = JSON.stringify([meUserId, discussionNavigationKey]);
  const discussionRetryOwnerRef = useRef(discussionRetryOwner);
  discussionRetryOwnerRef.current = discussionRetryOwner;
  const [annotationDiscussionRequest, setAnnotationDiscussionRequest] = useState<{
    requestId: string;
    projectId: string;
    taskId: string;
    annotationId: string;
  } | null>(null);
  const annotationDiscussionRequestOwnerRef = useRef<string | null>(meUserId ?? null);
  useEffect(() => {
    const ownerId = meUserId ?? null;
    if (annotationDiscussionRequestOwnerRef.current !== ownerId) {
      annotationDiscussionRequestOwnerRef.current = ownerId;
      setAnnotationDiscussionRequest(null);
    }
  }, [meUserId]);
  useEffect(() => {
    setAnnotationDiscussionRequest((current) =>
      current && (current.projectId !== projectId || current.taskId !== taskId) ? null : current,
    );
  }, [projectId, taskId]);

  const openAnnotationComments = useCallback(
    async (annotationId: string) => {
      if (
        (stageKind !== "image" && stageKind !== "video") ||
        !projectId ||
        !taskId ||
        !meUserId ||
        !isCurrentAuthOwner(meUserId)
      )
        return;
      const annotation = annotationsRef.current.find(
        (item) =>
          item.id === annotationId && item.task_id === taskId && item.is_active && !item.is_hidden,
      );
      if (!annotation) return;
      if (!(await maskNavigationGuardRef.current())) return;
      if (
        !isCurrentAuthOwner(meUserId) ||
        discussionCanvasContextRef.current.projectId !== projectId ||
        discussionCanvasContextRef.current.taskId !== taskId ||
        currentTaskIdRef.current !== taskId ||
        !annotationsRef.current.some(
          (item) =>
            item.id === annotationId &&
            item.task_id === taskId &&
            item.is_active &&
            !item.is_hidden,
        )
      )
        return;
      if (isVideoTask) {
        const selected = await requestVideoSelectionReady(
          annotationId,
          () =>
            isCurrentAuthOwner(meUserId) &&
            currentTaskIdRef.current === taskId &&
            annotationsRef.current.some(
              (item) =>
                item.id === annotationId &&
                item.task_id === taskId &&
                item.is_active &&
                !item.is_hidden,
            ),
        );
        if (
          !selected ||
          !isCurrentAuthOwner(meUserId) ||
          currentTaskIdRef.current !== taskId ||
          discussionCanvasContextRef.current.projectId !== projectId ||
          discussionCanvasContextRef.current.taskId !== taskId
        )
          return;
      } else {
        handleSelectBox(annotationId);
      }
      setAnnotationDiscussionRequest({
        requestId: `annotation-discussion-${randomId()}`,
        projectId,
        taskId,
        annotationId,
      });
      workspaceCommands.current?.show("discussion");
    },
    [
      annotationsRef,
      currentTaskIdRef,
      handleSelectBox,
      isVideoTask,
      maskNavigationGuardRef,
      meUserId,
      projectId,
      requestVideoSelectionReady,
      stageKind,
      taskId,
      workspaceCommands,
    ],
  );

  const discussionNavigationOwner = useDiscussionNavigation({
    navigationKey: discussionNavigationKey,
    request: discussionTaskError
      ? { status: "invalid", message: discussionTaskError }
      : discussionRequest,
    projectId,
    taskId:
      isProjectLoading || waitingForTaskList || (shouldLoadDirectTask && directTaskLoading)
        ? null
        : taskId,
    reveal: () => workspaceCommands.current?.show("discussion"),
    selectAnnotation: async (annotation, isCurrent) => {
      if (!isCurrent()) return false;
      if (videoCollaborationEnabled && annotation.video_segment_id !== activeVideoSegmentId)
        return "unloaded";
      if (selectedId === annotation.id) return true;
      const result = await refetchAnnotations({ cancelRefetch: false });
      if (!isCurrent()) return false;
      if (result.isError) throw result.error;
      if (!result.data?.some((item) => item.id === annotation.id && item.task_id === taskId))
        throw new Error("评论所属标注已不可访问");
      if (isVideoTask) {
        cancelVideoIssueNavigation();
        return requestVideoSelectionReady(annotation.id, isCurrent);
      }
      if (!(await maskNavigationGuardRef.current()) || !isCurrent()) return false;
      handleSelectBox(annotation.id);
      return true;
    },
  });
  const discussionNavigation = {
    ...discussionNavigationOwner,
    retry: () => {
      if (discussionTaskError) {
        void refetchDirectTask().then(() => {
          if (
            discussionRetryOwnerRef.current === discussionRetryOwner &&
            meUserId &&
            isCurrentAuthOwner(meUserId)
          )
            discussionNavigationOwner.retry();
        });
      } else discussionNavigationOwner.retry();
    },
  };

  return {
    discussionAnnotationClassById,
    annotationCommentCounts,
    discussionCanvasContextRef,
    canEditDiscussionCanvas,
    discussionCanvasEditable,
    petContext,
    annotationDiscussionRequest,
    setAnnotationDiscussionRequest,
    annotationDiscussionRequestOwnerRef,
    openAnnotationComments,
    discussionNavigation,
  };
}

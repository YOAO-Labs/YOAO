import { useCallback, useEffect, useRef, type MutableRefObject } from "react";
import type { Location, NavigateFunction } from "react-router-dom";
import { useToastStore } from "@/components/ui/Toast";
import { captureOriginalOwner } from "@/api/originals";
import type { createWorkbenchImageRead } from "@/hooks/workbenchImageRead";
import { isCurrentAuthOwner, useAuthStore } from "@/stores/authStore";
import type { TaskResponse } from "@/types";
import {
  ensurePointCloudNavigationGeneration,
  pointCloudNavigationGenerationForTask,
  publishPointCloudNavigationTrace,
} from "@/utils/pointCloudNavigationDiagnostics";
import {
  getRememberedWorkbenchTask,
  rememberWorkbenchTask,
  updateWorkbenchUrlSearch,
  type WorkbenchDiscussionRequest,
} from "@/utils/workbenchNavigation";
import { planNotificationNavigation } from "../notificationWorkbenchNavigation";
import {
  commitAfterNavigationGuard,
  resolveLocalTaskUrlSync,
  runWorkbenchLeaveGuards,
  type LatestTaskNavigationScheduler,
} from "../taskNavigation";

export interface UseWorkbenchTaskNavigationParams {
  mode: "annotate" | "review";
  projectId: string | undefined;
  is3DProject: boolean;
  meUserId: string | undefined;
  tasks: TaskResponse[];
  taskId: string | undefined;
  currentTaskId: string | null;
  requestedTaskId: string | null;
  directTask: TaskResponse | null | undefined;
  selectedBatchId: string | null;
  setSelectedBatchId: (batchId: string | null) => void;
  setCurrentTaskId: (taskId: string | null) => void;
  setSelectedId: (id: string | null) => void;
  setScenePlayback: (active: boolean) => void;
  openingImageRead: ReturnType<typeof createWorkbenchImageRead> | null;
  discussionRequest: WorkbenchDiscussionRequest;
  discussionTaskAvailable: boolean;
  location: Location;
  navigate: NavigateFunction;
  updateUrl: (opts: {
    batchId?: string | null;
    taskId?: string | null;
    replace?: boolean;
    maskGuardApproved?: boolean;
  }) => void;
  taskNavigationScheduler: LatestTaskNavigationScheduler;
  navigationIdentityRef: MutableRefObject<{
    currentTaskId: string | null;
    requestedTaskId: string | null;
    resolvedTaskId: string | null;
  }>;
  cancelVideoIssueNavigationRef: MutableRefObject<() => void>;
  videoLeaveGuardRef: MutableRefObject<(isRelevant: () => boolean) => Promise<boolean>>;
  maskNavigationGuardRef: MutableRefObject<() => Promise<boolean>>;
}

export function useWorkbenchTaskNavigation({
  mode,
  projectId,
  is3DProject,
  meUserId,
  tasks,
  taskId,
  currentTaskId,
  requestedTaskId,
  directTask,
  selectedBatchId,
  setSelectedBatchId,
  setCurrentTaskId,
  setSelectedId,
  setScenePlayback,
  openingImageRead,
  discussionRequest,
  discussionTaskAvailable,
  location,
  navigate,
  updateUrl,
  taskNavigationScheduler,
  navigationIdentityRef,
  cancelVideoIssueNavigationRef,
  videoLeaveGuardRef,
  maskNavigationGuardRef,
}: UseWorkbenchTaskNavigationParams) {
  const pushToast = useToastStore((state) => state.push);
  const pendingLocalTaskIdRef = useRef<string | null>(null);

  const selectTask = useCallback(
    async (
      id: string,
      opts: {
        replace?: boolean;
        signal?: AbortSignal;
        scenePreview?: boolean;
        issueRestore?: boolean;
        fromUrl?: boolean;
        batchId?: string | null;
      } = {},
    ): Promise<boolean> => {
      const owner = useAuthStore.getState().user?.id;
      const imageOwner = captureOriginalOwner();
      const targetBatchId = opts.batchId === undefined ? selectedBatchId : opts.batchId;
      if (!opts.issueRestore) cancelVideoIssueNavigationRef.current();
      if (!opts.scenePreview) setScenePlayback(false);
      const generation = ensurePointCloudNavigationGeneration(id, "shell");
      const before = navigationIdentityRef.current;
      publishPointCloudNavigationTrace({
        source: "shell",
        type: "select-start",
        generation,
        taskId: id,
        targetTaskId: id,
        currentTaskId: before.currentTaskId,
        requestedTaskId: before.requestedTaskId,
        resolvedTaskId: before.resolvedTaskId,
        pending: true,
      });
      return taskNavigationScheduler.schedule(id, async (navigationSignal) => {
        const allowed = await commitAfterNavigationGuard(
          () =>
            runWorkbenchLeaveGuards(
              videoLeaveGuardRef.current,
              () => maskNavigationGuardRef.current(),
              () =>
                !navigationSignal.aborted &&
                !opts.signal?.aborted &&
                !!owner &&
                isCurrentAuthOwner(owner),
            ),
          [navigationSignal, opts.signal],
          () => {
            const current = navigationIdentityRef.current;
            publishPointCloudNavigationTrace({
              source: "shell",
              type: "state-url-commit-requested",
              generation,
              taskId: id,
              targetTaskId: id,
              currentTaskId: current.currentTaskId,
              requestedTaskId: current.requestedTaskId,
              resolvedTaskId: current.resolvedTaskId,
              pending: true,
            });
            pendingLocalTaskIdRef.current = current.requestedTaskId === id ? null : id;
            if (opts.batchId !== undefined) setSelectedBatchId(targetBatchId);
            if (
              openingImageRead &&
              imageOwner &&
              projectId &&
              !is3DProject &&
              mode === "annotate" &&
              current.resolvedTaskId !== id &&
              !opts.scenePreview &&
              !opts.issueRestore
            ) {
              openingImageRead.start(
                tasks.find((item) => item.id === id),
                projectId,
                imageOwner,
              );
            }
            setCurrentTaskId(id);
            setSelectedId(null);
            if (!opts.fromUrl)
              updateUrl({
                batchId: targetBatchId,
                taskId: id,
                replace: opts.replace,
                maskGuardApproved: true,
              });
          },
        );
        publishPointCloudNavigationTrace({
          source: "shell",
          type: "select-resolved",
          generation,
          taskId: id,
          targetTaskId: id,
          allowed,
          pending: false,
        });
        return allowed;
      });
    },
    [
      cancelVideoIssueNavigationRef,
      maskNavigationGuardRef,
      navigationIdentityRef,
      selectedBatchId,
      setSelectedBatchId,
      openingImageRead,
      projectId,
      is3DProject,
      mode,
      tasks,
      setCurrentTaskId,
      setSelectedId,
      taskNavigationScheduler,
      updateUrl,
      setScenePlayback,
      videoLeaveGuardRef,
    ],
  );

  useEffect(() => {
    if (discussionRequest.status !== "valid" || !discussionTaskAvailable || !meUserId) return;
    const localUrlSync = resolveLocalTaskUrlSync(
      discussionRequest.taskId,
      pendingLocalTaskIdRef.current,
    );
    if (localUrlSync.clearPendingTarget) pendingLocalTaskIdRef.current = null;
    if (localUrlSync.holdRequestedTask || currentTaskId === discussionRequest.taskId) return;
    const controller = new AbortController();
    const previousTaskId = currentTaskId;
    const previousBatchId = selectedBatchId;
    void Promise.resolve()
      .then(async () => {
        if (controller.signal.aborted || !isCurrentAuthOwner(meUserId)) return;
        const allowed = await selectTask(discussionRequest.taskId, {
          signal: controller.signal,
          fromUrl: true,
        });
        if (allowed || controller.signal.aborted || !isCurrentAuthOwner(meUserId)) return;
        if (previousTaskId) {
          navigate(
            updateWorkbenchUrlSearch(location, {
              taskId: previousTaskId,
              batchId: previousBatchId,
            }),
            { replace: true },
          );
        }
        pushToast({ msg: "已取消切换到讨论所在任务", kind: "warning" });
      })
      .catch((error: unknown) => {
        if (!controller.signal.aborted && isCurrentAuthOwner(meUserId))
          pushToast({
            msg: "无法切换到讨论所在任务",
            sub: error instanceof Error ? error.message : undefined,
            kind: "error",
          });
      });
    return () => controller.abort();
  }, [
    discussionRequest,
    discussionTaskAvailable,
    currentTaskId,
    meUserId,
    selectTask,
    navigate,
    location,
    pushToast,
    selectedBatchId,
  ]);

  useEffect(() => {
    if (discussionRequest.status !== "none" || !projectId) return;
    if (tasks.length === 0 && !directTask) return;
    const localUrlSync = resolveLocalTaskUrlSync(requestedTaskId, pendingLocalTaskIdRef.current);
    if (localUrlSync.clearPendingTarget) {
      pendingLocalTaskIdRef.current = null;
    }
    if (localUrlSync.holdRequestedTask) {
      const pendingTaskId = pendingLocalTaskIdRef.current;
      if (pendingTaskId) {
        publishPointCloudNavigationTrace({
          source: "shell",
          type: "stale-url-sync-held",
          generation: pointCloudNavigationGenerationForTask(pendingTaskId),
          taskId: pendingTaskId,
          targetTaskId: pendingTaskId,
          currentTaskId,
          requestedTaskId,
          resolvedTaskId: taskId ?? null,
          status: "held",
          pending: true,
        });
      }
      return;
    }
    if (requestedTaskId && (directTask || tasks.some((t) => t.id === requestedTaskId))) {
      if (currentTaskId !== requestedTaskId) {
        if (!currentTaskId) {
          setCurrentTaskId(requestedTaskId);
          setSelectedId(null);
          taskNavigationScheduler.syncCommittedTask(requestedTaskId);
        } else {
          const previousTaskId = currentTaskId;
          void selectTask(requestedTaskId, { fromUrl: true }).then((allowed) => {
            if (!allowed && navigationIdentityRef.current.currentTaskId === previousTaskId) {
              updateUrl({ taskId: previousTaskId, replace: true, maskGuardApproved: true });
            }
          });
        }
      }
      return;
    }
    if (requestedTaskId) return;
    if (!requestedTaskId && currentTaskId && tasks.some((t) => t.id === currentTaskId)) return;

    const workbenchMemoryScope = meUserId ? `${meUserId}:${mode}` : mode;
    const rememberedTaskId = getRememberedWorkbenchTask(
      selectedBatchId,
      undefined,
      workbenchMemoryScope,
    );
    const nextTaskId =
      rememberedTaskId && tasks.some((t) => t.id === rememberedTaskId)
        ? rememberedTaskId
        : tasks[0].id;
    selectTask(nextTaskId, { replace: true });
  }, [
    discussionRequest.status,
    tasks,
    currentTaskId,
    requestedTaskId,
    taskId,
    selectedBatchId,
    setCurrentTaskId,
    setSelectedId,
    selectTask,
    mode,
    meUserId,
    projectId,
    directTask,
    navigationIdentityRef,
    taskNavigationScheduler,
    updateUrl,
  ]);

  useEffect(() => {
    if (currentTaskId !== taskId) return;
    const workbenchMemoryScope = meUserId ? `${meUserId}:${mode}` : mode;
    rememberWorkbenchTask(selectedBatchId, taskId, undefined, workbenchMemoryScope);
  }, [selectedBatchId, taskId, currentTaskId, meUserId, mode]);

  const handleSelectBatch = useCallback(
    (batchId: string | null) => {
      cancelVideoIssueNavigationRef.current();
      const owner = useAuthStore.getState().user?.id;
      return taskNavigationScheduler.schedule(`batch:${batchId ?? ""}`, async (signal) => {
        const allowed = await runWorkbenchLeaveGuards(
          videoLeaveGuardRef.current,
          () => maskNavigationGuardRef.current(),
          () => !signal.aborted && !!owner && isCurrentAuthOwner(owner),
        );
        if (!allowed) return false;
        pendingLocalTaskIdRef.current = null;
        setSelectedBatchId(batchId);
        setCurrentTaskId(null);
        setSelectedId(null);
        updateUrl({ batchId, taskId: null, maskGuardApproved: true });
        return true;
      });
    },
    [
      cancelVideoIssueNavigationRef,
      maskNavigationGuardRef,
      setSelectedBatchId,
      setCurrentTaskId,
      setSelectedId,
      updateUrl,
      taskNavigationScheduler,
      videoLeaveGuardRef,
    ],
  );

  const navigateFromNotification = useCallback(
    async (url: string): Promise<boolean> => {
      const ownerId = useAuthStore.getState().user?.id;
      if (!ownerId) return false;
      const isCurrentOwner = () => isCurrentAuthOwner(ownerId);
      const decision = planNotificationNavigation(url, {
        projectId,
        mode,
        selectedBatchId,
      });
      if (!decision) return false;
      if (decision.kind === "task") {
        return selectTask(decision.taskId, { batchId: decision.batchId });
      }
      if (decision.kind === "batch") {
        return handleSelectBatch(decision.batchId);
      }
      if (decision.kind === "direct-url") {
        navigate(url);
        return true;
      }
      return taskNavigationScheduler.schedule(url, async (signal) => {
        const allowed = await runWorkbenchLeaveGuards(
          videoLeaveGuardRef.current,
          () => maskNavigationGuardRef.current(),
          () => !signal.aborted && isCurrentOwner(),
        );
        if (!allowed) return false;
        navigate(url);
        return true;
      });
    },
    [
      maskNavigationGuardRef,
      projectId,
      mode,
      selectedBatchId,
      selectTask,
      handleSelectBatch,
      navigate,
      taskNavigationScheduler,
      videoLeaveGuardRef,
    ],
  );

  return {
    selectTask,
    handleSelectBatch,
    navigateFromNotification,
  };
}

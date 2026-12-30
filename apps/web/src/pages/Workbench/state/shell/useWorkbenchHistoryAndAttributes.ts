import { useCallback, useMemo, type MutableRefObject } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useToastStore } from "@/components/ui/Toast";
import { acceptanceHistoryApi } from "@/api/acceptanceHistory";
import { annotationSlicesApi } from "@/api/annotationSlices";
import type { PluginUiProposalCommitResponse } from "@/api/pluginUi";
import type {
  AttributeField,
  AttributeSchema,
  ProjectResponse,
  ToolBinding,
  ToolBindings,
} from "@/api/projects";
import { videoTrackerApi } from "@/api/videoTracker";
import { confirmDialog } from "@/components/ui/decisionDialog";
import type { ToolUnitId } from "@/constants/toolUnits";
import { useUpdateProject } from "@/hooks/useProjects";
import {
  isOfflineMutationQueued,
  type useCreateAnnotation,
  type useDeleteAnnotation,
  type useUpdateAnnotation,
} from "@/hooks/useTasks";
import { isCurrentAuthOwner, useAuthStore } from "@/stores/authStore";
import type { AnnotationResponse, VideoTrackMaskKeyframe } from "@/types";
import { cancelOfflineCreate, resolveOfflineAnnotationId } from "../offlineQueue";
import { useAnnotationHistory, type VideoMaskFrameState } from "../useAnnotationHistory";
import { attributeSchemaForUnit } from "../useToolBindings";
import { applyVideoKeyframeToGeometry } from "../videoTrackCommands";

export interface UseWorkbenchAnnotationHistoryParams {
  taskId: string | undefined;
  meUserId: string | undefined;
  annotationSegmentId: string | null;
  annotationQueryKey: readonly unknown[];
  latestAnnotationQueryKey: MutableRefObject<readonly unknown[]>;
  annotationsRef: MutableRefObject<AnnotationResponse[]>;
  createAnnotation: ReturnType<typeof useCreateAnnotation>;
  deleteAnnotationMut: ReturnType<typeof useDeleteAnnotation>;
  updateAnnotationMut: ReturnType<typeof useUpdateAnnotation>;
}

export function useWorkbenchAnnotationHistory({
  taskId,
  meUserId,
  annotationSegmentId,
  annotationQueryKey,
  latestAnnotationQueryKey,
  annotationsRef,
  createAnnotation,
  deleteAnnotationMut,
  updateAnnotationMut,
}: UseWorkbenchAnnotationHistoryParams) {
  const pushToast = useToastStore((state) => state.push);
  const queryClient = useQueryClient();

  const history = useAnnotationHistory(
    taskId,
    {
      restoreSlice: async (ownerTaskId, operationId, payload) => {
        const result = await annotationSlicesApi.restore(ownerTaskId, operationId, payload);
        void queryClient.invalidateQueries({ queryKey: ["annotations", ownerTaskId] });
        return result;
      },
      onSliceError: (error) =>
        pushToast({
          msg: "切割恢复失败，历史记录已保留",
          sub: error instanceof Error ? error.message : String(error),
          kind: "error",
        }),
      restoreAcceptance: async (ownerTaskId, acceptanceKey, payload) => {
        const result = await acceptanceHistoryApi.restore(ownerTaskId, acceptanceKey, payload);
        void queryClient.invalidateQueries({ queryKey: ["annotations", ownerTaskId] });
        void queryClient.invalidateQueries({ queryKey: ["predictions", ownerTaskId] });
        return result;
      },
      onAcceptanceError: (error) =>
        pushToast({
          msg: "采纳历史恢复失败，记录已保留",
          sub: error instanceof Error ? error.message : String(error),
          kind: "error",
        }),
      onReplayError: (msg, error) => pushToast({ msg, sub: String(error), kind: "error" }),
      resolveAnnotationId: (id) =>
        meUserId && taskId
          ? resolveOfflineAnnotationId(id, { userId: meUserId, taskId })
          : Promise.resolve(undefined),
      createAnnotation: (payload) => createAnnotation.mutateAsync(payload),
      deleteAnnotation: (id) =>
        deleteAnnotationMut.mutateAsync(id).catch((error) => {
          if (!isOfflineMutationQueued(error)) throw error;
        }),
      updateAnnotation: (id, payload) => {
        const cached = queryClient.getQueryData<AnnotationResponse[]>(annotationQueryKey);
        const current =
          cached?.find((annotation) => annotation.id === id) ??
          annotationsRef.current.find((annotation) => annotation.id === id);
        const etag = current?.version != null ? `W/"${current.version}"` : undefined;
        return updateAnnotationMut
          .mutateAsync({ annotationId: id, payload, etag })
          .catch((error) => {
            if (!isOfflineMutationQueued(error)) throw error;
          });
      },
      updatePluginAttributes: async (annotationId, attributes, expectedVersion) => {
        const result = await updateAnnotationMut.mutateAsync({
          annotationId,
          payload: { attributes },
          expectedVersion,
        });
        if (result.version == null) throw new Error("属性恢复响应缺少标注版本");
        return result.version;
      },
      updateVideoKeyframe: async (id, frameIndex, keyframe) => {
        const cached = queryClient.getQueryData<AnnotationResponse[]>(annotationQueryKey);
        const ann = (cached ?? annotationsRef.current).find((a) => a.id === id);
        if (!ann || ann.geometry.type !== "video_track_bbox")
          throw new Error("Video track not found");
        const geometry = applyVideoKeyframeToGeometry(ann.geometry, frameIndex, keyframe);
        await updateAnnotationMut
          .mutateAsync({ annotationId: id, payload: { geometry } })
          .catch((error) => {
            if (!isOfflineMutationQueued(error)) throw error;
          });
      },
      updateVideoMaskFrame: async (id: string, frameIndex: number, target: VideoMaskFrameState) => {
        if (!taskId) throw new Error("Task is not available");
        const sessionId = useAuthStore.getState().sessionId;
        const ownsSession = () =>
          !!meUserId &&
          isCurrentAuthOwner(meUserId) &&
          useAuthStore.getState().sessionId === sessionId;
        const publishFrame = (updated: AnnotationResponse) => {
          if (!ownsSession()) return;
          queryClient.setQueryData<AnnotationResponse[]>(annotationQueryKey, (items) =>
            items?.map((item) => (item.id === id ? updated : item)),
          );
        };
        const cached = queryClient.getQueryData<AnnotationResponse[]>(annotationQueryKey);
        const current =
          cached?.find((annotation) => annotation.id === id) ??
          annotationsRef.current.find((annotation) => annotation.id === id);
        if (!current || current.geometry.type !== "video_track_mask" || current.version == null) {
          throw new Error("Video Mask track not found");
        }
        let updated = current;
        const exact =
          current.geometry.keyframes.find((item) => item.frame_index === frameIndex) ?? null;
        const sameKeyframe = (left: VideoTrackMaskKeyframe, right: VideoTrackMaskKeyframe) =>
          left.mask.sha256 === right.mask.sha256 &&
          left.source === right.source &&
          Boolean(left.occluded) === Boolean(right.occluded) &&
          JSON.stringify(left.attributes ?? null) === JSON.stringify(right.attributes ?? null);
        if (target.keyframe && (!exact || !sameKeyframe(exact, target.keyframe))) {
          updated = await videoTrackerApi.saveMaskKeyframe(
            taskId,
            id,
            frameIndex,
            target.keyframe.mask,
            Number(updated.version),
            {
              source: target.keyframe.source,
              occluded: target.keyframe.occluded,
              attributes: target.keyframe.attributes,
            },
          );
        } else if (!target.keyframe && exact) {
          updated = await videoTrackerApi.operateMaskKeyframe(
            taskId,
            id,
            frameIndex,
            "delete_keyframe",
            Number(updated.version),
          );
        }
        if (updated !== current) publishFrame(updated);
        const manualOutside =
          updated.geometry.type === "video_track_mask" &&
          (updated.geometry.outside ?? []).some(
            (range) =>
              range.source !== "prediction" && range.from <= frameIndex && frameIndex <= range.to,
          );
        if (manualOutside !== target.manualOutside) {
          if (!ownsSession() || latestAnnotationQueryKey.current !== annotationQueryKey)
            throw new Error("视频片段已切换，请返回原片段继续恢复");
          updated = await videoTrackerApi.operateMaskKeyframe(
            taskId,
            id,
            frameIndex,
            target.manualOutside ? "mark_outside" : "restore_held",
            Number(updated.version),
          );
          publishFrame(updated);
        }
        return updated;
      },
      removeLocalCreate: async (id: string) => {
        if (!taskId || !meUserId) throw new Error("离线标注的任务或账号不可用");
        const sessionId = useAuthStore.getState().sessionId;
        const scope = {
          userId: meUserId,
          taskId,
          videoSegmentId: annotationSegmentId,
          isCurrent: () =>
            isCurrentAuthOwner(meUserId) && useAuthStore.getState().sessionId === sessionId,
        };
        if (!(await cancelOfflineCreate(id, scope))) {
          const realId = await resolveOfflineAnnotationId(id, scope);
          if (
            !scope.isCurrent() ||
            latestAnnotationQueryKey.current !== annotationQueryKey ||
            !realId
          )
            throw new Error("找不到待撤销的离线创建，请检查同步状态后重试");
          await deleteAnnotationMut.mutateAsync(realId).catch((error) => {
            if (!isOfflineMutationQueued(error)) throw error;
          });
          return realId;
        }
        if (scope.isCurrent()) {
          queryClient.setQueryData<AnnotationResponse[]>(annotationQueryKey, (prev) =>
            prev?.filter((a) => a.id !== id),
          );
        }
      },
    },
    meUserId ?? "",
    annotationSegmentId,
  );

  const { push } = history;
  const recordPluginAttributeCommit = useCallback(
    (result: PluginUiProposalCommitResponse) => {
      if (!taskId) return;
      const {
        updated_annotation: updated,
        before_attributes: before,
        after_attributes: after,
        previous_version: targetVersion,
        result_version: commitVersion,
      } = result;
      if (updated && before && after && commitVersion != null) {
        push({
          kind: "pluginAttributes",
          annotationId: updated.id,
          before,
          after,
          commitVersion,
          expectedVersion: commitVersion,
          targetVersion: targetVersion ?? undefined,
        });
      }
      void queryClient.invalidateQueries({ queryKey: ["annotations", taskId] });
    },
    [push, queryClient, taskId],
  );

  return { ...history, recordPluginAttributeCommit };
}

export interface UseWorkbenchProjectAttributesParams {
  routeId: string | undefined;
  projectId: string | undefined;
  currentProject: ProjectResponse | undefined;
}

export function useWorkbenchProjectAttributes({
  routeId,
  projectId,
  currentProject,
}: UseWorkbenchProjectAttributesParams) {
  const pushToast = useToastStore((state) => state.push);
  const queryClient = useQueryClient();
  const updateProjectMu = useUpdateProject(projectId ?? "");

  const applyAttributeFields = useCallback(
    async (fields: AttributeField[], confirmMsg: string) => {
      if (fields.length === 0) return;
      const tb = currentProject?.tool_bindings;
      if (!tb) return;
      const enabledUnits = (Object.keys(tb) as ToolUnitId[]).filter((u) => tb[u]?.enabled);
      if (enabledUnits.length === 0) {
        pushToast({ msg: "当前项目没有启用的工具单位, 无法补全属性", kind: "warning" });
        return;
      }
      const confirmed = await confirmDialog({
        title: "补全属性字段到项目",
        description: confirmMsg,
        confirmLabel: "继续",
      });
      if (!confirmed) return;
      const latestTb =
        queryClient.getQueryData<ProjectResponse>(["project", routeId])?.tool_bindings ?? tb;
      const nextTb: ToolBindings = {};
      for (const [unit, binding] of Object.entries(latestTb) as [ToolUnitId, ToolBinding][]) {
        if (!binding) continue;
        if (!binding.enabled) {
          nextTb[unit] = binding;
          continue;
        }
        const merged = ((binding.attribute_schema?.fields ?? []) as AttributeField[]).slice();
        for (const field of fields) {
          const idx = merged.findIndex((f) => f.key === field.key);
          if (idx >= 0) merged[idx] = field;
          else merged.push(field);
        }
        nextTb[unit] = { ...binding, attribute_schema: { fields: merged } };
      }
      updateProjectMu.mutate(
        { tool_bindings: nextTb },
        {
          onSuccess: () =>
            pushToast({ msg: `已补全 ${fields.length} 个属性字段到项目`, kind: "success" }),
          onError: (err) =>
            pushToast({ msg: "补全属性失败", sub: (err as Error).message, kind: "error" }),
        },
      );
    },
    [currentProject?.tool_bindings, pushToast, queryClient, routeId, updateProjectMu],
  );

  const handleFillAttribute = useCallback(
    (field: AttributeField) =>
      applyAttributeFields(
        [field],
        `将把属性「${field.label}」(key=${field.key}) 补进当前项目所有启用工具单位, 并立即保存。继续?`,
      ),
    [applyAttributeFields],
  );

  const handleEnsureAttributeFields = useCallback(
    (fields: AttributeField[]) =>
      applyAttributeFields(
        fields,
        `将把 ${fields.length} 个属性字段 (${fields
          .map((f) => f.key)
          .join(", ")}) 补进当前项目所有启用工具单位, 并立即保存。继续?`,
      ),
    [applyAttributeFields],
  );

  const projectAttributeKeys = useMemo(() => {
    const tb = currentProject?.tool_bindings;
    const keys = new Set<string>();
    if (tb) {
      for (const b of Object.values(tb) as (ToolBinding | undefined)[]) {
        if (b?.enabled) {
          for (const f of (b.attribute_schema?.fields ?? []) as AttributeField[]) {
            if (f.key) keys.add(f.key);
          }
        }
      }
    }
    return keys;
  }, [currentProject?.tool_bindings]);

  return {
    handleFillAttribute,
    handleEnsureAttributeFields,
    projectAttributeKeys,
  };
}

export interface UseWorkbenchAnnotationAttributesParams {
  taskId: string | undefined;
  meUserId: string | undefined;
  currentProject: ProjectResponse | undefined;
  toolAttributeSchema: AttributeSchema | undefined;
  isLockedForActions: boolean;
  scenePlaybackRef: MutableRefObject<boolean>;
  setScenePlayback: (active: boolean) => void;
  annotationsRef: MutableRefObject<AnnotationResponse[]>;
  currentTaskIdRef: MutableRefObject<string | undefined>;
  updateAnnotationMut: ReturnType<typeof useUpdateAnnotation>;
  history: ReturnType<typeof useAnnotationHistory>;
  setSelectedId: (id: string | null) => void;
}

export function useWorkbenchAnnotationAttributes({
  taskId,
  meUserId,
  currentProject,
  toolAttributeSchema,
  isLockedForActions,
  scenePlaybackRef,
  setScenePlayback,
  annotationsRef,
  currentTaskIdRef,
  updateAnnotationMut,
  history,
  setSelectedId,
}: UseWorkbenchAnnotationAttributesParams) {
  const handleUpdateAttributes = useCallback(
    (annotationId: string, next: Record<string, unknown>) => {
      if (scenePlaybackRef.current) {
        setScenePlayback(false);
        return;
      }
      if (isLockedForActions) return;
      const ann = annotationsRef.current.find((a) => a.id === annotationId);
      if (!ann) return;
      const requestedTaskId = taskId;
      const requestedUserId = meUserId;
      const before = { attributes: ann.attributes ?? {} };
      const after = { attributes: next };
      updateAnnotationMut.mutate(
        { annotationId, payload: after },
        {
          onSuccess: () => {
            history.push({ kind: "update", annotationId, before, after });
          },
          onSettled: (_data, error) => {
            if (
              isOfflineMutationQueued(error) &&
              currentTaskIdRef.current === requestedTaskId &&
              !!requestedUserId &&
              isCurrentAuthOwner(requestedUserId)
            ) {
              history.push({ kind: "update", annotationId, before, after });
            }
          },
        },
      );
    },
    [
      annotationsRef,
      currentTaskIdRef,
      updateAnnotationMut,
      history,
      isLockedForActions,
      scenePlaybackRef,
      setScenePlayback,
      taskId,
      meUserId,
    ],
  );

  const focusRequiredAttribute = useCallback(
    (annotationId: string, fieldKey?: string) => {
      const requestedTaskId = currentTaskIdRef.current;
      const requestedUserId = meUserId;
      setSelectedId(annotationId);
      if (!fieldKey) return;
      window.setTimeout(() => {
        if (
          currentTaskIdRef.current !== requestedTaskId ||
          useAuthStore.getState().user?.id !== requestedUserId
        )
          return;
        const escapedKey =
          typeof CSS !== "undefined" && typeof CSS.escape === "function"
            ? CSS.escape(fieldKey)
            : fieldKey.replace(/["\\]/g, "\\$&");
        const controls = Array.from(
          document.querySelectorAll<HTMLElement>(`[data-attribute-key="${escapedKey}"]`),
        );
        const control = controls.find((candidate) => {
          const rect = candidate.getBoundingClientRect();
          return rect.width > 0 && rect.height > 0;
        });
        if (!control) return;
        const target = control.matches("input,select,button,textarea,[tabindex]")
          ? control
          : control.querySelector<HTMLElement>("input,select,button,textarea,[tabindex]");
        target?.focus();
      }, 0);
    },
    [currentTaskIdRef, meUserId, setSelectedId],
  );

  const getAnnotationAttributeSchema = useCallback(
    (annotation: AnnotationResponse) => {
      const unit = annotation.tool_unit_id as ToolUnitId | undefined;
      return unit
        ? attributeSchemaForUnit(currentProject?.tool_bindings, unit)
        : toolAttributeSchema;
    },
    [currentProject?.tool_bindings, toolAttributeSchema],
  );

  return {
    handleUpdateAttributes,
    focusRequiredAttribute,
    getAnnotationAttributeSchema,
  };
}

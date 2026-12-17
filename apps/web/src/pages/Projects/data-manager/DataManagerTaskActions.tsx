import { ScrollArea } from "@/components/shadcn/ui/scroll-area";
import { CopyableError } from "@/components/ui/CopyableError";
import { useEffect, useMemo, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";

import type { ExportOptions, ExportTarget } from "@/api/projects";
import { maskFormatsApi, type FormatDescriptor } from "@/api/maskFormats";
import type {
  DataManagerActionRequestOptions,
  DataManagerTaskAssignmentResponse,
  DataManagerTaskExportPayload,
} from "@/api/dataManagerActions";
import { dataManagerTaskActionsApi } from "@/api/dataManagerActions";
import { useAsyncJob } from "@/hooks/useAsyncJob";
import { useMLBackends } from "@/hooks/useMLBackends";
import type { TriggerPreannotationPayload } from "@/hooks/usePreannotation";
import { useProject, useProjectMembers } from "@/hooks/useProjects";
import { UserAvatar } from "@/components/ui/UserAvatar";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { CopyValueButton } from "@/components/ui/CopyValueButton";
import { Modal } from "@/components/ui/Modal";
import { cn } from "@/lib/utils";
import { PreannotateConfigForm } from "@/pages/AIPreAnnotate/components/PreannotateConfigForm";
import { usePreannotateConfig } from "@/pages/AIPreAnnotate/components/usePreannotateConfig";
import {
  SchemaForm,
  deriveDefaults,
  hasSchemaProperties,
  missingRequiredFields,
  toJsonSchemaObject,
} from "@/pages/Workbench/components/SchemaForm";

const KEEP = "__keep__";
const CLEAR = "__clear__";
type AssignmentChoice = typeof KEEP | typeof CLEAR | string;

const MAX_TASK_IDS = 200;

function newActionKey(prefix: string) {
  const random =
    typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
      ? crypto.randomUUID()
      : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  return `${prefix}-${random}`;
}

function actionKeyFor(
  ref: { current: { fingerprint: string; key: string } | null },
  prefix: string,
  fingerprint: string,
): string {
  if (ref.current?.fingerprint !== fingerprint) {
    ref.current = { fingerprint, key: newActionKey(prefix) };
  }
  return ref.current.key;
}

export interface DataManagerTaskExportOptions extends ExportOptions {
  targets: ExportTarget[];
}

export interface DataManagerTaskActionsProps {
  projectId: string;
  taskIds: readonly string[];
  onCompleted?: () => void;
  preannotation?: Omit<TriggerPreannotationPayload, "task_ids" | "batch_id"> | null;
  exportOptions?: DataManagerTaskExportOptions;
  canManage?: boolean;
  canExport?: boolean;
}

export interface UseDataManagerTaskActionsOptions extends DataManagerTaskActionsProps {
  enabled?: boolean;
  ownerKey?: string;
}

type ExportJobRecord = {
  id: string;
  request: DataManagerTaskExportPayload;
};

type PreannotateJobRequest = Omit<TriggerPreannotationPayload, "task_ids" | "batch_id"> & {
  task_ids: string[];
};

type PreannotateJobRecord = {
  id: string;
  request: PreannotateJobRequest;
};

function toExportPayload(
  taskIds: string[],
  options: DataManagerTaskExportOptions,
): DataManagerTaskExportPayload {
  const hasFormatOptions =
    options.formatOptions != null && Object.keys(options.formatOptions).length > 0;
  return {
    task_ids: taskIds,
    targets: options.targets,
    ...(options.includeAttributes === undefined
      ? {}
      : { include_attributes: options.includeAttributes }),
    ...(options.videoFrameMode ? { video_frame_mode: options.videoFrameMode } : {}),
    ...(options.indexedOverlapPolicy
      ? { indexed_overlap_policy: options.indexedOverlapPolicy }
      : {}),
    ...(options.videoOverlapPolicy ? { video_overlap_policy: options.videoOverlapPolicy } : {}),
    ...(options.motsFrameBase === undefined ? {} : { mots_frame_base: options.motsFrameBase }),
    ...(options.lidar ? { lidar: { kitti_camera_role: options.lidar.kittiCameraRole } } : {}),
    ...(hasFormatOptions ? { format_options: options.formatOptions } : {}),
  };
}

function reasonLabel(reason: string | null) {
  switch (reason) {
    case "assignment_unchanged":
      return "分派未变化";
    case "batch_admin_locked":
      return "批次已锁定";
    case "batch_archived":
      return "批次已归档";
    case "task_locked":
      return "任务正在被编辑";
    case "task_status_not_assignable":
      return "当前状态不可分派";
    case "reviewer_assignment_requires_review":
      return "仅待审核任务可指定审核员";
    case "task_not_found_or_outside_project":
      return "任务不可用";
    default:
      return reason ?? "未说明";
  }
}

const JOB_STATUS_LABEL: Record<string, string> = {
  pending: "等待中",
  running: "运行中",
  completed: "已完成",
  failed: "失败",
  cancelled: "已取消",
  queued: "已入队",
};

function jobStatusLabel(status: string | undefined) {
  return status ? (JOB_STATUS_LABEL[status] ?? status) : "等待状态";
}

function memberLabel(memberById: Map<string, string>, userId: string | null): string {
  if (!userId) return "未分派";
  return memberById.get(userId) ?? userId.slice(0, 8);
}

function assignmentChanges(
  item: DataManagerTaskAssignmentResponse["items"][number],
  memberById: Map<string, string>,
): string[] {
  const changes: string[] = [];
  const beforeAnnotator = item.effective_before_annotator_id ?? item.before_annotator_id;
  const afterAnnotator = item.effective_after_annotator_id ?? item.after_annotator_id;
  const beforeReviewer = item.effective_before_reviewer_id ?? item.before_reviewer_id;
  const afterReviewer = item.effective_after_reviewer_id ?? item.after_reviewer_id;
  if (beforeAnnotator !== afterAnnotator) {
    changes.push(
      `标注员：${memberLabel(memberById, beforeAnnotator)} → ${memberLabel(
        memberById,
        afterAnnotator,
      )}`,
    );
  }
  if (beforeReviewer !== afterReviewer) {
    changes.push(
      `审核员：${memberLabel(memberById, beforeReviewer)} → ${memberLabel(
        memberById,
        afterReviewer,
      )}`,
    );
  }
  return changes;
}

function ActionJobStatus({
  label,
  jobId,
  taskIds,
  query,
  onRerun,
  busy,
}: {
  label: string;
  jobId: string;
  taskIds: readonly string[];
  query: ReturnType<typeof useAsyncJob>;
  onRerun: () => void;
  busy: boolean;
}) {
  const status = query.data?.status ?? "pending";
  const detail = query.data?.error_message;
  return (
    <span className={status === "failed" ? "text-status-danger" : undefined}>
      {label} <CopyValueButton value={jobId} kind="id" label={`复制${label} ID`} /> ·{" "}
      <span title={taskIds.join("\n")}>提交时选定 {taskIds.length} 个任务</span> ·{" "}
      {jobStatusLabel(status)}
      {query.data?.progress_pct !== undefined && ` · ${query.data.progress_pct}%`}
      {detail && (
        <>
          {" "}
          · <CopyableError message={detail} />
        </>
      )}
      {status === "failed" && (
        <Button size="xs" className="ml-1" disabled={busy} onClick={onRerun}>
          重新运行
        </Button>
      )}
      {query.isError && (
        <>
          {` · 查询失败`}
          <Button size="xs" className="ml-1" onClick={() => void query.refetch()}>
            重试查询
          </Button>
        </>
      )}
    </span>
  );
}

function ActionError({ message }: { message: string | null }) {
  return message ? (
    <div
      role="alert"
      className="rounded-md border border-status-danger/30 bg-status-danger-soft px-3 py-2 text-xs text-status-danger"
    >
      <CopyableError message={message} />
    </div>
  ) : null;
}

export function useDataManagerTaskActions({
  projectId,
  taskIds,
  onCompleted,
  preannotation,
  exportOptions,
  canManage = true,
  canExport = true,
  enabled = true,
  ownerKey,
}: UseDataManagerTaskActionsOptions) {
  const ownerScope = ownerKey ?? projectId;
  const ids = useMemo(() => [...new Set(taskIds)], [taskIds]);
  const projectQ = useProject(enabled ? projectId : "");
  const queryClient = useQueryClient();
  const backendsQ = useMLBackends(enabled ? projectId : undefined);
  const { data: members = [], isLoading: membersLoading } = useProjectMembers(
    enabled ? projectId : "",
  );
  const exportFormatsQ = useQuery({
    queryKey: ["projects", projectId, "formats", "export"],
    queryFn: () => maskFormatsApi.list(projectId, { direction: "export" }),
    enabled: enabled && Boolean(projectId),
  });
  const availableExportFormats = useMemo(
    () =>
      (exportFormatsQ.data ?? []).filter(
        (format) =>
          format.export_capability != null &&
          format.export_capability.ui_visible !== false &&
          format.export_capability.supports_task_selection !== false,
      ),
    [exportFormatsQ.data],
  );
  const availableExportFormatById = useMemo(
    () => new Map(availableExportFormats.map((format) => [format.format_id, format])),
    [availableExportFormats],
  );
  const availableFormatIdsKey = useMemo(
    () => availableExportFormats.map((format) => format.format_id).join(","),
    [availableExportFormats],
  );
  const [selectedBackendId, setSelectedBackendId] = useState<string | null>(null);
  const [assignmentOpen, setAssignmentOpen] = useState(false);
  const [exportOpen, setExportOpen] = useState(false);
  const [preannotateOpen, setPreannotateOpen] = useState(false);
  const [selectedExportTargets, setSelectedExportTargets] = useState<ExportTarget[]>([]);
  const [exportFormatOptionsById, setExportFormatOptionsById] = useState<
    Record<string, Record<string, unknown>>
  >({});
  const [annotatorChoice, setAnnotatorChoice] = useState<AssignmentChoice>(KEEP);
  const [reviewerChoice, setReviewerChoice] = useState<AssignmentChoice>(KEEP);
  const [assignmentPreview, setAssignmentPreview] =
    useState<DataManagerTaskAssignmentResponse | null>(null);
  const [assignmentResult, setAssignmentResult] =
    useState<DataManagerTaskAssignmentResponse | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [busy, setBusy] = useState<"preview" | "apply" | "export" | "preannotate" | null>(null);
  const [exportJob, setExportJob] = useState<ExportJobRecord | null>(null);
  const [preannotateJob, setPreannotateJob] = useState<PreannotateJobRecord | null>(null);
  const exportKeyRef = useRef<{ fingerprint: string; key: string } | null>(null);
  const preannotateKeyRef = useRef<{ fingerprint: string; key: string } | null>(null);
  const scopeRef = useRef<string>(ownerScope);

  const exportJobId = exportJob?.id ?? null;
  const preannotateJobId = preannotateJob?.id ?? null;
  const dataType = projectQ.data?.data_type ?? "image";
  const backends = useMemo(
    () => (backendsQ.data ?? []).map((backend) => ({ id: backend.id, name: backend.name })),
    [backendsQ.data],
  );
  const firstBackendId = backends[0]?.id ?? null;
  useEffect(() => {
    setSelectedBackendId(projectQ.data?.ml_backend_id ?? firstBackendId);
  }, [firstBackendId, ownerScope, projectQ.data?.ml_backend_id]);

  const exportOptionsRef = useRef(exportOptions);
  exportOptionsRef.current = exportOptions;
  const availableFormatsRef = useRef(availableExportFormats);
  availableFormatsRef.current = availableExportFormats;

  useEffect(() => {
    const formats = availableFormatsRef.current;
    const allowed = new Set(formats.map((format) => format.format_id));
    const initialExportOpts = exportOptionsRef.current;
    setSelectedExportTargets((current) => {
      const preserved = current.filter((target) => allowed.has(target));
      if (preserved.length > 0) {
        return preserved.length === current.length ? current : preserved;
      }
      const preferred = (initialExportOpts?.targets ?? []).filter((target) => allowed.has(target));
      if (preferred.length > 0) return preferred;
      return formats[0] ? [formats[0].format_id] : [];
    });
    setExportFormatOptionsById((prev) => {
      const next: Record<string, Record<string, unknown>> = {};
      for (const format of formats) {
        next[format.format_id] =
          prev[format.format_id] ??
          initialExportOpts?.formatOptions?.[format.format_id] ??
          deriveDefaults(toJsonSchemaObject(format.export_capability?.options));
      }
      return next;
    });
  }, [availableFormatIdsKey, ownerScope]);

  const selectedExportFormatsWithOptions = useMemo(
    () =>
      selectedExportTargets
        .map((id) => availableExportFormatById.get(id))
        .filter((format): format is FormatDescriptor => format !== undefined)
        .map((format) => ({
          format,
          schema: toJsonSchemaObject(format.export_capability?.options),
        }))
        .filter((item) => hasSchemaProperties(item.schema)),
    [availableExportFormatById, selectedExportTargets],
  );

  const hasMissingExportOptions = useMemo(
    () =>
      selectedExportFormatsWithOptions.some(({ format, schema }) => {
        const values = exportFormatOptionsById[format.format_id] ?? deriveDefaults(schema);
        return missingRequiredFields(schema, values).length > 0;
      }),
    [exportFormatOptionsById, selectedExportFormatsWithOptions],
  );

  const collectedExportFormatOptions = useMemo(() => {
    const out: Record<string, Record<string, unknown>> = {};
    for (const { format, schema } of selectedExportFormatsWithOptions) {
      const values = exportFormatOptionsById[format.format_id] ?? deriveDefaults(schema);
      if (Object.keys(values).length > 0) {
        out[format.format_id] = values;
      }
    }
    return out;
  }, [exportFormatOptionsById, selectedExportFormatsWithOptions]);

  const exportJobQ = useAsyncJob(enabled ? exportJobId : null, enabled);
  const preannotateJobQ = useAsyncJob(enabled ? preannotateJobId : null, enabled);
  const invalidatedJobIdsRef = useRef(new Set<string>());
  useEffect(() => {
    const completedJobs = [
      exportJobQ.data?.status === "completed" ? exportJobId : null,
      preannotateJobQ.data?.status === "completed" ? preannotateJobId : null,
    ].filter((jobId): jobId is string => !!jobId);
    const newCompletedJobs = completedJobs.filter(
      (jobId) => !invalidatedJobIdsRef.current.has(jobId),
    );
    if (!newCompletedJobs.length) return;
    newCompletedJobs.forEach((jobId) => invalidatedJobIdsRef.current.add(jobId));
    void Promise.all([
      queryClient.invalidateQueries({ queryKey: ["project-task-query", projectId] }),
      queryClient.invalidateQueries({ queryKey: ["data-manager-summary", projectId] }),
      queryClient.invalidateQueries({ queryKey: ["data-manager-matches", projectId] }),
      queryClient.invalidateQueries({ queryKey: ["data-manager-objects", projectId] }),
      queryClient.invalidateQueries({ queryKey: ["data-manager-tracks", projectId] }),
      queryClient.invalidateQueries({ queryKey: ["task-views", projectId] }),
      queryClient.invalidateQueries({
        predicate: ({ queryKey }) =>
          queryKey[0] === "project-performance" && queryKey.includes(projectId),
      }),
    ]);
  }, [
    exportJobId,
    exportJobQ.data?.status,
    preannotateJobId,
    preannotateJobQ.data?.status,
    projectId,
    queryClient,
  ]);

  const tooMany = ids.length > MAX_TASK_IDS;
  const hasSelection = ids.length > 0 && !tooMany;
  const hasAssignmentChange = annotatorChoice !== KEEP || reviewerChoice !== KEEP;
  const selectionFingerprint = ids.join(",");
  const scopeToken = `${ownerScope}:${selectionFingerprint}`;
  scopeRef.current = scopeToken;

  const prevOwnerScopeRef = useRef(ownerScope);
  useEffect(() => {
    if (prevOwnerScopeRef.current === ownerScope) return;
    prevOwnerScopeRef.current = ownerScope;
    setAssignmentOpen(false);
    setExportOpen(false);
    setPreannotateOpen(false);
    setSelectedExportTargets([]);
    setExportFormatOptionsById({});
    setAnnotatorChoice(KEEP);
    setReviewerChoice(KEEP);
    setAssignmentPreview(null);
    setAssignmentResult(null);
    setActionError(null);
    setBusy(null);
    setExportJob(null);
    setPreannotateJob(null);
    exportKeyRef.current = null;
    preannotateKeyRef.current = null;
    invalidatedJobIdsRef.current.clear();
  }, [ownerScope]);

  useEffect(() => {
    setAssignmentPreview(null);
    if (selectionFingerprint) setAssignmentResult(null);
    setActionError(null);
    setBusy(null);
  }, [ownerScope, selectionFingerprint]);

  const memberById = useMemo(
    () =>
      new Map(
        members.map((member) => [
          member.user_id,
          member.user_name || member.user_email || member.user_id,
        ]),
      ),
    [members],
  );
  const annotators = useMemo(
    () => members.filter((member) => member.role === "annotator"),
    [members],
  );
  const reviewers = useMemo(
    () => members.filter((member) => member.role === "reviewer"),
    [members],
  );

  const assignmentPayload = useMemo(() => {
    const payload: {
      task_ids: string[];
      annotator_id?: string | null;
      reviewer_id?: string | null;
    } = { task_ids: ids };
    if (annotatorChoice !== KEEP)
      payload.annotator_id = annotatorChoice === CLEAR ? null : annotatorChoice;
    if (reviewerChoice !== KEEP)
      payload.reviewer_id = reviewerChoice === CLEAR ? null : reviewerChoice;
    return payload;
  }, [annotatorChoice, ids, reviewerChoice]);

  const closeAssignment = () => {
    if (busy) return;
    setAssignmentOpen(false);
    setAssignmentPreview(null);
    setActionError(null);
  };

  const openAssignment = () => {
    setAssignmentPreview(null);
    setAssignmentResult(null);
    setActionError(null);
    setAssignmentOpen(true);
  };

  const clearAssignmentPreview = () => {
    setAssignmentPreview(null);
    setActionError(null);
  };

  const openExport = () => {
    const allowed = new Set(availableExportFormats.map((format) => format.format_id));
    const initial = (exportOptions?.targets ?? []).filter((target) => allowed.has(target));
    setSelectedExportTargets(
      initial.length
        ? initial
        : availableExportFormats[0]
          ? [availableExportFormats[0].format_id]
          : [],
    );
    setExportFormatOptionsById(
      Object.fromEntries(
        availableExportFormats.map((format) => [
          format.format_id,
          exportOptions?.formatOptions?.[format.format_id] ??
            deriveDefaults(toJsonSchemaObject(format.export_capability?.options)),
        ]),
      ),
    );
    setActionError(null);
    setExportOpen(true);
  };

  const closeExport = () => {
    if (busy) return;
    setExportOpen(false);
  };

  const toggleExportTarget = (targetId: ExportTarget) => {
    setSelectedExportTargets((current) =>
      current.includes(targetId)
        ? current.filter((target) => target !== targetId)
        : [...current, targetId],
    );
    exportKeyRef.current = null;
  };

  const setExportFormatOptions = (formatId: ExportTarget, next: Record<string, unknown>) => {
    setExportFormatOptionsById((prev) => ({ ...prev, [formatId]: next }));
    exportKeyRef.current = null;
  };

  const closePreannotate = () => {
    if (busy) return;
    setPreannotateOpen(false);
  };

  const runPreannotate = async (
    configured: Omit<TriggerPreannotationPayload, "task_ids" | "batch_id">,
    capturedTaskIds?: string[],
  ) => {
    const requestScope = scopeRef.current;
    const payload: PreannotateJobRequest = structuredClone({
      ...configured,
      task_ids: capturedTaskIds ?? ids,
      predict_mode: configured.predict_mode ?? "skip_predicted",
    });
    setBusy("preannotate");
    setActionError(null);
    const actionOptions: DataManagerActionRequestOptions = {
      idempotencyKey: actionKeyFor(
        preannotateKeyRef,
        "data-manager-preannotate",
        JSON.stringify(payload),
      ),
    };
    try {
      const result = await dataManagerTaskActionsApi.preannotate(projectId, payload, actionOptions);
      if (scopeRef.current !== requestScope) return;
      preannotateKeyRef.current = null;
      setPreannotateJob({ id: result.job_id, request: payload });
      setPreannotateOpen(false);
      if (!capturedTaskIds) onCompleted?.();
    } catch (error) {
      if (scopeRef.current !== requestScope) return;
      const message = error instanceof Error ? error.message : "";
      setActionError(
        message.includes("must belong to active or unassigned draft batches")
          ? "所选任务的批次已进入人工流程或已分派人员，不能运行预标。请改选活动批次或未分派人员的草稿批次中的待标注任务。"
          : message
            ? `无法创建预标注任务：${message}`
            : "无法创建预标注任务，请检查任务状态和模型能力",
      );
    } finally {
      if (scopeRef.current === requestScope) setBusy(null);
    }
  };

  const openPreannotate = () => {
    setActionError(null);
    if (preannotation) {
      void runPreannotate(preannotation);
    } else {
      setPreannotateOpen(true);
    }
  };

  const previewAssignment = async () => {
    const requestScope = scopeRef.current;
    setBusy("preview");
    setActionError(null);
    try {
      const result = await dataManagerTaskActionsApi.assignmentPreview(
        projectId,
        assignmentPayload,
      );
      if (scopeRef.current !== requestScope) return;
      setAssignmentPreview(result);
      setAssignmentResult(null);
    } catch {
      if (scopeRef.current !== requestScope) return;
      setActionError("无法生成分派预览，请刷新任务后重试");
    } finally {
      if (scopeRef.current === requestScope) setBusy(null);
    }
  };

  const applyAssignment = async () => {
    if (!assignmentPreview) return;
    const requestScope = scopeRef.current;
    setBusy("apply");
    setActionError(null);
    try {
      const result = await dataManagerTaskActionsApi.assignmentApply(projectId, {
        ...assignmentPayload,
        preview_version: assignmentPreview.preview_version,
      });
      if (scopeRef.current !== requestScope) return;
      setAssignmentResult(result);
      setAssignmentPreview(null);
      setAssignmentOpen(false);
      onCompleted?.();
    } catch {
      if (scopeRef.current !== requestScope) return;
      setActionError("分派预览已过期或任务状态已变化，请重新预览");
      setAssignmentPreview(null);
    } finally {
      if (scopeRef.current === requestScope) setBusy(null);
    }
  };

  const runExport = async (capturedPayload?: DataManagerTaskExportPayload) => {
    if (!capturedPayload && (!selectedExportTargets.length || hasMissingExportOptions)) return;
    const requestScope = scopeRef.current;
    setBusy("export");
    setActionError(null);
    const options: DataManagerTaskExportOptions = {
      ...exportOptions,
      targets: selectedExportTargets,
      formatOptions:
        Object.keys(collectedExportFormatOptions).length > 0
          ? collectedExportFormatOptions
          : undefined,
    };
    const payload = structuredClone(capturedPayload ?? toExportPayload(ids, options));
    const actionOptions: DataManagerActionRequestOptions = {
      idempotencyKey: actionKeyFor(exportKeyRef, "data-manager-export", JSON.stringify(payload)),
    };
    try {
      const result = await dataManagerTaskActionsApi.exportTasks(projectId, payload, actionOptions);
      if (scopeRef.current !== requestScope) return;
      exportKeyRef.current = null;
      setExportJob({ id: result.job_id, request: payload });
      setExportOpen(false);
      if (!capturedPayload) onCompleted?.();
    } catch {
      if (scopeRef.current !== requestScope) return;
      setActionError("无法创建导出任务，请检查所选格式和任务范围");
    } finally {
      if (scopeRef.current === requestScope) setBusy(null);
    }
  };

  const rerunExport = () => {
    if (exportJob) void runExport(exportJob.request);
  };

  const rerunPreannotate = () => {
    if (preannotateJob)
      void runPreannotate(preannotateJob.request, preannotateJob.request.task_ids);
  };

  return {
    projectId,
    dataType,
    projectMlBackendId: projectQ.data?.ml_backend_id,
    selectedCount: ids.length,
    tooMany,
    hasSelection,
    hasAssignmentChange,
    canManage,
    canExport,
    busy,
    actionError,
    assignmentOpen,
    exportOpen,
    preannotateOpen,
    assignmentPreview,
    assignmentResult,
    annotatorChoice,
    setAnnotatorChoice,
    reviewerChoice,
    setReviewerChoice,
    annotators,
    reviewers,
    memberById,
    membersLoading,
    availableExportFormats,
    exportFormatsLoading: exportFormatsQ.isLoading,
    exportFormatsError: exportFormatsQ.isError,
    selectedExportTargets,
    selectedExportFormatsWithOptions,
    exportFormatOptionsById,
    hasMissingExportOptions,
    toggleExportTarget,
    setExportFormatOptions,
    backends,
    selectedBackendId,
    setSelectedBackendId,
    exportJob,
    exportJobQ,
    preannotateJob,
    preannotateJobQ,
    openAssignment,
    closeAssignment,
    clearAssignmentPreview,
    previewAssignment,
    applyAssignment,
    openExport,
    closeExport,
    runExport,
    rerunExport,
    openPreannotate,
    closePreannotate,
    runPreannotate,
    rerunPreannotate,
  };
}

export type DataManagerTaskActionsController = ReturnType<typeof useDataManagerTaskActions>;

export function DataManagerTaskActionButtons({
  controller,
  className,
}: {
  controller: DataManagerTaskActionsController;
  className?: string;
}) {
  return (
    <>
      {controller.tooMany && (
        <span className="text-xs text-status-danger">最多支持 {MAX_TASK_IDS} 个任务</span>
      )}
      <div
        data-testid="data-manager-task-actions"
        className={cn("flex flex-wrap items-center gap-1.5", className)}
      >
        <Button
          data-testid="data-manager-assign"
          size="sm"
          disabled={!controller.hasSelection || controller.busy !== null || !controller.canManage}
          title={controller.canManage ? undefined : "需要项目成员管理权限"}
          onClick={controller.openAssignment}
        >
          分派
        </Button>
        <Button
          data-testid="data-manager-export"
          size="sm"
          disabled={!controller.hasSelection || controller.busy !== null || !controller.canExport}
          title={controller.canExport ? undefined : "需要项目导出权限"}
          onClick={controller.openExport}
        >
          导出
        </Button>
        <Button
          data-testid="data-manager-preannotate"
          size="sm"
          disabled={
            !controller.hasSelection ||
            controller.busy !== null ||
            !controller.canManage ||
            controller.dataType === "lidar" ||
            controller.dataType === "point_cloud"
          }
          title={
            !controller.canManage
              ? "需要项目成员管理权限"
              : controller.dataType === "lidar" || controller.dataType === "point_cloud"
                ? "3D 点云项目暂不支持在线模型推理，请在项目 AI 预标注页导入外部预测"
                : undefined
          }
          onClick={controller.openPreannotate}
        >
          {controller.busy === "preannotate" ? "创建预标…" : "运行预标"}
        </Button>
      </div>
    </>
  );
}

export function DataManagerTaskActionStatus({
  controller,
  className,
}: {
  controller: DataManagerTaskActionsController;
  className?: string;
}) {
  const showInlineError = Boolean(
    controller.actionError &&
    !controller.assignmentOpen &&
    !controller.exportOpen &&
    !controller.preannotateOpen,
  );
  const showJobs = Boolean(controller.exportJob || controller.preannotateJob);
  const hasVisibleContent = Boolean(controller.assignmentResult || showInlineError || showJobs);

  return (
    <div
      className={cn("flex flex-col gap-1.5 text-xs", !hasVisibleContent && "sr-only", className)}
    >
      <div
        role="status"
        className={cn(controller.assignmentResult && "flex flex-wrap items-center gap-2 text-xs")}
      >
        {controller.assignmentResult && (
          <>
            <Badge variant="success">
              已更新 {controller.assignmentResult.succeeded.length} 个任务
            </Badge>
            {controller.assignmentResult.failed_count > 0 && (
              <span className="text-status-danger">
                失败 {controller.assignmentResult.failed_count}
              </span>
            )}
            {controller.assignmentResult.skipped_count > 0 && (
              <span className="text-muted-foreground">
                未变化 {controller.assignmentResult.skipped_count}
              </span>
            )}
            <span className="text-muted-foreground">分派结果已保存</span>
          </>
        )}
      </div>
      {showInlineError && controller.actionError && (
        <div role="alert" className="text-xs text-status-danger">
          <CopyableError message={controller.actionError} />
        </div>
      )}
      {showJobs && (
        <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground">
          {controller.exportJob && (
            <ActionJobStatus
              label="导出作业"
              jobId={controller.exportJob.id}
              taskIds={controller.exportJob.request.task_ids}
              query={controller.exportJobQ}
              busy={controller.busy !== null}
              onRerun={controller.rerunExport}
            />
          )}
          {controller.preannotateJob && (
            <ActionJobStatus
              label="预标作业"
              jobId={controller.preannotateJob.id}
              taskIds={controller.preannotateJob.request.task_ids}
              query={controller.preannotateJobQ}
              busy={controller.busy !== null}
              onRerun={controller.rerunPreannotate}
            />
          )}
        </div>
      )}
    </div>
  );
}

function PreannotateModalContent({ controller }: { controller: DataManagerTaskActionsController }) {
  const cfg = usePreannotateConfig({
    projectId: controller.projectId,
    backendId: controller.selectedBackendId,
    executionUnit: controller.dataType === "video" ? "video" : undefined,
  });

  return (
    <div className="flex flex-col gap-4">
      <ActionError message={controller.actionError} />
      <p className="text-sm text-muted-foreground">
        使用项目当前启用的模型服务和预标注配置；运行范围固定为当前选择。
      </p>
      <PreannotateConfigForm
        cfg={cfg}
        backends={controller.backends}
        selectedBackendId={controller.selectedBackendId}
        onSelectBackend={controller.setSelectedBackendId}
        projectMlBackendId={controller.projectMlBackendId}
      />
      <div className="flex justify-end gap-2">
        <Button onClick={controller.closePreannotate} disabled={controller.busy !== null}>
          取消
        </Button>
        <Button
          variant="primary"
          disabled={
            !controller.hasSelection ||
            !cfg.configReady ||
            !!cfg.sourceBatchableWarning ||
            controller.busy !== null
          }
          onClick={() => {
            const configured = cfg.buildArgs("skip_predicted");
            if (configured) void controller.runPreannotate(configured);
          }}
        >
          {controller.busy === "preannotate" ? "创建预标…" : "创建预标作业"}
        </Button>
      </div>
    </div>
  );
}

export function DataManagerTaskActionModals({
  controller,
}: {
  controller: DataManagerTaskActionsController;
}) {
  return (
    <>
      <Modal
        open={controller.assignmentOpen}
        onClose={controller.closeAssignment}
        title={`分派已选任务（${controller.selectedCount}）`}
      >
        <div className="flex flex-col gap-4">
          <ActionError message={controller.actionError} />
          {!controller.assignmentPreview ? (
            <div className="flex flex-col gap-4">
              <p className="text-sm text-muted-foreground">
                只会更新这组任务；已完成、锁定或状态不适用的任务会在预览中标出。
              </p>
              <AssignmentSelect
                label="标注员"
                value={controller.annotatorChoice}
                members={controller.annotators}
                loading={controller.membersLoading}
                onChange={controller.setAnnotatorChoice}
              />
              <AssignmentSelect
                label="审核员"
                value={controller.reviewerChoice}
                members={controller.reviewers}
                loading={controller.membersLoading}
                onChange={controller.setReviewerChoice}
              />
              <div className="flex justify-end gap-2">
                <Button onClick={controller.closeAssignment}>取消</Button>
                <Button
                  variant="primary"
                  disabled={
                    !controller.hasAssignmentChange ||
                    !controller.hasSelection ||
                    controller.busy !== null
                  }
                  onClick={controller.previewAssignment}
                >
                  {controller.busy === "preview" ? "预览中…" : "预览分派"}
                </Button>
              </div>
            </div>
          ) : (
            <div className="flex flex-col gap-4">
              <div className="flex flex-wrap gap-2 text-sm">
                <Badge>可更新 {controller.assignmentPreview.eligible_count}</Badge>
                <Badge variant="outline">未变化 {controller.assignmentPreview.skipped_count}</Badge>
                <Badge variant={controller.assignmentPreview.failed_count ? "warning" : "outline"}>
                  不可用 {controller.assignmentPreview.failed_count}
                </Badge>
              </div>
              <ScrollArea
                as="ul"
                className="max-h-64 overflow-y-auto overscroll-contain rounded-md border border-border bg-muted p-2 text-xs"
              >
                {controller.assignmentPreview.items.map((item, index) => {
                  const changes = assignmentChanges(item, controller.memberById);
                  return (
                    <li
                      key={item.task_id}
                      className="flex items-start justify-between gap-3 border-b border-border py-2 last:border-b-0"
                    >
                      <span className="flex shrink-0 items-center gap-1">
                        <span className={item.task_display_id ? "font-mono" : undefined}>
                          {item.task_display_id ?? `任务 ${index + 1}`}
                        </span>
                        <CopyValueButton value={item.task_id} kind="id" label="复制分派任务 ID" />
                      </span>
                      <span className="flex flex-col items-end gap-0.5 text-end">
                        <span
                          className={
                            item.will_change ? "text-status-positive" : "text-muted-foreground"
                          }
                        >
                          {item.will_change ? "将更新" : reasonLabel(item.reason)}
                        </span>
                        {changes.map((change) => (
                          <span key={change} className="text-muted-foreground">
                            {change}
                          </span>
                        ))}
                      </span>
                    </li>
                  );
                })}
              </ScrollArea>
              <div className="flex justify-end gap-2">
                <Button
                  onClick={controller.clearAssignmentPreview}
                  disabled={controller.busy !== null}
                >
                  返回修改
                </Button>
                <Button
                  variant="primary"
                  disabled={
                    !controller.assignmentPreview.eligible_count || controller.busy !== null
                  }
                  onClick={controller.applyAssignment}
                >
                  {controller.busy === "apply"
                    ? "应用中…"
                    : `应用 ${controller.assignmentPreview.eligible_count} 个任务`}
                </Button>
              </div>
            </div>
          )}
        </div>
      </Modal>

      <Modal open={controller.exportOpen} onClose={controller.closeExport} title="导出已选任务">
        <div className="flex flex-col gap-4">
          <ActionError message={controller.actionError} />
          <p className="text-sm text-muted-foreground">
            选择导出格式。导出作业只读取这 {controller.selectedCount}{" "}
            个任务，完成后可在任务铃中下载。
          </p>
          {controller.exportFormatsLoading && (
            <div className="text-xs text-muted-foreground">正在加载导出格式…</div>
          )}
          {controller.exportFormatsError && (
            <div className="text-xs text-status-danger">导出格式列表加载失败，请稍后重试。</div>
          )}
          {!controller.exportFormatsLoading && !controller.exportFormatsError && (
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
              {controller.availableExportFormats.map((format) => (
                <label
                  key={format.format_id}
                  className="flex items-start gap-2 rounded-md border border-border px-3 py-2 text-sm"
                >
                  <input
                    type="checkbox"
                    className="mt-1"
                    checked={controller.selectedExportTargets.includes(format.format_id)}
                    onChange={() => controller.toggleExportTarget(format.format_id)}
                  />
                  <span className="flex min-w-0 flex-col gap-0.5">
                    <span className="text-sm font-medium text-foreground">{format.label}</span>
                    {format.description && (
                      <span className="text-xs text-muted-foreground">{format.description}</span>
                    )}
                  </span>
                </label>
              ))}
            </div>
          )}
          {controller.selectedExportFormatsWithOptions.map(({ format, schema }) => (
            <section
              key={format.format_id}
              data-testid={`dm-export-format-options-${format.format_id}`}
              className="flex flex-col gap-2 border-t border-border pt-3"
            >
              <div className="text-xs font-semibold text-foreground">{format.label} 选项</div>
              <SchemaForm
                schema={schema}
                value={
                  controller.exportFormatOptionsById[format.format_id] ?? deriveDefaults(schema)
                }
                onChange={(next) => controller.setExportFormatOptions(format.format_id, next)}
                disabled={controller.busy !== null}
              />
            </section>
          ))}
          <div className="flex justify-end gap-2">
            <Button onClick={controller.closeExport} disabled={controller.busy !== null}>
              取消
            </Button>
            <Button
              variant="primary"
              disabled={
                !controller.selectedExportTargets.length ||
                controller.hasMissingExportOptions ||
                controller.busy !== null
              }
              onClick={() => void controller.runExport()}
            >
              {controller.busy === "export" ? "创建导出…" : "创建导出作业"}
            </Button>
          </div>
        </div>
      </Modal>

      <Modal
        open={controller.preannotateOpen}
        onClose={controller.closePreannotate}
        title={`预标注已选任务（${controller.selectedCount}）`}
        width={680}
      >
        {controller.preannotateOpen ? <PreannotateModalContent controller={controller} /> : null}
      </Modal>
    </>
  );
}

export function DataManagerTaskActions(props: DataManagerTaskActionsProps) {
  const controller = useDataManagerTaskActions(props);
  return (
    <>
      <DataManagerTaskActionButtons controller={controller} className="ms-auto gap-2" />
      <DataManagerTaskActionStatus controller={controller} className="basis-full" />
      <DataManagerTaskActionModals controller={controller} />
    </>
  );
}

function AssignmentSelect({
  label,
  value,
  members,
  loading,
  onChange,
}: {
  label: string;
  value: AssignmentChoice;
  members: Array<{
    user_id: string;
    user_name: string;
    user_email: string;
    avatar_ref?: string | null;
  }>;
  loading: boolean;
  onChange: (value: AssignmentChoice) => void;
}) {
  return (
    <label className="flex flex-col gap-1.5 text-sm">
      {label}
      <select
        className="h-(--sc-ctrl-h-md) rounded-md border border-input bg-background px-2 text-sm leading-none text-foreground"
        value={value}
        disabled={loading}
        onChange={(event) => onChange(event.target.value)}
      >
        <option value={KEEP}>保留不变</option>
        <option value={CLEAR}>恢复批次默认（未分批则清空）</option>
        {members.map((member) => (
          <option key={member.user_id} value={member.user_id}>
            {member.user_name} · {member.user_email}
          </option>
        ))}
      </select>
      {value !== KEEP && value !== CLEAR && (
        <span className="flex items-center gap-1 text-xs text-muted-foreground">
          <UserAvatar
            size="sm"
            user={{
              name: members.find((member) => member.user_id === value)?.user_name,
              email: members.find((member) => member.user_id === value)?.user_email,
              avatar_ref: members.find((member) => member.user_id === value)?.avatar_ref,
            }}
          />
          目标成员将在应用前再次校验
        </span>
      )}
    </label>
  );
}

import { Checkbox, CheckboxIndicator } from "@ui-sdk/react/checkbox";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "@ui-sdk/react/collapsible";
import { Radio, RadioGroup, RadioIndicator } from "@ui-sdk/react/radio";
import { useEffect, useMemo, useRef, useState, type RefObject } from "react";
import { useQuery } from "@tanstack/react-query";
import { FilterCombobox } from "@/components/filters/FilterCombobox";
import {
  projectsApi,
  type ExportOptions,
  type ExportTarget,
  type LidarExportPreflight,
  type VideoExportScope,
  type VideoFrameMode,
} from "@/api/projects";
import {
  maskFormatsApi,
  type FormatDescriptor,
  type MaskFormatExportPreflight,
} from "@/api/maskFormats";
import { tasksApi } from "@/api/tasks";
import { videoTrackerApi, type VideoSegment } from "@/api/videoTracker";
import type { TaskResponse } from "@/types";
import { Modal } from "@/components/ui/Modal";
import { Button } from "@/components/ui/Button";
import { Icon } from "@/components/ui/Icon";
import { NativeSelect } from "@/components/ui/NativeSelect";
import { Input } from "@/components/shadcn/ui/input";
import { useToastStore } from "@/components/ui/Toast";
import { cn } from "@/lib/utils";
import {
  SchemaForm,
  deriveDefaults,
  hasSchemaProperties,
  missingRequiredFields,
  toJsonSchemaObject,
} from "@/pages/Workbench/components/SchemaForm";

const OPTION_BUTTON_CLASS =
  "flex min-w-0 appearance-none flex-row items-start gap-2.5 rounded-md border px-3 py-2.5 text-left text-xs font-normal leading-snug text-foreground";
const OPTION_BUTTON_IDLE_CLASS =
  "cursor-pointer border-border bg-card hover:border-border-strong hover:bg-accent";
const OPTION_BUTTON_ACTIVE_CLASS = "cursor-pointer border-strong bg-selected font-semibold";
const OPTION_LABEL_CLASS = "font-semibold text-inherit";

interface TargetOption {
  value: ExportTarget;
  label: string;
  description: string;
  disabled?: boolean;
}

type DisplayEntry =
  | ({ kind: "single" } & TargetOption)
  | {
      kind: "group";
      group: string;
      label: string;
      description: string;
      members: TargetOption[];
    };

function buildDisplayEntries(formats: FormatDescriptor[]): DisplayEntry[] {
  const entries: DisplayEntry[] = [];
  const groups = new Map<string, Extract<DisplayEntry, { kind: "group" }>>();
  for (const format of formats) {
    const option: TargetOption = {
      value: format.format_id,
      label: format.label,
      description:
        format.description ??
        (format.runtime === "remote" ? `格式插件 · ${format.adapter_version}` : ""),
    };
    if (format.group) {
      const existing = groups.get(format.group);
      if (existing) {
        existing.members.push(option);
      } else {
        const entry: Extract<DisplayEntry, { kind: "group" }> = {
          kind: "group",
          group: format.group,
          label: format.group_label ?? format.group,
          description: format.group_description ?? "",
          members: [option],
        };
        groups.set(format.group, entry);
        entries.push(entry);
      }
    } else {
      entries.push({ kind: "single", ...option });
    }
  }
  return entries;
}

const FRAME_MODES: { value: VideoFrameMode; label: string; description: string }[] = [
  { value: "keyframes", label: "关键帧", description: "只导出人工 / 预测关键帧。" },
  { value: "all_frames", label: "所有帧", description: "按相邻有效关键帧线性插值展开。" },
];

export function ExportModal({
  open,
  onClose,
  projectId,
  projectDataType,
  returnFocusRef,
}: {
  open: boolean;
  onClose: () => void;
  projectId: string;
  projectDataType?: string;
  returnFocusRef?: RefObject<HTMLElement | null>;
}) {
  return (
    <ExportForm
      open={open}
      projectId={projectId}
      projectDataType={projectDataType}
      returnFocusRef={returnFocusRef}
      onDone={onClose}
      onCancel={onClose}
    />
  );
}

function CheckCard({
  option,
  active,
  onToggle,
}: {
  option: TargetOption;
  active: boolean;
  onToggle: () => void;
}) {
  return (
    <label
      className={cn(
        OPTION_BUTTON_CLASS,
        option.disabled
          ? "cursor-not-allowed border-border bg-card opacity-55"
          : active
            ? OPTION_BUTTON_ACTIVE_CLASS
            : OPTION_BUTTON_IDLE_CLASS,
      )}
    >
      <Checkbox
        checked={active}
        disabled={option.disabled}
        onCheckedChange={() => onToggle()}
        className="mt-px flex size-4 flex-shrink-0 items-center justify-center rounded-sm border-[1.5px] border-border bg-card data-checked:border-primary data-checked:bg-primary data-checked:text-primary-foreground"
      >
        <CheckboxIndicator>
          <Icon name="check" size={12} />
        </CheckboxIndicator>
      </Checkbox>
      <span className="flex min-w-0 flex-col gap-1">
        <span className={OPTION_LABEL_CLASS}>{option.label}</span>
        {option.description && (
          <span className="text-xs font-normal text-muted-foreground">{option.description}</span>
        )}
      </span>
    </label>
  );
}

function ExportForm({
  open,
  projectId,
  projectDataType,
  returnFocusRef,
  onDone,
  onCancel,
}: {
  open: boolean;
  projectId: string;
  projectDataType?: string;
  returnFocusRef?: RefObject<HTMLElement | null>;
  onDone: () => void;
  onCancel: () => void;
}) {
  const isVideoProject = projectDataType === "video";
  const isLidarProject = projectDataType === "lidar";
  const formatsQuery = useQuery({
    queryKey: ["projects", projectId, "formats", "export"],
    queryFn: () => maskFormatsApi.list(projectId, { direction: "export" }),
    enabled: open,
  });
  const visibleFormats = useMemo(
    () =>
      (formatsQuery.data ?? []).filter(
        (format) =>
          format.export_capability != null && format.export_capability.ui_visible !== false,
      ),
    [formatsQuery.data],
  );
  const displayEntries = useMemo(() => buildDisplayEntries(visibleFormats), [visibleFormats]);
  const formatById = useMemo(
    () => new Map(visibleFormats.map((format) => [format.format_id, format])),
    [visibleFormats],
  );

  const [targets, setTargets] = useState<ExportTarget[]>([]);
  const [expandedGroups, setExpandedGroups] = useState<Record<string, boolean>>({});
  const [formatOptionsById, setFormatOptionsById] = useState<
    Record<string, Record<string, unknown>>
  >({});
  const [includeAttributes, setIncludeAttributes] = useState(true);
  const [videoFrameMode, setVideoFrameMode] = useState<VideoFrameMode>("keyframes");
  const [scopeMode, setScopeMode] = useState<"project" | "task">("project");
  const [rangeKind, setRangeKind] = useState<"segments" | "frames">("segments");
  const [videoTasks, setVideoTasks] = useState<TaskResponse[]>([]);
  const [taskCursor, setTaskCursor] = useState<string | null>(null);
  const [selectedTaskId, setSelectedTaskId] = useState("");
  const [taskSearch, setTaskSearch] = useState("");
  const filteredVideoTaskOptions = useMemo(() => {
    const needle = taskSearch.trim().toLocaleLowerCase();
    return videoTasks
      .filter((task) => {
        if (!needle) return true;
        return `${task.display_id} ${task.file_name}`.toLocaleLowerCase().includes(needle);
      })
      .map((task) => ({
        value: task.id,
        label: `${task.display_id} · ${task.file_name}`,
        keywords: [task.display_id, task.file_name],
      }));
  }, [taskSearch, videoTasks]);
  const [segments, setSegments] = useState<VideoSegment[]>([]);
  const [startSegmentId, setStartSegmentId] = useState("");
  const [endSegmentId, setEndSegmentId] = useState("");
  const [frameFrom, setFrameFrom] = useState("0");
  const [frameTo, setFrameTo] = useState("");
  const [tasksLoading, setTasksLoading] = useState(false);
  const [loadingMoreTasks, setLoadingMoreTasks] = useState(false);
  const [segmentsLoading, setSegmentsLoading] = useState(false);
  const [scopeError, setScopeError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [preflight, setPreflight] = useState<MaskFormatExportPreflight | null>(null);
  const [lidarPreflight, setLidarPreflight] = useState<LidarExportPreflight | null>(null);
  const [lidarPreflightLoading, setLidarPreflightLoading] = useState(false);
  const [kittiCameraRole, setKittiCameraRole] = useState("");
  const [lossyConfirmed, setLossyConfirmed] = useState(false);
  const mountedRef = useRef(true);
  const userEditedTargetsRef = useRef(false);
  const exportBusyRef = useRef(false);
  const loadMoreBusyRef = useRef(false);
  const taskScopeGenRef = useRef(0);
  const configGenRef = useRef(0);
  const pushToast = useToastStore((s) => s.push);

  useEffect(() => {
    userEditedTargetsRef.current = false;
    setTargets([]);
    setFormatOptionsById({});
    setExpandedGroups({});
  }, [projectId]);

  useEffect(() => {
    if (visibleFormats.length === 0) return;
    const validIds = new Set(visibleFormats.map((format) => format.format_id));
    setTargets((prev) => {
      if (!userEditedTargetsRef.current) {
        const first = visibleFormats[0].format_id;
        return prev.length === 1 && prev[0] === first ? prev : [first];
      }
      const filtered = prev.filter((id) => validIds.has(id));
      return filtered.length === prev.length ? prev : filtered;
    });
    setFormatOptionsById((prev) => {
      let changed = false;
      const next = { ...prev };
      for (const format of visibleFormats) {
        if (!(format.format_id in next)) {
          next[format.format_id] = deriveDefaults(
            toJsonSchemaObject(format.export_capability?.options),
          );
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, [visibleFormats]);

  const selectedFormats = useMemo(
    () =>
      targets
        .map((id) => formatById.get(id))
        .filter((format): format is FormatDescriptor => format !== undefined),
    [formatById, targets],
  );
  const activeHostPanels = useMemo(
    () => new Set(selectedFormats.flatMap((format) => format.export_capability?.host_panels ?? [])),
    [selectedFormats],
  );
  const showFrameMode = activeHostPanels.has("video_frame_mode");
  const needsLidarPreflight = activeHostPanels.has("lidar_preflight");
  const needsLidarCameraRole = activeHostPanels.has("lidar_camera_role");

  const formatsWithOptions = useMemo(
    () =>
      selectedFormats
        .map((format) => ({
          format,
          schema: toJsonSchemaObject(format.export_capability?.options),
        }))
        .filter((item) => hasSchemaProperties(item.schema)),
    [selectedFormats],
  );

  const hasMissingRequiredOptions = useMemo(
    () =>
      formatsWithOptions.some(({ format, schema }) => {
        const values = formatOptionsById[format.format_id] ?? deriveDefaults(schema);
        return missingRequiredFields(schema, values).length > 0;
      }),
    [formatOptionsById, formatsWithOptions],
  );

  const collectedFormatOptions = useMemo(() => {
    const out: Record<string, Record<string, unknown>> = {};
    for (const { format, schema } of formatsWithOptions) {
      const values = formatOptionsById[format.format_id] ?? deriveDefaults(schema);
      if (Object.keys(values).length > 0) {
        out[format.format_id] = values;
      }
    }
    return out;
  }, [formatOptionsById, formatsWithOptions]);

  const scopeLoading = tasksLoading || segmentsLoading;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      configGenRef.current += 1;
      taskScopeGenRef.current += 1;
    };
  }, []);

  useEffect(() => {
    taskScopeGenRef.current += 1;
    loadMoreBusyRef.current = false;
    setLoadingMoreTasks(false);
    if (!isVideoProject || scopeMode !== "task") {
      setTasksLoading(false);
      return;
    }
    let cancelled = false;
    setTasksLoading(true);
    setScopeError(null);
    tasksApi
      .listByProject(projectId, { limit: 100 })
      .then((page) => {
        if (cancelled) return;
        setVideoTasks(page.items);
        setTaskCursor(page.next_cursor ?? null);
        setSelectedTaskId((current) => current || page.items[0]?.id || "");
      })
      .catch((error) => {
        if (!cancelled) setScopeError(error instanceof Error ? error.message : "视频任务加载失败");
      })
      .finally(() => {
        if (!cancelled) setTasksLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [isVideoProject, projectId, scopeMode]);

  useEffect(() => {
    if (!selectedTaskId || scopeMode !== "task") {
      setSegments([]);
      setSegmentsLoading(false);
      return;
    }
    let cancelled = false;
    setSegmentsLoading(true);
    setScopeError(null);
    videoTrackerApi
      .segments(selectedTaskId)
      .then((response) => {
        if (cancelled) return;
        setSegments(response.segments);
        const first = response.segments[0];
        const last = response.segments[response.segments.length - 1];
        setStartSegmentId(first?.id ?? "");
        setEndSegmentId(first?.id ?? "");
        setFrameFrom("0");
        setFrameTo(last ? String(last.end_frame) : "");
      })
      .catch((error) => {
        if (!cancelled) setScopeError(error instanceof Error ? error.message : "视频分段加载失败");
      })
      .finally(() => {
        if (!cancelled) setSegmentsLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [scopeMode, selectedTaskId]);

  useEffect(() => {
    if (!needsLidarPreflight) {
      setLidarPreflight(null);
      setLidarPreflightLoading(false);
      return;
    }
    let cancelled = false;
    setLidarPreflightLoading(true);
    projectsApi
      .preflightLidarExport(projectId, targets, kittiCameraRole ? { kittiCameraRole } : undefined)
      .then((report) => {
        if (!cancelled) setLidarPreflight(report);
      })
      .catch((error) => {
        if (cancelled) return;
        setLidarPreflight({
          ready: false,
          camera_roles: [],
          selected_camera_role: kittiCameraRole || null,
          checked_tasks: 0,
          issue_count: 1,
          issues_truncated: false,
          issues: [
            {
              code: "preflight_request_failed",
              message: error instanceof Error ? error.message : "LiDAR 导出预检失败",
              task_id: null,
              task_display_id: null,
              frame_key: null,
              camera_role: null,
            },
          ],
        });
      })
      .finally(() => {
        if (!cancelled) setLidarPreflightLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [kittiCameraRole, needsLidarPreflight, projectId, targets]);

  const startSegment = segments.find((segment) => segment.id === startSegmentId);
  const endSegment = segments.find((segment) => segment.id === endSegmentId);
  const maxFrame = segments.length > 0 ? segments[segments.length - 1].end_frame : -1;
  const parsedFrom = Number(frameFrom);
  const parsedTo = Number(frameTo);
  const frameRangeValid =
    frameFrom !== "" &&
    frameTo !== "" &&
    Number.isInteger(parsedFrom) &&
    Number.isInteger(parsedTo) &&
    parsedFrom >= 0 &&
    parsedFrom <= parsedTo &&
    parsedTo <= maxFrame;
  const segmentRangeValid =
    !!startSegment && !!endSegment && startSegment.segment_index <= endSegment.segment_index;
  const scopeValid =
    scopeMode === "project" ||
    (!!selectedTaskId &&
      (rangeKind === "segments" ? segmentRangeValid : frameRangeValid) &&
      !scopeLoading);
  const videoExportScope: VideoExportScope | undefined =
    scopeMode !== "task" || !scopeValid
      ? undefined
      : {
          task_id: selectedTaskId,
          selection:
            rangeKind === "segments"
              ? {
                  kind: "segments",
                  start_segment_id: startSegmentId,
                  end_segment_id: endSegmentId,
                }
              : {
                  kind: "frames",
                  from_frame: parsedFrom,
                  to_frame: parsedTo,
                },
        };

  useEffect(() => {
    configGenRef.current += 1;
    setPreflight(null);
    setLossyConfirmed(false);
  }, [
    includeAttributes,
    formatOptionsById,
    kittiCameraRole,
    targets,
    videoFrameMode,
    scopeMode,
    rangeKind,
    selectedTaskId,
    startSegmentId,
    endSegmentId,
    frameFrom,
    frameTo,
  ]);

  const loadMoreTasks = async () => {
    if (!taskCursor || loadMoreBusyRef.current || tasksLoading) return;
    const scopeGen = taskScopeGenRef.current;
    loadMoreBusyRef.current = true;
    setLoadingMoreTasks(true);
    try {
      const page = await tasksApi.listByProject(projectId, { limit: 100, cursor: taskCursor });
      if (!mountedRef.current || taskScopeGenRef.current !== scopeGen) return;
      setVideoTasks((current) => [...current, ...page.items]);
      setTaskCursor(page.next_cursor ?? null);
    } catch (error) {
      if (mountedRef.current && taskScopeGenRef.current === scopeGen) {
        setScopeError(error instanceof Error ? error.message : "视频任务加载失败");
      }
    } finally {
      if (taskScopeGenRef.current === scopeGen) {
        loadMoreBusyRef.current = false;
        if (mountedRef.current) setLoadingMoreTasks(false);
      }
    }
  };

  const toggleTarget = (value: ExportTarget) => {
    userEditedTargetsRef.current = true;
    setTargets((prev) =>
      prev.includes(value) ? prev.filter((t) => t !== value) : [...prev, value],
    );
  };

  const handleExport = async () => {
    if (exportBusyRef.current || targets.length === 0 || !scopeValid || hasMissingRequiredOptions) {
      return;
    }
    const configGen = configGenRef.current;
    const isCurrentConfig = () => mountedRef.current && configGenRef.current === configGen;
    exportBusyRef.current = true;
    setBusy(true);
    try {
      const options: ExportOptions = {
        includeAttributes,
        ...(showFrameMode ? { videoFrameMode } : {}),
        ...(Object.keys(collectedFormatOptions).length > 0
          ? { formatOptions: collectedFormatOptions }
          : {}),
        ...(videoExportScope ? { scope: videoExportScope } : {}),
        ...(needsLidarCameraRole && kittiCameraRole ? { lidar: { kittiCameraRole } } : {}),
      };
      if (needsLidarPreflight) {
        const checked = await projectsApi.preflightLidarExport(projectId, targets, options.lidar);
        if (!isCurrentConfig()) return;
        setLidarPreflight(checked);
        if (!checked.ready) {
          pushToast({
            msg: "LiDAR 导出预检未通过",
            sub: "请按问题清单补齐来源、Scene、位姿、媒体或标定合同",
            kind: "warning",
          });
          return;
        }
      } else if (!isLidarProject) {
        const checked =
          preflight ?? (await maskFormatsApi.preflightExport(projectId, targets, options));
        if (!isCurrentConfig()) return;
        if (!preflight) setPreflight(checked);
        if (checked.loss_class === "unsupported") {
          pushToast({
            msg: "当前导出计划包含不支持的标注",
            sub: "请查看预检报告并调整格式或项目内容",
            kind: "warning",
          });
          return;
        }
        if (checked.loss_class === "lossy" && !lossyConfirmed) return;
      }
      if (!isCurrentConfig()) return;
      await projectsApi.exportProject(projectId, targets, options);
      if (!mountedRef.current) return;
      pushToast({
        msg: "导出已入队",
        sub: "可在右上角任务铃查看进度并下载",
        kind: "success",
      });
      onDone();
    } catch (err) {
      if (mountedRef.current) {
        pushToast({
          msg: "导出发起失败",
          sub: err instanceof Error ? err.message : undefined,
          kind: "error",
        });
      }
    } finally {
      exportBusyRef.current = false;
      if (mountedRef.current) setBusy(false);
    }
  };

  const submitDisabled =
    busy ||
    targets.length === 0 ||
    !scopeValid ||
    hasMissingRequiredOptions ||
    preflight?.loss_class === "unsupported" ||
    (needsLidarCameraRole && !kittiCameraRole) ||
    (needsLidarPreflight && (lidarPreflightLoading || !lidarPreflight?.ready));

  return (
    <Modal
      open={open}
      title="导出标注数据"
      width={640}
      onClose={onCancel}
      returnFocusRef={returnFocusRef}
      footer={
        <div className="flex justify-end gap-2">
          <Button type="button" variant="default" onClick={onCancel}>
            取消
          </Button>
          <Button type="button" variant="primary" disabled={submitDisabled} onClick={handleExport}>
            {busy
              ? "检查中…"
              : preflight?.loss_class === "lossy" && !lossyConfirmed
                ? "确认格式损失"
                : "开始导出"}
          </Button>
        </div>
      }
    >
      <div className="flex flex-col gap-4">
        <div className="flex flex-col gap-2">
          <div className="text-xs font-semibold text-foreground">导出目标（可多选）</div>
          <div className="flex flex-col gap-2">
            {formatsQuery.isLoading && (
              <div className="text-xs text-muted-foreground">正在加载导出格式…</div>
            )}
            {formatsQuery.isError && (
              <div className="text-xs text-status-danger">导出格式列表加载失败，请稍后重试。</div>
            )}
            {!formatsQuery.isLoading &&
              !formatsQuery.isError &&
              displayEntries.map((entry) =>
                entry.kind === "single" ? (
                  <CheckCard
                    key={entry.value}
                    option={entry}
                    active={targets.includes(entry.value)}
                    onToggle={() => toggleTarget(entry.value)}
                  />
                ) : (
                  <Collapsible
                    key={entry.group}
                    open={Boolean(expandedGroups[entry.group])}
                    onOpenChange={(nextOpen) =>
                      setExpandedGroups((prev) => ({ ...prev, [entry.group]: nextOpen }))
                    }
                  >
                    <CollapsibleTrigger className="flex w-full cursor-pointer appearance-none items-center gap-2 border-0 bg-transparent px-3 py-2.5 text-left text-xs text-foreground hover:bg-muted">
                      <Icon
                        name={expandedGroups[entry.group] ? "chevDown" : "chevRight"}
                        size={14}
                      />
                      <span className={OPTION_LABEL_CLASS}>{entry.label}</span>
                      {(() => {
                        const n = entry.members.filter((m) => targets.includes(m.value)).length;
                        return n > 0 ? (
                          <span className="rounded-full bg-secondary px-1.5 py-px text-xs font-semibold leading-none text-secondary-foreground">
                            {n}/{entry.members.length}
                          </span>
                        ) : null;
                      })()}
                      {entry.description && (
                        <span className="text-xs font-normal text-muted-foreground">
                          {entry.description}
                        </span>
                      )}
                    </CollapsibleTrigger>
                    <CollapsiblePanel className="flex flex-col gap-1.5 pl-4">
                      {entry.members.map((member) => (
                        <CheckCard
                          key={member.value}
                          option={member}
                          active={targets.includes(member.value)}
                          onToggle={() => toggleTarget(member.value)}
                        />
                      ))}
                    </CollapsiblePanel>
                  </Collapsible>
                ),
              )}
          </div>
          <div className="text-xs leading-snug text-muted-foreground">
            {targets.length === 0 ? (
              <span className="text-status-caution">请至少选择一个导出目标</span>
            ) : targets.length === 1 ? (
              "将导出 1 个目标，产出单个压缩包。"
            ) : (
              `已选 ${targets.length} 个目标 → 打包为 1 个 zip（各目标分子目录）。`
            )}
          </div>
        </div>

        {(needsLidarPreflight || needsLidarCameraRole) && (
          <section className="flex flex-col gap-2 border-t border-border pt-3">
            {needsLidarCameraRole && (
              <div className="flex flex-col gap-1.5">
                <label
                  htmlFor="kitti-camera-role"
                  className="text-xs font-semibold text-foreground"
                >
                  KITTI 投影相机
                </label>
                <NativeSelect
                  id="kitti-camera-role"
                  size="md"
                  wrapperClassName="w-full"
                  aria-describedby="kitti-camera-role-hint"
                  value={kittiCameraRole}
                  onChange={(event) => setKittiCameraRole(event.target.value)}
                >
                  <option value="" disabled hidden>
                    请选择相机通道
                  </option>
                  {kittiCameraRole && !lidarPreflight?.camera_roles.includes(kittiCameraRole) && (
                    <option value={kittiCameraRole} disabled hidden>
                      已选相机通道（正在核对可用状态）
                    </option>
                  )}
                  {(lidarPreflight?.camera_roles ?? []).map((role) => (
                    <option key={role} value={role}>
                      {role.replace(/^camera_/, "")}
                    </option>
                  ))}
                </NativeSelect>
                <p
                  id="kitti-camera-role-hint"
                  className="text-xs leading-relaxed text-muted-foreground"
                >
                  选择用于 3D 框投影到图像平面的相机通道。
                </p>
              </div>
            )}
            {needsLidarPreflight && lidarPreflightLoading && (
              <div className="text-xs text-muted-foreground">正在核对全部点云帧…</div>
            )}
            {needsLidarPreflight && lidarPreflight && !lidarPreflightLoading && (
              <div
                className={cn(
                  "flex flex-col gap-1.5 rounded-sm border px-2.5 py-2 text-xs",
                  lidarPreflight.ready
                    ? "border-status-positive/40 bg-status-positive-soft"
                    : "border-status-danger/40 bg-status-danger-soft",
                )}
                data-testid="lidar-export-preflight"
              >
                <div className="font-semibold text-foreground">
                  {lidarPreflight.ready
                    ? `预检通过 · ${lidarPreflight.checked_tasks} 帧`
                    : `预检阻止 · ${lidarPreflight.issue_count} 个问题`}
                </div>
                {lidarPreflight.issues.slice(0, 8).map((issue, index) => (
                  <div
                    key={`${issue.code}-${issue.task_id ?? "global"}-${index}`}
                    className="text-muted-foreground"
                  >
                    <code className="font-mono text-foreground">{issue.code}</code>
                    {issue.task_display_id || issue.frame_key
                      ? ` · ${issue.task_display_id ?? issue.frame_key}`
                      : ""}
                    {` · ${issue.message}`}
                  </div>
                ))}
                {(lidarPreflight.issue_count > 8 || lidarPreflight.issues_truncated) && (
                  <div className="text-muted-foreground">
                    仅显示前 8 项；预检共发现 {lidarPreflight.issue_count} 项。
                  </div>
                )}
              </div>
            )}
          </section>
        )}

        {isVideoProject && (
          <section className="flex flex-col gap-2 border-t border-border pt-3">
            <label htmlFor="video-export-scope" className="text-xs font-semibold text-foreground">
              导出范围
            </label>
            <NativeSelect
              id="video-export-scope"
              size="md"
              wrapperClassName="w-full"
              value={scopeMode}
              onChange={(event) => {
                const next = event.target.value;
                if (next === "project" || next === "task") setScopeMode(next);
              }}
            >
              <option value="project">整个项目</option>
              <option value="task">单个视频范围</option>
            </NativeSelect>
            {scopeMode === "task" && (
              <div className="flex flex-col gap-2" data-testid="video-export-range-fields">
                <FilterCombobox
                  mode="async"
                  label="视频任务"
                  placeholder={videoTasks.length === 0 ? "暂无视频任务" : "搜索并选择视频任务"}
                  options={filteredVideoTaskOptions}
                  value={selectedTaskId || null}
                  clearable={false}
                  disabled={videoTasks.length === 0}
                  search={taskSearch}
                  onSearchChange={setTaskSearch}
                  loading={tasksLoading}
                  loadingMore={loadingMoreTasks}
                  hasMore={Boolean(taskCursor)}
                  onLoadMore={() => void loadMoreTasks()}
                  loadMoreLabel="加载更多视频"
                  onValueChange={(next) => {
                    if (!next) return;
                    setSelectedTaskId(next);
                    setSegments([]);
                    setStartSegmentId("");
                    setEndSegmentId("");
                    setFrameTo("");
                  }}
                  className="w-full"
                />
                <label htmlFor="video-export-range-kind" className="text-xs text-muted-foreground">
                  范围方式
                </label>
                <NativeSelect
                  id="video-export-range-kind"
                  size="md"
                  wrapperClassName="w-full"
                  value={rangeKind}
                  onChange={(event) => {
                    const next = event.target.value;
                    if (next === "segments" || next === "frames") setRangeKind(next);
                  }}
                >
                  <option value="segments">按 Segment</option>
                  <option value="frames">按帧区间</option>
                </NativeSelect>
                {rangeKind === "segments" ? (
                  <div className="grid grid-cols-2 gap-2">
                    <label className="flex flex-col gap-1 text-xs text-muted-foreground">
                      起始 Segment
                      <NativeSelect
                        size="md"
                        wrapperClassName="w-full"
                        aria-label="起始 Segment"
                        value={startSegmentId}
                        onChange={(event) => setStartSegmentId(event.target.value)}
                      >
                        {segments.map((segment) => (
                          <option key={segment.id} value={segment.id}>
                            #{segment.segment_index + 1} · {segment.start_frame}–{segment.end_frame}
                          </option>
                        ))}
                      </NativeSelect>
                    </label>
                    <label className="flex flex-col gap-1 text-xs text-muted-foreground">
                      结束 Segment
                      <NativeSelect
                        size="md"
                        wrapperClassName="w-full"
                        aria-label="结束 Segment"
                        value={endSegmentId}
                        onChange={(event) => setEndSegmentId(event.target.value)}
                      >
                        {segments.map((segment) => (
                          <option key={segment.id} value={segment.id}>
                            #{segment.segment_index + 1} · {segment.start_frame}–{segment.end_frame}
                          </option>
                        ))}
                      </NativeSelect>
                    </label>
                  </div>
                ) : (
                  <div className="grid grid-cols-2 gap-2">
                    <label className="flex flex-col gap-1 text-xs text-muted-foreground">
                      起始帧
                      <Input
                        aria-label="起始帧"
                        type="number"
                        min={0}
                        max={maxFrame >= 0 ? maxFrame : undefined}
                        value={frameFrom}
                        onChange={(event) => setFrameFrom(event.target.value)}
                        className="tabular-nums"
                      />
                    </label>
                    <label className="flex flex-col gap-1 text-xs text-muted-foreground">
                      结束帧
                      <Input
                        aria-label="结束帧"
                        type="number"
                        min={0}
                        max={maxFrame >= 0 ? maxFrame : undefined}
                        value={frameTo}
                        onChange={(event) => setFrameTo(event.target.value)}
                        className="tabular-nums"
                      />
                    </label>
                  </div>
                )}
                {scopeError && <div className="text-xs text-status-danger">{scopeError}</div>}
                {!scopeLoading && !scopeError && !scopeValid && (
                  <div className="text-xs text-status-caution">请选择有效的连续范围</div>
                )}
              </div>
            )}
          </section>
        )}

        {showFrameMode && (
          <section className="flex flex-col gap-2 border-t border-border pt-3">
            <div id="export-frame-mode-label" className="text-xs font-semibold text-foreground">
              帧模式（单选）
            </div>
            <RadioGroup
              aria-labelledby="export-frame-mode-label"
              value={videoFrameMode}
              onValueChange={(next) => {
                if (next === "keyframes" || next === "all_frames") setVideoFrameMode(next);
              }}
              className="grid grid-cols-2 gap-2"
            >
              {FRAME_MODES.map((item) => {
                const on = videoFrameMode === item.value;
                return (
                  <label
                    key={item.value}
                    className={cn(
                      OPTION_BUTTON_CLASS,
                      on ? OPTION_BUTTON_ACTIVE_CLASS : OPTION_BUTTON_IDLE_CLASS,
                    )}
                  >
                    <Radio
                      value={item.value}
                      className="mt-px flex size-4 flex-shrink-0 items-center justify-center rounded-full border-[1.5px] border-border bg-card data-checked:border-[4px] data-checked:border-primary"
                    >
                      <RadioIndicator />
                    </Radio>
                    <span className="flex min-w-0 flex-col gap-1">
                      <span className={OPTION_LABEL_CLASS}>{item.label}</span>
                      <span className="text-xs font-normal text-muted-foreground">
                        {item.description}
                      </span>
                    </span>
                  </label>
                );
              })}
            </RadioGroup>
          </section>
        )}

        {formatsWithOptions.map(({ format, schema }) => (
          <section
            key={format.format_id}
            data-testid={`export-format-options-${format.format_id}`}
            className="flex flex-col gap-2 border-t border-border pt-3"
          >
            <div className="text-xs font-semibold text-foreground">{format.label} 选项</div>
            <SchemaForm
              schema={schema}
              value={formatOptionsById[format.format_id] ?? deriveDefaults(schema)}
              onChange={(next) =>
                setFormatOptionsById((prev) => ({ ...prev, [format.format_id]: next }))
              }
              disabled={busy}
              columns={2}
            />
          </section>
        ))}

        <section className="flex flex-col gap-1.5 border-t border-border pt-3">
          <label className="flex cursor-pointer items-center gap-1.5 text-xs">
            <input
              type="checkbox"
              checked={includeAttributes}
              onChange={(e) => setIncludeAttributes(e.target.checked)}
              className="cursor-pointer"
            />
            <span className="text-foreground">包含属性数据</span>
          </label>
          <div className="text-xs leading-snug text-muted-foreground">
            {includeAttributes
              ? "导出包将包含每个标注的 attributes 字段。"
              : "不包含属性，兼容旧格式。"}
          </div>
          <div className="text-xs leading-snug text-muted-foreground">
            仅对 COCO / YOLO / Video JSON / LiDAR 标准格式生效；原生 JSON 始终包含，MOT 无此字段。
          </div>
        </section>

        {preflight && (
          <div
            className={cn(
              "flex flex-col gap-2 rounded-md border px-3 py-2.5 text-xs",
              preflight.loss_class === "unsupported"
                ? "border-status-danger/40 bg-status-danger-soft"
                : preflight.loss_class === "lossy"
                  ? "border-status-caution/40 bg-status-caution-soft"
                  : "border-status-positive/40 bg-status-positive-soft",
            )}
            data-testid="mask-format-preflight"
          >
            <div className="flex items-center justify-between gap-3">
              <span className="font-semibold text-foreground">
                {preflight.loss_class === "lossless"
                  ? "预检通过 · 无损"
                  : preflight.loss_class === "lossy"
                    ? "预检通过 · 有损"
                    : "预检阻止 · 不支持"}
              </span>
              <span className="tabular-nums text-muted-foreground">
                {preflight.estimated_objects} 对象 · {preflight.estimated_files} 文件
              </span>
            </div>
            {(preflight.losses.length > 0 ||
              preflight.plans.some((plan) =>
                plan.items.some((item) => item.warnings.length > 0),
              )) && (
              <div className="flex flex-col gap-1 text-muted-foreground">
                {preflight.losses.map((loss, index) => (
                  <div key={`${loss.code}-${index}`}>
                    <code className="font-mono text-foreground">{loss.code}</code> · {loss.message}
                  </div>
                ))}
                {preflight.plans.flatMap((plan) =>
                  plan.items.flatMap((item) =>
                    item.warnings.map((warning, index) => (
                      <div key={`${item.item_id}-${warning.code}-${index}`}>
                        <code className="font-mono text-foreground">{warning.code}</code> ·{" "}
                        {warning.message}
                      </div>
                    )),
                  ),
                )}
              </div>
            )}
            {preflight.loss_class === "lossy" && (
              <label className="flex cursor-pointer items-center gap-2 text-foreground">
                <input
                  type="checkbox"
                  checked={lossyConfirmed}
                  onChange={(event) => setLossyConfirmed(event.target.checked)}
                />
                我已了解以上格式损失，继续导出
              </label>
            )}
          </div>
        )}
      </div>
    </Modal>
  );
}

import { useId, useMemo, useState } from "react";
import { useSearchParams } from "react-router-dom";
import {
  Archive,
  Check,
  Clock,
  Ellipsis,
  Flame,
  Info,
  Layers,
  LayoutGrid,
  List,
  Lock,
  Play,
  Plus,
  RotateCcw,
  Trash2,
  Unlock,
  Users,
  X,
} from "lucide-react";
import {
  Slider,
  SliderControl,
  SliderIndicator,
  SliderThumb,
  SliderTrack,
} from "@ui-sdk/react/slider";
import type { BatchResponse, BulkBatchActionResponse } from "@/api/batches";
import type { ProjectResponse } from "@/api/projects";
import { FilterCombobox } from "@/components/filters/FilterCombobox";
import { FilterPanel } from "@/components/filters/FilterPanel";
import { FilterTrigger } from "@/components/filters/FilterTrigger";
import { BatchAssignmentModal } from "@/components/projects/BatchAssignmentModal";
import { ProjectDistributeBatchesModal } from "@/components/projects/ProjectDistributeBatchesModal";
import { Button } from "@/components/shadcn/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/shadcn/ui/dropdown-menu";
import { Input } from "@/components/shadcn/ui/input";
import { ScrollArea } from "@/components/shadcn/ui/scroll-area";
import { SegmentedControl, SegmentedControlItem } from "@/components/shadcn/ui/toggle-group";
import { AssigneeAvatarStack } from "@/components/ui/AssigneeAvatarStack";
import { Badge } from "@/components/ui/Badge";
import { CopyableError } from "@/components/ui/CopyableError";
import { Modal } from "@/components/ui/Modal";
import { ProgressBar } from "@/components/ui/ProgressBar";
import { SearchInput } from "@/components/ui/SearchInput";
import { SelectionBar, SelectionCheckbox } from "@/components/ui/SelectionBar";
import { useToastStore } from "@/components/ui/Toast";
import { VirtualTableViewport } from "@/components/ui/VirtualTableViewport";
import { inputDialog } from "@/components/ui/decisionDialog";
import { listStyles } from "@/components/ui/listStyles";
import { useBatchEventsSocket } from "@/hooks/useBatchEventsSocket";
import {
  useAdminLockBatch,
  useAdminUnlockBatch,
  useBatches,
  useBulkActivateBatches,
  useBulkApproveBatches,
  useBulkArchiveBatches,
  useBulkDeleteBatches,
  useBulkRejectBatches,
  useDeleteBatch,
  useRejectBatch,
  useResetBatch,
  useSplitBatches,
  useSubmitBatch,
  useTransitionBatch,
  useUnclassifiedTaskCount,
} from "@/hooks/useBatches";
import { useIsProjectOwner } from "@/hooks/useIsProjectOwner";
import { cn } from "@/lib/utils";
import { BatchAuditLogDrawer } from "./BatchAuditLogDrawer";
import { BatchesKanbanView } from "./BatchesKanbanView";
import { BulkRejectModal } from "./BulkRejectModal";
import { UnbatchedTasksModal } from "./UnbatchedTasksModal";
import {
  BATCH_STATUS_BADGE_VARIANT,
  BATCH_STATUS_LABELS,
  BATCH_STATUS_LIST,
} from "./batchWorkflow";
import { FORM_LABEL_CLASS, PanelQueryState } from "./settingsPrimitives";

type BulkActionKind = "archive" | "delete" | "reassign" | "activate" | "approve" | "reject";

const BULK_LABEL: Record<BulkActionKind, string> = {
  archive: "归档",
  delete: "删除",
  reassign: "改派",
  activate: "激活",
  approve: "通过",
  reject: "驳回",
};

type ReverseKind = "unarchive" | "reopen_from_approved" | "reopen_from_rejected";

const REVERSE_COPY: Record<
  ReverseKind,
  {
    title: (b: BatchResponse) => string;
    description: string;
    targetStatus: string;
    success: string;
  }
> = {
  unarchive: {
    title: (b) => `撤销归档 · ${b.display_id}`,
    description:
      "批次状态会回到「激活」，由调度器在下一次任务操作时自动推进到正确阶段。被分派的标注员与审核员会收到通知。",
    targetStatus: "active",
    success: "已撤销归档",
  },
  reopen_from_approved: {
    title: (b) => `重开审核 · ${b.display_id}`,
    description:
      "批次会从「已通过」回到「审核中」。原审核元数据（通过时间、审核人、反馈）会被清空，审核员需重新评估。",
    targetStatus: "reviewing",
    success: "已重开审核",
  },
  reopen_from_rejected: {
    title: (b) => `直接复审 · ${b.display_id}`,
    description:
      "批次从「已退回」直接进入「审核中」，跳过标注员重做。上一次的退回原因会保留，审核员可重新评估。",
    targetStatus: "reviewing",
    success: "已直接复审",
  },
};

const statusOptions = BATCH_STATUS_LIST.map(({ id, label }) => ({ value: id, label }));

function hasUnsubmittedTasks(batch: BatchResponse): boolean {
  return batch.total_tasks - batch.review_tasks - batch.completed_tasks - batch.rejected_tasks > 0;
}

function canSubmitReview(batch: BatchResponse): boolean {
  return (
    hasUnsubmittedTasks(batch) && (batch.status === "annotating" || batch.status === "reviewing")
  );
}

export function BatchesSection({ project }: { project: ProjectResponse }) {
  const createIdPrefix = useId();
  const pushToast = useToastStore((s) => s.push);
  useBatchEventsSocket(project.id);
  const { data: batches = [], isLoading, isError, error, refetch } = useBatches(project.id);
  const deleteBatch = useDeleteBatch(project.id);
  const transitionBatch = useTransitionBatch(project.id);
  const submitBatchReview = useSubmitBatch(project.id);
  const splitBatches = useSplitBatches(project.id);
  const bulkArchive = useBulkArchiveBatches(project.id);
  const bulkDelete = useBulkDeleteBatches(project.id);
  const bulkActivate = useBulkActivateBatches(project.id);
  const bulkApprove = useBulkApproveBatches(project.id);
  const bulkReject = useBulkRejectBatches(project.id);
  const rejectBatch = useRejectBatch(project.id);
  const resetBatch = useResetBatch(project.id);
  const adminLock = useAdminLockBatch(project.id);
  const adminUnlock = useAdminUnlockBatch(project.id);
  const isOwner = useIsProjectOwner(project);
  const { data: unclassified } = useUnclassifiedTaskCount(project.id);
  const unclassifiedCount = unclassified?.count ?? 0;

  const [query, setQuery] = useState("");
  const [statusFilter, setStatusFilter] = useState("");
  const [filterOpen, setFilterOpen] = useState(false);

  const [showCreate, setShowCreate] = useState(false);
  const [priority, setPriority] = useState(50);
  const [nBatches, setNBatches] = useState(3);
  const [namePrefix, setNamePrefix] = useState("Batch");
  const [shuffle, setShuffle] = useState(true);
  const [confirmDelete, setConfirmDelete] = useState<BatchResponse | null>(null);
  const [forceDelete, setForceDelete] = useState<{
    batch: BatchResponse;
    nonPending: number;
    predicted: number;
    affected: number;
  } | null>(null);
  const [assignTarget, setAssignTarget] = useState<BatchResponse | null>(null);
  const [distributeOpen, setDistributeOpen] = useState(false);
  const [browseUnbatched, setBrowseUnbatched] = useState(false);
  const [feedbackBatch, setFeedbackBatch] = useState<BatchResponse | null>(null);

  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [confirmBulk, setConfirmBulk] = useState<BulkActionKind | null>(null);
  const [reassignOpen, setReassignOpen] = useState(false);
  const [bulkResult, setBulkResult] = useState<{
    kind: BulkActionKind;
    data: BulkBatchActionResponse;
  } | null>(null);
  const [resultExpanded, setResultExpanded] = useState(false);
  const [auditTarget, setAuditTarget] = useState<BatchResponse | null>(null);

  const [searchParams, setSearchParams] = useSearchParams();
  const view = (searchParams.get("batch_view") === "kanban" ? "kanban" : "list") as
    | "list"
    | "kanban";
  const setView = (next: "list" | "kanban") => {
    const params = new URLSearchParams(searchParams);
    if (next === "kanban") params.set("batch_view", "kanban");
    else params.delete("batch_view");
    setSearchParams(params, { replace: true });
  };

  const needle = query.trim().toLowerCase();
  const filtered = useMemo(
    () =>
      batches.filter((b) => {
        if (statusFilter && b.status !== statusFilter) return false;
        if (!needle) return true;
        return b.name.toLowerCase().includes(needle) || b.display_id.toLowerCase().includes(needle);
      }),
    [batches, needle, statusFilter],
  );

  const changeFilter = (nextQuery: string, nextStatus: string) => {
    setQuery(nextQuery);
    setStatusFilter(nextStatus);
    setSelectedIds(new Set());
  };

  const selectableBatches = useMemo(
    () => filtered.filter((b) => b.display_id !== "B-DEFAULT"),
    [filtered],
  );
  const selectedCount = selectedIds.size;
  const someSelected =
    selectableBatches.length > 0 && selectableBatches.some((b) => selectedIds.has(b.id));
  const allSelected =
    selectableBatches.length > 0 && selectableBatches.every((b) => selectedIds.has(b.id));

  const toggleOne = (id: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const toggleAll = () => {
    setSelectedIds((previous) => {
      const next = new Set(previous);
      for (const batch of selectableBatches) {
        if (allSelected) next.delete(batch.id);
        else next.add(batch.id);
      }
      return next;
    });
  };

  const clearSelection = () => setSelectedIds(new Set());

  const handleBulkResult = (kind: BulkActionKind, data: BulkBatchActionResponse) => {
    setBulkResult({ kind, data });
    setResultExpanded(false);
    clearSelection();
    const sN = data.succeeded.length;
    const skN = data.skipped.length;
    const fN = data.failed.length;
    if (fN === 0 && skN === 0) {
      pushToast({ msg: `批量${BULK_LABEL[kind]}成功 ${sN} 个`, kind: "success" });
    } else {
      pushToast({
        msg: `批量${BULK_LABEL[kind]}：成功 ${sN} / 跳过 ${skN} / 失败 ${fN}`,
        kind: fN > 0 ? "warning" : "success",
      });
    }
  };

  const runBulkArchive = () => {
    bulkArchive.mutate([...selectedIds], {
      onSuccess: (data) => {
        handleBulkResult("archive", data);
        setConfirmBulk(null);
      },
      onError: (e) => pushToast({ msg: "批量归档失败", sub: (e as Error).message, kind: "error" }),
    });
  };

  const runBulkDelete = () => {
    bulkDelete.mutate([...selectedIds], {
      onSuccess: (data) => {
        handleBulkResult("delete", data);
        setConfirmBulk(null);
      },
      onError: (e) => pushToast({ msg: "批量删除失败", sub: (e as Error).message, kind: "error" }),
    });
  };

  const runBulkActivate = () => {
    bulkActivate.mutate([...selectedIds], {
      onSuccess: (data) => {
        handleBulkResult("activate", data);
        setConfirmBulk(null);
      },
      onError: (e) => pushToast({ msg: "批量激活失败", sub: (e as Error).message, kind: "error" }),
    });
  };

  const runBulkApprove = () => {
    bulkApprove.mutate([...selectedIds], {
      onSuccess: (data) => {
        handleBulkResult("approve", data);
        setConfirmBulk(null);
      },
      onError: (e) => pushToast({ msg: "批量通过失败", sub: (e as Error).message, kind: "error" }),
    });
  };

  const runBulkReject = (feedback: string) => {
    bulkReject.mutate(
      { batchIds: [...selectedIds], feedback },
      {
        onSuccess: (data) => {
          handleBulkResult("reject", data);
          setConfirmBulk(null);
        },
        onError: (e) =>
          pushToast({ msg: "批量驳回失败", sub: (e as Error).message, kind: "error" }),
      },
    );
  };

  const handleAdminLock = (batch: BatchResponse, reason: string) => {
    adminLock.mutate(
      { batchId: batch.id, reason },
      {
        onSuccess: () => pushToast({ msg: `批次 ${batch.display_id} 已锁定`, kind: "success" }),
        onError: (e) => pushToast({ msg: "锁定失败", sub: (e as Error).message, kind: "error" }),
      },
    );
  };

  const handleAdminUnlock = (batch: BatchResponse) => {
    adminUnlock.mutate(batch.id, {
      onSuccess: () => pushToast({ msg: `批次 ${batch.display_id} 已解锁`, kind: "success" }),
      onError: (e) => pushToast({ msg: "解锁失败", sub: (e as Error).message, kind: "error" }),
    });
  };

  const idToBatch = useMemo(() => {
    const m = new Map<string, BatchResponse>();
    for (const b of batches) m.set(b.id, b);
    return m;
  }, [batches]);

  const renderBulkResultRow = (item: { batch_id: string; reason: string }) => {
    const b = idToBatch.get(item.batch_id);
    const reason =
      item.reason === "requires_force"
        ? "含进行中成果或已预标，未删除（可单独强制删除）"
        : item.reason;
    return (
      <li key={item.batch_id} className="text-xs text-muted-foreground">
        <span className="font-mono">{b?.display_id ?? item.batch_id.slice(0, 8)}</span>
        {b ? <span className="ms-1.5">· {b.name}</span> : null}
        <span className="ms-1.5 text-muted-foreground">
          —{" "}
          {item.reason === "requires_force" ? (
            reason
          ) : (
            <CopyableError
              message={`${b?.display_id ?? item.batch_id}：${reason}`}
              preview={reason}
            />
          )}
        </span>
      </li>
    );
  };

  const handleCreateAll = () => {
    splitBatches.mutate(
      { strategy: "random", n_batches: 1, shuffle: false, name_prefix: "全部未归类", priority: 50 },
      {
        onSuccess: () => {
          pushToast({
            msg: `已将 ${unclassifiedCount} 个未归类任务分到 1 个新批次`,
            kind: "success",
          });
        },
        onError: (e) => pushToast({ msg: "建包失败", sub: (e as Error).message, kind: "error" }),
      },
    );
  };

  const handleCreateByScene = () => {
    splitBatches.mutate(
      { strategy: "by_scene", name_prefix: "Scene", priority: 50 },
      {
        onSuccess: (res) =>
          pushToast({ msg: `已按 scene 建 ${res.length} 个批次`, kind: "success" }),
        onError: (e) => pushToast({ msg: "建包失败", sub: (e as Error).message, kind: "error" }),
      },
    );
  };

  const handleCreate = () => {
    splitBatches.mutate(
      { strategy: "random", n_batches: nBatches, shuffle, name_prefix: namePrefix, priority },
      {
        onSuccess: (res) => {
          pushToast({
            msg: res.length === 1 ? "已将未归类任务分到 1 个新批次" : `已创建 ${res.length} 个批次`,
            kind: "success",
          });
          setShowCreate(false);
        },
        onError: (e) => pushToast({ msg: "切分失败", sub: (e as Error).message, kind: "error" }),
      },
    );
  };

  const handleRejectBatch = async (batch: BatchResponse) => {
    if (rejectBatch.isPending) return;
    const feedback = await inputDialog({
      title: `驳回批次 ${batch.display_id}`,
      description:
        "驳回后批次状态变为「已退回」，已提交审核或已通过的任务回到待标注。已有标注内容和驳回反馈会保留；如已分派标注员，系统会通知该标注员按反馈修改。",
      label: "驳回原因与反馈",
      placeholder: "请说明需要标注员重做的具体问题…",
      required: true,
      maxLength: 500,
      tone: "danger",
      confirmLabel: "确认驳回",
    });
    if (!feedback) return;
    rejectBatch.mutate(
      { batchId: batch.id, feedback },
      {
        onSuccess: () => pushToast({ msg: "批次已驳回", kind: "success" }),
        onError: (e) => pushToast({ msg: "驳回失败", sub: (e as Error).message, kind: "warning" }),
      },
    );
  };

  const handleReverseTransition = async (batch: BatchResponse, kind: ReverseKind) => {
    if (transitionBatch.isPending) return;
    const copy = REVERSE_COPY[kind];
    const reason = await inputDialog({
      title: copy.title(batch),
      description: copy.description,
      label: "操作原因（将写入审计日志）",
      placeholder: "请简要说明操作原因…",
      required: true,
      maxLength: 500,
      confirmLabel: "确认",
    });
    if (!reason) return;
    transitionBatch.mutate(
      { batchId: batch.id, targetStatus: copy.targetStatus, reason },
      {
        onSuccess: () => pushToast({ msg: copy.success, kind: "success" }),
        onError: (e) => pushToast({ msg: "操作失败", sub: (e as Error).message, kind: "warning" }),
      },
    );
  };

  const handleTransition = (batch: BatchResponse, target: string) => {
    if (target === "rejected") {
      void handleRejectBatch(batch);
      return;
    }
    if (batch.status === "archived" && target === "active") {
      void handleReverseTransition(batch, "unarchive");
      return;
    }
    if (batch.status === "approved" && target === "reviewing") {
      void handleReverseTransition(batch, "reopen_from_approved");
      return;
    }
    if (batch.status === "rejected" && target === "reviewing") {
      void handleReverseTransition(batch, "reopen_from_rejected");
      return;
    }

    transitionBatch.mutate(
      { batchId: batch.id, targetStatus: target },
      {
        onSuccess: () =>
          pushToast({
            msg: `批次状态已更新为「${(BATCH_STATUS_LABELS as Record<string, string>)[target] ?? target}」`,
            kind: "success",
          }),
        onError: (e) =>
          pushToast({ msg: "状态转移失败", sub: (e as Error).message, kind: "error" }),
      },
    );
  };

  const handleResetBatch = async (batch: BatchResponse) => {
    if (resetBatch.isPending) return;
    const reason = await inputDialog({
      title: `重置到草稿 · ${batch.display_id}`,
      description: `批次将从「${(BATCH_STATUS_LABELS as Record<string, string>)[batch.status] ?? batch.status}」重置为「草稿」，批次内 ${batch.total_tasks} 个任务回到待标注。人工标注和批次负责人保留；AI 预标结果与原审核记录会清空。`,
      label: "重置原因（至少 10 字，写入审计日志）",
      placeholder: "说明将批次回退到草稿的原因…",
      required: true,
      maxLength: 500,
      tone: "danger",
      confirmLabel: "确认重置",
      validate: (value) => (value.length >= 10 ? null : "至少 10 字"),
    });
    if (!reason) return;
    resetBatch.mutate(
      { batchId: batch.id, reason },
      {
        onSuccess: () => pushToast({ msg: "已重置到草稿", kind: "success" }),
        onError: (e) => pushToast({ msg: "重置失败", sub: (e as Error).message, kind: "warning" }),
      },
    );
  };

  const handleAdminLockPrompt = async (batch: BatchResponse) => {
    if (adminLock.isPending) return;
    const reason = await inputDialog({
      title: `锁定批次 ${batch.display_id}`,
      description:
        "锁定后，自动状态推进将暂停，调度器不再从该批次派发新任务；已有任务和任务锁不会被强制撤销。锁定原因将记录在审计日志中。",
      label: "锁定原因",
      placeholder: "请说明锁定原因…",
      required: true,
      maxLength: 500,
      tone: "danger",
      confirmLabel: "确认锁定",
    });
    if (!reason) return;
    handleAdminLock(batch, reason);
  };

  const handleSubmitReview = (batch: BatchResponse) => {
    submitBatchReview.mutate(batch.id, {
      onSuccess: (result) =>
        pushToast({
          msg: `已提交 ${result.submitted_tasks} 个任务审核`,
          sub:
            result.remaining_tasks > 0 ? `仍有 ${result.remaining_tasks} 个任务未送审` : undefined,
          kind: "success",
        }),
      onError: (e) => pushToast({ msg: "提交审核失败", sub: (e as Error).message, kind: "error" }),
    });
  };

  const handleDelete = (batch: BatchResponse, force = false) => {
    deleteBatch.mutate(
      { batchId: batch.id, force },
      {
        onSuccess: () => {
          pushToast({ msg: "批次已删除", kind: "success" });
          setConfirmDelete(null);
          setForceDelete(null);
        },
        onError: (e) => {
          const err = e as { status?: number; detailRaw?: Record<string, unknown> };
          if (err.status === 409 && err.detailRaw?.requires_force) {
            setConfirmDelete(null);
            setForceDelete({
              batch,
              nonPending: Number(err.detailRaw.non_pending ?? 0),
              predicted: Number(err.detailRaw.predicted ?? 0),
              affected: Number(err.detailRaw.affected_tasks ?? 0),
            });
            return;
          }
          pushToast({ msg: "删除失败", sub: (e as Error).message, kind: "error" });
        },
      },
    );
  };

  const bulkPending =
    bulkArchive.isPending ||
    bulkDelete.isPending ||
    bulkActivate.isPending ||
    bulkApprove.isPending;

  return (
    <>
      <div className={listStyles.pane}>
        <div className={listStyles.selectionHost}>
          <div className="mb-3 flex shrink-0 flex-wrap items-center justify-between gap-2">
            <p className="text-xs text-muted-foreground tabular-nums">
              共 {batches.length} 个批次
              {filtered.length !== batches.length && ` · 当前筛选 ${filtered.length} 个`}
            </p>
            <div className="flex flex-wrap items-center gap-2">
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() => setDistributeOpen(true)}
                disabled={batches.length === 0}
              >
                <Users aria-hidden="true" />
                按项目分派批次
              </Button>
              <Button
                type="button"
                size="sm"
                onClick={project.scene_mode ? handleCreateByScene : () => setShowCreate(true)}
                disabled={project.scene_mode && splitBatches.isPending}
              >
                <Plus aria-hidden="true" />
                创建批次
              </Button>
            </div>
          </div>

          {unclassifiedCount > 0 && (
            <div className="mb-3 flex shrink-0 flex-wrap items-center justify-between gap-2.5 rounded-lg border border-status-caution/40 bg-status-caution-soft px-(--sc-pad-box-x) py-(--sc-pad-box-y) text-sm">
              <div className="flex min-w-0 items-center gap-2">
                <Info aria-hidden="true" className="size-4 shrink-0 text-status-caution" />
                <span className="min-w-0 wrap-anywhere text-foreground">
                  有 <strong className="tabular-nums">{unclassifiedCount}</strong>{" "}
                  个未归类任务尚未划分到批次。
                </span>
              </div>
              <div className="flex flex-wrap items-center gap-1.5">
                {isOwner &&
                  (project.scene_mode ? (
                    <Button
                      type="button"
                      size="xs"
                      variant="outline"
                      onClick={handleCreateByScene}
                      disabled={splitBatches.isPending}
                    >
                      <Layers aria-hidden="true" />按 scene 建包
                    </Button>
                  ) : (
                    <>
                      <Button
                        type="button"
                        size="xs"
                        variant="outline"
                        onClick={handleCreateAll}
                        disabled={splitBatches.isPending}
                      >
                        <Flame aria-hidden="true" />
                        一键全量建包
                      </Button>
                      <Button
                        type="button"
                        size="xs"
                        variant="outline"
                        onClick={() => setShowCreate(true)}
                      >
                        <Layers aria-hidden="true" />
                        去分包
                      </Button>
                    </>
                  ))}
                <Button
                  type="button"
                  size="xs"
                  variant="ghost"
                  onClick={() => setBrowseUnbatched(true)}
                >
                  <List aria-hidden="true" />
                  浏览未归类
                </Button>
              </div>
            </div>
          )}

          {bulkResult && (
            <div className="mb-3 shrink-0 rounded-lg border border-border bg-muted/50 px-(--sc-pad-box-x) py-(--sc-pad-box-y) text-xs">
              <div className="flex flex-wrap items-center gap-2">
                <span className="tabular-nums">
                  上次批量{BULK_LABEL[bulkResult.kind]}：
                  <strong className="text-status-positive">
                    {" "}
                    成功 {bulkResult.data.succeeded.length}
                  </strong>
                  {bulkResult.data.skipped.length > 0 && (
                    <strong className="ms-2 text-status-caution">
                      跳过 {bulkResult.data.skipped.length}
                    </strong>
                  )}
                  {bulkResult.data.failed.length > 0 && (
                    <strong className="ms-2 text-status-danger">
                      失败 {bulkResult.data.failed.length}
                    </strong>
                  )}
                </span>
                {(bulkResult.data.skipped.length > 0 || bulkResult.data.failed.length > 0) && (
                  <Button
                    type="button"
                    size="xs"
                    variant="link"
                    onClick={() => setResultExpanded((v) => !v)}
                    className="h-auto p-0 text-xs"
                  >
                    {resultExpanded ? "收起" : "查看详情"}
                  </Button>
                )}
                <Button
                  type="button"
                  size="icon-xs"
                  variant="ghost"
                  aria-label="关闭批量结果提示"
                  onClick={() => setBulkResult(null)}
                  className="ms-auto text-muted-foreground"
                >
                  <X aria-hidden="true" />
                </Button>
              </div>
              {resultExpanded && (
                <ul className="mt-2 ms-4 list-disc space-y-1">
                  {bulkResult.data.skipped.map(renderBulkResultRow)}
                  {bulkResult.data.failed.map(renderBulkResultRow)}
                </ul>
              )}
            </div>
          )}

          {isLoading && <PanelQueryState state="loading" loadingText="正在加载批次列表…" />}

          {!isLoading && isError && (
            <PanelQueryState
              state="error"
              errorTitle="批次列表加载失败"
              errorDetail={(error as Error)?.message ?? "请求批次数据时发生错误，请重试。"}
              onRetry={() => void refetch()}
            />
          )}

          {!isLoading && !isError && batches.length === 0 && (
            <PanelQueryState
              state="empty"
              emptyTitle="暂无批次"
              emptyDescription="关联数据集后点击「创建批次」即可将未归类任务划分为标注批次。"
            />
          )}

          {!isLoading && !isError && batches.length > 0 && (
            <div className={cn(listStyles.surface, "flex min-h-0 flex-1 flex-col")}>
              <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border px-(--sc-pad-box-x) py-(--sc-pad-box-y)">
                <SegmentedControl
                  aria-label="批次视图"
                  size="sm"
                  value={view}
                  onValueChange={(next) => {
                    if (next === "list" || next === "kanban") setView(next);
                  }}
                >
                  <SegmentedControlItem value="list">
                    <List aria-hidden="true" className="size-3.5" />
                    列表
                  </SegmentedControlItem>
                  <SegmentedControlItem value="kanban">
                    <LayoutGrid aria-hidden="true" className="size-3.5" />
                    看板
                  </SegmentedControlItem>
                </SegmentedControl>

                <div className="flex min-w-0 max-w-full flex-auto items-center gap-2 sm:flex-initial">
                  <SearchInput
                    ariaLabel="搜索批次"
                    placeholder="搜索批次名称或编号…"
                    type="search"
                    className="min-w-0 shrink"
                    value={query}
                    onChange={(text) => changeFilter(text, statusFilter)}
                  />
                  <FilterPanel
                    open={filterOpen}
                    onOpenChange={setFilterOpen}
                    trigger={<FilterTrigger count={statusFilter ? 1 : 0} />}
                    title="筛选批次"
                    className="w-72"
                  >
                    <FilterCombobox
                      label="批次状态"
                      options={statusOptions}
                      value={statusFilter || null}
                      placeholder="全部状态"
                      onValueChange={(next) => changeFilter(query, next ?? "")}
                    />
                  </FilterPanel>
                </div>
              </div>

              {filtered.length === 0 ? (
                <div className={listStyles.empty}>
                  <p className="text-sm font-medium text-foreground">没有匹配的批次</p>
                  <div className="mt-3 flex justify-center">
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      onClick={() => changeFilter("", "")}
                    >
                      清除筛选
                    </Button>
                  </div>
                </div>
              ) : view === "kanban" ? (
                <ScrollArea className={listStyles.viewport}>
                  <BatchesKanbanView
                    batches={filtered}
                    isOwner={isOwner}
                    onTransition={handleTransition}
                  />
                </ScrollArea>
              ) : (
                <VirtualTableViewport
                  key={`${statusFilter}:${needle}`}
                  items={filtered}
                  getItemKey={(b) => b.id}
                  columnCount={isOwner ? 8 : 7}
                  estimateSize={64}
                  tableAriaLabel="批次列表"
                  className={cn(
                    listStyles.viewport,
                    isOwner && selectedCount > 0 && listStyles.selectionViewportPadding,
                  )}
                  tableClassName={cn(listStyles.table, "min-w-[880px]")}
                  header={
                    <tr>
                      {isOwner && (
                        <th className="w-9 pe-0 ps-3">
                          <SelectionCheckbox
                            checked={allSelected}
                            indeterminate={someSelected && !allSelected}
                            onChange={toggleAll}
                            aria-label={allSelected ? "取消全选匹配批次" : "全选匹配的可操作批次"}
                          />
                        </th>
                      )}
                      <th>批次</th>
                      <th>状态</th>
                      <th>分派</th>
                      <th className="text-end">优先级</th>
                      <th>截止日期</th>
                      <th>进度</th>
                      <th className="pe-4 text-end">操作</th>
                    </tr>
                  }
                  renderRow={(b) => {
                    const statusVariant =
                      (
                        BATCH_STATUS_BADGE_VARIANT as Record<
                          string,
                          "default" | "accent" | "ai" | "warning" | "success" | "danger"
                        >
                      )[b.status] ?? "default";
                    const statusLabel =
                      (BATCH_STATUS_LABELS as Record<string, string>)[b.status] ?? b.status;
                    const unassigned = !b.annotator_id && !b.reviewer_id;
                    const assignees = [b.annotator, b.reviewer].filter(Boolean) as NonNullable<
                      typeof b.annotator
                    >[];

                    return (
                      <tr key={b.id} data-selected={selectedIds.has(b.id) || undefined}>
                        {isOwner && (
                          <td className="w-9 pe-0 ps-3">
                            {b.display_id !== "B-DEFAULT" ? (
                              <SelectionCheckbox
                                aria-label={`选择批次 ${b.name}`}
                                checked={selectedIds.has(b.id)}
                                onChange={() => toggleOne(b.id)}
                              />
                            ) : null}
                          </td>
                        )}
                        <td>
                          <div className="max-w-[240px] font-medium text-foreground wrap-anywhere">
                            {b.name}
                          </div>
                          <div className="font-mono text-xs text-muted-foreground">
                            {b.display_id}
                          </div>
                        </td>
                        <td>
                          <div className="flex flex-wrap items-center gap-1">
                            <Badge variant={statusVariant} dot>
                              {statusLabel}
                            </Badge>
                            {b.admin_locked && (
                              <Badge variant="warning" title={b.admin_lock_reason ?? "已锁定"}>
                                <Lock aria-hidden="true" className="size-3" />
                                已锁定
                              </Badge>
                            )}
                          </div>
                          {b.status === "rejected" && b.review_feedback && (
                            <Button
                              type="button"
                              size="xs"
                              variant="link"
                              onClick={() => setFeedbackBatch(b)}
                              className="mt-1 h-auto p-0 text-xs text-status-danger"
                            >
                              查看驳回原因
                            </Button>
                          )}
                        </td>
                        <td>
                          <button
                            type="button"
                            onClick={() => setAssignTarget(b)}
                            aria-label={
                              unassigned ? `为 ${b.name} 分派成员` : `修改 ${b.name} 分派`
                            }
                            className={cn(
                              "inline-flex h-(--sc-ctrl-h-xs) cursor-pointer items-center gap-1 rounded-full border border-dashed border-border bg-transparent px-2 text-xs whitespace-nowrap text-muted-foreground transition-colors hover:bg-muted/60 focus-visible:outline-2 focus-visible:outline-ring",
                              unassigned && "border-status-caution text-status-caution",
                            )}
                          >
                            {unassigned ? (
                              <>
                                <Users aria-hidden="true" className="size-3" />
                                未分派
                              </>
                            ) : (
                              <AssigneeAvatarStack users={assignees} max={2} />
                            )}
                          </button>
                        </td>
                        <td className={listStyles.numericCell}>{b.priority}</td>
                        <td className="whitespace-nowrap text-muted-foreground tabular-nums">
                          {b.deadline ?? "—"}
                        </td>
                        <td className="min-w-[140px]">
                          <ProgressBar value={b.progress_pct} />
                          <div className="mt-0.5 font-mono text-xs text-muted-foreground tabular-nums">
                            {b.completed_tasks} / {b.total_tasks}
                          </div>
                        </td>
                        <td className="pe-4 text-end whitespace-nowrap">
                          <div className="inline-flex items-center justify-end gap-1">
                            {b.status === "draft" && (
                              <Button
                                type="button"
                                size="xs"
                                variant="outline"
                                onClick={() => handleTransition(b, "active")}
                                disabled={!b.annotator_id || b.total_tasks === 0}
                                title={
                                  !b.annotator_id
                                    ? "请先分派标注员"
                                    : b.total_tasks === 0
                                      ? "批次内无任务，无法激活"
                                      : "激活批次"
                                }
                              >
                                <Play aria-hidden="true" />
                                激活
                              </Button>
                            )}
                            {canSubmitReview(b) && (
                              <Button
                                type="button"
                                size="xs"
                                variant="outline"
                                onClick={() => handleSubmitReview(b)}
                              >
                                <Check aria-hidden="true" />
                                提交审核
                              </Button>
                            )}
                            {b.status === "reviewing" && (
                              <Button
                                type="button"
                                size="xs"
                                variant="outline"
                                onClick={() => handleTransition(b, "approved")}
                              >
                                <Check aria-hidden="true" />
                                通过
                              </Button>
                            )}
                            {b.status === "rejected" && (
                              <Button
                                type="button"
                                size="xs"
                                variant="outline"
                                onClick={() => handleTransition(b, "active")}
                              >
                                <RotateCcw aria-hidden="true" />
                                重新激活
                              </Button>
                            )}
                            {isOwner && b.status === "archived" && (
                              <Button
                                type="button"
                                size="xs"
                                variant="outline"
                                onClick={() => void handleReverseTransition(b, "unarchive")}
                              >
                                <RotateCcw aria-hidden="true" />
                                撤销归档
                              </Button>
                            )}

                            <DropdownMenu>
                              <DropdownMenuTrigger
                                render={
                                  <Button
                                    type="button"
                                    size="icon-sm"
                                    variant="ghost"
                                    aria-label={`更多操作：${b.name}`}
                                    className="text-muted-foreground hover:text-foreground"
                                  >
                                    <Ellipsis aria-hidden="true" />
                                  </Button>
                                }
                              />
                              <DropdownMenuContent align="end">
                                <DropdownMenuItem onClick={() => setAuditTarget(b)}>
                                  <Clock aria-hidden="true" />
                                  操作历史
                                </DropdownMenuItem>
                                {b.status === "reviewing" && (
                                  <DropdownMenuItem
                                    className="text-status-danger"
                                    onClick={() => void handleRejectBatch(b)}
                                  >
                                    <X aria-hidden="true" />
                                    驳回批次
                                  </DropdownMenuItem>
                                )}
                                {isOwner && b.status === "rejected" && (
                                  <DropdownMenuItem
                                    onClick={() =>
                                      void handleReverseTransition(b, "reopen_from_rejected")
                                    }
                                  >
                                    <RotateCcw aria-hidden="true" />
                                    直接复审
                                  </DropdownMenuItem>
                                )}
                                {isOwner && b.status === "approved" && (
                                  <DropdownMenuItem
                                    onClick={() =>
                                      void handleReverseTransition(b, "reopen_from_approved")
                                    }
                                  >
                                    <RotateCcw aria-hidden="true" />
                                    重开审核
                                  </DropdownMenuItem>
                                )}
                                {isOwner && !b.admin_locked && (
                                  <DropdownMenuItem onClick={() => void handleAdminLockPrompt(b)}>
                                    <Lock aria-hidden="true" />
                                    锁定批次
                                  </DropdownMenuItem>
                                )}
                                {isOwner && b.admin_locked && (
                                  <DropdownMenuItem onClick={() => handleAdminUnlock(b)}>
                                    <Unlock aria-hidden="true" />
                                    解锁批次
                                  </DropdownMenuItem>
                                )}
                                {!["archived", "approved"].includes(b.status) && (
                                  <DropdownMenuItem onClick={() => handleTransition(b, "archived")}>
                                    <Archive aria-hidden="true" />
                                    归档
                                  </DropdownMenuItem>
                                )}
                                {isOwner && b.status !== "draft" && (
                                  <DropdownMenuItem
                                    className="text-status-danger"
                                    onClick={() => void handleResetBatch(b)}
                                  >
                                    <RotateCcw aria-hidden="true" />
                                    重置到草稿
                                  </DropdownMenuItem>
                                )}
                                {b.display_id !== "B-DEFAULT" && (
                                  <>
                                    <DropdownMenuSeparator />
                                    <DropdownMenuItem
                                      className="text-status-danger"
                                      onClick={() => setConfirmDelete(b)}
                                    >
                                      <Trash2 aria-hidden="true" />
                                      删除批次
                                    </DropdownMenuItem>
                                  </>
                                )}
                              </DropdownMenuContent>
                            </DropdownMenu>
                          </div>
                        </td>
                      </tr>
                    );
                  }}
                />
              )}
            </div>
          )}

          <SelectionBar
            placement="dock"
            count={isOwner && view === "list" ? selectedCount : 0}
            label={
              <>
                已选 <strong className="font-semibold tabular-nums">{selectedCount}</strong> 个批次
              </>
            }
            ariaLabel="批次批量操作"
            onClear={clearSelection}
            clearLabel="取消"
            clearButtonProps={{ title: "取消选择" }}
          >
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => setConfirmBulk("activate")}
            >
              <Play aria-hidden="true" />
              激活
            </Button>
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => setConfirmBulk("approve")}
            >
              <Check aria-hidden="true" />
              通过
            </Button>
            <Button
              type="button"
              size="sm"
              variant="destructive"
              onClick={() => setConfirmBulk("reject")}
            >
              <X aria-hidden="true" />
              驳回
            </Button>
            <Button type="button" size="sm" variant="outline" onClick={() => setReassignOpen(true)}>
              <Users aria-hidden="true" />
              改派
            </Button>
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => setConfirmBulk("archive")}
            >
              <Archive aria-hidden="true" />
              归档
            </Button>
            <Button
              type="button"
              size="sm"
              variant="destructive"
              onClick={() => setConfirmBulk("delete")}
            >
              <Trash2 aria-hidden="true" />
              删除
            </Button>
          </SelectionBar>
        </div>
      </div>

      <Modal
        open={showCreate}
        title="创建批次"
        onClose={splitBatches.isPending ? () => {} : () => setShowCreate(false)}
        footer={
          <div className="flex items-center justify-end gap-2">
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={splitBatches.isPending}
              onClick={() => setShowCreate(false)}
            >
              取消
            </Button>
            <Button
              type="button"
              size="sm"
              onClick={handleCreate}
              disabled={!namePrefix.trim() || splitBatches.isPending}
            >
              {splitBatches.isPending
                ? "创建中…"
                : nBatches === 1
                  ? "创建 1 个批次"
                  : `切分为 ${nBatches} 个批次`}
            </Button>
          </div>
        }
      >
        <div className="space-y-4">
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-[7rem_minmax(0,1fr)]">
            <div>
              <label htmlFor={`${createIdPrefix}-count`} className={FORM_LABEL_CLASS}>
                批次数量
              </label>
              <Input
                id={`${createIdPrefix}-count`}
                type="number"
                min={1}
                max={100}
                value={nBatches}
                onChange={(e) => setNBatches(Math.max(1, Number(e.target.value) || 1))}
                className="tabular-nums"
              />
            </div>
            <div>
              <label htmlFor={`${createIdPrefix}-prefix`} className={FORM_LABEL_CLASS}>
                {nBatches === 1 ? "批次名称" : "名称前缀"}
              </label>
              <Input
                id={`${createIdPrefix}-prefix`}
                value={namePrefix}
                onChange={(e) => setNamePrefix(e.target.value)}
                placeholder={nBatches === 1 ? "例如：第 1 批" : "Batch"}
              />
            </div>
          </div>

          {nBatches === 1 && (
            <p className="text-xs text-muted-foreground">把全部未归类任务分到一个新批次。</p>
          )}

          <div>
            <span className={FORM_LABEL_CLASS}>切分方式</span>
            <SegmentedControl
              aria-label="切分方式"
              value={shuffle ? "shuffle" : "sequential"}
              onValueChange={(next) => setShuffle(next === "shuffle")}
            >
              <SegmentedControlItem value="sequential">顺序切分</SegmentedControlItem>
              <SegmentedControlItem value="shuffle">打乱切分</SegmentedControlItem>
            </SegmentedControl>
          </div>

          <div>
            <div className="mb-1.5 flex items-center justify-between text-xs">
              <span className="font-medium text-muted-foreground">优先级</span>
              <span className="font-mono text-foreground tabular-nums">{priority}</span>
            </div>
            <Slider
              min={0}
              max={100}
              step={1}
              value={priority}
              onValueChange={(next) => setPriority(next)}
              className="w-full"
            >
              <SliderControl className="flex h-6 w-full cursor-pointer items-center touch-none">
                <SliderTrack className="relative h-1.5 w-full rounded-full bg-border">
                  <SliderIndicator className="h-full rounded-full bg-primary" />
                  <SliderThumb
                    aria-label="优先级"
                    className="size-4 rounded-full border-2 border-primary bg-card shadow-sm has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-2 has-[:focus-visible]:outline-ring"
                  />
                </SliderTrack>
              </SliderControl>
            </Slider>
          </div>
        </div>
      </Modal>

      <Modal
        open={!!confirmDelete}
        title="确认删除批次"
        onClose={deleteBatch.isPending ? () => {} : () => setConfirmDelete(null)}
        footer={
          <div className="flex items-center justify-end gap-2">
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={deleteBatch.isPending}
              onClick={() => setConfirmDelete(null)}
            >
              取消
            </Button>
            <Button
              type="button"
              size="sm"
              variant="destructive"
              disabled={deleteBatch.isPending}
              onClick={() => confirmDelete && handleDelete(confirmDelete)}
            >
              {deleteBatch.isPending ? "删除中…" : "确认删除"}
            </Button>
          </div>
        }
      >
        <p className="text-sm text-muted-foreground wrap-anywhere">
          确定永久删除批次 <strong className="text-foreground">{confirmDelete?.name}</strong>？
          其中的{" "}
          <strong className="tabular-nums text-foreground">
            {confirmDelete?.total_tasks ?? 0}
          </strong>{" "}
          个任务将恢复为未归类（可重新分包），此操作不可撤销。
        </p>
      </Modal>

      <Modal
        open={!!forceDelete}
        title="该批次有进行中的成果"
        onClose={deleteBatch.isPending ? () => {} : () => setForceDelete(null)}
        footer={
          <div className="flex items-center justify-end gap-2">
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={deleteBatch.isPending}
              onClick={() => setForceDelete(null)}
            >
              取消
            </Button>
            <Button
              type="button"
              size="sm"
              variant="destructive"
              disabled={deleteBatch.isPending}
              onClick={() => forceDelete && handleDelete(forceDelete.batch, true)}
            >
              {deleteBatch.isPending ? "删除中…" : "确认强制删除"}
            </Button>
          </div>
        }
      >
        <div className="space-y-2 text-sm text-muted-foreground">
          <p className="wrap-anywhere">
            批次 <strong className="text-foreground">{forceDelete?.batch.name}</strong> 将影响{" "}
            <strong className="tabular-nums text-foreground">{forceDelete?.affected ?? 0}</strong>{" "}
            个任务
            {forceDelete?.nonPending || forceDelete?.predicted ? (
              <>
                （含进行中或已完成成果 {forceDelete?.nonPending ?? 0}、AI 预标成果{" "}
                {forceDelete?.predicted ?? 0}，可能重叠）
              </>
            ) : null}
            。强制删除会把这些任务<strong className="text-foreground">重置为待标注</strong>并
            <strong className="text-foreground">清除 AI 预标</strong>（人工标注保留）。
          </p>
          <p className="text-xs">若只想暂停而不丢失进度，请改为锁定批次。</p>
        </div>
      </Modal>

      <Modal
        open={!!feedbackBatch}
        title={`驳回原因 · ${feedbackBatch?.display_id ?? ""}`}
        onClose={() => setFeedbackBatch(null)}
        footer={
          <div className="flex justify-end">
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => setFeedbackBatch(null)}
            >
              关闭
            </Button>
          </div>
        }
      >
        <p className="text-sm leading-relaxed whitespace-pre-wrap text-foreground wrap-anywhere">
          {feedbackBatch?.review_feedback}
        </p>
      </Modal>

      {assignTarget && (
        <BatchAssignmentModal
          projectId={project.id}
          batch={assignTarget}
          onClose={() => setAssignTarget(null)}
        />
      )}

      {distributeOpen && (
        <ProjectDistributeBatchesModal
          projectId={project.id}
          onClose={() => setDistributeOpen(false)}
        />
      )}

      <Modal
        open={
          confirmBulk === "archive" ||
          confirmBulk === "delete" ||
          confirmBulk === "activate" ||
          confirmBulk === "approve"
        }
        title={`批量${confirmBulk ? BULK_LABEL[confirmBulk] : ""}`}
        onClose={bulkPending ? () => {} : () => setConfirmBulk(null)}
        footer={
          <div className="flex items-center justify-end gap-2">
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={bulkPending}
              onClick={() => setConfirmBulk(null)}
            >
              取消
            </Button>
            <Button
              type="button"
              size="sm"
              variant={confirmBulk === "delete" ? "destructive" : "default"}
              disabled={bulkPending}
              onClick={() => {
                if (confirmBulk === "archive") runBulkArchive();
                else if (confirmBulk === "delete") runBulkDelete();
                else if (confirmBulk === "activate") runBulkActivate();
                else if (confirmBulk === "approve") runBulkApprove();
              }}
            >
              {bulkPending ? "处理中…" : `确认${confirmBulk ? BULK_LABEL[confirmBulk] : ""}`}
            </Button>
          </div>
        }
      >
        <div className="text-sm text-muted-foreground">
          {confirmBulk === "archive" && (
            <p>
              将把已选 <strong className="tabular-nums text-foreground">{selectedCount}</strong>{" "}
              个批次归档。归档后项目负责人可通过「撤销归档」恢复。
            </p>
          )}
          {confirmBulk === "delete" && (
            <p className="text-status-danger">
              将永久删除已选 <strong className="tabular-nums">{selectedCount}</strong>{" "}
              个批次。批次内的任务将恢复为未归类（可重新分包），此操作不可撤销。
            </p>
          )}
          {confirmBulk === "activate" && (
            <p>
              将激活已选 <strong className="tabular-nums text-foreground">{selectedCount}</strong>{" "}
              个草稿批次。未指派标注员或无任务的批次会自动跳过并报告原因。
            </p>
          )}
          {confirmBulk === "approve" && (
            <p>
              将把已选 <strong className="tabular-nums text-foreground">{selectedCount}</strong>{" "}
              个批次中的「审核中」批次全部通过，其他状态的批次会自动跳过。
            </p>
          )}
        </div>
      </Modal>

      {reassignOpen && (
        <ProjectDistributeBatchesModal
          projectId={project.id}
          batchIds={[...selectedIds]}
          onClose={() => setReassignOpen(false)}
        />
      )}

      {auditTarget && (
        <BatchAuditLogDrawer
          projectId={project.id}
          batch={auditTarget}
          onClose={() => setAuditTarget(null)}
        />
      )}

      {browseUnbatched && (
        <UnbatchedTasksModal
          projectId={project.id}
          count={unclassifiedCount}
          onClose={() => setBrowseUnbatched(false)}
        />
      )}

      {confirmBulk === "reject" && (
        <BulkRejectModal
          count={selectedCount}
          onClose={() => setConfirmBulk(null)}
          onSubmit={runBulkReject}
          pending={bulkReject.isPending}
        />
      )}
    </>
  );
}

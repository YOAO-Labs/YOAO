import { AnnotationHistoryTimeline } from "@/components/AnnotationHistoryTimeline";
import { useAnnotationAuditHistory, useTaskAuditHistory } from "@/hooks/useAnnotationAuditHistory";
import { annotationIsKnown, isPersistedAnnotationId } from "../state/discussionTypes";

export interface HistoryPanelProps {
  annotationId: string | null;
  taskId: string | null;
  projectId: string | null;
  annotationClassById?: Record<string, string | undefined>;
  annotationAvailable?: boolean;
}

export function HistoryPanel({
  annotationId,
  taskId,
  projectId,
  annotationClassById,
  annotationAvailable,
}: HistoryPanelProps) {
  const annotationEligible =
    isPersistedAnnotationId(annotationId) &&
    annotationAvailable !== false &&
    annotationIsKnown(annotationId, annotationClassById);
  const taskContext = Boolean(taskId && projectId);

  const annotationHistoryQuery = useAnnotationAuditHistory(
    annotationEligible ? annotationId : null,
  );
  const taskHistoryQuery = useTaskAuditHistory(
    !annotationEligible ? (taskId ?? null) : null,
    !annotationEligible,
  );

  if (!annotationId && !taskId) {
    return (
      <div className="flex h-full min-h-0 flex-col bg-card" data-workbench-history>
        <div className="p-3 text-xs text-muted-foreground" role="status">
          暂无历史记录
        </div>
      </div>
    );
  }

  const history = annotationEligible ? annotationHistoryQuery.data : taskHistoryQuery.data;
  const historyLoading = annotationEligible
    ? annotationHistoryQuery.isLoading
    : taskHistoryQuery.isLoading;
  const historyError = annotationEligible ? annotationHistoryQuery.error : taskHistoryQuery.error;
  const retryHistory = annotationEligible
    ? annotationHistoryQuery.refetch
    : taskHistoryQuery.refetch;

  return (
    <div
      className="flex h-full min-h-0 flex-col overflow-hidden bg-card"
      data-workbench-history
      role="region"
      aria-label="历史"
    >
      <AnnotationHistoryTimeline
        key={history?.annotation_id ?? history?.task_id}
        entries={history?.entries ?? []}
        loading={historyLoading}
        error={historyError}
        onRetry={() => void retryHistory()}
        presentation={taskContext ? "fill" : "bounded"}
        scopeLabel={annotationEligible ? "当前标注历史" : "本任务历史"}
      />
    </div>
  );
}

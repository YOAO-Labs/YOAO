import { lazy, Suspense } from "react";
import type { ListFeedbacksParams } from "@/api/feedbacks";
import type { IssuePinAnchor } from "../state/useIssuePins";

const LazyIssueCreateDialogContent = lazy(() => import("./IssueCreateDialogContent"));

interface Props {
  open: boolean;
  projectId: string;
  taskId: string;
  listParams: ListFeedbacksParams;
  prefilledAnchor?: IssuePinAnchor | null;
  anchorMode?: "pixel" | "task";
  onClose: () => void;
}

export function IssueCreateModal(props: Props) {
  if (!props.open) return null;
  return (
    <Suspense fallback={null}>
      <LazyIssueCreateDialogContent
        key={JSON.stringify([props.projectId, props.taskId])}
        {...props}
      />
    </Suspense>
  );
}

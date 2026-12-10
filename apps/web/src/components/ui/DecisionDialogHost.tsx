import { lazy, Suspense } from "react";
import { DialogOpeningStatus } from "./AfterFirstOpen";
import { useDecisionDialogStore } from "./decisionDialog";

const ActiveDecisionDialog = lazy(() => import("./ActiveDecisionDialog"));

export function DecisionDialogHost() {
  const head = useDecisionDialogStore((s) => s.queue[0]);
  if (!head) return null;
  return (
    <Suspense key={head.uid} fallback={<DialogOpeningStatus />}>
      {head.request.kind === "form" ? (
        head.request.render(!head.settled)
      ) : (
        <ActiveDecisionDialog request={head.request} settled={head.settled} />
      )}
    </Suspense>
  );
}

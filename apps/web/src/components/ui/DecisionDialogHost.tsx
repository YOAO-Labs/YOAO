import { lazy, Suspense } from "react";
import { DialogOpeningStatus } from "./AfterFirstOpen";
import { useDecisionDialogStore } from "./decisionDialog";

const ActiveDecisionDialog = lazy(() => import("./ActiveDecisionDialog"));

export function DecisionDialogHost() {
  const head = useDecisionDialogStore((s) => s.queue[0]);
  if (!head) return null;
  return (
    <Suspense fallback={<DialogOpeningStatus />}>
      <ActiveDecisionDialog key={head.uid} entry={head} />
    </Suspense>
  );
}

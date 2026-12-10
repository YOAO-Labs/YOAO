import { createElement, lazy } from "react";
import { formDialog } from "@/components/ui/decisionDialog";
import type { RejectPayload, RejectReasonOptions } from "./rejectReasonTypes";

const RejectReasonDialog = lazy(() => import("./dialogs/RejectReasonDialog"));

export function promptRejectReason(options: RejectReasonOptions): Promise<RejectPayload | null> {
  return formDialog<RejectPayload>((controls) =>
    createElement(RejectReasonDialog, { ...options, ...controls }),
  );
}

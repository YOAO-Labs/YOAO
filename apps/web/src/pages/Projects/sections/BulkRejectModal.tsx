import { useId, useState } from "react";
import { Button } from "@/components/shadcn/ui/button";
import { Textarea } from "@/components/shadcn/ui/textarea";
import { Modal } from "@/components/ui/Modal";
import { FORM_HINT_CLASS, FORM_LABEL_CLASS } from "./settingsPrimitives";

const FEEDBACK_MAX = 500;

export function BulkRejectModal({
  count,
  onClose,
  onSubmit,
  pending,
}: {
  count: number;
  onClose: () => void;
  onSubmit: (feedback: string) => void;
  pending: boolean;
}) {
  const inputId = useId();
  const hintId = useId();
  const [feedback, setFeedback] = useState("");
  const [error, setError] = useState("");
  const trimmed = feedback.trim();
  const tooLong = trimmed.length > FEEDBACK_MAX;

  const handleConfirm = () => {
    if (!trimmed) {
      setError("请填写驳回原因后再确认。");
      return;
    }
    if (tooLong) {
      setError(`驳回原因超出 ${FEEDBACK_MAX} 字上限，请精简后再提交。`);
      return;
    }
    setError("");
    onSubmit(trimmed);
  };

  return (
    <Modal
      open
      title={`批量驳回 ${count} 个批次`}
      onClose={pending ? () => {} : onClose}
      footer={
        <div className="flex items-center justify-end gap-2">
          <Button type="button" size="sm" variant="outline" disabled={pending} onClick={onClose}>
            取消
          </Button>
          <Button
            type="button"
            size="sm"
            variant="destructive"
            disabled={pending}
            onClick={handleConfirm}
          >
            {pending ? "驳回中…" : `确认驳回 ${count} 个批次`}
          </Button>
        </div>
      }
    >
      <div className="space-y-3 text-sm">
        <p className="text-muted-foreground">
          所选「审核中」批次将变为「已退回」，已提交审核或已通过的任务回退到待标注，已有标注保留。同一条反馈将发送给各批次的被分派标注员。
        </p>
        <div>
          <div className="mb-1.5 flex items-center justify-between gap-2">
            <label htmlFor={inputId} className={`${FORM_LABEL_CLASS} mb-0`}>
              驳回原因与反馈（必填）
            </label>
            <span
              className={`text-xs tabular-nums ${tooLong ? "text-status-danger" : "text-muted-foreground"}`}
            >
              {trimmed.length}/{FEEDBACK_MAX}
            </span>
          </div>
          <Textarea
            id={inputId}
            aria-describedby={hintId}
            aria-invalid={tooLong || Boolean(error) ? true : undefined}
            value={feedback}
            disabled={pending}
            onChange={(e) => {
              setFeedback(e.target.value);
              if (error) setError("");
            }}
            placeholder="请说明需要标注员重做的具体问题…"
            rows={5}
            autoFocus
          />
          <p id={hintId} className={FORM_HINT_CLASS}>
            请具体指出漏标、错标或边界问题，方便标注员快速修正。
          </p>
          {(error || tooLong) && (
            <p role="alert" className="mt-1.5 text-xs text-status-danger">
              {error || `超出 ${FEEDBACK_MAX} 字上限`}
            </p>
          )}
        </div>
      </div>
    </Modal>
  );
}
